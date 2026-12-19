import { describe, expect, it } from "vitest";
import { ADMIN_TOKEN, chat, err, FakeProvider, testApp } from "./helpers.js";

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

describe("POST /v1/chat/completions", () => {
  it("returns an OpenAI-compatible completion with gateway headers and cost", async () => {
    const { app, apiKey } = await testApp({
      primary: new FakeProvider("primary"),
      backup: new FakeProvider("backup"),
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth(apiKey),
      payload: chat("smart"),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      object: "chat.completion",
      model: "large-1",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok from primary" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    });
    expect(res.headers["x-gateway-provider"]).toBe("primary");
    expect(res.headers["x-gateway-cost-usd"]).toBe("0.01400000"); // 1000*4/1M + 500*20/1M
    expect(res.headers["x-request-id"]).toBeTruthy();
  });

  it("rejects missing/invalid keys, bad bodies, unknown models and unsupported fields", async () => {
    const { app, apiKey } = await testApp({
      primary: new FakeProvider("primary"),
      backup: new FakeProvider("backup"),
    });
    const post = (payload: unknown, headers = auth(apiKey)) =>
      app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers,
        payload: payload as object,
      });
    expect((await post(chat("smart"), {} as never)).statusCode).toBe(401);
    expect((await post(chat("smart"), auth("gwk_not_a_real_key"))).statusCode).toBe(401);
    const invalid = await post({ model: "smart", messages: [] });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.type).toBe("invalid_request_error");
    expect((await post(chat("nope"))).json().error.code).toBe("model_not_found");
    expect((await post(chat("smart", { tools: [] }))).json().error.code).toBe(
      "unsupported_parameter",
    );
    const badJson = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { ...auth(apiKey), "content-type": "application/json" },
      payload: "{oops",
    });
    expect(badJson.statusCode).toBe(400);
  });

  it("enforces per-key model allow-lists, rate limits and budgets", async () => {
    const { app, ctx } = await testApp({
      primary: new FakeProvider("primary"),
      backup: new FakeProvider("backup"),
    });
    const restricted = ctx.keys.create({ name: "r", allowedModels: ["solo"] }).secret;
    const post = (key: string, model = "smart") =>
      app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: auth(key),
        payload: chat(model),
      });
    expect((await post(restricted)).statusCode).toBe(403);
    expect((await post(restricted, "solo")).statusCode).toBe(200);

    const limited = ctx.keys.create({ name: "l", rpm: 1 }).secret;
    expect((await post(limited)).statusCode).toBe(200);
    const tooMany = await post(limited);
    expect(tooMany.statusCode).toBe(429);
    expect(Number(tooMany.headers["retry-after"])).toBeGreaterThan(0);

    const budget = ctx.keys.create({ name: "b", monthlyBudgetUsd: 0.01 }).secret;
    expect((await post(budget)).statusCode).toBe(200); // spends $0.014
    expect((await post(budget)).statusCode).toBe(402);
  });

  it("returns upstream failures in OpenAI error format and logs them", async () => {
    const { app, apiKey, ctx } = await testApp({
      primary: new FakeProvider("primary", [{ error: err.server() }]),
      backup: new FakeProvider("backup", [{ error: err.server() }]),
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth(apiKey),
      payload: chat("smart"),
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatchObject({ type: "upstream_error", code: "upstream_error" });
    expect(ctx.usage.recent(1)[0]).toMatchObject({
      status: "error",
      http_status: 502,
      attempts: 4,
    });
  });

  it("streams server-sent events ending with [DONE] and an optional usage chunk", async () => {
    const { app, apiKey, ctx } = await testApp({
      primary: new FakeProvider("primary", [{ error: err.server() }]),
      backup: new FakeProvider("backup"),
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth(apiKey),
      payload: chat("smart", { stream: true, stream_options: { include_usage: true } }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.headers["x-gateway-fallback"]).toBe("true");
    const events = res.payload
      .split("\n\n")
      .filter(Boolean)
      .map((l) => l.replace(/^data: /, ""));
    expect(events.at(-1)).toBe("[DONE]");
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    const text = chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("");
    expect(text).toBe("Hello");
    expect(chunks.at(-1).usage).toEqual({
      prompt_tokens: 7,
      completion_tokens: 2,
      total_tokens: 9,
    });
    expect(ctx.usage.recent(1)[0]).toMatchObject({
      status: "ok",
      stream: 1,
      fallback: 1,
      provider: "backup",
    });
  });

  it("reports mid-stream failures in-band", async () => {
    const { app, apiKey } = await testApp({
      primary: new FakeProvider("primary", [{ failMidStream: true }]),
      backup: new FakeProvider("backup"),
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth(apiKey),
      payload: chat("smart", { stream: true }),
    });
    expect(res.payload).toContain('"code":"stream_interrupted"');
  });
});

describe("other endpoints", () => {
  it("lists the models a key may use", async () => {
    const { app, ctx } = await testApp({
      primary: new FakeProvider("primary"),
      backup: new FakeProvider("backup"),
    });
    const key = ctx.keys.create({ name: "x", allowedModels: ["solo"] }).secret;
    const res = await app.inject({ method: "GET", url: "/v1/models", headers: auth(key) });
    expect(res.json().data.map((m: { id: string }) => m.id)).toEqual(["solo"]);
  });

  it("protects the admin API and manages keys", async () => {
    const { app } = await testApp({
      primary: new FakeProvider("primary"),
      backup: new FakeProvider("backup"),
    });
    expect((await app.inject({ method: "GET", url: "/admin/keys" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/admin/keys", headers: auth("wrong") })).statusCode,
    ).toBe(401);
    const admin = auth(ADMIN_TOKEN);
    const created = await app.inject({
      method: "POST",
      url: "/admin/keys",
      headers: admin,
      payload: { name: "svc", rpm: 30 },
    });
    expect(created.statusCode).toBe(201);
    const { key, secret } = created.json();
    expect(secret).toMatch(/^gwk_/);
    const listed = await app.inject({ method: "GET", url: "/admin/keys", headers: admin });
    expect(JSON.stringify(listed.json())).not.toContain(secret);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/admin/keys",
          headers: admin,
          payload: { name: "x", allowedModels: ["nope"] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "DELETE", url: `/admin/keys/${key.id}`, headers: admin }))
        .statusCode,
    ).toBe(204);
    expect(
      (await app.inject({ method: "DELETE", url: `/admin/keys/${key.id}`, headers: admin }))
        .statusCode,
    ).toBe(404);
  });

  it("serves stats, provider health, request log and Prometheus metrics", async () => {
    const { app, apiKey } = await testApp({
      primary: new FakeProvider("primary", [{ error: err.server() }, {}]),
      backup: new FakeProvider("backup"),
    });
    await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth(apiKey),
      payload: chat("smart"),
    });
    await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: auth(apiKey),
      payload: chat("missing"),
    });
    const admin = auth(ADMIN_TOKEN);
    const stats = (
      await app.inject({ method: "GET", url: "/admin/stats?window=15m", headers: admin })
    ).json();
    expect(stats.totals).toMatchObject({ requests: 1, retries: 1, errors: 0 });
    expect(stats.providers.map((p: { name: string }) => p.name)).toEqual(["primary", "backup"]);
    const log = (
      await app.inject({ method: "GET", url: "/admin/requests?limit=5", headers: admin })
    ).json();
    expect(log.data).toHaveLength(1);
    const metrics = await app.inject({ method: "GET", url: "/metrics" });
    expect(metrics.payload).toContain(
      'llm_gateway_requests_total{model="smart",provider="primary",status="ok"} 1',
    );
    expect(metrics.payload).toContain(
      'llm_gateway_upstream_attempts_total{provider="primary",result="server"} 1',
    );
    expect(metrics.payload).toContain('llm_gateway_rejected_total{reason="model_not_found"} 1');
  });

  it("serves health, the dashboard and JSON 404s", async () => {
    const { app } = await testApp({
      primary: new FakeProvider("primary"),
      backup: new FakeProvider("backup"),
    });
    expect((await app.inject({ method: "GET", url: "/healthz" })).json().status).toBe("ok");
    expect((await app.inject({ method: "GET", url: "/" })).headers.location).toBe("/dashboard/");
    expect((await app.inject({ method: "GET", url: "/nope" })).json().error.type).toBe("not_found");
  });
});
