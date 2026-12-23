/** Stops calling a failing service, then lets one request through at intervals to test recovery. */
export class Breaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;
  private threshold: number;
  private retryMs: number;
  private now: () => number;
  lastError?: string;

  constructor(threshold: number, retryMs: number, now: () => number = Date.now) {
    this.threshold = threshold;
    this.retryMs = retryMs;
    this.now = now;
  }

  get open(): boolean {
    return this.openUntil > 0;
  }

  allow(): boolean {
    if (!this.open) return true;
    if (this.probing || this.now() < this.openUntil) return false;
    return (this.probing = true);
  }

  /** Returns true if this ended an outage. */
  success(): boolean {
    const wasOpen = this.open;
    this.failures = this.openUntil = 0;
    this.probing = false;
    this.lastError = undefined;
    return wasOpen;
  }

  /** Returns true if this started an outage. */
  failure(reason: string): boolean {
    const wasOpen = this.open;
    this.lastError = reason;
    this.probing = false;
    if (++this.failures >= this.threshold || wasOpen) this.openUntil = this.now() + this.retryMs;
    return this.open && !wasOpen;
  }

  /** Another instance found the service down. `waitMs` is how long to leave it before trying here. */
  trip(reason: string, waitMs = this.retryMs): void {
    if (this.open) return;
    this.lastError = reason;
    this.openUntil = this.now() + waitMs;
  }

  /** Try the service again right away. */
  reset(): void {
    this.success();
  }

  /** The request ended without telling us anything, e.g. the client went away. */
  release(): void {
    this.probing = false;
  }
}
