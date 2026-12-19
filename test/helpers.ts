import { setTimeout as sleep } from "node:timers/promises";
import { buildApp } from "../src/app.js";
import { type GatewayConfig, parseConfig } from "../src/config.js";
import { type CallOptions, type Provider, ProviderError } from "../src/providers/base.js";
import type { CompletionResult, NormalizedRequest, StreamEvent } from "../src/types.js";

export interface Step {
  error?: ProviderError;
  text?: string;
  delayMs?: number;
  failMidStream?: boolean;
}

/** Scripted provider: each call consumes the next step (the last step repeats). */
export class FakeProvider implements Provider {
  readonly type = "mock" as const;
  calls = 0;
  lastRequest: NormalizedRequest | undefined;

  constructor(
    readonly name: string,
    private readonly steps: Step[] = [{}],
  ) {}

  private next(): Step {
    const step = this.steps[Math.min(this.calls, this.steps.length - 1)] ?? {};
    this.calls += 1;
    return step;
  }

  async complete(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): Promise<CompletionResult> {
    this.lastRequest = req;
    const step = this.next();
    if (step.delayMs) await sleep(step.delayMs, undefined, { signal: opts.signal });
    if (step.error) throw step.error;
    return {
      text: step.text ?? `ok from ${this.name}`,
      finishReason: "stop",
      usage: { inputTokens: 1000, outputTokens: 500 },
      model,
    };
  }

  async *stream(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): AsyncIterable<StreamEvent> {
    this.lastRequest = req;
    const step = this.next();
    if (step.delayMs) await sleep(step.delayMs, undefined, { signal: opts.signal });
    if (step.error) throw step.error;
    yield { type: "delta", text: "Hel" };
    if (step.failMidStream) throw new ProviderError("upstream dropped", "server", 500);
    yield { type: "delta", text: "lo" };
    yield { type: "done", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 2 }, model };
  }
}

export const err = {
  rateLimit: (retryAfterMs?: number) =>
    new ProviderError("HTTP 429", "rate_limit", 429, retryAfterMs),
  server: () => new ProviderError("HTTP 500", "server", 500),
  badRequest: () => new ProviderError("HTTP 400", "bad_request", 400),
  auth: () => new ProviderError("HTTP 401", "auth", 401),
};

export function testConfig(overrides: Partial<Record<string, unknown>> = {}): GatewayConfig {
  return parseConfig({
    providers: {
      primary: { type: "mock" },
      backup: { type: "mock" },
    },
    models: {
      smart: {
        strategy: "fallback",
        targets: [
          { provider: "primary", model: "large-1" },
          { provider: "backup", model: "large-2" },
        ],
      },
      solo: { targets: [{ provider: "primary", model: "large-1" }] },
    },
    pricing: {
      "large-1": { inputPerMTok: 4, outputPerMTok: 20 },
      "large-2": { inputPerMTok: 2, outputPerMTok: 10 },
    },
    retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    timeouts: { requestMs: 200 },
    circuitBreaker: { failureThreshold: 3, cooldownMs: 1000 },
    ...overrides,
  });
}

export const ADMIN_TOKEN = "test-admin-token-0123456789";

export async function testApp(providers: Record<string, Provider>, config = testConfig()) {
  const map = new Map(Object.entries(providers));
  const built = await buildApp({
    config,
    providers: map,
    adminToken: ADMIN_TOKEN,
    sleep: async () => undefined,
    defaultMetrics: false,
  });
  const { secret } = built.ctx.keys.create({ name: "test" });
  return { ...built, apiKey: secret };
}

export const chat = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  messages: [{ role: "user", content: "Hello" }],
  ...extra,
});
