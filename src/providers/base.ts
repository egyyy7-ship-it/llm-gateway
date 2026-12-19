import type { CompletionResult, NormalizedRequest, StreamEvent } from "../types.js";

export interface CallOptions {
  signal: AbortSignal;
}

export interface Provider {
  /** Instance name from the configuration (e.g. "anthropic", "ollama-local"). */
  readonly name: string;
  readonly type: "anthropic" | "openai" | "mock";
  complete(model: string, req: NormalizedRequest, opts: CallOptions): Promise<CompletionResult>;
  stream(model: string, req: NormalizedRequest, opts: CallOptions): AsyncIterable<StreamEvent>;
}

export type ErrorKind =
  | "rate_limit"
  | "timeout"
  | "overloaded"
  | "server"
  | "network"
  | "auth"
  | "bad_request"
  | "not_found"
  | "unknown";

const RETRYABLE: ReadonlySet<ErrorKind> = new Set([
  "rate_limit",
  "timeout",
  "overloaded",
  "server",
  "network",
]);

/** Provider failure normalised across SDKs/HTTP APIs, with retry semantics attached. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: ErrorKind,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }

  /** Transient errors are retried and may fall back to another target. */
  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }

  /** Errors caused by the request itself: retrying or falling back would fail the same way. */
  get isClientError(): boolean {
    return this.kind === "bad_request";
  }
}

export function kindFromStatus(status: number): ErrorKind {
  if (status === 429) return "rate_limit";
  if (status === 408) return "timeout";
  if (status === 529 || status === 503) return "overloaded";
  if (status >= 500) return "server";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status >= 400) return "bad_request";
  return "unknown";
}

export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
