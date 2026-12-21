export type Priority = "interactive" | "background";

/**
 * Sliding-window limiter for one TMS key. Background polling may only use part of the
 * window, so a customer waiting for a confirmation is never queued behind a sync.
 */
export class RateLimiter {
  #stamps: number[] = [];
  #blockedUntil = 0;
  readonly #limits: Record<Priority, number>;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(
    perMinute = 30,
    opts: { now?: () => number; sleep?: (ms: number) => Promise<void>; windowMs?: number } = {},
  ) {
    this.#limits = {
      interactive: Math.max(1, perMinute - 1),
      background: Math.max(1, Math.floor(perMinute * 0.6)),
    };
    this.#windowMs = opts.windowMs ?? 60_000;
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The TMS said 429: hold every caller on this key until it lets us back in. */
  penalise(ms: number): void {
    this.#blockedUntil = Math.max(this.#blockedUntil, this.#now() + ms);
  }

  async acquire(priority: Priority): Promise<void> {
    for (;;) {
      const now = this.#now();
      this.#stamps = this.#stamps.filter((t) => now - t < this.#windowMs);
      const limit = this.#limits[priority];
      const oldest = this.#stamps[this.#stamps.length - limit];
      const wait = Math.max(
        this.#blockedUntil - now,
        this.#stamps.length >= limit && oldest !== undefined ? oldest + this.#windowMs - now : 0,
      );
      if (wait <= 0) {
        this.#stamps.push(now);
        return;
      }
      await this.#sleep(wait + 5);
    }
  }
}
