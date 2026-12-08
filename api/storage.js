// api/storage.js
// 估算 B2 桶已用容量（遍历所有文件累加大小），并返回剩余空间。
// 仅管理员可读；结果缓存 5 分钟，避免频繁全量遍历。

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';
const DEFAULT_QUOTA = 10 * 1024 * 1024 * 1024;
const CACHE_MS = 5 * 60 * 1000;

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

function isAuthorized(req) {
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

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: '只支持 GET 请求' });
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '仅管理员可查看' });
  }

  try {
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
  } catch (error) {
    console.error('[Storage Error]', error);
    return res.status(error.status || 500).json({
      error: '读取容量失败',
      code: error.code || 'storage_failed',
      message: error.message
    });
  }
}
