/** Admin API (keys, stats, request log, provider health). Bearer GATEWAY_ADMIN_TOKEN. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "./context.js";
import { bearerToken, sendError } from "./errors.js";

const createKeySchema = z.object({
  name: z.string().min(1).max(100),
  allowedModels: z.array(z.string().min(1)).max(100).nullish(),
  rpm: z.number().int().positive().max(100_000).nullish(),
  monthlyBudgetUsd: z.number().positive().max(1_000_000).nullish(),
});

const WINDOWS: Record<string, number> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
};

/** Constant-time comparison (hash first so lengths always match). */
export function tokensEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.register(async (admin) => {
    admin.addHook("onRequest", async (request, reply) => {
      if (!ctx.adminToken) {
        return sendError(
          reply,
          503,
          "admin_disabled",
          "Admin API disabled: set GATEWAY_ADMIN_TOKEN",
          "admin_disabled",
        );
      }
      const presented = bearerToken(request.headers.authorization);
      if (!presented || !tokensEqual(presented, ctx.adminToken)) {
        return sendError(
          reply,
          401,
          "authentication_error",
          "Invalid admin token",
          "invalid_admin_token",
        );
      }
    });

    admin.post("/admin/keys", async (request, reply) => {
      const parsed = createKeySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return sendError(
          reply,
          400,
          "invalid_request_error",
          parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        );
      }
      const unknown = (parsed.data.allowedModels ?? []).filter((m) => !ctx.router.has(m));
      if (unknown.length) {
        return sendError(
          reply,
          400,
          "invalid_request_error",
          `Unknown model(s): ${unknown.join(", ")}`,
        );
      }
      const { record, secret } = ctx.keys.create(parsed.data);
      return reply
        .code(201)
        .send({ key: record, secret, note: "Store the secret now; it cannot be shown again." });
    });

    admin.get("/admin/keys", async () => ({ data: ctx.keys.list() }));

    admin.delete<{ Params: { id: string } }>("/admin/keys/:id", async (request, reply) => {
      if (!ctx.keys.revoke(request.params.id)) {
        return sendError(reply, 404, "not_found", "Key not found or already revoked");
      }
      return reply.code(204).send();
    });

    admin.get<{ Querystring: { window?: string } }>("/admin/stats", async (request) => {
      const window = request.query.window ?? "1h";
      const windowMs = WINDOWS[window] ?? WINDOWS["1h"] ?? 3_600_000;
      return { window, ...ctx.usage.stats(windowMs), providers: providerHealth(ctx) };
    });

    admin.get<{ Querystring: { limit?: string; status?: string; model?: string } }>(
      "/admin/requests",
      async (request) => {
        const limit = Math.max(1, Math.min(500, Number(request.query.limit ?? 50) || 50));
        const status =
          request.query.status === "ok" || request.query.status === "error"
            ? request.query.status
            : undefined;
        const filter: { status?: string; alias?: string } = {};
        if (status) filter.status = status;
        if (request.query.model) filter.alias = request.query.model;
        return { data: ctx.usage.recent(limit, filter) };
      },
    );

    admin.get("/admin/providers", async () => ({
      data: providerHealth(ctx),
      models: ctx.router.aliases(),
    }));
  });
}

export function providerHealth(ctx: AppContext) {
  const states = ctx.gateway.breakerStates();
  return [...ctx.providers.values()].map((p) => {
    const state = states[p.name];
    ctx.metrics.breakerState.set({ provider: p.name }, state && state.state !== "closed" ? 1 : 0);
    return {
      name: p.name,
      type: p.type,
      circuit: state?.state ?? "closed",
      consecutiveFailures: state?.consecutiveFailures ?? 0,
    };
  });
}
