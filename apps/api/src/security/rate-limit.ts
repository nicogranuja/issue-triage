/**
 * A small fixed-window rate limiter, in memory.
 *
 * It is per process: N API processes allow N times the limit. That is enough to keep one client
 * from flooding sign-in, the review API, or the webhook's signature check; a deployment with
 * many processes should also limit at its proxy.
 *
 * Clients are keyed by socket address (`request.ip` without `trustProxy`, so `X-Forwarded-For`
 * can't pick the key). IPv6 addresses are keyed by their /64, the block one host usually gets,
 * so rotating addresses inside it doesn't buy more requests, and IPv4-mapped IPv6 addresses
 * count as the IPv4 address.
 */
import { isIPv4, isIPv6 } from 'node:net';

import type { FastifyReply, FastifyRequest } from 'fastify';

export interface RateLimit {
  /** Requests allowed per window. */
  max: number;
  windowMs: number;
}

/** Keys beyond this many share one bucket until their windows end, so memory stays bounded. */
const MAX_KEYS = 10_000;
const OVERFLOW_KEY = '\0overflow';

export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private readonly limit: RateLimit;
  private readonly now: () => number;

  constructor(limit: RateLimit, now: () => number = Date.now) {
    this.limit = limit;
    this.now = now;
  }

  /** Counts one request for `key`. Returns 0 if it is allowed, or the seconds until it is. */
  hit(key: string): number {
    const now = this.now();
    let window = this.windows.get(key);
    if (window && window.resetAt <= now) {
      this.windows.delete(key);
      window = undefined;
    }
    if (!window) {
      if (this.windows.size >= MAX_KEYS) {
        this.sweep(now);
      }
      if (this.windows.size >= MAX_KEYS && key !== OVERFLOW_KEY) {
        return this.hit(OVERFLOW_KEY);
      }
      window = { count: 0, resetAt: now + this.limit.windowMs };
      this.windows.set(key, window);
    }
    window.count += 1;
    return window.count <= this.limit.max
      ? 0
      : Math.max(1, Math.ceil((window.resetAt - now) / 1000));
  }

  private sweep(now: number): void {
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) {
        this.windows.delete(key);
      }
    }
  }
}

/** The client's key: its IPv4 address, or the /64 of its IPv6 address. */
export function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1] && isIPv4(mapped[1])) {
    return mapped[1];
  }
  if (isIPv4(ip)) {
    return ip;
  }
  if (isIPv6(ip)) {
    return `${expandIPv6(ip).slice(0, 4).join(':')}::/64`;
  }
  return ip;
}

/** The 8 groups of an IPv6 address, without a zone, as lowercase hex without leading zeros. */
function expandIPv6(ip: string): string[] {
  const address = ip.split('%')[0] ?? '';
  const [head = '', tail] = address.split('::');
  const toGroups = (part: string): string[] => {
    if (part === '') {
      return [];
    }
    return part.split(':').flatMap((group) => {
      // An embedded IPv4 tail (`::1.2.3.4`) is two groups.
      if (group.includes('.')) {
        const [a = 0, b = 0, c = 0, d = 0] = group.split('.').map(Number);
        return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
      }
      return [parseInt(group, 16).toString(16)];
    });
  };
  const left = toGroups(head);
  const right = tail === undefined ? [] : toGroups(tail);
  const zeros = Array.from({ length: 8 - left.length - right.length }, () => '0');
  return [...left, ...zeros, ...right];
}

/** Sends 429 with `Retry-After`. */
export function tooManyRequests(reply: FastifyReply, retryAfterSeconds: number): FastifyReply {
  return reply
    .code(429)
    .header('retry-after', String(retryAfterSeconds))
    .send({ error: 'Too many requests. Try again later.' });
}

/** An `onRequest` hook that limits each client (by address) to `limit`. */
export function limitByClient(limit: RateLimit) {
  const limiter = new RateLimiter(limit);
  return async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> => {
    const retryAfter = limiter.hit(clientKey(request.ip));
    return retryAfter > 0 ? tooManyRequests(reply, retryAfter) : undefined;
  };
}

export interface RateLimits {
  /** `GET /auth/login`, per client: each one stores a sign-in row for 10 minutes. */
  login: RateLimit;
  /** The review API, per signed-in reviewer (or per client when not signed in). */
  review: RateLimit;
  /** The webhook, per client, checked before the body is read or its signature computed. */
  webhook: RateLimit;
}

export const DEFAULT_RATE_LIMITS: RateLimits = {
  login: { max: 10, windowMs: 60_000 },
  // The keyboard-first UI loads a detail per keypress: a few per second is normal use.
  review: { max: 300, windowMs: 60_000 },
  // Generous: GitHub sends bursts (a bulk relabel is one delivery per issue).
  webhook: { max: 600, windowMs: 60_000 },
};
