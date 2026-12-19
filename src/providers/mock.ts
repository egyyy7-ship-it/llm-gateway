/**
 * Simulated provider for local development, demos and chaos testing: configurable latency and
 * failure rate, deterministic text, realistic token usage, word-by-word streaming.
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
  type CompletionResult,
  estimateTokens,
  type NormalizedRequest,
  type StreamEvent,
} from "../types.js";
import { type CallOptions, type Provider, ProviderError } from "./base.js";

export interface MockProviderOptions {
  latencyMs: [number, number];
  failureRate: number;
  seed?: number;
}

/** Small deterministic PRNG (mulberry32) so seeded demos are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FAILURES: { status: number; kind: "rate_limit" | "server" | "overloaded" }[] = [
  { status: 429, kind: "rate_limit" },
  { status: 500, kind: "server" },
  { status: 529, kind: "overloaded" },
];

export class MockProvider implements Provider {
  readonly type = "mock" as const;
  private readonly random: () => number;

  constructor(
    readonly name: string,
    private readonly options: MockProviderOptions,
  ) {
    this.random = options.seed === undefined ? Math.random : mulberry32(options.seed);
  }

  private reply(model: string, req: NormalizedRequest): string {
    const question = req.messages.at(-1)?.content ?? "";
    const topic = question.replace(/\s+/g, " ").trim().slice(0, 80);
    return (
      `[${model}] Simulated response from provider "${this.name}". ` +
      `The gateway routed your request about "${topic}" here, measured latency and tokens, ` +
      "and recorded the cost estimate."
    );
  }

  private async simulate(signal: AbortSignal): Promise<void> {
    const [min, max] = this.options.latencyMs;
    const delay = min + Math.floor(this.random() * Math.max(0, max - min));
    await sleep(delay, undefined, { signal }).catch(() => {
      throw new ProviderError("request aborted (timeout)", "timeout");
    });
    if (this.random() < this.options.failureRate) {
      const failure = FAILURES[Math.floor(this.random() * FAILURES.length)] ?? FAILURES[0];
      if (failure) {
        throw new ProviderError(
          `${this.name} simulated HTTP ${failure.status}`,
          failure.kind,
          failure.status,
        );
      }
    }
  }

  async complete(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): Promise<CompletionResult> {
    await this.simulate(opts.signal);
    const text = this.reply(model, req);
    return {
      text,
      finishReason: "stop",
      usage: {
        inputTokens: estimateTokens(`${req.system ?? ""}${JSON.stringify(req.messages)}`),
        outputTokens: estimateTokens(text),
      },
      model,
    };
  }

  async *stream(
    model: string,
    req: NormalizedRequest,
    opts: CallOptions,
  ): AsyncIterable<StreamEvent> {
    await this.simulate(opts.signal);
    const text = this.reply(model, req);
    for (const word of text.split(/(?<= )/)) {
      if (opts.signal.aborted) throw new ProviderError("stream aborted (timeout)", "timeout");
      yield { type: "delta", text: word };
      await sleep(4);
    }
    yield {
      type: "done",
      finishReason: "stop",
      usage: {
        inputTokens: estimateTokens(`${req.system ?? ""}${JSON.stringify(req.messages)}`),
        outputTokens: estimateTokens(text),
      },
      model,
    };
  }
}
