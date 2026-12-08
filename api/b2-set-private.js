import { verifyToken } from './_auth.js';
// api/b2-set-private.js
// 在“公开 / 私密”之间移动一条内容：把 metadata 写到目标目录，再删掉旧文件。
// 仅管理员可用。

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

  return {
    apiUrl: data.apiUrl,
    authToken: data.authorizationToken,
    downloadUrl: data.downloadUrl || 'https://f005.backblazeb2.com'
  };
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function uploadJson(apiUrl, authToken, bucketId, fileName, object) {
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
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
      try { data = JSON.parse(text); } catch (e) { throw fail('bad_upload_response', `写入 ${fileName} 失败（HTTP ${res.status}）`, 502); }
      if (!res.ok) {
        const err = fail(data.code || 'upload_failed', `写入 ${fileName} 失败：${data.code || res.status}`, 502);
        if (res.status >= 500 || data.code === 'service_unavailable') {
          lastError = err;
          await sleep(attempt * 1000);
          continue;
        }
        throw err;
      }
      return data;
    } catch (error) {
      lastError = error;
      if (attempt >= 3) break;
      await sleep(attempt * 1000);
    }
  }

  throw lastError || fail('upload_failed', `写入 ${fileName} 失败`, 502);
}

async function findFile(apiUrl, token, bucketId, fileName) {
  const data = await call(apiUrl, token, 'b2_list_file_names', { bucketId, prefix: fileName, maxFileCount: 10 });
  return (data.files || []).find((f) => f.fileName === fileName) || null;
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
    const targetPrivate = Boolean(body.private);
    const bucketName = cleanEnv(process.env.B2_BUCKET_NAME) || 'sakino-personal';

    if (!bucketId) return res.status(400).json({ error: '缺少 bucketId' });
    const match = /^(metadata|metadata-private)\/([^\r\n/]+\.json)$/.exec(metaFileName);
    if (!match) return res.status(400).json({ error: 'metaFileName 不合法' });

    const currentPrivate = match[1] === 'metadata-private';
    if (currentPrivate === targetPrivate) {
      return res.status(200).json({ success: true, moved: false, metaFileName });
    }

    const { apiUrl, authToken, downloadUrl } = await authorize();

    const sourceUrl = `${downloadUrl}/file/${bucketName}/${metaFileName.split('/').map(encodeURIComponent).join('/')}`;
    const sourceRes = await fetch(sourceUrl);
    if (!sourceRes.ok) {
      return res.status(404).json({ error: '找不到原内容', code: 'not_found' });
    }
    const post = await sourceRes.json();
    post.private = targetPrivate;

    const folder = targetPrivate ? 'metadata-private' : 'metadata';
    let targetName = `${folder}/${match[2]}`;

    if (await findFile(apiUrl, authToken, bucketId, targetName)) {
      const rand = Math.random().toString(16).slice(2, 8);
      targetName = `${folder}/${match[2].replace(/\.json$/, '')}-${rand}.json`;
    }

    // 先写新文件，再删旧文件，避免中途失败丢内容
    await uploadJson(apiUrl, authToken, bucketId, targetName, post);

    const oldFile = await findFile(apiUrl, authToken, bucketId, metaFileName);
    if (oldFile) {
      await call(apiUrl, authToken, 'b2_delete_file_version', {
        fileName: oldFile.fileName,
        fileId: oldFile.fileId
      });
    }

    return res.status(200).json({
      success: true,
      moved: true,
      private: targetPrivate,
      metaFileName: targetName
    });
  } catch (error) {
    console.error('[B2 Set Private Error]', error);
    return res.status(error.status || 500).json({
      error: '调整可见性失败',
      code: error.code || 'set_private_failed',
      message: error.message
    });
  }
}
