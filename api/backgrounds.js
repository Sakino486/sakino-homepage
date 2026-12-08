import { verifyToken } from './_auth.js';
// api/backgrounds.js
// 列出已经上传到 B2 的背景图（空间顶部 / 卡片）以及相册图片（uploads）。
// 公开只读，方便管理员换个设备也能看到自己上传过的图片。

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';

function cleanEnv(value) {
  return String(value || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

function fail(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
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

  return {
    apiUrl: data.apiUrl,
    authToken: data.authorizationToken,
    downloadUrl: data.downloadUrl || 'https://f005.backblazeb2.com'
  };
}

async function list(apiUrl, token, bucketId, prefix, max = 500) {
  const res = await fetch(`${apiUrl}/b2api/v2/b2_list_file_names`, {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucketId, prefix, maxFileCount: max })
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw fail('bad_list_response', '读取文件列表失败', 502); }
  if (!res.ok) throw fail(data.code || 'list_failed', `读取文件列表失败：${data.code || res.status}`, 502);
  return data.files || [];
}

function publicUrl(downloadUrl, bucketName, fileName) {
  const path = String(fileName).split('/').map(encodeURIComponent).join('/');
  return `${downloadUrl}/file/${encodeURIComponent(bucketName)}/${path}`;
}

function baseOf(fileName) {
  const name = String(fileName).split('/').pop() || '';
  return name.replace(/\.[^.]+$/, '').toLowerCase();
}

function isAuthorized(req) {
  return verifyToken(req.headers && req.headers['x-gallery-token']);
}

async function deleteByName(apiUrl, token, bucketId, fileName) {
  const files = await list(apiUrl, token, bucketId, fileName, 5);
  const target = files.find((file) => file.fileName === fileName);
  if (!target) return false;
  const res = await fetch(`${apiUrl}/b2api/v2/b2_delete_file_version`, {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: target.fileName, fileId: target.fileId })
  });
  if (!res.ok) throw fail('delete_failed', `删除背景失败：${res.status}`, 502);
  return true;
}

export default async function handler(req, res) {
  if (req.method === 'POST') {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '请重新登录' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.action !== 'delete') return res.status(400).json({ error: '未知操作' });

    const bucketId = cleanEnv(body.bucketId) || '56fa12372214408991760c18';
    const name = String(body.name || '');
    const valid = /^backgrounds\/(space|card)-[A-Za-z0-9._-]+\.jpg$/.test(name)
      || /^backgrounds\/video-(space|card)-[A-Za-z0-9._-]+\.(mp4|webm|mov)$/i.test(name);
    if (!valid) {
      return res.status(400).json({ error: '文件名不合法' });
    }

    try {
      const { apiUrl, authToken } = await authorize();
      await deleteByName(apiUrl, authToken, bucketId, name);
      const base = name.split('/').pop();
      await deleteByName(apiUrl, authToken, bucketId, `backgrounds/preview-${base}`).catch(() => {});
      return res.status(200).json({ success: true });
    } catch (error) {
      console.error('[Backgrounds Delete Error]', error);
      return res.status(500).json({ error: '删除背景失败', message: error.message });
    }
  }

  if (req.method !== 'GET') return res.status(405).json({ error: '只支持 GET 请求' });

  const type = String((req.query && req.query.type) || 'space');
  const bucketId = cleanEnv(req.query && req.query.bucketId) || '56fa12372214408991760c18';
  const bucketName = cleanEnv(process.env.B2_BUCKET_NAME) || 'sakino-personal';

  if (!['space', 'card', 'uploads'].includes(type)) {
    return res.status(400).json({ error: 'type 不合法' });
  }

  try {
    const { apiUrl, authToken, downloadUrl } = await authorize();

    if (type === 'uploads') {
      const [uploads, thumbs] = await Promise.all([
        list(apiUrl, authToken, bucketId, 'uploads/'),
        list(apiUrl, authToken, bucketId, 'thumbs/')
      ]);
      const thumbMap = new Map(thumbs.map((f) => [baseOf(f.fileName), f.fileName]));
      const items = uploads
        .filter((f) => /\.(jpe?g|png|webp|gif)$/i.test(f.fileName))
        .sort((a, b) => b.uploadTimestamp - a.uploadTimestamp)
        .map((f) => ({
          url: publicUrl(downloadUrl, bucketName, f.fileName),
          thumbUrl: publicUrl(downloadUrl, bucketName, thumbMap.get(baseOf(f.fileName)) || f.fileName),
          name: f.fileName.split('/').pop(),
          size: f.contentLength,
          time: new Date(f.uploadTimestamp).toISOString()
        }));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ items });
    }

    const files = await list(apiUrl, authToken, bucketId, 'backgrounds/');
    const items = files
      .filter((f) => new RegExp(`/(video-)?${type}-`).test(f.fileName))
      .sort((a, b) => b.uploadTimestamp - a.uploadTimestamp)
      .map((f) => ({
        url: publicUrl(downloadUrl, bucketName, f.fileName),
        name: f.fileName.split('/').pop(),
        type: /\.(mp4|webm|mov)$/i.test(f.fileName) ? 'video' : 'image',
        size: f.contentLength,
        time: new Date(f.uploadTimestamp).toISOString()
      }));

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ items });
  } catch (error) {
    console.error('[Backgrounds Error]', error);
    return res.status(error.status || 500).json({
      error: '读取背景列表失败',
      code: error.code || 'backgrounds_failed',
      message: error.message
    });
  }
}
