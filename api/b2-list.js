import { verifyToken } from './_auth.js';
// api/b2-list.js
// 直接调用 Backblaze B2，不再通过 VERCEL_URL 反向请求自己的 /api/b2-auth。
// 原因：Vercel 的部署域名（*.vercel.app 的 deployment URL）默认被 Deployment Protection
// 保护，服务器端 fetch 它会被重定向到 vercel.com 登录页并返回 HTML，
// 导致 authRes.json() 报 "Unexpected token '<'"。

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';

function cleanEnv(value) {
  return String(value || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
}

function isAuthorized(req) {
  const token = req.headers && req.headers['x-gallery-token'];
  if (token) return verifyToken(token);
  const expectedPassword = cleanEnv(process.env.GALLERY_PASSWORD);
  const headers = req.headers || {};
  if (expectedPassword) return headers['x-gallery-password'] === expectedPassword;
  return headers['x-gallery-auth'] === ADMIN_HASH;
}

async function authorizeB2() {
  const keyId = cleanEnv(process.env.B2_KEY_ID);
  const appKey = cleanEnv(process.env.B2_APP_KEY);

  if (!keyId || !appKey) {
    const err = new Error('Backblaze 凭证未配置，请在 Vercel 环境变量中设置 B2_KEY_ID 和 B2_APP_KEY');
    err.code = 'missing_credentials';
    throw err;
  }

  const authRes = await fetch(B2_AUTH_URL, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${appKey}`, 'utf8').toString('base64')}`,
      Accept: 'application/json'
    }
  });

  const authText = await authRes.text();

  let authData;
  try {
    authData = JSON.parse(authText);
  } catch (e) {
    const err = new Error(`B2 授权接口返回了非 JSON 内容（HTTP ${authRes.status}）`);
    err.code = 'bad_auth_response';
    throw err;
  }

  if (!authRes.ok) {
    const err = new Error(
      `B2 授权失败：${authData.code || authRes.status}${authData.message ? `（${authData.message}）` : ''}`
    );
    err.code = authData.code || 'auth_failed';
    throw err;
  }

  return {
    apiUrl: authData.apiUrl,
    authToken: authData.authorizationToken,
    downloadUrl: authData.downloadUrl || process.env.B2_DOWNLOAD_URL || 'https://f005.backblazeb2.com'
  };
}

const indexCache = { at: 0, public: [], private: [] };

async function listPrefix(apiUrl, authToken, bucketId, prefix) {
  const res = await fetch(`${apiUrl}/b2api/v2/b2_list_file_names`, {
    method: 'POST',
    headers: { Authorization: authToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucketId, prefix, maxFileCount: 1000 })
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('B2 列表返回非 JSON'); }
  if (!res.ok) throw new Error(data.code || `B2 列表失败 ${res.status}`);
  return data.files || [];
}

async function buildIndex(apiUrl, authToken, downloadUrl, bucketId, prefix, isPrivate) {
  const bucketName = cleanEnv(process.env.B2_BUCKET_NAME) || 'sakino-personal';
  const files = await listPrefix(apiUrl, authToken, bucketId, prefix);
  const posts = [];

  await Promise.all(files.map(async (file) => {
    try {
      const url = `${downloadUrl}/file/${encodeURIComponent(bucketName)}/${file.fileName.split('/').map(encodeURIComponent).join('/')}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data) return;
      data.private = Boolean(data.private) || isPrivate;
      data._fileName = file.fileName;
      data._ts = Number((file.fileName.split('/').pop() || '').split('-')[0]) || 0;
      posts.push(data);
    } catch (e) {
      console.warn('索引条目读取失败', file.fileName, e.message);
    }
  }));

  return posts;
}

async function sendIndex(req, res, bucketId) {
  const authorized = isAuthorized(req);
  const refresh = authorized && String((req.query && req.query.refresh) || '') === '1';
  const fresh = Date.now() - indexCache.at < 60 * 1000;

  if (!refresh && fresh && indexCache.public.length + indexCache.private.length > 0) {
    const posts = [...(authorized ? indexCache.private : []), ...indexCache.public]
      .sort((a, b) => b._ts - a._ts);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ posts, cached: true });
  }

  const { apiUrl, authToken, downloadUrl } = await authorizeB2();
  const publicPosts = await buildIndex(apiUrl, authToken, downloadUrl, bucketId, 'metadata/', false);
  const privatePosts = authorized
    ? await buildIndex(apiUrl, authToken, downloadUrl, bucketId, 'metadata-private/', true)
    : [];

  indexCache.at = Date.now();
  indexCache.public = publicPosts;
  indexCache.private = privatePosts;

  const posts = [...(authorized ? privatePosts : []), ...publicPosts].sort((a, b) => b._ts - a._ts);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ posts, cached: false });
}

export default async function handler(req, res) {
  const bucketId = cleanEnv(req.query && req.query.bucketId);
  const prefix = (req.query && req.query.prefix) || '';

  if (!bucketId) {
    return res.status(400).json({
      error: '缺少必要参数',
      message: '必须提供 bucketId 参数'
    });
  }

  if (String((req.query && req.query.index) || '') === '1') {
    try {
      return await sendIndex(req, res, bucketId);
    } catch (error) {
      console.error('[B2 Index Error]', error);
      return res.status(500).json({ error: '读取内容索引失败', message: error.message });
    }
  }

  // 私密内容的列表只允许管理员拉取
  if (prefix.startsWith('metadata-private') && !isAuthorized(req)) {
    return res.status(403).json({
      error: '未授权',
      code: 'unauthorized',
      message: '私密内容仅管理员可见'
    });
  }

  try {
    const { apiUrl, authToken, downloadUrl } = await authorizeB2();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);

    let listRes;
    let listText;
    try {
      listRes = await fetch(`${apiUrl}/b2api/v2/b2_list_file_names`, {
        method: 'POST',
        headers: {
          Authorization: authToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          bucketId,
          prefix,
          maxFileCount: 1000,
          delimiter: '/'
        }),
        signal: controller.signal
      });
      listText = await listRes.text();
    } finally {
      clearTimeout(timer);
    }

    let listData;
    try {
      listData = JSON.parse(listText);
    } catch (e) {
      return res.status(502).json({
        error: 'B2 返回了非 JSON 内容',
        code: 'bad_list_response',
        details: `HTTP ${listRes.status}`
      });
    }

    if (!listRes.ok) {
      return res.status(502).json({
        error: 'B2 拒绝列出文件',
        code: listData.code || 'list_failed',
        details: listData.message || `HTTP ${listRes.status}`,
        tip: '请确认 B2 应用密钥对该存储桶有 Read 权限，且 bucketId 正确'
      });
    }

    const files = (listData.files || []).filter((file) => file && file.fileName && file.fileId);

    res.setHeader('Cache-Control', 'no-store, max-age=0');
    return res.status(200).json({
      files,
      nextFileName: listData.nextFileName || null,
      downloadUrl,
      bucketId
    });
  } catch (error) {
    console.error('[B2 List Error]', error);

    const tips = {
      missing_credentials: '请在 Vercel 项目 Settings → Environment Variables 里配置 B2_KEY_ID 和 B2_APP_KEY',
      bad_auth_token: 'B2 不认识这个 keyID：密钥可能已被删除或过期，请在 Backblaze 重新创建一个 Application Key',
      unauthorized: 'keyID 存在但 applicationKey 不对，请重新复制完整密钥',
      expired_auth_token: '密钥已过期，请在 Backblaze 重新创建一个不设过期时间的 Application Key'
    };

    return res.status(500).json({
      error: '获取文件列表失败',
      code: error.code || 'unknown',
      details: error.message,
      tip: tips[error.code] || '请检查 B2 凭证与 bucketId'
    });
  }
}
