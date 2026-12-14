const net = require('net');

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 10000;
const LOOPBACK_ADDRESSES = ['127.0.0.1', '::1'];

class FixedWindowLimiter {
  constructor({ max, windowMs = DEFAULT_WINDOW_MS, maxEntries = DEFAULT_MAX_ENTRIES }) {
    if (!Number.isInteger(max) || max < 1) throw new Error('Rate-limit max must be a positive integer.');
    if (!Number.isFinite(windowMs) || windowMs < 1) throw new Error('Rate-limit window must be positive.');
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error('Rate-limit max entries must be a positive integer.');
    }
    this.max = max;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  consume(key, now = Date.now()) {
    const safeKey = key || 'unknown';
    if (this.entries.size >= this.maxEntries) this.prune(now);

    let entry = this.entries.get(safeKey);
    if (entry && entry.resetAt > now) {
      if (entry.count >= this.max) {
        return { allowed: false, retryAfterMs: Math.max(1, entry.resetAt - now) };
      }
      entry.count += 1;
      return { allowed: true, remaining: this.max - entry.count, retryAfterMs: 0 };
    }

    if (entry) this.entries.delete(safeKey);
    // Expired entries are pruned first. If every remaining key is still
    // inside its window, evict the oldest keys so the Map stays bounded.
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }

    entry = { count: 1, resetAt: now + this.windowMs };
    this.entries.set(safeKey, entry);
    return { allowed: true, remaining: this.max - entry.count, retryAfterMs: 0 };
  }

  prune(now = Date.now()) {
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key);
    }
  }
}

function normalizeAddress(value) {
  if (!value) return 'unknown';
  return String(value).trim().replace(/^::ffff:(?=\d{1,3}(?:\.\d{1,3}){3}$)/i, '');
}

function parseTrustedProxies(value) {
  const trusted = new Set();
  const entries = String(value || '').split(',').map((entry) => entry.trim()).filter(Boolean);
  for (const entry of entries) {
    if (entry.toLowerCase() === 'loopback') {
      for (const address of LOOPBACK_ADDRESSES) trusted.add(address);
      continue;
    }
    const address = normalizeAddress(entry);
    if (net.isIP(address) === 0) {
      throw new Error(`NODEHOUSE_TRUSTED_PROXIES entry "${entry}" must be an IP address or "loopback".`);
    }
    trusted.add(address);
  }
  return trusted;
}

function resolveTrustedProxies(env = process.env) {
  const configured = String(env.NODEHOUSE_TRUSTED_PROXIES || '').trim();
  if (configured) return parseTrustedProxies(configured);
  if (env.TRUST_PROXY === '1') return parseTrustedProxies('loopback');
  if (env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_PROJECT_ID) return parseTrustedProxies('loopback');
  return new Set();
}

function isTrustedProxy(address, trustedProxies) {
  if (!trustedProxies) return false;
  const normalized = normalizeAddress(address);
  if (typeof trustedProxies === 'function') return Boolean(trustedProxies(normalized));
  if (trustedProxies instanceof Set) return trustedProxies.has(normalized);
  if (Array.isArray(trustedProxies)) return trustedProxies.some((entry) => normalizeAddress(entry) === normalized);
  return false;
}

function getSocketAddress(socket) {
  return normalizeAddress(socket?.remoteAddress);
}

function getRequestAddress(request, trustedProxies) {
  const socketAddress = normalizeAddress(request?.socket?.remoteAddress || request?.connection?.remoteAddress);
  if (socketAddress === 'unknown') return normalizeAddress(request?.ip);
  const configuredTrust = trustedProxies === undefined
    ? request?.app?.get?.('trust proxy')
    : trustedProxies;
  if (isTrustedProxy(socketAddress, configuredTrust) && request?.ip) {
    return normalizeAddress(request.ip);
  }
  return socketAddress;
}

function createExpressRateLimit({ max, windowMs = DEFAULT_WINDOW_MS, message, trustedProxies } = {}) {
  const limiter = new FixedWindowLimiter({ max, windowMs });
  return (req, res, next) => {
    const result = limiter.consume(getRequestAddress(req, trustedProxies));
    if (result.allowed) return next();
    res.set('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)));
    return res.status(429).json({ error: message || 'Too many requests. Please try again later.' });
  };
}

function parseAllowedOrigins(value) {
  return new Set(String(value || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean));
}

function isAllowedWebSocketOrigin(
  request,
  configuredOrigins = process.env.NODEHOUSE_ALLOWED_ORIGINS || process.env.PACKETBBS_ALLOWED_ORIGINS,
) {
  const origin = request.headers.origin;
  if (!origin) return true;

  const allowedOrigins = parseAllowedOrigins(configuredOrigins);
  if (allowedOrigins.has(origin)) return true;

  try {
    const originUrl = new URL(origin);
    return originUrl.host.toLowerCase() === String(request.headers.host || '').toLowerCase();
  } catch {
    return false;
  }
}

module.exports = {
  FixedWindowLimiter,
  LOOPBACK_ADDRESSES,
  createExpressRateLimit,
  getRequestAddress,
  getSocketAddress,
  isAllowedWebSocketOrigin,
  isTrustedProxy,
  normalizeAddress,
  parseAllowedOrigins,
  parseTrustedProxies,
  resolveTrustedProxies,
};
