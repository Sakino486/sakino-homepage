import { verifyToken } from './_auth.js';
// api/b2-upload.js
// 只负责“写记录”：浏览器已经直传文件到 B2，这里接收 JSON 元数据并写一条 metadata/*.json。
// 不再中转文件，因此不受 4.5MB 限制。

import { randomBytes } from 'node:crypto';

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';
const MAX_CONTENT_BYTES = 200 * 1024;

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function uploadBuffer(apiUrl, authToken, bucketId, fileName, contentType, buffer) {
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const urlRes = await fetch(`${apiUrl}/b2api/v2/b2_get_upload_url`, {
        method: 'POST',
        headers: { Authorization: authToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bucketId })
      });
      const urlData = await urlRes.json();
      if (!urlRes.ok || !urlData.uploadUrl) {
        throw fail(urlData.code || 'upload_url_failed', `获取上传地址失败：${urlData.code || urlRes.status}`, 500);
      }

      const res = await fetch(urlData.uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: urlData.authorizationToken,
          'X-Bz-File-Name': encodeURIComponent(fileName),
          'Content-Type': contentType,
          'X-Bz-Content-Sha1': 'do_not_verify'
        },
        body: buffer
      });

      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw fail('bad_upload_response', `写入 ${fileName} 失败（HTTP ${res.status}）`, 502);
      }

      if (!res.ok) {
        const err = fail(data.code || 'upload_failed', `写入 ${fileName} 失败：${data.code || res.status}`, 502);
        // 503 / service_unavailable / 网络抖动 才重试
        if (res.status >= 500 || data.code === 'service_unavailable') {
          lastError = err;
          await sleep(attempt * 1200);
          continue;
        }
        throw err;
      }

      return data;
    } catch (error) {
      lastError = error;
      if (attempt >= 3) break;
      await sleep(attempt * 1200);
    }
  }

  throw lastError || fail('upload_failed', `写入 ${fileName} 失败`, 502);
}

function publicUrl(downloadUrl, bucketName, fileName) {
  const encodedPath = String(fileName).split('/').map(encodeURIComponent).join('/');
  return `${downloadUrl}/file/${encodeURIComponent(bucketName)}/${encodedPath}`;
}

function safeRelativePath(name) {
  const value = String(name || '');
  if (!value.startsWith('uploads/') && !value.startsWith('thumbs/')) return null;
  if (value.length > 300 || value.includes('..') || value.includes('\\')) return null;
  if (!/^(uploads|thumbs)\/[^\r\n]+$/.test(value)) return null;
  return value;
}

function safeImagePath(value) {
  const v = String(value || '').trim();
  if (!v || v.length > 300) return '';
  const isAsset = /^\/assets\/[A-Za-z0-9._-]+$/.test(v);
  const isUploaded = /^https:\/\/f005\.backblazeb2\.com\/file\/sakino-personal\/backgrounds\/[A-Za-z0-9._-]+$/.test(v);
  if (!isAsset && !isUploaded) return '';
  return v;
}

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString('utf8'));

  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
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

  try {
    const body = await readJsonBody(req);
    const bucketId = cleanEnv(body.bucketId || (req.query && req.query.bucketId));
    if (!bucketId) {
      return res.status(400).json({ error: '缺少 bucketId 参数' });
    }

    const content = String(body.content || '');
    if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
      return res.status(400).json({ error: '正文太长', message: '正文请控制在 20 万字节以内' });
    }

    const isPrivate = Boolean(body.private);
    const rawMedia = Array.isArray(body.media) ? body.media.slice(0, 12) : [];
    const media = [];

    for (const item of rawMedia) {
      const fileName = safeRelativePath(item && item.fileName);
      if (!fileName) continue;
      const thumbFileName = safeRelativePath(item && item.thumbFileName);
      const type = item.type === 'video' ? 'video' : 'image';
      media.push({
        type,
        url: publicUrl('__DOWNLOAD__', '__BUCKET__', fileName), // 先占位，拿到 downloadUrl 后替换
        fileName,
        thumbFileName,
        thumbUrl: thumbFileName ? publicUrl('__DOWNLOAD__', '__BUCKET__', thumbFileName) : null,
        mimetype: String(item.mimetype || 'application/octet-stream').slice(0, 120),
        name: String(item.name || '').slice(0, 200),
        size: Number(item.size) || 0
      });
    }

    if (!content.trim() && media.length === 0) {
      return res.status(400).json({ error: '内容为空', message: '文字或媒体至少要有一样' });
    }

    const { apiUrl, authToken, downloadUrl } = await authorize();
    const bucketName = cleanEnv(process.env.B2_BUCKET_NAME) || 'sakino-personal';

    for (const item of media) {
      item.url = publicUrl(downloadUrl, bucketName, item.fileName);
      if (item.thumbFileName) item.thumbUrl = publicUrl(downloadUrl, bucketName, item.thumbFileName);
      delete item.fileName;
      delete item.thumbFileName;
    }

    const post = {
      type: 'shuoshuo',
      content,
      background: String(body.background || '').slice(0, 500),
      backgroundImage: safeImagePath(body.backgroundImage),
      backgroundZoom: clampNum(body.backgroundZoom, 1, 3, 1),
      backgroundX: clampNum(body.backgroundX, 0, 100, 50),
      backgroundY: clampNum(body.backgroundY, 0, 100, 50),
      font: String(body.font || '').slice(0, 80),
      textColor: String(body.textColor || '').slice(0, 32),
      private: isPrivate,
      avatar: 'Sakino.JPG',
      nickname: 'Sakino',
      time: new Date().toISOString(),
      media
    };

    const stamp = Date.now();
    const folder = isPrivate ? 'metadata-private' : 'metadata';
    const metaName = `${folder}/${stamp}-${randomBytes(4).toString('hex')}.json`;
    const metaBuffer = Buffer.from(JSON.stringify(post), 'utf8');
    await uploadBuffer(apiUrl, authToken, bucketId, metaName, 'application/json', metaBuffer);

    return res.status(200).json({
      success: true,
      post,
      metaFile: metaName,
      metaUrl: publicUrl(downloadUrl, bucketName, metaName)
    });
  } catch (error) {
    console.error('[B2 Upload Error]', error);
    return res.status(error.status || 500).json({
      error: '发布失败',
      code: error.code || 'publish_failed',
      message: error.message
    });
  }
}
