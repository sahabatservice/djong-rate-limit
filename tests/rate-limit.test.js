import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  createRateLimiter,
  MemoryStore,
  extractClientIp,
  nodeMiddleware,
  fetchHandler,
} from '../src/index.js';

describe('@djong/rate-limit', () => {
  describe('fixed-window algorithm', () => {
    it('allows requests up to limit, blocks excess, and resets on new window', async () => {
      let time = 1_000_000;
      const limiter = createRateLimiter({
        algorithm: 'fixed-window',
        limit: 3,
        windowMs: 10_000,
        now: () => time,
      });

      const r1 = await limiter.consume('client-a');
      const r2 = await limiter.consume('client-a');
      const r3 = await limiter.consume('client-a');
      const r4 = await limiter.consume('client-a');

      assert.equal(r1.allowed, true);
      assert.equal(r1.remaining, 2);
      assert.equal(r2.allowed, true);
      assert.equal(r2.remaining, 1);
      assert.equal(r3.allowed, true);
      assert.equal(r3.remaining, 0);

      assert.equal(r4.allowed, false);
      assert.equal(r4.remaining, 0);
      assert.ok(r4.retryAfterSec >= 1);

      // Advance past window boundary
      time += 10_000;
      const r5 = await limiter.consume('client-a');
      assert.equal(r5.allowed, true);
      assert.equal(r5.remaining, 2);
    });

    it('supports manual reset(key) and tracks stats()', async () => {
      let time = 1_000_000;
      const limiter = createRateLimiter({
        algorithm: 'fixed-window',
        limit: 1,
        windowMs: 60_000,
        now: () => time,
      });

      await limiter.consume('user-1');
      const blocked = await limiter.consume('user-1');
      assert.equal(blocked.allowed, false);

      assert.deepEqual(limiter.stats(), {
        allowed: 1,
        blocked: 1,
        activeKeys: 1,
      });

      await limiter.reset('user-1');
      assert.equal(limiter.stats().activeKeys, 0);

      const afterReset = await limiter.consume('user-1');
      assert.equal(afterReset.allowed, true);
      assert.equal(limiter.stats().allowed, 2);
    });
  });

  describe('sliding-window algorithm', () => {
    it('applies weighted previous window count across window boundary', async () => {
      // Align start to exact 10s boundary
      let time = 1_000_000;
      const limiter = createRateLimiter({
        algorithm: 'sliding-window',
        limit: 10,
        windowMs: 10_000,
        now: () => time,
      });

      // Consume 8 in window [1_000_000, 1_010_000)
      const first = await limiter.consume('ip-1', 8);
      assert.equal(first.allowed, true);
      assert.equal(first.remaining, 2);

      // Move 25% into next window: previous weight = 0.75 => weighted prev = 8 * 0.75 = 6
      time = 1_012_500;
      const second = await limiter.consume('ip-1', 4);
      assert.equal(second.allowed, true);
      assert.equal(second.remaining, 0);

      // Next request at same time exceeds weighted limit (6 + 4 + 1 = 11 > 10)
      const blocked = await limiter.consume('ip-1', 1);
      assert.equal(blocked.allowed, false);
      assert.ok(blocked.retryAfterSec >= 1);

      // Move to 75% into current window: previous weight = 0.25 => weighted = 8 * 0.25 + 4 = 6
      time = 1_017_500;
      const later = await limiter.consume('ip-1', 4);
      assert.equal(later.allowed, true);
      assert.equal(later.remaining, 0);
    });

    it('drops stale previous window when skipping multiple windows', async () => {
      let time = 1_000_000;
      const limiter = createRateLimiter({
        algorithm: 'sliding-window',
        limit: 5,
        windowMs: 10_000,
        now: () => time,
      });

      await limiter.consume('ip-2', 5);
      // Skip 2 full windows
      time += 25_000;

      const res = await limiter.consume('ip-2', 5);
      assert.equal(res.allowed, true);
      assert.equal(res.remaining, 0);
    });
  });

  describe('token-bucket algorithm', () => {
    it('allows burst up to capacity and refills continuously over time', async () => {
      let time = 500_000;
      const limiter = createRateLimiter({
        algorithm: 'token-bucket',
        burst: 5,
        refillRate: 2, // 2 tokens per second
        now: () => time,
      });

      // Drain full burst of 5
      for (let i = 0; i < 5; i += 1) {
        const res = await limiter.consume('bucket-1');
        assert.equal(res.allowed, true);
        assert.equal(res.limit, 5);
        assert.equal(res.remaining, 4 - i);
      }

      // 6th immediate call is blocked
      const blocked = await limiter.consume('bucket-1');
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.remaining, 0);
      assert.equal(blocked.resetMs, 500);
      assert.equal(blocked.retryAfterSec, 1);

      // Advance 1.5s => +3 tokens
      time += 1_500;
      const afterRefill = await limiter.consume('bucket-1', 3);
      assert.equal(afterRefill.allowed, true);
      assert.equal(afterRefill.remaining, 0);

      // Advance 10s => capped at burst (5), never overflows
      time += 10_000;
      const capped = await limiter.consume('bucket-1', 1);
      assert.equal(capped.allowed, true);
      assert.equal(capped.remaining, 4);
    });
  });

  describe('cost > 1 consumption', () => {
    it('supports weighted request costs and rejects when cost exceeds remaining quota', async () => {
      let time = 1_000_000;
      const limiter = createRateLimiter({
        algorithm: 'fixed-window',
        limit: 10,
        windowMs: 60_000,
        now: () => time,
      });

      const r1 = await limiter.consume('api-key-1', 7);
      assert.equal(r1.allowed, true);
      assert.equal(r1.remaining, 3);

      const r2 = await limiter.consume('api-key-1', 4);
      assert.equal(r2.allowed, false);
      assert.equal(r2.remaining, 3);

      const r3 = await limiter.consume('api-key-1', 3);
      assert.equal(r3.allowed, true);
      assert.equal(r3.remaining, 0);
    });
  });

  describe('IETF RateLimit and Retry-After headers', () => {
    it('emits standard RateLimit-* headers on allow and adds Retry-After on block', async () => {
      let time = 1_000_000;
      const limiter = createRateLimiter({
        algorithm: 'fixed-window',
        limit: 2,
        windowMs: 30_000,
        now: () => time,
      });

      const allowed = await limiter.consume('hdr-key');
      assert.equal(allowed.headers['RateLimit-Limit'], '2');
      assert.equal(allowed.headers['RateLimit-Remaining'], '1');
      assert.ok(Number(allowed.headers['RateLimit-Reset']) > 0);
      assert.equal(allowed.headers['Retry-After'], undefined);

      await limiter.consume('hdr-key');
      const blocked = await limiter.consume('hdr-key');
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.headers['RateLimit-Limit'], '2');
      assert.equal(blocked.headers['RateLimit-Remaining'], '0');
      assert.equal(blocked.headers['Retry-After'], String(blocked.retryAfterSec));
      assert.ok(Number(blocked.headers['Retry-After']) >= 1);
    });
  });

  describe('MemoryStore bounded maxKeys and prune()', () => {
    it('evicts oldest keys when maxKeys is reached to prevent memory exhaustion', async () => {
      let time = 10_000;
      const store = new MemoryStore({ maxKeys: 3, now: () => time });

      await store.set('k1', 1, 60_000);
      await store.set('k2', 2, 60_000);
      await store.set('k3', 3, 60_000);
      assert.equal(store.size, 3);

      // Adding k4 should evict k1 (oldest)
      await store.set('k4', 4, 60_000);
      assert.equal(store.size, 3);
      assert.equal(await store.get('k1'), undefined);
      assert.equal(await store.get('k2'), 2);
      assert.equal(await store.get('k3'), 3);
      assert.equal(await store.get('k4'), 4);
    });

    it('prunes expired entries and returns removed count', async () => {
      let time = 10_000;
      const store = new MemoryStore({ maxKeys: 10, now: () => time });

      await store.set('short-1', 'a', 1_000);
      await store.set('short-2', 'b', 2_000);
      await store.set('long-1', 'c', 60_000);

      time += 2_500;
      const removed = await store.prune();
      assert.equal(removed, 2);
      assert.equal(store.size, 1);
      assert.equal(await store.get('long-1'), 'c');

      await store.clear();
      assert.equal(store.size, 0);
    });

    it('prefers pruning expired entries before evicting live entries when full', async () => {
      let time = 10_000;
      const store = new MemoryStore({ maxKeys: 2, now: () => time });

      await store.set('live', 'keep', 60_000);
      await store.set('expiring', 'drop', 1_000);

      time += 2_000;
      await store.set('new-key', 'added', 60_000);

      assert.equal(store.size, 2);
      assert.equal(await store.get('live'), 'keep');
      assert.equal(await store.get('new-key'), 'added');
      assert.equal(await store.get('expiring'), undefined);
    });
  });

  describe('custom async store adapter', () => {
    it('works seamlessly with an external async RateLimitStore implementation', async () => {
      const backing = new Map();
      let setCalls = 0;
      let getCalls = 0;

      const customStore = {
        async get(key) {
          getCalls += 1;
          await Promise.resolve();
          return backing.get(key);
        },
        async set(key, value) {
          setCalls += 1;
          await Promise.resolve();
          backing.set(key, value);
        },
        async delete(key) {
          await Promise.resolve();
          return backing.delete(key);
        },
      };

      const limiter = createRateLimiter({
        algorithm: 'fixed-window',
        limit: 2,
        windowMs: 60_000,
        store: customStore,
      });

      const r1 = await limiter.consume('tenant-a');
      const r2 = await limiter.consume('tenant-a');
      const r3 = await limiter.consume('tenant-a');

      assert.equal(r1.allowed, true);
      assert.equal(r2.allowed, true);
      assert.equal(r3.allowed, false);
      assert.equal(getCalls, 3);
      assert.equal(setCalls, 2);
      assert.equal(limiter.stats().activeKeys, null);

      await limiter.reset('tenant-a');
      assert.equal(backing.size, 0);
    });
  });

  describe('extractClientIp', () => {
    it('ignores spoofed X-Forwarded-For when peer is untrusted', () => {
      const req = {
        socket: { remoteAddress: '::ffff:203.0.113.50' },
        headers: {
          'x-forwarded-for': '198.51.100.1, 198.51.100.2',
          'x-real-ip': '198.51.100.3',
        },
      };

      const ip = extractClientIp(req, { trustedProxies: ['10.0.0.1'] });
      assert.equal(ip, '203.0.113.50');
    });

    it('honors right-most untrusted hop in X-Forwarded-For when peer is trusted', () => {
      const req = {
        socket: { remoteAddress: '::ffff:10.0.0.1' },
        headers: {
          // Attacker spoofed 1.2.3.4, real client is 198.51.100.42, passed through proxy 10.0.0.2
          'x-forwarded-for': '1.2.3.4, 198.51.100.42, 10.0.0.2',
        },
      };

      const ip = extractClientIp(req, {
        trustedProxies: ['10.0.0.1', '10.0.0.2'],
      });
      assert.equal(ip, '198.51.100.42');
    });

    it('supports Fetch Request objects with trustedProxies predicate', () => {
      const request = new Request('https://example.com/api', {
        headers: {
          'x-forwarded-for': '9.9.9.9, 198.51.100.99, 10.0.0.5',
        },
      });

      const untrusted = extractClientIp(request, {
        remoteAddress: '203.0.113.7',
        trustedProxies: (ip) => ip.startsWith('10.0.0.'),
      });
      assert.equal(untrusted, '203.0.113.7');

      const trusted = extractClientIp(request, {
        remoteAddress: '10.0.0.1',
        trustedProxies: (ip) => ip.startsWith('10.0.0.'),
      });
      assert.equal(trusted, '198.51.100.99');
    });

    it('falls back to X-Real-IP when trusted and X-Forwarded-For is absent', () => {
      const req = {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-real-ip': '198.51.100.77' },
      };

      const ip = extractClientIp(req, { trustedProxies: ['127.0.0.1'] });
      assert.equal(ip, '198.51.100.77');
    });
  });

  describe('nodeMiddleware integration with node:http', () => {
    it('returns 200 within limit and 429 with Retry-After once exceeded', async () => {
      const limiter = createRateLimiter({
        algorithm: 'fixed-window',
        limit: 2,
        windowMs: 60_000,
      });

      const middleware = nodeMiddleware(limiter);

      const server = http.createServer((req, res) => {
        middleware(req, res, (err) => {
          if (err) {
            res.statusCode = 500;
            res.end('Internal Error');
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
        });
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/test`;

      try {
        const res1 = await fetch(url);
        assert.equal(res1.status, 200);
        assert.equal(res1.headers.get('ratelimit-limit'), '2');
        assert.equal(res1.headers.get('ratelimit-remaining'), '1');

        const res2 = await fetch(url);
        assert.equal(res2.status, 200);
        assert.equal(res2.headers.get('ratelimit-remaining'), '0');

        const res3 = await fetch(url);
        assert.equal(res3.status, 429);
        assert.ok(Number(res3.headers.get('retry-after')) >= 1);
        const body = await res3.json();
        assert.equal(body.error, 'Too Many Requests');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('fetchHandler integration', () => {
    it('wraps Fetch API handler and returns 200 -> 429 with standard headers', async () => {
      const limiter = createRateLimiter({
        algorithm: 'sliding-window',
        limit: 2,
        windowMs: 60_000,
      });

      const handler = fetchHandler(
        limiter,
        async () => new Response('ok', { status: 200 }),
        {
          keyGenerator: (req) => req.headers.get('x-api-key') ?? 'anon',
        }
      );

      const makeReq = () =>
        new Request('https://api.example.com/v1/items', {
          headers: { 'x-api-key': 'key-123' },
        });

      const r1 = await handler(makeReq());
      assert.equal(r1.status, 200);
      assert.equal(await r1.text(), 'ok');
      assert.equal(r1.headers.get('ratelimit-limit'), '2');
      assert.equal(r1.headers.get('ratelimit-remaining'), '1');

      const r2 = await handler(makeReq());
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('ratelimit-remaining'), '0');

      const r3 = await handler(makeReq());
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);
      const body = await r3.json();
      assert.equal(body.error, 'Too Many Requests');
    });

    it('supports skip predicate to bypass rate limiting', async () => {
      const limiter = createRateLimiter({ limit: 1, windowMs: 60_000 });
      const handler = fetchHandler(
        limiter,
        async () => new Response('healthy', { status: 200 }),
        {
          skip: (req) => new URL(req.url).pathname === '/health',
        }
      );

      for (let i = 0; i < 5; i += 1) {
        const res = await handler(new Request('https://api.example.com/health'));
        assert.equal(res.status, 200);
      }
      assert.equal(limiter.stats().allowed, 0);
    });
  });

  describe('key validation and option bounds', () => {
    it('rejects empty, non-string, and overly long keys', async () => {
      const limiter = createRateLimiter({ maxKeyLength: 16 });

      await assert.rejects(() => limiter.consume(''), TypeError);
      await assert.rejects(() => limiter.consume(null), TypeError);
      await assert.rejects(() => limiter.consume(12345), TypeError);
      await assert.rejects(
        () => limiter.consume('a'.repeat(17)),
        RangeError
      );
      await assert.rejects(() => limiter.reset(''), TypeError);
      await assert.rejects(() => limiter.consume('valid', 0), RangeError);
      await assert.rejects(() => limiter.consume('valid', -2), RangeError);
      await assert.rejects(() => limiter.consume('valid', NaN), RangeError);
    });

    it('rejects invalid limiter and MemoryStore configuration options', () => {
      assert.throws(() => createRateLimiter({ limit: 0 }), RangeError);
      assert.throws(() => createRateLimiter({ limit: -5 }), RangeError);
      assert.throws(() => createRateLimiter({ windowMs: 0 }), RangeError);
      assert.throws(
        () => createRateLimiter({ algorithm: 'leaky-bucket' }),
        RangeError
      );
      assert.throws(() => createRateLimiter({ maxKeyLength: 0 }), RangeError);
      assert.throws(() => createRateLimiter({ refillRate: -1 }), RangeError);
      assert.throws(() => createRateLimiter({ burst: 0 }), RangeError);
      assert.throws(() => new MemoryStore({ maxKeys: 0 }), RangeError);
      assert.throws(() => new MemoryStore({ maxKeys: 1.5 }), RangeError);
    });
  });
});
