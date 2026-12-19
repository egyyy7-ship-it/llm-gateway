/** Prometheus metrics (scrape at GET /metrics). */
import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";

export class Metrics {
  readonly registry = new Registry();
  readonly requests = new Counter({
    name: "llm_gateway_requests_total",
    help: "Chat completion requests by public model, serving provider and outcome",
    labelNames: ["model", "provider", "status"] as const,
    registers: [this.registry],
  });
  readonly latency = new Histogram({
    name: "llm_gateway_request_duration_seconds",
    help: "End-to-end request latency",
    labelNames: ["model", "stream"] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
    registers: [this.registry],
  });
  readonly ttft = new Histogram({
    name: "llm_gateway_time_to_first_token_seconds",
    help: "Time to first streamed token",
    labelNames: ["model"] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
    registers: [this.registry],
  });
  readonly tokens = new Counter({
    name: "llm_gateway_tokens_total",
    help: "Tokens processed",
    labelNames: ["model", "direction"] as const,
    registers: [this.registry],
  });
  readonly cost = new Counter({
    name: "llm_gateway_cost_usd_total",
    help: "Estimated spend in USD (from configured prices)",
    labelNames: ["model"] as const,
    registers: [this.registry],
  });
  readonly attempts = new Counter({
    name: "llm_gateway_upstream_attempts_total",
    help: "Upstream attempts by provider and result (ok, error kind, or circuit_open)",
    labelNames: ["provider", "result"] as const,
    registers: [this.registry],
  });
  readonly fallbacks = new Counter({
    name: "llm_gateway_fallbacks_total",
    help: "Requests served by a fallback target",
    labelNames: ["model"] as const,
    registers: [this.registry],
  });
  readonly rejected = new Counter({
    name: "llm_gateway_rejected_total",
    help: "Requests rejected before routing (auth, validation, unknown model, rate limit, budget)",
    labelNames: ["reason"] as const,
    registers: [this.registry],
  });
  readonly breakerState = new Gauge({
    name: "llm_gateway_circuit_open",
    help: "1 when a provider's circuit breaker is open or half-open",
    labelNames: ["provider"] as const,
    registers: [this.registry],
  });

  constructor(withDefaults = true) {
    if (withDefaults) collectDefaultMetrics({ register: this.registry, prefix: "llm_gateway_" });
  }
}
