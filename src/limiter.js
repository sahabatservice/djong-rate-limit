import { MemoryStore } from './store.js';
import { extractClientIp } from './ip.js';

const VALID_ALGORITHMS = new Set([
  'sliding-window',
  'fixed-window',
  'token-bucket',
]);

/**
 * Supported rate-limiting algorithm identifiers.
 *
 * @typedef {'sliding-window' | 'fixed-window' | 'token-bucket'} RateLimitAlgorithm
 */

/**
 * Configuration options for {@link createRateLimiter}.
 *
 * @typedef {object} RateLimiterOptions
 * @property {number} [limit=100] Maximum requests allowed per window (or default bucket capacity for `token-bucket`).
 * @property {number} [windowMs=60000] Window duration in milliseconds.
 * @property {RateLimitAlgorithm} [algorithm='sliding-window'] Rate limiting algorithm.
 * @property {number} [refillRate] Tokens refilled per second for `token-bucket` (defaults to `limit / (windowMs / 1000)`).
 * @property {number} [burst] Maximum bucket capacity for `token-bucket` (defaults to `limit`).
 * @property {import('./store.js').RateLimitStore} [store] Custom async/sync storage backend (defaults to bounded {@link MemoryStore}).
 * @property {number} [maxKeys=10000] Maximum keys for the default {@link MemoryStore}.
 * @property {number} [maxKeyLength=256] Maximum permitted key length in characters.
 * @property {string} [prefix='rl:'] Key prefix written to the backing store.
 * @property {() => number} [now=Date.now] Clock function returning Unix timestamp in milliseconds.
 */

/**
 * Result returned by `limiter.consume(key, cost)`.
 *
 * @typedef {object} RateLimitResult
 * @property {boolean} allowed Whether the request is permitted.
 * @property {number} limit Effective request/token limit.
 * @property {number} remaining Remaining requests/tokens in the current window or bucket.
 * @property {number} resetMs Milliseconds until the window resets or the bucket refills.
 * @property {number} retryAfterSec Recommended wait time in seconds (`0` when allowed, `>= 1` when blocked).
 * @property {Record<string, string>} headers Standard IETF `RateLimit-*` headers (plus `Retry-After` when blocked).
 */

/**
 * Runtime statistics returned by `limiter.stats()`.
 *
 * @typedef {object} RateLimitStats
 * @property {number} allowed Total allowed consume calls.
 * @property {number} blocked Total blocked consume calls.
 * @property {number | null} activeKeys Number of active keys in the backing store, or `null` if unavailable.
 */

/**
 * Rate limiter instance returned by {@link createRateLimiter}.
 *
 * @typedef {object} RateLimiter
 * @property {(key: string, cost?: number) => Promise<RateLimitResult>} consume Consume tokens/quota for `key`.
 * @property {(key: string) => Promise<void>} reset Clear rate-limit state for `key`.
 * @property {() => RateLimitStats} stats Return cumulative allow/block counters and active key count.
 */

/**
 * Middleware options for {@link nodeMiddleware} and {@link fetchHandler}.
 *
 * @typedef {object} AdapterOptions
 * @property {(req: any) => Promise<string> | string} [keyGenerator] Function that derives the rate-limit key from a request.
 * @property {number | ((req: any) => Promise<number> | number)} [cost=1] Request cost (fixed number or function).
 * @property {Iterable<string> | ((ip: string) => boolean)} [trustedProxies=[]] Trusted proxies forwarded to {@link extractClientIp}.
 * @property {(req: any) => Promise<boolean> | boolean} [skip] Predicate returning `true` to bypass rate limiting.
 * @property {boolean} [headers=true] Whether to attach `RateLimit-*` and `Retry-After` response headers.
 * @property {Function} [onLimitReached] Custom handler invoked when a request is rate-limited.
 */

/**
 * Build standard IETF RateLimit headers for a consume result.
 *
 * @param {number} limit Effective limit.
 * @param {number} remaining Remaining quota.
 * @param {number} resetMs Milliseconds until reset.
 * @param {boolean} allowed Whether the request was allowed.
 * @param {number} retryAfterSec Retry-After seconds when blocked.
 * @returns {Record<string, string>}
 */
function buildHeaders(limit, remaining, resetMs, allowed, retryAfterSec) {
  /** @type {Record<string, string>} */
  const headers = {
    'RateLimit-Limit': String(limit),
    'RateLimit-Remaining': String(remaining),
    'RateLimit-Reset': String(Math.max(0, Math.ceil(resetMs / 1000))),
  };

  if (!allowed) {
    headers['Retry-After'] = String(retryAfterSec);
  }

  return headers;
}

/**
 * Validate a rate-limit key against type, emptiness, and maximum length bounds.
 *
 * @param {unknown} key Key to validate.
 * @param {number} maxKeyLength Maximum allowed key length.
 * @returns {string}
 */
function validateKey(key, maxKeyLength) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('Rate limit key must be a non-empty string.');
  }
  if (key.length > maxKeyLength) {
    throw new RangeError(
      `Rate limit key exceeds maxKeyLength (${key.length} > ${maxKeyLength}).`
    );
  }
  return key;
}

/**
 * Create a rate limiter supporting sliding-window, fixed-window, and token-bucket algorithms.
 *
 * @param {RateLimiterOptions} [options] Rate limiter configuration.
 * @returns {RateLimiter}
 */
export function createRateLimiter(options = {}) {
  const {
    limit = 100,
    windowMs = 60_000,
    algorithm = 'sliding-window',
    refillRate,
    burst,
    store,
    maxKeys = 10_000,
    maxKeyLength = 256,
    prefix = 'rl:',
    now = Date.now,
  } = options;

  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    throw new RangeError('limit must be a positive finite number.');
  }
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('windowMs must be a positive finite number.');
  }
  if (!VALID_ALGORITHMS.has(algorithm)) {
    throw new RangeError(
      `Unsupported algorithm "${String(algorithm)}". Expected one of: sliding-window, fixed-window, token-bucket.`
    );
  }
  if (!Number.isInteger(maxKeyLength) || maxKeyLength < 1) {
    throw new RangeError('maxKeyLength must be a positive integer.');
  }
  if (typeof prefix !== 'string') {
    throw new TypeError('prefix must be a string.');
  }
  if (typeof now !== 'function') {
    throw new TypeError('now must be a function returning a timestamp in milliseconds.');
  }

  const effectiveBurst = burst ?? limit;
  if (
    typeof effectiveBurst !== 'number' ||
    !Number.isFinite(effectiveBurst) ||
    effectiveBurst <= 0
  ) {
    throw new RangeError('burst must be a positive finite number.');
  }

  const effectiveRefillRate = refillRate ?? limit / (windowMs / 1000);
  if (
    typeof effectiveRefillRate !== 'number' ||
    !Number.isFinite(effectiveRefillRate) ||
    effectiveRefillRate <= 0
  ) {
    throw new RangeError('refillRate must be a positive finite number.');
  }

  const backingStore = store ?? new MemoryStore({ maxKeys, now });

  let allowedCount = 0;
  let blockedCount = 0;

  /**
   * Evaluate fixed-window algorithm for a prefixed key.
   *
   * @param {string} storageKey Prefixed storage key.
   * @param {number} cost Quota cost.
   * @param {number} timestamp Current timestamp in ms.
   * @returns {Promise<RateLimitResult>}
   */
  async function consumeFixedWindow(storageKey, cost, timestamp) {
    const windowStart = Math.floor(timestamp / windowMs) * windowMs;
    const resetMs = Math.max(0, windowStart + windowMs - timestamp);

    const state = await backingStore.get(storageKey);
    const currentCount =
      state && state.windowStart === windowStart ? state.count : 0;

    if (currentCount + cost <= limit) {
      const nextCount = currentCount + cost;
      const remaining = Math.max(0, Math.floor(limit - nextCount));
      await backingStore.set(
        storageKey,
        { windowStart, count: nextCount },
        Math.max(1, resetMs)
      );
      return {
        allowed: true,
        limit,
        remaining,
        resetMs,
        retryAfterSec: 0,
        headers: buildHeaders(limit, remaining, resetMs, true, 0),
      };
    }

    const remaining = Math.max(0, Math.floor(limit - currentCount));
    const retryAfterSec = Math.max(1, Math.ceil(resetMs / 1000));
    return {
      allowed: false,
      limit,
      remaining,
      resetMs,
      retryAfterSec,
      headers: buildHeaders(limit, remaining, resetMs, false, retryAfterSec),
    };
  }

  /**
   * Evaluate weighted sliding-window counter algorithm for a prefixed key.
   *
   * @param {string} storageKey Prefixed storage key.
   * @param {number} cost Quota cost.
   * @param {number} timestamp Current timestamp in ms.
   * @returns {Promise<RateLimitResult>}
   */
  async function consumeSlidingWindow(storageKey, cost, timestamp) {
    const currentWindowStart = Math.floor(timestamp / windowMs) * windowMs;
    const previousWindowStart = currentWindowStart - windowMs;
    const elapsedInCurrent = timestamp - currentWindowStart;
    const previousWeight = (windowMs - elapsedInCurrent) / windowMs;
    const resetMs = Math.max(0, currentWindowStart + windowMs - timestamp);

    const state = await backingStore.get(storageKey);

    let prevCount = 0;
    let currCount = 0;

    if (state) {
      if (state.windowStart === currentWindowStart) {
        currCount = state.count;
        prevCount =
          state.prevWindowStart === previousWindowStart ? state.prevCount : 0;
      } else if (state.windowStart === previousWindowStart) {
        prevCount = state.count;
        currCount = 0;
      }
    }

    const weightedCount = prevCount * previousWeight + currCount;

    if (weightedCount + cost <= limit) {
      const nextCurrCount = currCount + cost;
      const nextWeighted = prevCount * previousWeight + nextCurrCount;
      const remaining = Math.max(0, Math.floor(limit - nextWeighted));

      await backingStore.set(
        storageKey,
        {
          windowStart: currentWindowStart,
          count: nextCurrCount,
          prevWindowStart: previousWindowStart,
          prevCount,
        },
        windowMs * 2
      );

      return {
        allowed: true,
        limit,
        remaining,
        resetMs,
        retryAfterSec: 0,
        headers: buildHeaders(limit, remaining, resetMs, true, 0),
      };
    }

    const remaining = Math.max(0, Math.floor(limit - weightedCount));

    let retryMs = resetMs;
    if (prevCount > 0 && currCount + cost <= limit) {
      const allowedPrevWeight = (limit - currCount - cost) / prevCount;
      const elapsedNeeded = windowMs * (1 - allowedPrevWeight);
      retryMs = Math.max(0, elapsedNeeded - elapsedInCurrent);
    }

    const retryAfterSec = Math.max(1, Math.ceil((retryMs > 0 ? retryMs : resetMs) / 1000));
    return {
      allowed: false,
      limit,
      remaining,
      resetMs,
      retryAfterSec,
      headers: buildHeaders(limit, remaining, resetMs, false, retryAfterSec),
    };
  }

  /**
   * Evaluate token-bucket algorithm for a prefixed key.
   *
   * @param {string} storageKey Prefixed storage key.
   * @param {number} cost Tokens to consume.
   * @param {number} timestamp Current timestamp in ms.
   * @returns {Promise<RateLimitResult>}
   */
  async function consumeTokenBucket(storageKey, cost, timestamp) {
    const ratePerMs = effectiveRefillRate / 1000;
    const ttlMs = Math.max(1000, Math.ceil((effectiveBurst / ratePerMs) * 2));

    const state = await backingStore.get(storageKey);

    let tokens = effectiveBurst;
    if (state) {
      const elapsed = Math.max(0, timestamp - state.lastRefill);
      tokens = Math.min(effectiveBurst, state.tokens + elapsed * ratePerMs);
    }

    if (tokens >= cost) {
      tokens -= cost;
      const remaining = Math.max(0, Math.floor(tokens));
      const missing = effectiveBurst - tokens;
      const resetMs = missing <= 0 ? 0 : Math.ceil(missing / ratePerMs);

      await backingStore.set(
        storageKey,
        { tokens, lastRefill: timestamp },
        ttlMs
      );

      return {
        allowed: true,
        limit: effectiveBurst,
        remaining,
        resetMs,
        retryAfterSec: 0,
        headers: buildHeaders(effectiveBurst, remaining, resetMs, true, 0),
      };
    }

    const remaining = Math.max(0, Math.floor(tokens));
    const deficit = cost - tokens;
    const waitMs = Math.ceil(deficit / ratePerMs);
    const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));

    await backingStore.set(
      storageKey,
      { tokens, lastRefill: timestamp },
      ttlMs
    );

    return {
      allowed: false,
      limit: effectiveBurst,
      remaining,
      resetMs: waitMs,
      retryAfterSec,
      headers: buildHeaders(effectiveBurst, remaining, waitMs, false, retryAfterSec),
    };
  }

  return {
    /**
     * Consume quota for the given key.
     *
     * @param {string} key Identifier for the client or resource bucket.
     * @param {number} [cost=1] Amount of quota/tokens to consume.
     * @returns {Promise<RateLimitResult>}
     */
    async consume(key, cost = 1) {
      validateKey(key, maxKeyLength);

      if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) {
        throw new RangeError('cost must be a positive finite number.');
      }

      const storageKey = `${prefix}${key}`;
      const timestamp = now();

      let result;
      if (algorithm === 'fixed-window') {
        result = await consumeFixedWindow(storageKey, cost, timestamp);
      } else if (algorithm === 'token-bucket') {
        result = await consumeTokenBucket(storageKey, cost, timestamp);
      } else {
        result = await consumeSlidingWindow(storageKey, cost, timestamp);
      }

      if (result.allowed) {
        allowedCount += 1;
      } else {
        blockedCount += 1;
      }

      return result;
    },

    /**
     * Reset all stored rate-limit state for the given key.
     *
     * @param {string} key Identifier to reset.
     * @returns {Promise<void>}
     */
    async reset(key) {
      validateKey(key, maxKeyLength);
      await backingStore.delete(`${prefix}${key}`);
    },

    /**
     * Return cumulative statistics for this rate limiter instance.
     *
     * @returns {RateLimitStats}
     */
    stats() {
      const activeKeys =
        typeof backingStore.size === 'number' ? backingStore.size : null;
      return {
        allowed: allowedCount,
        blocked: blockedCount,
        activeKeys,
      };
    },
  };
}

/**
 * Create a Node.js `http` / Express-compatible middleware from a rate limiter.
 *
 * @param {RateLimiter} limiter Rate limiter instance created by {@link createRateLimiter}.
 * @param {AdapterOptions} [opts] Middleware options.
 * @returns {(req: any, res: any, next?: (err?: any) => void) => Promise<void>}
 */
export function nodeMiddleware(limiter, opts = {}) {
  const {
    trustedProxies = [],
    keyGenerator = (req) => extractClientIp(req, { trustedProxies }),
    cost = 1,
    skip,
    headers = true,
    onLimitReached,
  } = opts;

  return async function rateLimitMiddleware(req, res, next) {
    try {
      if (skip && (await skip(req))) {
        if (typeof next === 'function') {
          next();
        }
        return;
      }

      const key = await keyGenerator(req);
      const reqCost = typeof cost === 'function' ? await cost(req) : cost;
      const result = await limiter.consume(key, reqCost);

      if (headers !== false) {
        for (const [headerName, headerValue] of Object.entries(result.headers)) {
          res.setHeader(headerName, headerValue);
        }
      }

      if (!result.allowed) {
        if (typeof onLimitReached === 'function') {
          await onLimitReached(req, res, result);
          return;
        }

        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: 'Too Many Requests',
            retryAfter: result.retryAfterSec,
          })
        );
        return;
      }

      if (typeof next === 'function') {
        next();
      }
    } catch (err) {
      if (typeof next === 'function') {
        next(err);
        return;
      }
      throw err;
    }
  };
}

/**
 * Wrap a Web Standards Fetch API handler (`(request) => Response | Promise<Response>`)
 * with rate limiting.
 *
 * @param {RateLimiter} limiter Rate limiter instance created by {@link createRateLimiter}.
 * @param {(request: Request, ...args: any[]) => Promise<Response> | Response} handler Downstream Fetch handler.
 * @param {AdapterOptions} [opts] Adapter options.
 * @returns {(request: Request, ...args: any[]) => Promise<Response>}
 */
export function fetchHandler(limiter, handler, opts = {}) {
  const {
    trustedProxies = [],
    keyGenerator = (request) => extractClientIp(request, { trustedProxies }),
    cost = 1,
    skip,
    headers = true,
    onLimitReached,
  } = opts;

  return async function rateLimitedFetchHandler(request, ...rest) {
    if (skip && (await skip(request))) {
      return handler(request, ...rest);
    }

    const key = await keyGenerator(request);
    const reqCost = typeof cost === 'function' ? await cost(request) : cost;
    const result = await limiter.consume(key, reqCost);

    if (!result.allowed) {
      if (typeof onLimitReached === 'function') {
        return onLimitReached(request, result);
      }

      const responseHeaders = new Headers({
        'Content-Type': 'application/json; charset=utf-8',
      });
      if (headers !== false) {
        for (const [headerName, headerValue] of Object.entries(result.headers)) {
          responseHeaders.set(headerName, headerValue);
        }
      }

      return new Response(
        JSON.stringify({
          error: 'Too Many Requests',
          retryAfter: result.retryAfterSec,
        }),
        {
          status: 429,
          headers: responseHeaders,
        }
      );
    }

    const response = await handler(request, ...rest);

    if (headers === false) {
      return response;
    }

    const mergedHeaders = new Headers(response.headers);
    for (const [headerName, headerValue] of Object.entries(result.headers)) {
      mergedHeaders.set(headerName, headerValue);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: mergedHeaders,
    });
  };
}
