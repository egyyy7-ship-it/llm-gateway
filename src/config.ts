/**
 * Gateway configuration: a JSON file (providers, model routes, pricing, resilience policy)
 * validated with Zod, plus environment variables for secrets and server settings.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";

const anthropicProvider = z.object({
  type: z.literal("anthropic"),
  apiKeyEnv: z.string().default("ANTHROPIC_API_KEY"),
  baseUrl: z.url().optional(),
  /** Server-side refusal fallback (Anthropic beta): re-runs a declined request on a fallback model. */
  refusalFallback: z.boolean().default(true),
});

const openaiProvider = z.object({
  type: z.literal("openai"),
  /** Any OpenAI-compatible endpoint: OpenAI, Azure-compatible proxies, vLLM, Ollama, Groq ... */
  baseUrl: z.url(),
  apiKeyEnv: z.string().optional(),
});

const mockProvider = z.object({
  type: z.literal("mock"),
  latencyMs: z.tuple([z.number().int().min(0), z.number().int().min(0)]).default([40, 250]),
  failureRate: z.number().min(0).max(1).default(0),
  seed: z.number().int().optional(),
});

export const providerConfigSchema = z.discriminatedUnion("type", [
  anthropicProvider,
  openaiProvider,
  mockProvider,
]);

const targetSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  weight: z.number().positive().default(1),
});

const routeSchema = z.object({
  strategy: z.enum(["fallback", "weighted"]).default("fallback"),
  targets: z.array(targetSchema).min(1),
});

const priceSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
});

export const gatewayConfigSchema = z
  .object({
    providers: z.record(z.string(), providerConfigSchema),
    models: z.record(z.string(), routeSchema),
    pricing: z.record(z.string(), priceSchema).default({}),
    retry: z
      .object({
        maxAttempts: z.number().int().min(1).max(6).default(2),
        baseDelayMs: z.number().int().min(0).default(200),
        maxDelayMs: z.number().int().min(0).default(4000),
      })
      .prefault({}),
    timeouts: z.object({ requestMs: z.number().int().positive().default(60_000) }).prefault({}),
    circuitBreaker: z
      .object({
        failureThreshold: z.number().int().min(1).default(5),
        cooldownMs: z.number().int().min(100).default(30_000),
      })
      .prefault({}),
    defaults: z.object({ maxTokens: z.number().int().positive().default(16_000) }).prefault({}),
  })
  .superRefine((cfg, ctx) => {
    for (const [alias, route] of Object.entries(cfg.models)) {
      route.targets.forEach((t, i) => {
        if (!cfg.providers[t.provider]) {
          ctx.addIssue({
            code: "custom",
            path: ["models", alias, "targets", i, "provider"],
            message: `unknown provider "${t.provider}"`,
          });
        }
      });
    }
  });

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;
export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type RouteConfig = z.infer<typeof routeSchema>;
export type PriceTable = GatewayConfig["pricing"];

export function parseConfig(raw: unknown): GatewayConfig {
  const result = gatewayConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid gateway configuration:\n${issues}`);
  }
  return result.data;
}

export function loadConfigFile(path: string): GatewayConfig {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}

export interface ServerSettings {
  host: string;
  port: number;
  configPath: string;
  dbPath: string;
  adminToken: string | undefined;
  logLevel: string;
}

export function serverSettings(env: NodeJS.ProcessEnv = process.env): ServerSettings {
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 8787),
    configPath: env.GATEWAY_CONFIG ?? "config/gateway.demo.json",
    dbPath: env.GATEWAY_DB_PATH ?? "data/gateway.sqlite",
    adminToken: env.GATEWAY_ADMIN_TOKEN || undefined,
    logLevel: env.LOG_LEVEL ?? "info",
  };
}
