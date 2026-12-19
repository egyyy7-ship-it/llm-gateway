import type { RouteConfig } from "../config.js";

export interface Target {
  provider: string;
  model: string;
  weight: number;
}

/**
 * Resolves a public model name (alias) to an ordered list of candidate targets.
 *
 * - `fallback`: targets in configured order; later ones are used when earlier ones fail.
 * - `weighted`: the first target is drawn by weight (load balancing / A-B traffic split); the
 *   remaining targets follow by descending weight so they still serve as fallbacks.
 */
export class Router {
  constructor(
    private readonly routes: Record<string, RouteConfig>,
    private readonly random: () => number = Math.random,
  ) {}

  has(alias: string): boolean {
    return Object.hasOwn(this.routes, alias);
  }

  aliases(): string[] {
    return Object.keys(this.routes).sort();
  }

  resolve(alias: string): Target[] | undefined {
    const route = this.routes[alias];
    if (!route) return undefined;
    const targets = route.targets.map((t) => ({ ...t }));
    if (route.strategy === "fallback" || targets.length === 1) return targets;

    const total = targets.reduce((sum, t) => sum + t.weight, 0);
    let pick = this.random() * total;
    let firstIndex = targets.length - 1;
    for (let i = 0; i < targets.length; i++) {
      pick -= targets[i]?.weight ?? 0;
      if (pick < 0) {
        firstIndex = i;
        break;
      }
    }
    const first = targets[firstIndex];
    const rest = targets.filter((_, i) => i !== firstIndex).sort((a, b) => b.weight - a.weight);
    return first ? [first, ...rest] : rest;
  }
}
