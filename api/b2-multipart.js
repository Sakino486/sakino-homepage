import { verifyToken } from './_auth.js';
// api/b2-multipart.js
// 大文件分片上传的“服务端调度”：开始 / 取分片上传地址 / 完成 / 取消。
// 分片数据由浏览器直接并发传给 B2，服务端只调控制接口。

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';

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

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: '只支持 POST 请求' });

  if (!isAuthorized(req)) {
    return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '请重新登录后再发布' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const action = String(body.action || '');

  try {
    const { apiUrl, authToken } = await authorize();

    if (action === 'start') {
      const bucketId = cleanEnv(body.bucketId);
      const fileName = String(body.fileName || '');
      if (!bucketId || !fileName.startsWith('uploads/')) {
        return res.status(400).json({ error: '参数错误', message: '需要 bucketId 和 uploads/ 开头的 fileName' });
      }
      const data = await call(apiUrl, authToken, 'b2_start_large_file', {
        bucketId,
        fileName,
        contentType: String(body.contentType || 'application/octet-stream')
      });
      return res.status(200).json({ fileId: data.fileId });
    }

    if (action === 'parturl') {
      const fileId = String(body.fileId || '');
      if (!fileId) return res.status(400).json({ error: '缺少 fileId' });
      const data = await call(apiUrl, authToken, 'b2_get_upload_part_url', { fileId });
      return res.status(200).json({ uploadUrl: data.uploadUrl, uploadToken: data.authorizationToken });
    }

    if (action === 'finish') {
      const fileId = String(body.fileId || '');
      const parts = Array.isArray(body.partSha1Array) ? body.partSha1Array : [];
      if (!fileId || parts.length === 0) return res.status(400).json({ error: '缺少 fileId 或分片信息' });
      if (parts.some((sha) => typeof sha !== 'string' || sha.length !== 40)) {
        return res.status(400).json({ error: '分片 SHA1 格式不对' });
      }
      const data = await call(apiUrl, authToken, 'b2_finish_large_file', { fileId, partSha1Array: parts });
      return res.status(200).json({
        fileName: data.fileName,
        fileId: data.fileId,
        size: data.contentLength
      });
    }

    if (action === 'cancel') {
      const fileId = String(body.fileId || '');
      if (!fileId) return res.status(400).json({ error: '缺少 fileId' });
      await call(apiUrl, authToken, 'b2_cancel_large_file', { fileId });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: '未知 action' });
  } catch (error) {
    console.error('[B2 Multipart Error]', action, error);
    return res.status(error.status || 500).json({
      error: '分片上传失败',
      code: error.code || 'multipart_failed',
      message: error.message
    });
  }
}
