/**
 * Options for extracting a client IP address from an incoming request.
 *
 * @typedef {object} ExtractClientIpOptions
 * @property {Iterable<string> | ((ip: string) => boolean)} [trustedProxies=[]] Trusted proxy IP addresses or predicate function.
 * @property {string} [remoteAddress] Explicit peer socket IP (useful in Fetch/Edge runtimes where `Request` lacks a socket).
 * @property {string} [fallback='unknown'] Value returned when no client IP can be determined.
 */

/**
 * Normalize an IP string by trimming whitespace, stripping IPv4-mapped IPv6 prefixes
 * (`::ffff:`), and removing optional port suffixes.
 *
 * @param {string} raw Raw IP address string.
 * @returns {string} Normalized IP address string, or empty string if invalid.
 */
function normalizeIp(raw) {
  if (typeof raw !== 'string') {
    return '';
  }

  let ip = raw.trim();
  if (!ip) {
    return '';
  }

  // Handle bracketed IPv6 with optional port: [::1]:8080 -> ::1
  if (ip.startsWith('[')) {
    const endBracket = ip.indexOf(']');
    if (endBracket !== -1) {
      ip = ip.slice(1, endBracket);
    }
  } else if (ip.includes('.') && ip.includes(':')) {
    // Strip IPv4-mapped IPv6 prefix or IPv4:port
    if (ip.toLowerCase().startsWith('::ffff:')) {
      ip = ip.slice(7);
    } else if (ip.indexOf(':') === ip.lastIndexOf(':')) {
      ip = ip.slice(0, ip.indexOf(':'));
    }
  }

  if (ip.toLowerCase().startsWith('::ffff:')) {
    ip = ip.slice(7);
  }

  return ip.trim().toLowerCase();
}

/**
 * Read a header value case-insensitively from either a Fetch `Request` or Node `IncomingMessage`.
 *
 * @param {any} req Incoming request object.
 * @param {string} name Lowercase header name.
 * @returns {string} Header value as a single string, or empty string if absent.
 */
function readHeader(req, name) {
  if (!req || !req.headers) {
    return '';
  }

  if (typeof req.headers.get === 'function') {
    const val = req.headers.get(name);
    return typeof val === 'string' ? val : '';
  }

  const direct = req.headers[name];
  if (Array.isArray(direct)) {
    return direct.join(', ');
  }
  if (typeof direct === 'string') {
    return direct;
  }

  // Fallback for non-lowercased plain header objects.
  for (const key of Object.keys(req.headers)) {
    if (key.toLowerCase() === name) {
      const v = req.headers[key];
      return Array.isArray(v) ? v.join(', ') : typeof v === 'string' ? v : '';
    }
  }

  return '';
}

/**
 * Build a predicate that checks whether a normalized IP belongs to the trusted proxy set.
 *
 * @param {Iterable<string> | ((ip: string) => boolean) | undefined} trustedProxies Trusted proxies configuration.
 * @returns {(ip: string) => boolean}
 */
function createTrustedMatcher(trustedProxies) {
  if (!trustedProxies) {
    return () => false;
  }

  if (typeof trustedProxies === 'function') {
    return (ip) => Boolean(trustedProxies(ip));
  }

  const normalizedSet = new Set();
  for (const proxy of trustedProxies) {
    const norm = normalizeIp(proxy);
    if (norm) {
      normalizedSet.add(norm);
    }
  }

  if (normalizedSet.size === 0) {
    return () => false;
  }

  if (normalizedSet.has('*')) {
    return () => true;
  }

  return (ip) => normalizedSet.has(ip);
}

/**
 * Safely extract the client IP address from a Node.js `IncomingMessage` or Fetch API `Request`.
 *
 * `X-Forwarded-For` and `X-Real-IP` headers are ignored unless the immediate peer
 * `remoteAddress` matches `trustedProxies`. When trusted, the right-most untrusted
 * hop in `X-Forwarded-For` is returned to prevent client-side header spoofing.
 *
 * @param {any} req Node.js `IncomingMessage` or Fetch `Request`.
 * @param {ExtractClientIpOptions} [options] Extraction options.
 * @returns {string} Resolved client IP address, or `fallback` if unavailable.
 */
export function extractClientIp(req, options = {}) {
  const {
    trustedProxies = [],
    remoteAddress,
    fallback = 'unknown',
  } = options;

  const isTrusted = createTrustedMatcher(trustedProxies);

  const rawRemote =
    remoteAddress ??
    req?.socket?.remoteAddress ??
    req?.connection?.remoteAddress ??
    '';

  const peerIp = normalizeIp(rawRemote);

  // Only inspect proxy forwarding headers when the direct peer is trusted.
  if (!isTrusted(peerIp)) {
    return peerIp || fallback;
  }

  const xff = readHeader(req, 'x-forwarded-for');
  if (xff) {
    const hops = xff
      .split(',')
      .map((part) => normalizeIp(part))
      .filter(Boolean);

    if (hops.length > 0) {
      // Walk right-to-left and return the first hop that is not a trusted proxy.
      for (let i = hops.length - 1; i >= 0; i -= 1) {
        if (!isTrusted(hops[i])) {
          return hops[i];
        }
      }
      // Every hop in the chain is trusted; fall back to the left-most hop.
      return hops[0];
    }
  }

  const realIp = normalizeIp(readHeader(req, 'x-real-ip'));
  if (realIp) {
    return realIp;
  }

  return peerIp || fallback;
}
