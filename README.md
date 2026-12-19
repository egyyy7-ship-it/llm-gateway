# llm-gateway

An OpenAI-compatible gateway that sits between your applications and LLM providers. It routes
each request to the right model, survives provider outages with retries, circuit breaking and
fallbacks, enforces per-key limits and budgets, and records the tokens, cost and latency of every
call, with Prometheus metrics and a built-in dashboard.

[![CI](https://github.com/egyyy7-ship-it/llm-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/egyyy7-ship-it/llm-gateway/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-339933)
![License](https://img.shields.io/badge/license-MIT-green)

![Observability dashboard](docs/screenshots/dashboard-light.png)

> Screenshot: real traffic from [`scripts/demo-traffic.ts`](scripts/demo-traffic.ts) against the
> demo configuration, whose providers are **simulated** (configurable latency and failure rates).
> That makes retries, fallbacks and an opening circuit breaker reproducible without API keys.

## Why

Once more than one service calls an LLM, the same problems appear everywhere: provider keys
spread across services, nobody knows what the spend is, a provider's 529 takes the product down,
and switching models means a redeploy. A gateway solves these in one place. Applications keep
using the OpenAI SDK they already have and only change the base URL.

## Features

- **OpenAI-compatible API.** `POST /v1/chat/completions` (JSON and server-sent-event streaming)
  and `GET /v1/models`. Existing OpenAI SDKs work by changing `baseURL`.
- **Multi-provider.** Claude through the official Anthropic SDK; any OpenAI-compatible endpoint
  (OpenAI, Ollama, vLLM, Groq, LM Studio …); and a simulated provider for demos and chaos tests.
- **Routing.** Public model names (aliases) map to ordered **fallback chains** or **weighted
  splits** (load balancing, A/B tests). Clients never see provider model IDs.
- **Resilience.** Per-attempt timeouts, retries with exponential backoff and full jitter
  (Retry-After aware), a **per-provider circuit breaker** (closed → open → half-open probe), and
  fallback to the next target. Streams fall back transparently until the first token is sent.
- **Virtual API keys.** Created through the admin API and stored as SHA-256 hashes, with optional
  model allow-lists, **token-bucket rate limits** (requests/min) and **monthly USD budgets**.
- **Observability.** Per-request log (metadata only, never prompts), aggregated stats (p50/p95
  latency, error rate, time to first token, tokens, cost by model, provider and key),
  **Prometheus metrics** at `/metrics`, and a dependency-free dashboard at `/dashboard/`.
- **Cost accounting.** Cost per request from configured per-million-token prices, returned in the
  `x-gateway-cost-usd` header and aggregated in stats.

## Architecture

```mermaid
flowchart LR
    C[Client<br/>OpenAI SDK] -->|Bearer gwk_…| A[Auth<br/>hashed virtual keys]
    A --> L[Limits<br/>allow-list · token bucket · budget]
    L --> R[Router<br/>alias → targets]
    R --> E[Engine]
    subgraph E[Resilience engine]
        T[Timeout] --> RT[Retry + jittered backoff]
        RT --> CB{Circuit breaker<br/>per provider}
        CB -->|open| FB[Next target]
    end
    E --> P1[Anthropic SDK]
    E --> P2[OpenAI-compatible<br/>fetch + SSE]
    E --> P3[Simulated provider]
    E --> O[(SQLite request log)]
    E --> M[Prometheus metrics]
    O --> D[Dashboard / admin API]
```

| Module | Responsibility |
|---|---|
| `src/http/chat.ts` | OpenAI-compatible endpoints, validation (Zod), limits, SSE streaming |
| `src/gateway.ts` | Timeouts, retries, circuit breaking, fallback, per-attempt trace |
| `src/routing/` | Alias resolution (fallback / weighted), backoff policy, circuit breaker |
| `src/providers/` | Anthropic (official SDK), OpenAI-compatible (fetch + SSE parser), simulator |
| `src/auth/` | Virtual keys (hash-only storage), token-bucket rate limiter |
| `src/observability/` | Request log + aggregates, pricing, Prometheus registry |
| `public/` | Dashboard (plain HTML/CSS/JS, SVG charts, light and dark) |

### Design decisions

- **The gateway owns retries.** The Anthropic SDK's own retries are disabled (`maxRetries: 0`),
  so every attempt passes through one policy and shows up in the breaker, the metrics and the request log.
- **Client errors never fail over.** A 400 would fail the same way on every provider, so it is
  returned immediately instead of burning retries. Auth or configuration errors on one provider
  do move to the next target.
- **Streaming fallback stops at the first byte.** Response headers are sent only after the first
  upstream event, so a failed primary is invisible to clients; after that, errors are reported in-band.
- **Translation is explicit.** For Claude, system and developer messages become `system`,
  `reasoning_effort` becomes `output_config.effort`, and `temperature`/`top_p` are dropped,
  because current Messages API versions reject sampling parameters. Server-side refusal fallback
  is enabled by default (`refusalFallback` in the config).
- **No native dependencies.** Storage uses Node's built-in `node:sqlite`.

## Quick start

**Requirements:** Node.js 22.13 or newer (developed on Node 24).

```bash
git clone https://github.com/egyyy7-ship-it/llm-gateway.git
cd llm-gateway
npm ci
export GATEWAY_ADMIN_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
npm run dev                      # demo config with simulated providers, http://127.0.0.1:8787
npm run keys:create -- --name my-app --rpm 120 --budget 20
```

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer gwk_..." -H "Content-Type: application/json" \
  -d '{"model": "smart", "messages": [{"role": "user", "content": "Hello"}]}'
```

With the OpenAI SDK:

```ts
import OpenAI from "openai";
const client = new OpenAI({ baseURL: "http://127.0.0.1:8787/v1", apiKey: process.env.GATEWAY_KEY });
const stream = await client.chat.completions.create({ model: "smart", stream: true, messages: [{ role: "user", content: "Hi" }] });
```

Generate dashboard data with `npm run demo:traffic -- --minutes 5`, then open
`http://127.0.0.1:8787/dashboard/` and enter the admin token (kept in session storage only).

### Real providers

Start from [`config/gateway.example.json`](config/gateway.example.json): Claude (`claude-opus-5-5`,
`claude-sonnet-5-5`, `claude-haiku-5-5`) with fallback to a local Ollama model and finally an
offline simulator. Provider keys are read from the environment variables the config names
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`); a missing key logs a warning and that target fails over.

```bash
GATEWAY_CONFIG=config/gateway.example.json ANTHROPIC_API_KEY=... npm run dev
```

### Docker

```bash
docker compose up --build   # reads .env (see .env.example)
```

## Configuration

```jsonc
{
  "providers": {
    "anthropic": { "type": "anthropic", "apiKeyEnv": "ANTHROPIC_API_KEY", "refusalFallback": true },
    "ollama":    { "type": "openai", "baseUrl": "http://127.0.0.1:11434/v1" }
  },
  "models": {
    "assistant": { "strategy": "fallback", "targets": [
      { "provider": "anthropic", "model": "claude-opus-5-5" },
      { "provider": "ollama", "model": "llama3.2" } ] },
    "economy": { "strategy": "weighted", "targets": [
      { "provider": "anthropic", "model": "claude-haiku-5-5", "weight": 4 },
      { "provider": "ollama", "model": "llama3.2", "weight": 1 } ] }
  },
  "pricing": { "claude-opus-5-5": { "inputPerMTok": 4.0, "outputPerMTok": 20.0 } },
  "retry": { "maxAttempts": 2, "baseDelayMs": 250, "maxDelayMs": 4000 },
  "timeouts": { "requestMs": 120000 },
  "circuitBreaker": { "failureThreshold": 5, "cooldownMs": 30000 }
}
```

The file is validated at start-up (Zod), including that every route references a defined provider.
Prices are USD per million tokens. Check them against your provider's current price list.

| Environment variable | Default | Purpose |
|---|---|---|
| `GATEWAY_CONFIG` | `config/gateway.demo.json` | Routing configuration |
| `GATEWAY_ADMIN_TOKEN` | – | Enables the admin API and dashboard data |
| `GATEWAY_DB_PATH` | `data/gateway.sqlite` | Keys (hashed) and request log |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | Listen address |
| `LOG_LEVEL` | `info` | Pino log level (`Authorization` headers are redacted) |

## API

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/v1/chat/completions` | API key | Chat completion (`stream: true` for SSE; `stream_options.include_usage` supported) |
| `GET` | `/v1/models` | API key | Models available to the key |
| `POST` | `/admin/keys` | Admin | Create a key (`name`, `allowedModels`, `rpm`, `monthlyBudgetUsd`); the secret is returned once |
| `GET` | `/admin/keys` | Admin | List keys (no secrets) |
| `DELETE` | `/admin/keys/{id}` | Admin | Revoke a key |
| `GET` | `/admin/stats?window=15m\|1h\|24h\|7d` | Admin | Totals, per-model/provider/key aggregates, time series, provider health |
| `GET` | `/admin/requests?limit=&status=&model=` | Admin | Request log |
| `GET` | `/metrics` | – | Prometheus exposition |
| `GET` | `/healthz` | – | Liveness |

Response headers on completions: `x-request-id`, `x-gateway-provider`, `x-gateway-attempts`,
`x-gateway-fallback`, `x-gateway-cost-usd`. Errors use the OpenAI error envelope
(`{"error": {"message", "type", "code"}}`) with meaningful status codes: 401 bad key, 403 model
not allowed, 404 unknown model, 402 budget exhausted, 429 rate limited (with `Retry-After`),
502 when every upstream failed.

Selected metrics: `llm_gateway_requests_total{model,provider,status}`,
`llm_gateway_request_duration_seconds`, `llm_gateway_time_to_first_token_seconds`,
`llm_gateway_tokens_total{direction}`, `llm_gateway_cost_usd_total`,
`llm_gateway_upstream_attempts_total{provider,result}`, `llm_gateway_fallbacks_total`,
`llm_gateway_rejected_total{reason}`, `llm_gateway_circuit_open{provider}`.

## Testing

```bash
npm test               # 43 tests
npm run test:coverage  # ~93% line coverage
npm run lint && npm run typecheck
```

Tests cover config validation, request normalisation, backoff, the circuit-breaker state machine,
weighted routing distribution, the token bucket, key hashing/revocation, cost and percentile
aggregation, both provider adapters (the Anthropic SDK client and `fetch` are faked; SSE parsing
includes split chunks), the engine (retries, Retry-After, fallback, timeouts, breaker skip and
half-open probe, streaming fallback, mid-stream failure) and the HTTP layer through Fastify's
injector (auth, validation, limits, budgets, SSE format, admin API, metrics).

## Screenshots

| Dark mode | Hover detail |
|---|---|
| ![Dashboard in dark mode](docs/screenshots/dashboard-dark.png) | ![Tooltip on the requests chart](docs/screenshots/requests-tooltip.png) |

## Security considerations

- Virtual keys are 256-bit random secrets stored only as SHA-256 hashes; the secret is shown once.
- The admin token is compared in constant time. The admin API is disabled when no token is set.
- Prompts and completions are never stored or logged; `Authorization` headers are redacted from logs.
- Provider credentials come only from environment variables named in the config.
- Request bodies are size-limited and schema-validated; unsupported OpenAI features (tools, `n>1`) are rejected explicitly rather than silently dropped.
- The dashboard renders API data with DOM text nodes (no `innerHTML`), and keeps the admin token in session storage, never in URLs.
- `/metrics` is unauthenticated (it holds counts and model names, no secrets); restrict it at the network level.

## Known limitations

- Rate limits are per process (in memory); a multi-instance deployment would back them with Redis.
- Tool/function calling and image inputs are not translated yet; such requests get a clear 400.
- Statistics are computed from SQLite in-process, which suits single-node deployments; high-volume setups should rely on the Prometheus metrics.
- Token counts are estimated (about 4 characters per token, flagged in the log) when an OpenAI-compatible server omits usage.

## Roadmap

- Tool calling translation (OpenAI tools ⇄ Anthropic tool use)
- Prompt-cache-aware cost accounting (cache read/write tokens)
- Redis-backed limits for horizontal scaling
- Per-route semantic caching

## License

[MIT](LICENSE)
