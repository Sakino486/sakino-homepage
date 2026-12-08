import crypto from 'node:crypto';

const TOKEN_TTL = 30 * 24 * 60 * 60 * 1000;

function secret() {
  return String(process.env.AUTH_SECRET || process.env.B2_APP_KEY || 'sakino-dev-secret').trim();
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

export function signToken() {
  const payload = JSON.stringify({ exp: Date.now() + TOKEN_TTL });
  const body = b64url(payload);
  const sig = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;

  const expected = crypto.createHmac('sha256', secret()).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return Number(payload.exp) > Date.now();
  } catch (e) {
    return false;
  }
}

export function isAuthorized(req) {
  return verifyToken(req.headers && req.headers['x-gallery-token']);
}
