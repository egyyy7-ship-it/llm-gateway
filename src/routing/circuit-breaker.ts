/**
 * Per-provider circuit breaker.
 *
 *   closed --(N consecutive failures)--> open --(cooldown elapsed)--> half_open
 *   half_open --(probe succeeds)--> closed;  half_open --(probe fails)--> open
 *
 * While open, requests skip the provider immediately (and fall back to other targets) instead of
 * waiting for timeouts against a provider that is down.
 */
export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
  now?: () => number;
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private probeInFlight = false;
  private readonly now: () => number;

  constructor(private readonly options: BreakerOptions) {
    this.now = options.now ?? Date.now;
  }

  get state(): BreakerState {
    if (this.openedAt === null) return "closed";
    return this.now() - this.openedAt >= this.options.cooldownMs ? "half_open" : "open";
  }

  /** Whether a request may be sent now. In half-open state only one probe is allowed at a time. */
  tryAcquire(): boolean {
    const state = this.state;
    if (state === "closed") return true;
    if (state === "open") return false;
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  onSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
    this.probeInFlight = false;
  }

  onFailure(): void {
    this.failures += 1;
    if (this.probeInFlight || this.failures >= this.options.failureThreshold) {
      this.openedAt = this.now();
    }
    this.probeInFlight = false;
  }

  /** Release a half-open probe slot without recording an outcome (e.g. client-side error). */
  release(): void {
    this.probeInFlight = false;
  }

  snapshot(): { state: BreakerState; consecutiveFailures: number; openedAt: number | null } {
    return { state: this.state, consecutiveFailures: this.failures, openedAt: this.openedAt };
  }
}
