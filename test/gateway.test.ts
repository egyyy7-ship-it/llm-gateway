import { describe, expect, it } from "vitest";
import { Gateway, GatewayError } from "../src/gateway.js";
import type { Provider } from "../src/providers/base.js";
import { Router } from "../src/routing/router.js";
import type { NormalizedRequest, StreamEvent } from "../src/types.js";
import { err, FakeProvider, testConfig } from "./helpers.js";

const REQ: NormalizedRequest = { messages: [{ role: "user", content: "hi" }] };

function gateway(providers: Record<string, Provider>, now = () => Date.now()) {
  const config = testConfig();
  const sleeps: number[] = [];
  const gw = new Gateway({
    router: new Router(config.models),
    providers: new Map(Object.entries(providers)),
    retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000 },
    timeoutMs: 100,
    breaker: { failureThreshold: 3, cooldownMs: 1000 },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now,
  });
  return { gw, sleeps };
}

async function drain(events: AsyncIterable<StreamEvent>): Promise<string> {
  let text = "";
  for await (const e of events) if (e.type === "delta") text += e.text;
  return text;
}

describe("Gateway", () => {
  it("retries a transient failure on the same target, honouring Retry-After", async () => {
    const primary = new FakeProvider("primary", [{ error: err.rateLimit(300) }, {}]);
    const { gw, sleeps } = gateway({ primary, backup: new FakeProvider("backup") });
    const { result, trace } = await gw.complete("smart", REQ);
    expect(result.text).toBe("ok from primary");
    expect(trace.attempts.map((a) => a.ok)).toEqual([false, true]);
    expect(trace.fallbackUsed).toBe(false);
    expect(sleeps).toEqual([300]);
  });

  it("falls back to the next target when retries are exhausted", async () => {
    const primary = new FakeProvider("primary", [{ error: err.server() }]);
    const backup = new FakeProvider("backup");
    const { gw } = gateway({ primary, backup });
    const { result, trace } = await gw.complete("smart", REQ);
    expect(result.text).toBe("ok from backup");
    expect(primary.calls).toBe(2);
    expect(trace.fallbackUsed).toBe(true);
    expect(trace.target).toMatchObject({ provider: "backup", model: "large-2" });
  });

  it("does not retry or fall back on client errors", async () => {
    const primary = new FakeProvider("primary", [{ error: err.badRequest() }]);
    const backup = new FakeProvider("backup");
    const { gw } = gateway({ primary, backup });
    await expect(gw.complete("smart", REQ)).rejects.toMatchObject({
      status: 400,
      code: "invalid_request_error",
    });
    expect(primary.calls).toBe(1);
    expect(backup.calls).toBe(0);
  });

  it("skips non-retryable provider errors (auth) straight to the fallback", async () => {
    const primary = new FakeProvider("primary", [{ error: err.auth() }]);
    const { gw } = gateway({ primary, backup: new FakeProvider("backup") });
    const { trace } = await gw.complete("smart", REQ);
    expect(primary.calls).toBe(1);
    expect(trace.target?.provider).toBe("backup");
  });

  it("times out slow targets and moves on", async () => {
    const primary = new FakeProvider("primary", [{ delayMs: 1000 }]);
    const { gw } = gateway({ primary, backup: new FakeProvider("backup") });
    const { trace } = await gw.complete("smart", REQ);
    expect(trace.attempts[0]).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(trace.target?.provider).toBe("backup");
  });

  it("opens the circuit after repeated failures and skips the provider until cooldown", async () => {
    let now = 0;
    const primary = new FakeProvider("primary", [{ error: err.server() }]);
    const backup = new FakeProvider("backup");
    const { gw } = gateway({ primary, backup }, () => now);
    await gw.complete("smart", REQ); // 2 failures
    await gw.complete("smart", REQ); // 3rd failure opens the breaker
    expect(gw.breakerStates().primary?.state).toBe("open");
    const callsBefore = primary.calls;
    const { trace } = await gw.complete("smart", REQ);
    expect(primary.calls).toBe(callsBefore);
    expect(trace.attempts[0]?.skipped).toBe("circuit_open");
    now = 1000; // cooldown elapsed: one probe allowed
    await gw.complete("smart", REQ);
    expect(primary.calls).toBe(callsBefore + 1);
  });

  it("reports 404 for unknown models and 502 when every target fails", async () => {
    const { gw } = gateway({
      primary: new FakeProvider("primary", [{ error: err.server() }]),
      backup: new FakeProvider("backup", [{ error: err.server() }]),
    });
    await expect(gw.complete("nope", REQ)).rejects.toMatchObject({
      status: 404,
      code: "model_not_found",
    });
    const failure = await gw.complete("smart", REQ).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(GatewayError);
    expect(failure).toMatchObject({ status: 502, code: "upstream_error" });
    expect((failure as GatewayError).trace.attempts).toHaveLength(4);
  });

  it("streams with fallback before the first event", async () => {
    const primary = new FakeProvider("primary", [{ error: err.server() }]);
    const { gw } = gateway({ primary, backup: new FakeProvider("backup") });
    const handle = await gw.stream("smart", REQ);
    expect(handle.trace.target?.provider).toBe("backup");
    expect(await drain(handle.events)).toBe("Hello");
  });

  it("surfaces errors that happen after streaming started", async () => {
    const primary = new FakeProvider("primary", [{ failMidStream: true }]);
    const { gw } = gateway({ primary, backup: new FakeProvider("backup") });
    const handle = await gw.stream("smart", REQ);
    await expect(drain(handle.events)).rejects.toThrow("upstream dropped");
  });
});
