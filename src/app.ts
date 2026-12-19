import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { KeyStore } from "./auth/keys.js";
import { RateLimiter } from "./auth/rate-limit.js";
import type { GatewayConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { Gateway } from "./gateway.js";
import { registerAdminRoutes } from "./http/admin.js";
import { registerChatRoutes } from "./http/chat.js";
import type { AppContext } from "./http/context.js";
import { sendError } from "./http/errors.js";
import { Metrics } from "./observability/metrics.js";
import { UsageStore } from "./observability/usage-store.js";
import type { Provider } from "./providers/base.js";
import { createProviders } from "./providers/index.js";
import { Router } from "./routing/router.js";

export const VERSION = "0.1.0";
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public");

export interface AppOptions {
  config: GatewayConfig;
  dbPath?: string;
  adminToken?: string | undefined;
  providers?: Map<string, Provider>;
  logger?: FastifyServerOptions["logger"];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  defaultMetrics?: boolean;
}

export async function buildApp(
  options: AppOptions,
): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const now = options.now ?? Date.now;
  const db = openDatabase(options.dbPath ?? ":memory:");
  const created = options.providers
    ? { providers: options.providers, warnings: [] }
    : createProviders(options.config);
  const router = new Router(options.config.models, options.random);
  const metrics = new Metrics(options.defaultMetrics ?? true);
  const gatewayOptions: ConstructorParameters<typeof Gateway>[0] = {
    router,
    providers: created.providers,
    retry: options.config.retry,
    timeoutMs: options.config.timeouts.requestMs,
    breaker: options.config.circuitBreaker,
    now,
    hooks: {
      onAttempt: (a) =>
        metrics.attempts.inc({
          provider: a.provider,
          result: a.ok ? "ok" : (a.skipped ?? a.errorKind ?? "error"),
        }),
    },
  };
  if (options.sleep) gatewayOptions.sleep = options.sleep;
  const ctx: AppContext = {
    config: options.config,
    gateway: new Gateway(gatewayOptions),
    router,
    providers: created.providers,
    keys: new KeyStore(db, now),
    usage: new UsageStore(db, now),
    rateLimiter: new RateLimiter(now),
    metrics,
    adminToken: options.adminToken,
    now,
  };

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 2 * 1024 * 1024,
    genReqId: () => crypto.randomUUID().replaceAll("-", "").slice(0, 20),
  });
  for (const w of created.warnings) app.log.warn(w, "provider configuration warning");

  app.addHook("onSend", async (request, reply) => {
    reply.header("x-request-id", request.id);
    reply.header("x-content-type-options", "nosniff");
  });
  app.setErrorHandler((error: { statusCode?: number; message: string }, request, reply) => {
    const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
    if (status >= 500) request.log.error(error, "unhandled error");
    return sendError(
      reply,
      status,
      status < 500 ? "invalid_request_error" : "server_error",
      status < 500 ? error.message : "Internal error",
    );
  });
  app.setNotFoundHandler((_request, reply) =>
    sendError(reply, 404, "not_found", "Route not found"),
  );

  app.get("/healthz", async () => ({ status: "ok", version: VERSION }));
  app.get("/metrics", async (_request, reply) => {
    reply.header("content-type", ctx.metrics.registry.contentType);
    return ctx.metrics.registry.metrics();
  });
  registerChatRoutes(app, ctx);
  registerAdminRoutes(app, ctx);

  await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: "/dashboard/" });
  app.get("/", async (_request, reply) => reply.redirect("/dashboard/"));
  return { app, ctx };
}
