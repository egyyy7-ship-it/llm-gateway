/**
 * The request engine: per-target timeouts, retries with backoff, circuit breaking and fallback
 * across targets. Every attempt is recorded so callers can log and expose what happened.
 */
import { setTimeout as delay } from "node:timers/promises";
import { type Provider, ProviderError } from "./providers/base.js";
import { CircuitBreaker } from "./routing/circuit-breaker.js";
import { backoffDelay, type RetryPolicy } from "./routing/retry.js";
import type { Router, Target } from "./routing/router.js";
import type { CompletionResult, NormalizedRequest, StreamEvent } from "./types.js";

export interface Attempt {
  provider: string;
  model: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
  errorKind?: string;
  skipped?: "circuit_open";
}

export interface Trace {
  attempts: Attempt[];
  /** Target that produced the response (undefined when every target failed). */
  target?: Target;
  fallbackUsed: boolean;
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly trace: Trace,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

export interface GatewayHooks {
  onAttempt?: (attempt: Attempt) => void;
}

export interface GatewayOptions {
  router: Router;
  providers: Map<string, Provider>;
  retry: RetryPolicy;
  timeoutMs: number;
  breaker: { failureThreshold: number; cooldownMs: number };
  hooks?: GatewayHooks;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface StreamHandle {
  trace: Trace;
  events: AsyncIterable<StreamEvent>;
}

export class Gateway {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: GatewayOptions) {
    this.sleep = options.sleep ?? ((ms) => delay(ms).then(() => undefined));
    this.now = options.now ?? Date.now;
    for (const name of options.providers.keys()) {
      this.breakers.set(name, new CircuitBreaker({ ...options.breaker, now: this.now }));
    }
  }

  breakerStates(): Record<string, ReturnType<CircuitBreaker["snapshot"]>> {
    return Object.fromEntries([...this.breakers].map(([name, b]) => [name, b.snapshot()]));
  }

  async complete(
    alias: string,
    req: NormalizedRequest,
    signal?: AbortSignal,
  ): Promise<{ result: CompletionResult; trace: Trace }> {
    let result: CompletionResult | undefined;
    const trace = await this.run(alias, signal, async (provider, target, attemptSignal) => {
      result = await provider.complete(target.model, req, { signal: attemptSignal });
    });
    if (!result) throw new GatewayError("no result", 500, "server_error", trace);
    return { result, trace };
  }

  /**
   * Streaming with fallback: a target counts as successful once its first event arrives. Until then
   * failures are retried / fall back like non-streaming calls; after it, errors reach the client.
   */
  async stream(alias: string, req: NormalizedRequest, signal?: AbortSignal): Promise<StreamHandle> {
    let iterator: AsyncIterator<StreamEvent> | undefined;
    let first: IteratorResult<StreamEvent> | undefined;
    let controller: AbortController | undefined;
    const trace = await this.run(
      alias,
      signal,
      async (provider, target, attemptSignal, attemptController) => {
        const it = provider
          .stream(target.model, req, { signal: attemptSignal })
          [Symbol.asyncIterator]();
        first = await it.next();
        iterator = it;
        controller = attemptController;
      },
      { keepAlive: true },
    );
    const timeoutMs = this.options.timeoutMs;
    async function* events(): AsyncIterable<StreamEvent> {
      if (!iterator || !first || first.done) return;
      yield first.value;
      while (true) {
        // Idle timeout between events: a stalled upstream must not hang the client forever.
        const timer = setTimeout(() => controller?.abort(), timeoutMs);
        try {
          const next = await iterator.next();
          if (next.done) return;
          yield next.value;
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return { trace, events: events() };
  }

  private async run(
    alias: string,
    signal: AbortSignal | undefined,
    call: (
      provider: Provider,
      target: Target,
      signal: AbortSignal,
      controller: AbortController,
    ) => Promise<void>,
    opts: { keepAlive?: boolean } = {},
  ): Promise<Trace> {
    const candidates = this.options.router.resolve(alias);
    const trace: Trace = { attempts: [], fallbackUsed: false };
    if (!candidates) {
      throw new GatewayError(`The model '${alias}' does not exist`, 404, "model_not_found", trace);
    }
    let lastError: ProviderError | undefined;

    for (const [index, target] of candidates.entries()) {
      const provider = this.options.providers.get(target.provider);
      const breaker = this.breakers.get(target.provider);
      if (!provider || !breaker) continue;
      if (!breaker.tryAcquire()) {
        this.record(trace, {
          provider: target.provider,
          model: target.model,
          ok: false,
          latencyMs: 0,
          skipped: "circuit_open",
        });
        continue;
      }
      for (let attempt = 1; attempt <= this.options.retry.maxAttempts; attempt++) {
        if (signal?.aborted)
          throw new GatewayError("client closed request", 499, "client_closed", trace);
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
        const started = this.now();
        try {
          await call(provider, target, controller.signal, controller);
          breaker.onSuccess();
          this.record(trace, {
            provider: target.provider,
            model: target.model,
            ok: true,
            latencyMs: this.now() - started,
          });
          trace.target = target;
          trace.fallbackUsed = index > 0;
          return trace;
        } catch (err) {
          const error = normalize(err, controller.signal);
          lastError = error;
          this.record(trace, {
            provider: target.provider,
            model: target.model,
            ok: false,
            latencyMs: this.now() - started,
            error: error.message,
            errorKind: error.kind,
          });
          if (error.isClientError) {
            breaker.release();
            throw new GatewayError(
              error.message,
              error.status ?? 400,
              "invalid_request_error",
              trace,
            );
          }
          breaker.onFailure();
          controller.abort(); // release the failed attempt's resources
          // Stop retrying this target if the failure tripped its breaker.
          if (
            !error.retryable ||
            attempt === this.options.retry.maxAttempts ||
            breaker.state !== "closed"
          ) {
            break;
          }
          await this.sleep(backoffDelay(attempt, this.options.retry, error.retryAfterMs));
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (!opts.keepAlive && !controller.signal.aborted) controller.abort();
        }
      }
    }
    const status = lastError?.kind === "rate_limit" ? 429 : lastError ? 502 : 503;
    const message = lastError
      ? `All providers failed for '${alias}' (last error: ${lastError.message})`
      : `No provider available for '${alias}' (circuit open)`;
    throw new GatewayError(
      message,
      status,
      lastError ? "upstream_error" : "no_provider_available",
      trace,
    );
  }

  private record(trace: Trace, attempt: Attempt): void {
    trace.attempts.push(attempt);
    this.options.hooks?.onAttempt?.(attempt);
  }
}

function normalize(err: unknown, signal: AbortSignal): ProviderError {
  if (err instanceof ProviderError) return err;
  if (signal.aborted) return new ProviderError("request timed out", "timeout");
  return new ProviderError(err instanceof Error ? err.message : String(err), "unknown");
}
