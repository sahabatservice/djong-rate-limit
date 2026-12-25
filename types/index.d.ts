/**
 * Storage contract for rate limiter backends (in-memory, Redis, SQLite, etc.).
 */
export interface RateLimitStore {
  /** Retrieve stored state for a key, or `undefined` if missing or expired. */
  get(key: string): Promise<unknown> | unknown;
  /** Persist state for a key with a TTL in milliseconds. */
  set(key: string, value: unknown, ttlMs: number): Promise<void> | void;
  /** Remove state for a key. */
  delete(key: string): Promise<boolean> | boolean;
  /** Optional: remove all stored entries. */
  clear?(): Promise<void> | void;
  /** Optional: remove expired entries and return the count removed. */
  prune?(): Promise<number> | number;
  /** Optional: current number of stored entries. */
  readonly size?: number;
}

/**
 * Options for configuring {@link MemoryStore}.
 */
export interface MemoryStoreOptions {
  /** Maximum number of distinct keys retained in memory before evicting oldest entries. Defaults to `10000`. */
  maxKeys?: number;
  /** Clock function returning current Unix timestamp in milliseconds. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Bounded in-memory key-value store with TTL expiration and oldest-entry eviction.
 */
export declare class MemoryStore implements RateLimitStore {
  constructor(options?: MemoryStoreOptions);
  /** Current number of stored entries. */
  readonly size: number;
  /** Maximum number of keys permitted in the store. */
  readonly maxKeys: number;
  /** Retrieve the stored value for a key if it exists and has not expired. */
  get(key: string): Promise<unknown>;
  /** Store a value under `key` with a relative TTL in milliseconds. */
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
  /** Delete a single key from the store. */
  delete(key: string): Promise<boolean>;
  /** Remove all entries from the store. */
  clear(): Promise<void>;
  /** Remove all expired entries from the store and return the count removed. */
  prune(): Promise<number>;
}

/**
 * Trusted proxy specification: an iterable of IP addresses or a predicate function.
 */
export type TrustedProxies = Iterable<string> | ((ip: string) => boolean);

/**
 * Options for extracting a client IP address from an incoming request.
 */
export interface ExtractClientIpOptions {
  /** Trusted proxy IP addresses or predicate function. Defaults to `[]`. */
  trustedProxies?: TrustedProxies;
  /** Explicit peer socket IP (useful in Fetch/Edge runtimes where `Request` lacks a socket). */
  remoteAddress?: string;
  /** Value returned when no client IP can be determined. Defaults to `'unknown'`. */
  fallback?: string;
}

/**
 * Safely extract the client IP address from a Node.js `IncomingMessage` or Fetch API `Request`.
 */
export declare function extractClientIp(
  req: unknown,
  options?: ExtractClientIpOptions
): string;

/**
 * Supported rate-limiting algorithm identifiers.
 */
export type RateLimitAlgorithm =
  | 'sliding-window'
  | 'fixed-window'
  | 'token-bucket';

/**
 * Configuration options for {@link createRateLimiter}.
 */
export interface RateLimiterOptions {
  /** Maximum requests allowed per window (or default bucket capacity for `token-bucket`). Defaults to `100`. */
  limit?: number;
  /** Window duration in milliseconds. Defaults to `60000`. */
  windowMs?: number;
  /** Rate limiting algorithm. Defaults to `'sliding-window'`. */
  algorithm?: RateLimitAlgorithm;
  /** Tokens refilled per second for `token-bucket`. Defaults to `limit / (windowMs / 1000)`. */
  refillRate?: number;
  /** Maximum bucket capacity for `token-bucket`. Defaults to `limit`. */
  burst?: number;
  /** Custom storage backend. Defaults to bounded {@link MemoryStore}. */
  store?: RateLimitStore;
  /** Maximum keys for the default {@link MemoryStore}. Defaults to `10000`. */
  maxKeys?: number;
  /** Maximum permitted key length in characters. Defaults to `256`. */
  maxKeyLength?: number;
  /** Key prefix written to the backing store. Defaults to `'rl:'`. */
  prefix?: string;
  /** Clock function returning Unix timestamp in milliseconds. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Result returned by `limiter.consume(key, cost)`.
 */
export interface RateLimitResult {
  /** Whether the request is permitted. */
  allowed: boolean;
  /** Effective request/token limit. */
  limit: number;
  /** Remaining requests/tokens in the current window or bucket. */
  remaining: number;
  /** Milliseconds until the window resets or the bucket refills. */
  resetMs: number;
  /** Recommended wait time in seconds (`0` when allowed, `>= 1` when blocked). */
  retryAfterSec: number;
  /** Standard IETF `RateLimit-*` headers (plus `Retry-After` when blocked). */
  headers: Record<string, string>;
}

/**
 * Runtime statistics returned by `limiter.stats()`.
 */
export interface RateLimitStats {
  /** Total allowed consume calls. */
  allowed: number;
  /** Total blocked consume calls. */
  blocked: number;
  /** Number of active keys in the backing store, or `null` if unavailable. */
  activeKeys: number | null;
}

/**
 * Rate limiter instance returned by {@link createRateLimiter}.
 */
export interface RateLimiter {
  /** Consume quota for the given key. */
  consume(key: string, cost?: number): Promise<RateLimitResult>;
  /** Reset all stored rate-limit state for the given key. */
  reset(key: string): Promise<void>;
  /** Return cumulative allow/block counters and active key count. */
  stats(): RateLimitStats;
}

/**
 * Create a rate limiter supporting sliding-window, fixed-window, and token-bucket algorithms.
 */
export declare function createRateLimiter(
  options?: RateLimiterOptions
): RateLimiter;

/**
 * Options for {@link nodeMiddleware}.
 */
export interface NodeMiddlewareOptions<TReq = unknown, TRes = unknown> {
  /** Function that derives the rate-limit key from a request. */
  keyGenerator?: (req: TReq) => Promise<string> | string;
  /** Request cost (fixed number or function). Defaults to `1`. */
  cost?: number | ((req: TReq) => Promise<number> | number);
  /** Trusted proxies forwarded to {@link extractClientIp}. */
  trustedProxies?: TrustedProxies;
  /** Predicate returning `true` to bypass rate limiting. */
  skip?: (req: TReq) => Promise<boolean> | boolean;
  /** Whether to attach `RateLimit-*` and `Retry-After` headers. Defaults to `true`. */
  headers?: boolean;
  /** Custom handler invoked when a request is rate-limited. */
  onLimitReached?: (
    req: TReq,
    res: TRes,
    result: RateLimitResult
  ) => Promise<void> | void;
}

/**
 * Create a Node.js `http` / Express-compatible middleware from a rate limiter.
 */
export declare function nodeMiddleware<TReq = unknown, TRes = unknown>(
  limiter: RateLimiter,
  opts?: NodeMiddlewareOptions<TReq, TRes>
): (req: TReq, res: TRes, next?: (err?: unknown) => void) => Promise<void>;

/**
 * Options for {@link fetchHandler}.
 */
export interface FetchHandlerOptions {
  /** Function that derives the rate-limit key from a Fetch `Request`. */
  keyGenerator?: (request: Request) => Promise<string> | string;
  /** Request cost (fixed number or function). Defaults to `1`. */
  cost?: number | ((request: Request) => Promise<number> | number);
  /** Trusted proxies forwarded to {@link extractClientIp}. */
  trustedProxies?: TrustedProxies;
  /** Predicate returning `true` to bypass rate limiting. */
  skip?: (request: Request) => Promise<boolean> | boolean;
  /** Whether to attach `RateLimit-*` and `Retry-After` headers. Defaults to `true`. */
  headers?: boolean;
  /** Custom handler invoked when a request is rate-limited. */
  onLimitReached?: (
    request: Request,
    result: RateLimitResult
  ) => Promise<Response> | Response;
}

/**
 * Wrap a Web Standards Fetch API handler with rate limiting.
 */
export declare function fetchHandler<TArgs extends unknown[] = []>(
  limiter: RateLimiter,
  handler: (request: Request, ...args: TArgs) => Promise<Response> | Response,
  opts?: FetchHandlerOptions
): (request: Request, ...args: TArgs) => Promise<Response>;
