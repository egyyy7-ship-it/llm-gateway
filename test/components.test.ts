import { describe, expect, it } from "vitest";
import { KeyStore } from "../src/auth/keys.js";
import { RateLimiter } from "../src/auth/rate-limit.js";
import { parseConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { estimateCost } from "../src/observability/pricing.js";
import { percentile, UsageStore } from "../src/observability/usage-store.js";
import { CircuitBreaker } from "../src/routing/circuit-breaker.js";
import { backoffDelay } from "../src/routing/retry.js";
import { Router } from "../src/routing/router.js";
import { normalizeRequest } from "../src/types.js";
import { testConfig } from "./helpers.js";

describe("config", () => {
  it("applies nested defaults", () => {
    const cfg = parseConfig({
      providers: { a: { type: "mock" } },
      models: { m: { targets: [{ provider: "a", model: "x" }] } },
    });
    expect(cfg.retry).toEqual({ maxAttempts: 2, baseDelayMs: 200, maxDelayMs: 4000 });
    expect(cfg.circuitBreaker.failureThreshold).toBe(5);
    expect(cfg.defaults.maxTokens).toBe(16_000);
    expect(cfg.models.m?.strategy).toBe("fallback");
  });

  it("rejects routes that reference unknown providers", () => {
    expect(() =>
      parseConfig({
        providers: {},
        models: { m: { targets: [{ provider: "nope", model: "x" }] } },
      }),
    ).toThrow(/models\.m\.targets\.0\.provider: unknown provider "nope"/);
  });

  it("parses the shipped example configs", async () => {
    const { loadConfigFile } = await import("../src/config.js");
    expect(Object.keys(loadConfigFile("config/gateway.demo.json").models)).toContain("smart");
    expect(loadConfigFile("config/gateway.example.json").providers.anthropic?.type).toBe(
      "anthropic",
    );
  });
});

describe("normalizeRequest", () => {
  it("merges system/developer prompts and consecutive turns", () => {
    const req = normalizeRequest({
      model: "m",
      messages: [
        { role: "system", content: "A" },
        { role: "developer", content: [{ type: "text", text: "B" }] },
        { role: "user", content: "one" },
        { role: "user", content: "two" },
        { role: "assistant", content: "three" },
      ],
      max_completion_tokens: 50,
      stop: "END",
      reasoning_effort: "high",
    });
    expect(req.system).toBe("A\n\nB");
    expect(req.messages).toEqual([
      { role: "user", content: "one\n\ntwo" },
      { role: "assistant", content: "three" },
    ]);
    expect(req).toMatchObject({ maxTokens: 50, stop: ["END"], reasoningEffort: "high" });
  });
});

describe("retry backoff", () => {
  const policy = { maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 1000 };
  it("uses full jitter under an exponential ceiling", () => {
    expect(backoffDelay(1, policy, undefined, () => 0.999)).toBe(99);
    expect(backoffDelay(3, policy, undefined, () => 0.999)).toBe(399);
    expect(backoffDelay(10, policy, undefined, () => 0.999)).toBe(999);
    expect(backoffDelay(3, policy, undefined, () => 0)).toBe(0);
  });
  it("honours Retry-After, capped", () => {
    expect(backoffDelay(1, policy, 250)).toBe(250);
    expect(backoffDelay(1, policy, 60_000)).toBe(1000);
  });
});

describe("circuit breaker", () => {
  it("opens after N failures, half-opens after cooldown, closes on probe success", () => {
    let now = 0;
    const b = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: () => now });
    b.onFailure();
    expect(b.state).toBe("closed");
    b.onFailure();
    expect(b.state).toBe("open");
    expect(b.tryAcquire()).toBe(false);
    now = 100;
    expect(b.state).toBe("half_open");
    expect(b.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(false); // single probe
    b.onSuccess();
    expect(b.state).toBe("closed");
  });

  it("re-opens when the half-open probe fails", () => {
    let now = 0;
    const b = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 50, now: () => now });
    b.onFailure();
    now = 60;
    expect(b.tryAcquire()).toBe(true);
    b.onFailure();
    expect(b.state).toBe("open");
  });
});

describe("router", () => {
  const routes = testConfig({
    providers: { a: { type: "mock" }, b: { type: "mock" }, c: { type: "mock" } },
    models: {
      chain: {
        targets: [
          { provider: "a", model: "1" },
          { provider: "b", model: "2" },
        ],
      },
      split: {
        strategy: "weighted",
        targets: [
          { provider: "a", model: "1", weight: 3 },
          { provider: "b", model: "2", weight: 1 },
          { provider: "c", model: "3", weight: 2 },
        ],
      },
    },
    pricing: {},
  }).models;

  it("keeps configured order for fallback routes", () => {
    expect(new Router(routes).resolve("chain")?.map((t) => t.provider)).toEqual(["a", "b"]);
    expect(new Router(routes).resolve("missing")).toBeUndefined();
  });

  it("draws the first weighted target proportionally and keeps the rest as fallbacks", () => {
    expect(new Router(routes, () => 0.1).resolve("split")?.map((t) => t.provider)).toEqual([
      "a",
      "c",
      "b",
    ]);
    expect(new Router(routes, () => 0.55).resolve("split")?.map((t) => t.provider)).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(new Router(routes, () => 0.9).resolve("split")?.map((t) => t.provider)).toEqual([
      "c",
      "a",
      "b",
    ]);
    let i = 0;
    const seq = Array.from({ length: 600 }, (_, k) => (k + 0.5) / 600);
    const router = new Router(routes, () => seq[i++ % seq.length] ?? 0);
    const firsts = Array.from({ length: 600 }, () => router.resolve("split")?.[0]?.provider);
    expect(firsts.filter((p) => p === "a")).toHaveLength(300);
    expect(firsts.filter((p) => p === "c")).toHaveLength(200);
  });
});

describe("rate limiter", () => {
  it("allows a burst up to the limit, then refills over time", () => {
    let now = 0;
    const rl = new RateLimiter(() => now);
    for (let i = 0; i < 3; i++) expect(rl.take("k", 3).allowed).toBe(true);
    const denied = rl.take("k", 3);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(20_000);
    now = 20_000;
    expect(rl.take("k", 3).allowed).toBe(true);
    expect(rl.take("other", 3).allowed).toBe(true);
  });
});

describe("keys, usage and pricing", () => {
  it("stores only a hash and verifies/revokes keys", () => {
    const db = openDatabase(":memory:");
    const keys = new KeyStore(db);
    const { record, secret } = keys.create({ name: "ci", allowedModels: ["smart"], rpm: 60 });
    expect(secret).toMatch(/^gwk_[A-Za-z0-9_-]{43}$/);
    const raw = db.prepare("SELECT * FROM api_keys").get() as Record<string, unknown>;
    expect(Object.values(raw)).not.toContain(secret);
    expect(keys.verify(secret)?.id).toBe(record.id);
    expect(keys.verify("gwk_wrong")).toBeNull();
    expect(keys.verify(undefined)).toBeNull();
    expect(keys.revoke(record.id)).toBe(true);
    expect(keys.verify(secret)).toBeNull();
    expect(keys.revoke(record.id)).toBe(false);
  });

  it("estimates cost from per-million-token prices", () => {
    const prices = { m: { inputPerMTok: 4, outputPerMTok: 20 } };
    expect(estimateCost("m", { inputTokens: 1000, outputTokens: 500 }, prices)).toBeCloseTo(
      0.014,
      10,
    );
    expect(estimateCost("unknown", { inputTokens: 1, outputTokens: 1 }, prices)).toBeNull();
  });

  it("aggregates percentiles, errors, retries and month-to-date spend", () => {
    const now = Date.UTC(2026, 11, 19, 12);
    const store = new UsageStore(openDatabase(":memory:"), () => now);
    const base = {
      keyId: "k1",
      provider: "p",
      model: "m",
      httpStatus: 200,
      errorCode: null,
      fallback: false,
      stream: false,
      inputTokens: 10,
      outputTokens: 5,
      estimated: false,
      ttftMs: null,
    } as const;
    [100, 200, 300, 400, 1000].forEach((latencyMs, i) => {
      store.record({
        ...base,
        ts: now - 1000 * i,
        alias: "smart",
        status: "ok",
        attempts: 1,
        costUsd: 0.01,
        latencyMs,
      });
    });
    store.record({
      ...base,
      ts: now,
      alias: "smart",
      status: "error",
      httpStatus: 502,
      attempts: 3,
      costUsd: null,
      latencyMs: 50,
      fallback: true,
    });
    store.record({
      ...base,
      ts: Date.UTC(2026, 10, 30),
      alias: "smart",
      status: "ok",
      attempts: 1,
      costUsd: 5,
      latencyMs: 1,
    });

    const stats = store.stats(60 * 60_000);
    expect(stats.totals.requests).toBe(6);
    expect(stats.totals.errors).toBe(1);
    expect(stats.totals.retries).toBe(2);
    expect(stats.totals.fallbacks).toBe(1);
    expect(stats.totals.p95LatencyMs).toBe(1000);
    expect(stats.byModel[0]).toMatchObject({ name: "smart", requests: 6 });
    expect(stats.timeseries).toHaveLength(30);
    expect(store.monthToDateSpend("k1")).toBeCloseTo(0.05); // November entry excluded
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(store.recent(2)).toHaveLength(2);
    expect(store.recent(10, { status: "error" })).toHaveLength(1);
  });
});
