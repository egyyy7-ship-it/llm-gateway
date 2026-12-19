import type { KeyStore } from "../auth/keys.js";
import type { RateLimiter } from "../auth/rate-limit.js";
import type { GatewayConfig } from "../config.js";
import type { Gateway } from "../gateway.js";
import type { Metrics } from "../observability/metrics.js";
import type { UsageStore } from "../observability/usage-store.js";
import type { Provider } from "../providers/base.js";
import type { Router } from "../routing/router.js";

/** Everything the HTTP layer needs, wired once in `buildApp`. */
export interface AppContext {
  config: GatewayConfig;
  gateway: Gateway;
  router: Router;
  providers: Map<string, Provider>;
  keys: KeyStore;
  usage: UsageStore;
  rateLimiter: RateLimiter;
  metrics: Metrics;
  adminToken: string | undefined;
  now: () => number;
}
