/**
 * Claude via the official Anthropic TypeScript SDK.
 *
 * Translation notes (OpenAI format -> Messages API):
 * - system/developer messages -> `system`; `stop` -> `stop_sequences`
 * - `reasoning_effort` -> `output_config.effort`
 * - `temperature` / `top_p` are dropped: current Messages API versions reject sampling parameters.
 * - The SDK's own retries are disabled (`maxRetries: 0`): the gateway retries, so every attempt is
 *   visible to the circuit breaker, metrics and request log.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { CompletionResult, FinishReason, NormalizedRequest, StreamEvent } from "../types.js";
import {
  type CallOptions,
  kindFromStatus,
  type Provider,
  ProviderError,
  parseRetryAfter,
} from "./base.js";

export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicProviderOptions {
  apiKey?: string;
  baseURL?: string;
  refusalFallback: boolean;
  defaultMaxTokens: number;
  /** Injected in tests. */
  client?: AnthropicLike;
}

/** The subset of the SDK client the provider uses (lets tests pass a fake). */
export interface AnthropicLike {
  messages: { create: (params: never, options?: { signal?: AbortSignal }) => Promise<unknown> };
  beta: {
    messages: { create: (params: never, options?: { signal?: AbortSignal }) => Promise<unknown> };
  };
}

interface TextBlockLike {
  type: string;
  text?: string;
}

interface MessageLike {
  content: TextBlockLike[];
  stop_reason: string | null;
  model: string;
  usage: { input_tokens: number; output_tokens: number };
}

type RawEvent =
  | { type: "message_start"; message: { model: string; usage: { input_tokens: number } } }
  | { type: "content_block_delta"; delta: { type: string; text?: string } }
  | {
      type: "message_delta";
      delta: { stop_reason: string | null };
      usage: { output_tokens: number };
    }
  | { type: string };

export function mapStopReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return "stop";
  }
}

export function toProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.APIUserAbortError) {
    return new ProviderError("request aborted (timeout)", "timeout");
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new ProviderError("connection timed out", "timeout");
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError(`connection error: ${err.message}`, "network");
  }
  if (err instanceof Anthropic.APIError && typeof err.status === "number") {
    const retryAfter = parseRetryAfter(err.headers?.get?.("retry-after"));
    return new ProviderError(
      `anthropic HTTP ${err.status}`,
      kindFromStatus(err.status),
      err.status,
      retryAfter,
    );
  }
  return new ProviderError(err instanceof Error ? err.message : String(err), "unknown");
}

export class AnthropicProvider implements Provider {
  readonly type = "anthropic" as const;
  private readonly client: AnthropicLike;

  constructor(
    readonly name: string,
    private readonly options: AnthropicProviderOptions,
  ) {
    this.client =
      options.client ??
      (new Anthropic({
        apiKey: options.apiKey,
        baseURL: options.baseURL,
        maxRetries: 0,
      }) as unknown as AnthropicLike);
  }

  buildParams(model: string, req: NormalizedRequest, stream: boolean): Record<string, unknown> {
    const params: Record<string, unknown> = {
      model,
      max_tokens: req.maxTokens ?? this.options.defaultMaxTokens,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
    };
    if (req.system) params.system = req.system;
    if (req.stop?.length) params.stop_sequences = req.stop;
    if (req.reasoningEffort) params.output_config = { effort: req.reasoningEffort };
    if (this.options.refusalFallback) {
      params.betas = [FALLBACK_BETA];
      params.fallbacks = "default";
    }
    if (stream) params.stream = true;
    return params;
  }

  private api() {
    return this.options.refusalFallback ? this.client.beta.messages : this.client.messages;
  }

  async complete(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): Promise<CompletionResult> {
    let message: MessageLike;
    try {
      message = (await this.api().create(this.buildParams(model, req, false) as never, {
        signal: opts.signal,
      })) as MessageLike;
    } catch (err) {
      throw toProviderError(err);
    }
    const text = message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    return {
      text,
      finishReason: mapStopReason(message.stop_reason),
      usage: { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens },
      model: message.model,
    };
  }

  async *stream(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): AsyncIterable<StreamEvent> {
    let events: AsyncIterable<RawEvent>;
    try {
      events = (await this.api().create(this.buildParams(model, req, true) as never, {
        signal: opts.signal,
      })) as AsyncIterable<RawEvent>;
    } catch (err) {
      throw toProviderError(err);
    }
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason: string | null = null;
    let served = model;
    try {
      for await (const event of events) {
        if (event.type === "message_start" && "message" in event) {
          inputTokens = event.message.usage.input_tokens;
          served = event.message.model;
        } else if (event.type === "content_block_delta" && "delta" in event) {
          const delta = event.delta as { type: string; text?: string };
          if (delta.type === "text_delta" && delta.text) yield { type: "delta", text: delta.text };
        } else if (event.type === "message_delta" && "usage" in event) {
          stopReason = (event.delta as { stop_reason: string | null }).stop_reason;
          outputTokens = event.usage.output_tokens;
        }
      }
    } catch (err) {
      throw toProviderError(err);
    }
    yield {
      type: "done",
      finishReason: mapStopReason(stopReason),
      usage: { inputTokens, outputTokens },
      model: served,
    };
  }
}
