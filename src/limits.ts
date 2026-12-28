// Basic rate limiting for sign-in and writes.
//
// Scope: this is a fixed-window counter in isolate memory. Each Worker
// isolate counts on its own, and a recycled isolate forgets its counts. It
// limits load from a single caller and is not a hard ceiling. Cloudflare's
// rate-limiting binding is the upgrade path, and it is not configured.
//
// Keying: the caller is named by `CF-Connecting-IP`, a header Cloudflare's
// edge sets and a client cannot spoof through that edge. When no edge has
// named the caller (unit tests, `wrangler dev`) there is no trustworthy
// key, so the limiter stands aside. Counting every unnamed caller as one
// shared bucket would rate-limit the test suite and nobody else.

export interface RateWindow {
  /** Requests allowed per window per key. */
  limit: number;
  windowMilliseconds: number;
}

export const LOGIN_RATE: RateWindow = { limit: 10, windowMilliseconds: 60_000 };

export const WRITE_RATE: RateWindow = { limit: 60, windowMilliseconds: 60_000 };

type Bucket = { windowStart: number; count: number };

/** Entries are pruned when the map grows past this, so memory stays bounded. */
const MAX_TRACKED_KEYS = 10_000;

export interface Limiter {
  /** True when allowed, false when over the limit for this window. */
  take: (key: string, now: number) => boolean;
  /** Seconds until this key's window resets, for the Retry-After header. */
  retryAfterSeconds: (key: string, now: number) => number;
}

export const createLimiter = (window: RateWindow): Limiter => {
  const buckets = new Map<string, Bucket>();

  const prune = (now: number): void => {
    if (buckets.size <= MAX_TRACKED_KEYS) return;
    for (const [key, bucket] of buckets) {
      if (now - bucket.windowStart >= window.windowMilliseconds) buckets.delete(key);
    }
  };

  return {
    take: (key, now) => {
      prune(now);
      const bucket = buckets.get(key);
      if (!bucket || now - bucket.windowStart >= window.windowMilliseconds) {
        buckets.set(key, { windowStart: now, count: 1 });
        return true;
      }
      bucket.count += 1;
      return bucket.count <= window.limit;
    },
    retryAfterSeconds: (key, now) => {
      const bucket = buckets.get(key);
      if (!bucket) return 0;
      const remaining = bucket.windowStart + window.windowMilliseconds - now;
      return Math.max(1, Math.ceil(remaining / 1000));
    },
  };
};

/** The caller's name, if the edge gave it one. Null means unnamed. */
export const callerKey = (headers: Headers): string | null => headers.get("cf-connecting-ip");
