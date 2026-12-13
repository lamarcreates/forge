export interface RateLimiterOptions {
  readonly maxAttempts?: number;
  readonly windowMs?: number;
  readonly maxKeys?: number;
  readonly now?: () => number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
  readonly attempts: number;
}

export class RateLimiter {
  readonly maxAttempts: number;
  readonly windowMs: number;
  readonly maxKeys: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, number[]>();

  constructor(options: RateLimiterOptions = {}) {
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 10);
    this.windowMs = Math.max(1_000, options.windowMs ?? 60_000);
    this.maxKeys = Math.max(16, options.maxKeys ?? 10_000);
    this.#now = options.now ?? Date.now;
  }

  #pruneKey(key: string, currentMs: number): number[] {
    const timestamps = this.#entries.get(key);
    if (!timestamps) return [];
    const cutoff = currentMs - this.windowMs;
    let firstValid = 0;
    while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) firstValid++;
    if (firstValid === 0) return timestamps;
    if (firstValid >= timestamps.length) {
      this.#entries.delete(key);
      return [];
    }
    const trimmed = timestamps.slice(firstValid);
    this.#entries.set(key, trimmed);
    return trimmed;
  }

  #enforceBound(currentMs: number): void {
    if (this.#entries.size <= this.maxKeys) return;
    const cutoff = currentMs - this.windowMs;
    for (const [key, timestamps] of this.#entries) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) this.#entries.delete(key);
    }
    while (this.#entries.size > this.maxKeys) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.#entries.delete(oldestKey);
    }
  }

  #evaluate(timestamps: readonly number[], currentMs: number): RateLimitResult {
    const attempts = timestamps.length;
    if (attempts >= this.maxAttempts) {
      const oldest = timestamps[0] ?? currentMs;
      const retryMs = Math.max(1, oldest + this.windowMs - currentMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(retryMs / 1000)),
        attempts,
      };
    }
    return {
      allowed: true,
      remaining: Math.max(0, this.maxAttempts - attempts),
      retryAfterSeconds: 0,
      attempts,
    };
  }

  check(key: string): RateLimitResult {
    const currentMs = this.#now();
    const timestamps = this.#pruneKey(key, currentMs);
    return this.#evaluate(timestamps, currentMs);
  }

  recordFailure(key: string): RateLimitResult {
    const currentMs = this.#now();
    const timestamps = this.#pruneKey(key, currentMs);
    const updated = [...timestamps, currentMs];
    // Refresh insertion order so recently active keys are not evicted first.
    this.#entries.delete(key);
    this.#entries.set(key, updated);
    this.#enforceBound(currentMs);
    return this.#evaluate(updated, currentMs);
  }

  reset(key: string): void {
    this.#entries.delete(key);
  }

  clear(): void {
    this.#entries.clear();
  }

  size(): number {
    return this.#entries.size;
  }

  #loginKeys(ip: string, identifier?: string): { ipKey: string; accountKey: string | null } {
    const normalizedIp = ip.trim() || 'unknown';
    const normalizedId = identifier?.trim().toLowerCase() ?? '';
    return {
      ipKey: `ip:${normalizedIp}`,
      accountKey: normalizedId ? `acct:${normalizedIp}:${normalizedId}` : null,
    };
  }

  checkLogin(ip: string, identifier?: string): RateLimitResult {
    const { ipKey, accountKey } = this.#loginKeys(ip, identifier);
    const ipResult = this.check(ipKey);
    const accountResult = accountKey ? this.check(accountKey) : null;
    if (!ipResult.allowed || (accountResult && !accountResult.allowed)) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, ipResult.retryAfterSeconds, accountResult?.retryAfterSeconds ?? 0),
        attempts: Math.max(ipResult.attempts, accountResult?.attempts ?? 0),
      };
    }
    return accountResult && accountResult.remaining < ipResult.remaining ? accountResult : ipResult;
  }

  recordLoginFailure(ip: string, identifier?: string): RateLimitResult {
    const { ipKey, accountKey } = this.#loginKeys(ip, identifier);
    const ipResult = this.recordFailure(ipKey);
    const accountResult = accountKey ? this.recordFailure(accountKey) : null;
    if (!ipResult.allowed || (accountResult && !accountResult.allowed)) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, ipResult.retryAfterSeconds, accountResult?.retryAfterSeconds ?? 0),
        attempts: Math.max(ipResult.attempts, accountResult?.attempts ?? 0),
      };
    }
    return accountResult && accountResult.remaining < ipResult.remaining ? accountResult : ipResult;
  }

  recordLoginSuccess(ip: string, identifier?: string): void {
    const { accountKey } = this.#loginKeys(ip, identifier);
    if (accountKey) this.reset(accountKey);
  }
}

export const loginRateLimiter = new RateLimiter({
  maxAttempts: 10,
  windowMs: 60_000,
  maxKeys: 10_000,
});

export const extractClientIp = (event: { getClientAddress?: () => string }): string => {
  if (typeof event.getClientAddress !== 'function') return 'unknown';
  try {
    const address = event.getClientAddress();
    return typeof address === 'string' && address.trim() ? address.trim() : 'unknown';
  } catch {
    return 'unknown';
  }
};
