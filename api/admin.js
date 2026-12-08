// api/admin.js
// 管理员入口：POST { action: 'login', password } 换取 token；
// GET ?type=storage 返回 B2 桶已用/剩余容量。
import crypto from 'node:crypto';
import { signToken, verifyToken } from './_auth.js';

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const DEFAULT_QUOTA = 10 * 1024 * 1024 * 1024;
const CACHE_MS = 5 * 60 * 1000;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 8;

const attempts = new Map();
let cache = { at: 0, data: null };

function cleanEnv(value) {
  return String(value || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

function fail(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function sameSecret(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function tooMany(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  attempts.set(ip, list);
  return list.length >= MAX_ATTEMPTS;
}

function recordFailure(ip) {
  const list = attempts.get(ip) || [];
  list.push(Date.now());
  attempts.set(ip, list);
}

function isAuthorized(req) {
  return verifyToken(req.headers && req.headers['x-gallery-token']);
}

async function authorize() {
  const keyId = cleanEnv(process.env.B2_KEY_ID);
  const appKey = cleanEnv(process.env.B2_APP_KEY);
  if (!keyId || !appKey) throw fail('missing_credentials', 'Backblaze 凭证未配置', 500);

  const res = await fetch(B2_AUTH_URL, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${appKey}`, 'utf8').toString('base64')}`,
      Accept: 'application/json'
    }
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw fail('bad_auth_response', 'B2 授权返回非 JSON', 500); }
  if (!res.ok) throw fail(data.code || 'auth_failed', `B2 授权失败：${data.code || res.status}`, 500);

  return { apiUrl: data.apiUrl, authToken: data.authorizationToken };
}

async function call(apiUrl, token, path, body) {
  const res = await fetch(`${apiUrl}/b2api/v2/${path}`, {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw fail('bad_response', `B2 ${path} 返回异常`, 502); }
  if (!res.ok) throw fail(data.code || 'b2_error', `B2 ${path} 失败：${data.code || res.status}`, 502);
  return data;
}

async function bucketUsage(apiUrl, token, bucketId) {
  let total = 0;
  let startFileName = null;

  for (let page = 0; page < 40; page += 1) {
    const body = { bucketId, maxFileCount: 1000 };
    if (startFileName) body.startFileName = startFileName;
    const data = await call(apiUrl, token, 'b2_list_file_names', body);
    for (const file of data.files || []) total += Number(file.contentLength) || 0;
    if (!data.nextFileName) break;
    startFileName = data.nextFileName;
  }

  return total;
}

async function storage(req, res) {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '仅管理员可查看' });
  }

  if (cache.data && Date.now() - cache.at < CACHE_MS) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(cache.data);
  }

  const bucketId = cleanEnv(req.query && req.query.bucketId) || '56fa12372214408991760c18';
  const quota = Number(cleanEnv(process.env.B2_QUOTA_BYTES)) || DEFAULT_QUOTA;
  const { apiUrl, authToken } = await authorize();
  const used = await bucketUsage(apiUrl, authToken, bucketId);
  const remaining = Math.max(0, quota - used);
  const data = {
    used,
    quota,
    remaining,
    percent: quota > 0 ? Math.min(100, (used / quota) * 100) : 0,
    updatedAt: new Date().toISOString()
  };

  cache = { at: Date.now(), data };
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(data);
}

async function login(req, res) {
  const expected = cleanEnv(process.env.GALLERY_PASSWORD);
  if (!expected) {
    return res.status(500).json({ error: '管理员密码未配置', code: 'not_configured' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const password = String(body.password || '');
  const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket?.remoteAddress || 'unknown');

  if (tooMany(ip)) {
    return res.status(429).json({ error: '尝试次数过多，请稍后再试', code: 'too_many_attempts' });
  }

  if (!password || !sameSecret(password, expected)) {
    recordFailure(ip);
    return res.status(401).json({ error: '密码不正确', code: 'wrong_password' });
  }

  attempts.delete(ip);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ token: signToken(), expiresIn: 30 * 24 * 60 * 60 });
}

export default async function handler(req, res) {
  try {
    if (req.method === 'POST') {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (body.action === 'login') return login(req, res);
      return res.status(400).json({ error: '未知操作' });
    }

    if (req.method === 'GET' && String((req.query && req.query.type) || '') === 'storage') {
      return storage(req, res);
    }

    return res.status(405).json({ error: '不支持的方法' });
  } catch (error) {
    console.error('[Admin Error]', error);
    return res.status(error.status || 500).json({
      error: '管理员接口失败',
      code: error.code || 'admin_failed',
      message: error.message
    });
  }
}
