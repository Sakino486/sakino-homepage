// api/b2-meta-update.js
// 用新的 JSON 覆盖一条已有的 metadata 文件（B2 上传同名文件 = 新版本，列表读最新）。
// 仅管理员可用，主要用于给旧内容补缩略图。

import { randomBytes } from 'node:crypto';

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

async function uploadBuffer(apiUrl, authToken, bucketId, fileName, contentType, buffer) {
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
  try { data = JSON.parse(text); } catch (e) { throw fail('bad_upload_response', `写入 ${fileName} 失败`, 502); }
  if (!res.ok) throw fail(data.code || 'upload_failed', `写入 ${fileName} 失败：${data.code || res.status}`, 502);
  return data;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: '只支持 POST 请求' });

  if (!isAuthorized(req)) {
    return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '请重新登录' });
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const bucketId = cleanEnv(body.bucketId);
    const metaFileName = String(body.metaFileName || '');
    const post = body.post;

    if (!bucketId) return res.status(400).json({ error: '缺少 bucketId' });
    if (!/^metadata(-private)?\/[^\r\n]+\.json$/.test(metaFileName)) {
      return res.status(400).json({ error: 'metaFileName 不合法' });
    }
    if (!post || typeof post !== 'object') return res.status(400).json({ error: '缺少 post 内容' });

    const cleanMedia = Array.isArray(post.media) ? post.media.slice(0, 12).map((item) => ({
      type: item.type === 'video' ? 'video' : 'image',
      url: String(item.url || ''),
      thumbUrl: item.thumbUrl ? String(item.thumbUrl) : null,
      mimetype: String(item.mimetype || ''),
      name: String(item.name || '').slice(0, 200),
      size: Number(item.size) || 0
    })) : [];

    const cleaned = {
      type: 'shuoshuo',
      content: String(post.content || ''),
      background: String(post.background || '').slice(0, 500),
      backgroundImage: (() => {
        const v = String(post.backgroundImage || '').trim();
        if (!v || v.length > 300) return '';
        const ok = /^\/assets\/[A-Za-z0-9._-]+$/.test(v)
          || /^https:\/\/f005\.backblazeb2\.com\/file\/sakino-personal\/backgrounds\/[A-Za-z0-9._-]+$/.test(v);
        return ok ? v : '';
      })(),
      font: String(post.font || '').slice(0, 80),
      textColor: String(post.textColor || '').slice(0, 32),
      private: Boolean(post.private),
      avatar: post.avatar || 'Sakino.JPG',
      nickname: post.nickname || 'Sakino',
      time: post.time || new Date().toISOString(),
      media: cleanMedia
    };

    const { apiUrl, authToken } = await authorize();
    const buffer = Buffer.from(JSON.stringify(cleaned), 'utf8');
    await uploadBuffer(apiUrl, authToken, bucketId, metaFileName, 'application/json', buffer);

    return res.status(200).json({ success: true, metaFile: metaFileName });
  } catch (error) {
    console.error('[B2 Meta Update Error]', error);
    return res.status(error.status || 500).json({
      error: '更新失败',
      code: error.code || 'meta_update_failed',
      message: error.message
    });
  }
}
