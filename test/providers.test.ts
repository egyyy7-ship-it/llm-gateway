import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import {
  type AnthropicLike,
  AnthropicProvider,
  FALLBACK_BETA,
  mapStopReason,
  toProviderError,
} from "../src/providers/anthropic.js";
import { kindFromStatus, ProviderError, parseRetryAfter } from "../src/providers/base.js";
import { MockProvider, mulberry32 } from "../src/providers/mock.js";
import { type FetchLike, OpenAIProvider, sseData } from "../src/providers/openai.js";
import type { NormalizedRequest, StreamEvent } from "../src/types.js";

const REQ: NormalizedRequest = {
  system: "Be brief.",
  messages: [{ role: "user", content: "Hi" }],
  temperature: 0.2,
  topP: 0.9,
  stop: ["END"],
  reasoningEffort: "high",
};
const signal = new AbortController().signal;

async function collect(it: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

function fakeAnthropic(result: unknown) {
  const calls: { endpoint: string; params: Record<string, unknown> }[] = [];
  const make = (endpoint: string) => ({
    create: async (params: never) => {
      calls.push({ endpoint, params: params as Record<string, unknown> });
      if (result instanceof Error) throw result;
      return result;
    },
  });
  const client = {
    messages: make("messages"),
    beta: { messages: make("beta.messages") },
  } as AnthropicLike;
  return { client, calls };
}

describe("AnthropicProvider", () => {
  it("translates the request and drops sampling parameters", async () => {
    const { client, calls } = fakeAnthropic({
      content: [
        { type: "thinking", thinking: "" },
        { type: "text", text: "Hello!" },
      ],
      stop_reason: "end_turn",
      model: "claude-opus-5-5",
      usage: { input_tokens: 12, output_tokens: 3 },
    });
    const provider = new AnthropicProvider("anthropic", {
      client,
      refusalFallback: true,
      defaultMaxTokens: 16000,
    });
    const result = await provider.complete("claude-opus-5-5", REQ, { signal });

    const { endpoint, params } = calls[0] ?? { endpoint: "", params: {} };
    expect(endpoint).toBe("beta.messages");
    expect(params).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      system: "Be brief.",
      stop_sequences: ["END"],
      output_config: { effort: "high" },
      betas: [FALLBACK_BETA],
      fallbacks: "default",
    });
    expect(params).not.toHaveProperty("temperature");
    expect(params).not.toHaveProperty("top_p");
    expect(result).toEqual({
      text: "Hello!",
      finishReason: "stop",
      usage: { inputTokens: 12, outputTokens: 3 },
      model: "claude-opus-5-5",
    });
  });

  it("uses the plain endpoint when refusal fallback is disabled", async () => {
    const { client, calls } = fakeAnthropic({
      content: [],
      stop_reason: "refusal",
      model: "m",
      usage: { input_tokens: 1, output_tokens: 0 },
    });
    const provider = new AnthropicProvider("a", {
      client,
      refusalFallback: false,
      defaultMaxTokens: 10,
    });
    const result = await provider.complete(
      "m",
      { messages: [{ role: "user", content: "x" }] },
      { signal },
    );
    expect(calls[0]?.endpoint).toBe("messages");
    expect(calls[0]?.params).not.toHaveProperty("betas");
    expect(result.finishReason).toBe("content_filter");
  });

  it("translates raw stream events into deltas and usage", async () => {
    async function* events() {
      yield {
        type: "message_start",
        message: { model: "claude-opus-5-5", usage: { input_tokens: 9 } },
      };
      yield { type: "content_block_start", index: 0 };
      yield { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "..." } };
      yield { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } };
      yield { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } };
      yield {
        type: "message_delta",
        delta: { stop_reason: "max_tokens" },
        usage: { output_tokens: 2 },
      };
      yield { type: "message_stop" };
    }
    const { client, calls } = fakeAnthropic(events());
    const provider = new AnthropicProvider("a", {
      client,
      refusalFallback: true,
      defaultMaxTokens: 10,
    });
    const out = await collect(provider.stream("claude-opus-5-5", REQ, { signal }));
    expect(calls[0]?.params.stream).toBe(true);
    expect(out).toEqual([
      { type: "delta", text: "Hel" },
      { type: "delta", text: "lo" },
      {
        type: "done",
        finishReason: "length",
        usage: { inputTokens: 9, outputTokens: 2 },
        model: "claude-opus-5-5",
      },
    ]);
  });

  it("maps SDK errors to retry-aware provider errors", () => {
    const headers = new Headers({ "retry-after": "3" });
    const rate = toProviderError(
      new Anthropic.RateLimitError(429, undefined, "slow down", headers),
    );
    expect(rate).toMatchObject({
      kind: "rate_limit",
      status: 429,
      retryAfterMs: 3000,
      retryable: true,
    });
    expect(
      toProviderError(new Anthropic.APIError(529, undefined, "overloaded", new Headers())).kind,
    ).toBe("overloaded");
    expect(
      toProviderError(new Anthropic.BadRequestError(400, undefined, "bad", new Headers()))
        .isClientError,
    ).toBe(true);
    expect(toProviderError(new Anthropic.APIConnectionTimeoutError()).kind).toBe("timeout");
    expect(toProviderError(new Anthropic.APIConnectionError({ message: "reset" })).kind).toBe(
      "network",
    );
    expect(mapStopReason("tool_use")).toBe("tool_calls");
  });
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("OpenAIProvider", () => {
  it("sends an OpenAI-compatible body and parses the response", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetch: FetchLike = async (url, init) => {
      seen = { url, init };
      return jsonResponse({
        model: "llama3.2",
        choices: [{ message: { content: "Hi there" }, finish_reason: "length" }],
        usage: { prompt_tokens: 20, completion_tokens: 4 },
      });
    };
    const provider = new OpenAIProvider("ollama", {
      baseUrl: "http://localhost:11434/v1/",
      apiKey: "k",
      fetch,
    });
    const result = await provider.complete("llama3.2", REQ, { signal });
    expect(seen?.url).toBe("http://localhost:11434/v1/chat/completions");
    const headers = seen?.init.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe("Bearer k");
    const body = JSON.parse(String(seen?.init.body));
    expect(body.messages[0]).toEqual({ role: "system", content: "Be brief." });
    expect(body).toMatchObject({ temperature: 0.2, top_p: 0.9, stop: ["END"] });
    expect(result).toEqual({
      text: "Hi there",
      finishReason: "length",
      usage: { inputTokens: 20, outputTokens: 4 },
      model: "llama3.2",
    });
  });

  it("streams SSE chunks and reads the usage chunk", async () => {
    const sse = [
      'data: {"model":"m","choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\r\n\r\n',
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const part of sse) c.enqueue(new TextEncoder().encode(part));
        c.close();
      },
    });
    const provider = new OpenAIProvider("o", {
      baseUrl: "http://x",
      fetch: async () => new Response(body),
    });
    const out = await collect(provider.stream("m", REQ, { signal }));
    expect(out).toEqual([
      { type: "delta", text: "Hel" },
      { type: "delta", text: "lo" },
      {
        type: "done",
        finishReason: "stop",
        usage: { inputTokens: 5, outputTokens: 2 },
        model: "m",
      },
    ]);
  });

  it("estimates usage when the server reports none, and maps HTTP errors", async () => {
    const ok = new OpenAIProvider("o", {
      baseUrl: "http://x",
      fetch: async () => jsonResponse({ choices: [{ message: { content: "abcdefgh" } }] }),
    });
    const result = await ok.complete("m", REQ, { signal });
    expect(result.usage).toMatchObject({ outputTokens: 2, estimated: true });

    const limited = new OpenAIProvider("o", {
      baseUrl: "http://x",
      fetch: async () => jsonResponse({}, 429, { "retry-after": "2" }),
    });
    await expect(limited.complete("m", REQ, { signal })).rejects.toMatchObject({
      kind: "rate_limit",
      retryAfterMs: 2000,
    });
    const down = new OpenAIProvider("o", {
      baseUrl: "http://x",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(down.complete("m", REQ, { signal })).rejects.toMatchObject({ kind: "network" });
  });

  it("parses SSE data lines split across chunks", async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('data: {"a"'));
        c.enqueue(enc.encode(":1}\n\n: comment\ndata: [DONE]"));
        c.close();
      },
    });
    const out: string[] = [];
    for await (const d of sseData(body)) out.push(d);
    expect(out).toEqual(['{"a":1}', "[DONE]"]);
  });
});

describe("MockProvider and helpers", () => {
  it("is deterministic with a seed and can inject failures", async () => {
    expect(mulberry32(1)()).toBe(mulberry32(1)());
    const flaky = new MockProvider("m", { latencyMs: [0, 0], failureRate: 1, seed: 3 });
    await expect(flaky.complete("x", REQ, { signal })).rejects.toBeInstanceOf(ProviderError);
    const ok = new MockProvider("m", { latencyMs: [0, 0], failureRate: 0, seed: 3 });
    const events = await collect(ok.stream("sim", REQ, { signal }));
    expect(events.at(-1)).toMatchObject({ type: "done", model: "sim" });
    expect(events.filter((e) => e.type === "delta").length).toBeGreaterThan(5);
  });

  it("classifies statuses and parses Retry-After", () => {
    expect(kindFromStatus(429)).toBe("rate_limit");
    expect(kindFromStatus(503)).toBe("overloaded");
    expect(kindFromStatus(502)).toBe("server");
    expect(kindFromStatus(403)).toBe("auth");
    expect(kindFromStatus(422)).toBe("bad_request");
    expect(parseRetryAfter("1.5")).toBe(1500);
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:28:10 GMT", Date.UTC(2026, 9, 21, 7, 28, 0))).toBe(
      10_000,
    );
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
