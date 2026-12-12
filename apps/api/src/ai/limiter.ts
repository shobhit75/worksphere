import type { Redis } from "ioredis";

export type LimitResult = { allowed: boolean; retryAfter: number };
export interface Limiter {
  hit(key: string, limit: number, windowSeconds: number): Promise<LimitResult>;
}

export class MemoryLimiter implements Limiter {
  private hits = new Map<string, number[]>();
  constructor(private now: () => number = () => Date.now()) {}
  async hit(key: string, limit: number, windowSeconds: number): Promise<LimitResult> {
    const t = this.now();
    const windowMs = windowSeconds * 1000;
    const recent = (this.hits.get(key) || []).filter((x) => t - x < windowMs);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((windowMs - (t - recent[0])) / 1000)) };
    }
    recent.push(t);
    this.hits.set(key, recent);
    return { allowed: true, retryAfter: 0 };
  }
}

/** Shared across API instances via Redis. If Redis is slow or down it degrades to a per-process
 *  limiter, so the AI endpoints are never unthrottled. */
export class RedisLimiter implements Limiter {
  constructor(private redis: Redis, private fallback: Limiter = new MemoryLimiter(), private timeoutMs = 300) {}
  async hit(key: string, limit: number, windowSeconds: number): Promise<LimitResult> {
    try {
      const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
      const k = `ai:rl:${key}:${bucket}`;
      const count = await Promise.race([
        this.redis.incr(k).then(async (n) => {
          if (n === 1) await this.redis.expire(k, windowSeconds + 1);
          return n;
        }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("redis_timeout")), this.timeoutMs)),
      ]);
      if (count > limit) return { allowed: false, retryAfter: windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds) };
      return { allowed: true, retryAfter: 0 };
    } catch {
      return this.fallback.hit(key, limit, windowSeconds);
    }
  }
}

let current: Limiter | null = null;
export function getLimiter(): Limiter {
  if (!current) {
    // lazy import: unit tests that inject a limiter never open a Redis connection
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { connection } = require("../queue") as typeof import("../queue");
    current = new RedisLimiter(connection);
  }
  return current;
}
export function setLimiter(l: Limiter | null) {
  current = l;
}
