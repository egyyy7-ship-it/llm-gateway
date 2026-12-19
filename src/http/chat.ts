/** POST /v1/chat/completions and GET /v1/models (OpenAI-compatible). */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiKeyRecord } from "../auth/keys.js";
import { GatewayError, type Trace } from "../gateway.js";
import { estimateCost } from "../observability/pricing.js";
import type { RequestLogEntry } from "../observability/usage-store.js";
import { chatRequestSchema, normalizeRequest, UNSUPPORTED_FIELDS, type Usage } from "../types.js";
import type { AppContext } from "./context.js";
import { bearerToken, sendError } from "./errors.js";

function gatewayHeaders(trace: Trace, requestId: string): Record<string, string> {
  return {
    "x-request-id": requestId,
    "x-gateway-provider": trace.target?.provider ?? "",
    "x-gateway-attempts": String(trace.attempts.filter((a) => !a.skipped).length),
    "x-gateway-fallback": String(trace.fallbackUsed),
  };
}

function usageJson(usage: Usage) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
}

/** Abort upstream work when the client disconnects before the response is complete. */
function clientAbortSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.on("close", () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}

export function registerChatRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** Edge rejection: counted in metrics, not written to the request log. */
  const reject = (
    reply: FastifyReply,
    reason: string,
    ...args: Parameters<typeof sendError> extends [unknown, ...infer R] ? R : never
  ) => {
    ctx.metrics.rejected.inc({ reason });
    return sendError(reply, ...args);
  };
  const authenticate = (request: FastifyRequest, reply: FastifyReply): ApiKeyRecord | null => {
    const key = ctx.keys.verify(bearerToken(request.headers.authorization));
    if (!key) {
      reject(
        reply,
        "auth",
        401,
        "authentication_error",
        "Invalid or missing API key",
        "invalid_api_key",
      );
      return null;
    }
    return key;
  };

  app.get("/v1/models", async (request, reply) => {
    const key = authenticate(request, reply);
    if (!key) return reply;
    const models = ctx.router
      .aliases()
      .filter((m) => !key.allowedModels || key.allowedModels.includes(m));
    return {
      object: "list",
      data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "llm-gateway" })),
    };
  });

  app.post("/v1/chat/completions", async (request, reply) => {
    const started = ctx.now();
    const requestId = String(request.id);
    const key = authenticate(request, reply);
    if (!key) return reply;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const unsupported = UNSUPPORTED_FIELDS.filter(
      (f) => body[f] !== undefined && !(f === "n" && body[f] === 1),
    );
    if (unsupported.length) {
      return reject(
        reply,
        "unsupported_parameter",
        400,
        "invalid_request_error",
        `Unsupported parameter(s): ${unsupported.join(", ")}`,
        "unsupported_parameter",
      );
    }
    const parsed = chatRequestSchema.safeParse(body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
        .join("; ");
      return reject(reply, "validation", 400, "invalid_request_error", detail, "invalid_request");
    }
    const chat = parsed.data;
    const alias = chat.model;
    if (!ctx.router.has(alias)) {
      return reject(
        reply,
        "model_not_found",
        404,
        "invalid_request_error",
        `The model '${alias}' does not exist`,
        "model_not_found",
      );
    }
    if (key.allowedModels && !key.allowedModels.includes(alias)) {
      return reject(
        reply,
        "model_not_allowed",
        403,
        "permission_error",
        `This key may not use '${alias}'`,
        "model_not_allowed",
      );
    }
    if (key.rpm) {
      const decision = ctx.rateLimiter.take(key.id, key.rpm);
      if (!decision.allowed) {
        return reject(
          reply,
          "rate_limit",
          429,
          "rate_limit_error",
          "Rate limit exceeded for this API key",
          "rate_limit_exceeded",
          {
            "retry-after": String(Math.ceil(decision.retryAfterMs / 1000)),
          },
        );
      }
    }
    if (
      key.monthlyBudgetUsd !== null &&
      ctx.usage.monthToDateSpend(key.id) >= key.monthlyBudgetUsd
    ) {
      return reject(
        reply,
        "budget",
        402,
        "budget_exceeded",
        "Monthly budget for this API key is exhausted",
        "budget_exceeded",
      );
    }

    const req = normalizeRequest(chat);
    const signal = clientAbortSignal(reply);
    const log = (
      entry: Partial<RequestLogEntry> & Pick<RequestLogEntry, "status" | "httpStatus">,
      trace?: Trace,
    ) => {
      const full: RequestLogEntry = {
        id: requestId,
        ts: started,
        keyId: key.id,
        alias,
        provider: trace?.target?.provider ?? null,
        model: entry.model ?? trace?.target?.model ?? null,
        errorCode: null,
        attempts: trace ? trace.attempts.filter((a) => !a.skipped).length : 0,
        fallback: trace?.fallbackUsed ?? false,
        stream: Boolean(chat.stream),
        inputTokens: null,
        outputTokens: null,
        estimated: false,
        costUsd: null,
        latencyMs: ctx.now() - started,
        ttftMs: null,
        ...entry,
      };
      ctx.usage.record(full);
      const provider = full.provider ?? "none";
      ctx.metrics.requests.inc({ model: alias, provider, status: full.status });
      ctx.metrics.latency.observe(
        { model: alias, stream: String(full.stream) },
        full.latencyMs / 1000,
      );
      if (full.inputTokens)
        ctx.metrics.tokens.inc({ model: alias, direction: "input" }, full.inputTokens);
      if (full.outputTokens)
        ctx.metrics.tokens.inc({ model: alias, direction: "output" }, full.outputTokens);
      if (full.costUsd) ctx.metrics.cost.inc({ model: alias }, full.costUsd);
      if (full.fallback) ctx.metrics.fallbacks.inc({ model: alias });
      if (full.ttftMs !== null) ctx.metrics.ttft.observe({ model: alias }, full.ttftMs / 1000);
    };
    const failed = (err: unknown) => {
      const ge = err instanceof GatewayError ? err : null;
      const status = ge?.status ?? 500;
      log(
        { status: "error", httpStatus: status, errorCode: ge?.code ?? "server_error" },
        ge?.trace,
      );
      request.log.warn(
        { alias, status, code: ge?.code, attempts: ge?.trace.attempts },
        "chat completion failed",
      );
      if (status === 499) return reply;
      const type =
        status === 429
          ? "rate_limit_error"
          : status === 404
            ? "invalid_request_error"
            : status < 500
              ? "invalid_request_error"
              : "upstream_error";
      return sendError(
        reply,
        status,
        type,
        ge?.message ?? "Internal error",
        ge?.code ?? "server_error",
        {
          "x-request-id": requestId,
        },
      );
    };

    if (!chat.stream) {
      try {
        const { result, trace } = await ctx.gateway.complete(alias, req, signal);
        const costUsd = estimateCost(result.model, result.usage, ctx.config.pricing);
        log(
          {
            status: "ok",
            httpStatus: 200,
            model: result.model,
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            estimated: Boolean(result.usage.estimated),
            costUsd,
          },
          trace,
        );
        reply.headers({
          ...gatewayHeaders(trace, requestId),
          "x-gateway-cost-usd": costUsd === null ? "unknown" : costUsd.toFixed(8),
        });
        return {
          id: `chatcmpl-${requestId}`,
          object: "chat.completion",
          created: Math.floor(started / 1000),
          model: result.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: result.text },
              finish_reason: result.finishReason,
            },
          ],
          usage: usageJson(result.usage),
        };
      } catch (err) {
        return failed(err);
      }
    }

    let handle: Awaited<ReturnType<typeof ctx.gateway.stream>>;
    try {
      handle = await ctx.gateway.stream(alias, req, signal);
    } catch (err) {
      return failed(err);
    }
    // Headers are sent only after the first upstream event, so fallbacks stay invisible to clients.
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...gatewayHeaders(handle.trace, requestId),
    });
    const id = `chatcmpl-${requestId}`;
    const created = Math.floor(started / 1000);
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    let served = handle.trace.target?.model ?? alias;
    let ttftMs: number | null = null;
    try {
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model: served,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      });
      for await (const event of handle.events) {
        if (event.type === "delta") {
          if (ttftMs === null) ttftMs = ctx.now() - started;
          send({
            id,
            object: "chat.completion.chunk",
            created,
            model: served,
            choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }],
          });
        } else {
          served = event.model;
          send({
            id,
            object: "chat.completion.chunk",
            created,
            model: served,
            choices: [{ index: 0, delta: {}, finish_reason: event.finishReason }],
          });
          if (chat.stream_options?.include_usage) {
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model: served,
              choices: [],
              usage: usageJson(event.usage),
            });
          }
          const costUsd = estimateCost(event.model, event.usage, ctx.config.pricing);
          log(
            {
              status: "ok",
              httpStatus: 200,
              model: event.model,
              inputTokens: event.usage.inputTokens,
              outputTokens: event.usage.outputTokens,
              estimated: Boolean(event.usage.estimated),
              costUsd,
              ttftMs,
            },
            handle.trace,
          );
        }
      }
      res.write("data: [DONE]\n\n");
    } catch (err) {
      // After the first byte a fallback is impossible: report the error in-band and close.
      send({
        error: {
          message: err instanceof Error ? err.message : "stream failed",
          type: "upstream_error",
          code: "stream_interrupted",
        },
      });
      log(
        { status: "error", httpStatus: 502, errorCode: "stream_interrupted", ttftMs },
        handle.trace,
      );
    } finally {
      res.end();
    }
    return reply;
  });
}
