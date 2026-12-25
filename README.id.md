# @djong/rate-limit

Pustaka rate limiting dan proteksi penyalahgunaan tanpa dependensi eksternal untuk Node.js 22+, Deno, Bun, dan runtime Web Standards Fetch / Edge.

[English](./README.md)

## Fitur Utama

- **Tanpa dependensi**: Pure ESM tanpa dependensi runtime maupun development.
- **Tiga algoritma**: Weighted `sliding-window` (default), `fixed-window`, dan `token-bucket` (burst + pengisian ulang kontinu).
- **Penyimpanan memori tahan DoS**: `MemoryStore` terbatas dengan `maxKeys`, kedaluwarsa TTL, dan eviksi entri terlama.
- **Kontrak store asinkron**: Antarmuka `RateLimitStore` untuk adaptor Redis, SQLite, atau backend kustom lainnya.
- **Ekstraksi IP anti-spoofing**: `extractClientIp` mengabaikan `X-Forwarded-For` dan `X-Real-IP` kecuali `remoteAddress` termasuk dalam `trustedProxies`, serta memilih hop tidak tepercaya paling kanan.
- **Header standar IETF**: Menghasilkan `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, dan `Retry-After` saat permintaan ditolak.
- **Adaptor runtime**: Tersedia `nodeMiddleware` (Node `http` / Express) dan `fetchHandler` (Web Standards Fetch API).
- **Dukungan TypeScript**: Deklarasi tipe lengkap di `types/index.d.ts`.

## Instalasi

```bash
npm install @djong/rate-limit
```

## Penggunaan Cepat

### Limiter Inti

```js
import { createRateLimiter } from '@djong/rate-limit';

const limiter = createRateLimiter({
  algorithm: 'sliding-window', // 'sliding-window' | 'fixed-window' | 'token-bucket'
  limit: 100,
  windowMs: 60_000,
});

const result = await limiter.consume('ip-klien-atau-api-key');

if (!result.allowed) {
  console.log(`Ditolak. Coba lagi dalam ${result.retryAfterSec} detik`);
}
```

### Token Bucket (Burst + Refill Rate)

```js
import { createRateLimiter } from '@djong/rate-limit';

const limiter = createRateLimiter({
  algorithm: 'token-bucket',
  burst: 20,
  refillRate: 5, // 5 token per detik
});

// Konsumsi biaya lebih tinggi untuk endpoint berat
const result = await limiter.consume('user:42', 3);
```

### Middleware Node.js `http` / Express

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

### Ekstraksi IP Klien yang Aman

```js
import { extractClientIp } from '@djong/rate-limit';

// Peer yang tidak tepercaya tidak dapat memalsukan X-Forwarded-For
const ip = extractClientIp(req, {
  trustedProxies: ['10.0.0.1', '10.0.0.2'],
});
```

## Pengujian

```bash
npm test
```

## Lisensi

MIT
