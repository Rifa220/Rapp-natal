/**
 * Limitador de tentativas em memória (janela deslizante, zero dependências).
 * Protege rotas de login/cadastro contra ataques de força bruta.
 */

export function getClientIp(req) {
  const fwd = String(req?.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  if (fwd) return fwd.slice(0, 64);
  return String(req?.socket?.remoteAddress || "local").slice(0, 64);
}

export function createRateLimiter({ maxAttempts = 10, windowMs = 15 * 60 * 1000, blockMs = 15 * 60 * 1000 } = {}) {
  const buckets = new Map(); // key -> { count, windowStart, blockedUntil }

  function prune(now) {
    if (buckets.size < 500) return;
    for (const [k, v] of buckets.entries()) {
      if (now > v.blockedUntil && now - v.windowStart > windowMs) {
        buckets.delete(k);
      }
    }
  }

  function check(key) {
    const now = Date.now();
    const rec = buckets.get(key);
    if (!rec) return { allowed: true, retryAfterSec: 0 };
    if (rec.blockedUntil && now < rec.blockedUntil) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.blockedUntil - now) / 1000)) };
    }
    if (now - rec.windowStart > windowMs) {
      buckets.delete(key);
      return { allowed: true, retryAfterSec: 0 };
    }
    if (rec.count >= maxAttempts) {
      rec.blockedUntil = now + blockMs;
      return { allowed: false, retryAfterSec: Math.ceil(blockMs / 1000) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  function recordFailure(key) {
    const now = Date.now();
    prune(now);
    const rec = buckets.get(key);
    if (!rec || now - rec.windowStart > windowMs) {
      buckets.set(key, { count: 1, windowStart: now, blockedUntil: 0 });
      return;
    }
    rec.count += 1;
    if (rec.count >= maxAttempts) {
      rec.blockedUntil = now + blockMs;
    }
  }

  function reset(key) {
    buckets.delete(key);
  }

  return { check, recordFailure, reset };
}
