import { verifyToken } from './_auth.js';
// api/b2-sign.js
// 只负责给管理员发一个 B2 上传地址 + 短时上传令牌，文件本身由浏览器直接传给 B2，
// 这样就不受 Vercel 函数 4.5MB 请求体限制。

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';

let cached = null; // { uploadUrl, uploadToken, expiresAt }

function cleanEnv(value) {
  return String(value || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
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

  if (!keyId || !appKey) {
    throw fail('missing_credentials', 'Backblaze 凭证未配置', 500);
  }

  const res = await fetch(B2_AUTH_URL, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${appKey}`, 'utf8').toString('base64')}`,
      Accept: 'application/json'
    }
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw fail('bad_auth_response', `B2 授权接口返回了非 JSON 内容（HTTP ${res.status}）`, 500);
  }

  if (!res.ok) {
    throw fail(data.code || 'auth_failed', `B2 授权失败：${data.code || res.status}`, 500);
  }

  return {
    apiUrl: data.apiUrl,
    authToken: data.authorizationToken,
    downloadUrl: data.downloadUrl || 'https://f005.backblazeb2.com'
  };
}

async function mintUploadUrl(apiUrl, authToken, bucketId) {
  const res = await fetch(`${apiUrl}/b2api/v2/b2_get_upload_url`, {
    method: 'POST',
    headers: { Authorization: authToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucketId })
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw fail('bad_upload_url_response', `获取上传地址失败（HTTP ${res.status}）`, 500);
  }

  if (!res.ok || !data.uploadUrl || !data.authorizationToken) {
    throw fail(data.code || 'upload_url_failed', `获取上传地址失败：${data.code || res.status}`, 500);
  }

  return { uploadUrl: data.uploadUrl, uploadToken: data.authorizationToken };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: '只支持 POST 请求' });
  }

  if (!isAuthorized(req)) {
    return res.status(401).json({
      error: '未授权',
      code: 'unauthorized',
      message: '管理员密码校验失败，请重新登录后再发布'
    });
  }

  const bucketId = cleanEnv((req.body && req.body.bucketId) || (req.query && req.query.bucketId));
  if (!bucketId) {
    return res.status(400).json({ error: '缺少 bucketId 参数' });
  }

  try {
    let minted;

    if (cached && cached.bucketId === bucketId && cached.expiresAt > Date.now()) {
      minted = cached;
    } else {
      const { apiUrl, authToken, downloadUrl } = await authorize();
      const { uploadUrl, uploadToken } = await mintUploadUrl(apiUrl, authToken, bucketId);
      minted = {
        bucketId,
        uploadUrl,
        uploadToken,
        downloadUrl,
        bucketName: cleanEnv(process.env.B2_BUCKET_NAME) || 'sakino-personal',
        expiresAt: Date.now() + 60 * 60 * 1000 // 1 小时
      };
      cached = minted;
    }

    res.setHeader('Cache-Control', 'no-store, max-age=0');
    return res.status(200).json({
      uploadUrl: minted.uploadUrl,
      uploadToken: minted.uploadToken,
      downloadUrl: minted.downloadUrl,
      bucketName: minted.bucketName,
      bucketId: minted.bucketId
    });
  } catch (error) {
    console.error('[B2 Sign Error]', error);
    return res.status(error.status || 500).json({
      error: '获取上传凭证失败',
      code: error.code || 'sign_failed',
      message: error.message
    });
  }
}
