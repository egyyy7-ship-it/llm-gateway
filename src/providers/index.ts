import type { GatewayConfig } from "../config.js";
import { AnthropicProvider } from "./anthropic.js";
import type { Provider } from "./base.js";
import { MockProvider } from "./mock.js";
import { OpenAIProvider } from "./openai.js";

export interface ProviderWarning {
  provider: string;
  message: string;
}

/** Instantiate configured providers. Missing credentials produce warnings, not crashes. */
export function createProviders(
  config: GatewayConfig,
  env: NodeJS.ProcessEnv = process.env,
): { providers: Map<string, Provider>; warnings: ProviderWarning[] } {
  const providers = new Map<string, Provider>();
  const warnings: ProviderWarning[] = [];
  for (const [name, p] of Object.entries(config.providers)) {
    switch (p.type) {
      case "anthropic": {
        const apiKey = env[p.apiKeyEnv];
        if (!apiKey) {
          warnings.push({
            provider: name,
            message: `${p.apiKeyEnv} is not set; requests will fail and fall back`,
          });
        }
        const options: ConstructorParameters<typeof AnthropicProvider>[1] = {
          refusalFallback: p.refusalFallback,
          defaultMaxTokens: config.defaults.maxTokens,
        };
        if (apiKey) options.apiKey = apiKey;
        if (p.baseUrl) options.baseURL = p.baseUrl;
        providers.set(name, new AnthropicProvider(name, options));
        break;
      }
      case "openai": {
        const apiKey = p.apiKeyEnv ? env[p.apiKeyEnv] : undefined;
        if (p.apiKeyEnv && !apiKey) {
          warnings.push({ provider: name, message: `${p.apiKeyEnv} is not set` });
        }
        providers.set(
          name,
          new OpenAIProvider(
            name,
            apiKey ? { baseUrl: p.baseUrl, apiKey } : { baseUrl: p.baseUrl },
          ),
        );
        break;
      }
      case "mock": {
        const options: ConstructorParameters<typeof MockProvider>[1] = {
          latencyMs: p.latencyMs,
          failureRate: p.failureRate,
        };
        if (p.seed !== undefined) options.seed = p.seed;
        providers.set(name, new MockProvider(name, options));
        break;
      }
    }
  }
  return { providers, warnings };
}
