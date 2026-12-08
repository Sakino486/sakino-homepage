import { verifyToken } from './_auth.js';
// api/visits.js
// 访问日志：访客打开空间时记录一条（每个标签页一次），管理员可以查看最近记录。

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';
const MAX_ITEMS = 200;

const recent = new Map();

function cleanEnv(value) {
  return String(value || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

function fail(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function isAuthorized(req) {
  const token = req.headers && req.headers['x-gallery-token'];
  if (token) return verifyToken(token);
  const expectedPassword = cleanEnv(process.env.GALLERY_PASSWORD);
  const headers = req.headers || {};
  if (expectedPassword) return headers['x-gallery-password'] === expectedPassword;
  return headers['x-gallery-auth'] === ADMIN_HASH;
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
  try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  if (!res.ok) throw fail(data.code || 'b2_error', `B2 ${path} 失败：${data.code || res.status}`, 502);
  return data;
}

async function uploadJson(apiUrl, authToken, bucketId, fileName, object) {
  const urlData = await call(apiUrl, authToken, 'b2_get_upload_url', { bucketId });
  const res = await fetch(urlData.uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: urlData.authorizationToken,
      'X-Bz-File-Name': encodeURIComponent(fileName),
      'Content-Type': 'application/json',
      'X-Bz-Content-Sha1': 'do_not_verify'
    },
    body: Buffer.from(JSON.stringify(object), 'utf8')
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw fail('bad_upload_response', '写入访问日志失败', 502); }
  if (!res.ok) throw fail(data.code || 'upload_failed', `写入访问日志失败：${data.code || res.status}`, 502);
  return data;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (cursor < items.length) {
      const i = cursor++;
      try { results[i] = await fn(items[i]); } catch (e) { results[i] = null; }
    }
  }));
  return results;
}

export default async function handler(req, res) {
  const bucketId = cleanEnv(req.body && req.body.bucketId) || cleanEnv(req.query && req.query.bucketId) || '56fa12372214408991760c18';
  const bucketName = cleanEnv(process.env.B2_BUCKET_NAME) || 'sakino-personal';

  try {
    const { apiUrl, authToken } = await authorize();

    if (req.method === 'GET') {
      if (!isAuthorized(req)) {
        return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '仅管理员可查看' });
      }

      const listing = await call(apiUrl, authToken, 'b2_list_file_names', { bucketId, prefix: 'visits/', maxFileCount: MAX_ITEMS });
      const files = (listing.files || []).sort((a, b) => b.uploadTimestamp - a.uploadTimestamp);
      const items = await mapLimit(files, 8, async (file) => {
        const url = `https://f005.backblazeb2.com/file/${encodeURIComponent(bucketName)}/${file.fileName.split('/').map(encodeURIComponent).join('/')}`;
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) return null;
        const data = await r.json();
        return {
          time: data.time || new Date(file.uploadTimestamp).toISOString(),
          path: data.path || '',
          lang: data.lang || '',
          ref: data.ref || '',
          ua: data.ua || ''
        };
      });

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ items: items.filter(Boolean) });
    }

    if (req.method === 'POST') {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket?.remoteAddress || 'unknown');

      const now = Date.now();
      const last = recent.get(ip) || 0;
      if (now - last < 3 * 60 * 1000) {
        return res.status(200).json({ success: true, skipped: true });
      }
      recent.set(ip, now);

      const entry = {
        time: new Date(now).toISOString(),
        path: String(body.path || '').slice(0, 200),
        lang: String(body.lang || '').slice(0, 10),
        ref: String(body.ref || '').slice(0, 300),
        ua: String(req.headers['user-agent'] || '').slice(0, 200)
      };

      const fileName = `visits/${now}-${Math.random().toString(16).slice(2, 8)}.json`;
      await uploadJson(apiUrl, authToken, bucketId, fileName, entry);
      return res.status(200).json({ success: true });
    }

    return res.status(405).json({ error: '不支持的方法' });
  } catch (error) {
    console.error('[Visits Error]', error);
    return res.status(error.status || 500).json({
      error: '访问日志失败',
      code: error.code || 'visits_failed',
      message: error.message
    });
  }
}
