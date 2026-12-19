import type { PriceTable } from "../config.js";
import type { Usage } from "../types.js";

/** Cost in USD from per-million-token prices; null when the model has no configured price. */
export function estimateCost(model: string, usage: Usage, prices: PriceTable): number | null {
  const price = prices[model];
  if (!price) return null;
  const cost =
    (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1_000_000;
  return Math.round(cost * 1e8) / 1e8;
}
