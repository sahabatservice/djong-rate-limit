# @djong/rate-limit

Zero-dependency rate limiting and abuse protection library for Node.js 22+, Deno, Bun, and Web Standards Fetch / Edge runtimes.

[Bahasa Indonesia](./README.id.md)

## Features

- **Zero dependencies**: Pure ESM with no external runtime or development dependencies.
- **Three algorithms**: Weighted `sliding-window` (default), `fixed-window`, and `token-bucket` (burst + continuous refill).
- **DoS-safe memory store**: Bounded `MemoryStore` with configurable `maxKeys`, TTL expiration, and oldest-entry eviction.
- **Pluggable storage**: Async `RateLimitStore` contract for Redis, SQLite, or any external backend.
- **Spoof-resistant IP extraction**: `extractClientIp` ignores `X-Forwarded-For` and `X-Real-IP` unless the peer `remoteAddress` matches `trustedProxies`, and selects the right-most untrusted hop.
- **Standard IETF headers**: Emits `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `Retry-After` when blocked.
- **Runtime adapters**: Built-in `nodeMiddleware` (Node `http` / Express) and `fetchHandler` (Web Standards Fetch API).
- **TypeScript ready**: Full type declarations in `types/index.d.ts`.

## Installation

```bash
npm install @djong/rate-limit
```

## Quick Start

### Core Limiter

```js
import { createRateLimiter } from '@djong/rate-limit';

const limiter = createRateLimiter({
  algorithm: 'sliding-window', // 'sliding-window' | 'fixed-window' | 'token-bucket'
  limit: 100,
  windowMs: 60_000,
});

const result = await limiter.consume('client-ip-or-api-key');

if (!result.allowed) {
  console.log(`Blocked. Retry after ${result.retryAfterSec}s`);
}
```

### Token Bucket (Burst + Refill Rate)

```js
import { createRateLimiter } from '@djong/rate-limit';

const limiter = createRateLimiter({
  algorithm: 'token-bucket',
  burst: 20,
  refillRate: 5, // 5 tokens per second
});

// Consume custom cost for expensive endpoints
const result = await limiter.consume('user:42', 3);
```

### Node.js `http` / Express Middleware

```js
import http from 'node:http';
import { createRateLimiter, nodeMiddleware } from '@djong/rate-limit';

const limiter = createRateLimiter({ limit: 60, windowMs: 60_000 });
const rateLimit = nodeMiddleware(limiter, {
  trustedProxies: ['127.0.0.1'],
});

const server = http.createServer((req, res) => {
  rateLimit(req, res, () => {
    res.statusCode = 200;
    res.end('OK');
  });
});

server.listen(3000);
```

### Fetch API / Edge Handler

```js
import { createRateLimiter, fetchHandler } from '@djong/rate-limit';

const limiter = createRateLimiter({ limit: 100, windowMs: 60_000 });

export default {
  fetch: fetchHandler(
    limiter,
    async (request) => new Response('OK', { status: 200 }),
    {
      keyGenerator: (req) => req.headers.get('x-api-key') ?? 'anonymous',
    }
  ),
};
```

### Safe Client IP Extraction

```js
import { extractClientIp } from '@djong/rate-limit';

// Untrusted peers cannot spoof X-Forwarded-For
const ip = extractClientIp(req, {
  trustedProxies: ['10.0.0.1', '10.0.0.2'],
});
```

### Custom Async Store (Redis / SQLite)

```js
import { createRateLimiter } from '@djong/rate-limit';

const customStore = {
  async get(key) { /* ... */ },
  async set(key, value, ttlMs) { /* ... */ },
  async delete(key) { /* ... */ },
};

const limiter = createRateLimiter({
  limit: 100,
  windowMs: 60_000,
  store: customStore,
});
```

## API Reference

### `createRateLimiter(options?)`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `limit` | `number` | `100` | Maximum quota per window (or default bucket capacity). |
| `windowMs` | `number` | `60000` | Window duration in milliseconds. |
| `algorithm` | `'sliding-window' \| 'fixed-window' \| 'token-bucket'` | `'sliding-window'` | Rate limiting algorithm. |
| `burst` | `number` | `limit` | Maximum token capacity for `token-bucket`. |
| `refillRate` | `number` | `limit / (windowMs / 1000)` | Tokens refilled per second for `token-bucket`. |
| `store` | `RateLimitStore` | `new MemoryStore()` | Storage backend. |
| `maxKeys` | `number` | `10000` | Maximum keys for the default `MemoryStore`. |
| `maxKeyLength` | `number` | `256` | Maximum key length in characters. |
| `prefix` | `string` | `'rl:'` | Storage key prefix. |
| `now` | `() => number` | `Date.now` | Clock function in milliseconds. |

Methods on the returned limiter:

- `consume(key, cost = 1)` -> `Promise<{ allowed, limit, remaining, resetMs, retryAfterSec, headers }>`
- `reset(key)` -> `Promise<void>`
- `stats()` -> `{ allowed, blocked, activeKeys }`

### `MemoryStore`

- `new MemoryStore({ maxKeys = 10000, now = Date.now })`
- `get(key)`, `set(key, value, ttlMs)`, `delete(key)`, `clear()`, `prune()`, `size`, `maxKeys`

### `extractClientIp(req, options?)`

- `options.trustedProxies`: `Iterable<string> | ((ip: string) => boolean)`
- `options.remoteAddress`: optional explicit peer IP for Fetch/Edge runtimes
- `options.fallback`: fallback string when IP is unavailable (default `'unknown'`)

### `nodeMiddleware(limiter, opts?)` and `fetchHandler(limiter, handler, opts?)`

- `keyGenerator`, `cost`, `trustedProxies`, `skip`, `headers`, `onLimitReached`

## Testing

```bash
npm test
```

## License

MIT
