import { verifyToken } from './_auth.js';
// api/site-config.js
// 空间站的全局设置（目前只有背景图）。GET 公开读取，POST 仅管理员可写。

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';
const CONFIG_FILE = 'config/space.json';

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function uploadJson(apiUrl, authToken, bucketId, fileName, object) {
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const urlRes = await fetch(`${apiUrl}/b2api/v2/b2_get_upload_url`, {
        method: 'POST',
        headers: { Authorization: authToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bucketId })
      });
      const urlData = await urlRes.json();
      if (!urlRes.ok || !urlData.uploadUrl) throw fail(urlData.code || 'upload_url_failed', '获取上传地址失败', 500);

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
      try { data = JSON.parse(text); } catch (e) { throw fail('bad_upload_response', '写入配置失败', 502); }
      if (!res.ok) {
        const err = fail(data.code || 'upload_failed', `写入配置失败：${data.code || res.status}`, 502);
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

  throw lastError || fail('upload_failed', '写入配置失败', 502);
}

function safeBackground(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (v.length > 300) return '';
  const isAsset = /^\/assets\/[A-Za-z0-9._-]+$/.test(v);
  const isUploaded = /^https:\/\/f005\.backblazeb2\.com\/file\/sakino-personal\/backgrounds\/[A-Za-z0-9._-]+$/.test(v);
  return isAsset || isUploaded ? v : '';
}

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export default async function handler(req, res) {
  const bucketName = cleanEnv(process.env.B2_BUCKET_NAME) || 'sakino-personal';
  const bucketId = cleanEnv(req.body && req.body.bucketId) || cleanEnv(req.query && req.query.bucketId) || '56fa12372214408991760c18';

  try {
    if (req.method === 'GET') {
      const { downloadUrl } = await authorize();
      const url = `${downloadUrl}/file/${encodeURIComponent(bucketName)}/${CONFIG_FILE.split('/').map(encodeURIComponent).join('/')}?ts=${Date.now()}`;
      const upstream = await fetch(url, { cache: 'no-store' });
      res.setHeader('Cache-Control', 'no-store');
      if (upstream.status === 404) {
        return res.status(200).json({
          header: '', body: '', headerZoom: 1, headerX: 50, headerY: 50, bodyZoom: 1, bodyX: 50, bodyY: 50
        });
      }
      if (!upstream.ok) throw fail('config_unavailable', `读取配置失败：${upstream.status}`, 502);
      const data = await upstream.json();
      return res.status(200).json({
        header: safeBackground(data.header),
        body: safeBackground(data.body || data.background),
        headerZoom: clampNum(data.headerZoom, 1, 3, 1),
        headerX: clampNum(data.headerX, 0, 100, 50),
        headerY: clampNum(data.headerY, 0, 100, 50),
        bodyZoom: clampNum(data.bodyZoom, 1, 3, 1),
        bodyX: clampNum(data.bodyX, 0, 100, 50),
        bodyY: clampNum(data.bodyY, 0, 100, 50)
      });
    }

    if (req.method === 'POST') {
      if (!isAuthorized(req)) {
        return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '请重新登录' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const header = safeBackground(body.header);
      const bodyBg = safeBackground(body.body);

      if (body.header && !header) {
        return res.status(400).json({ error: '顶部背景参数不合法' });
      }
      if (body.body && !bodyBg) {
        return res.status(400).json({ error: '内容区背景参数不合法' });
      }

      const config = {
        header,
        body: bodyBg,
        headerZoom: clampNum(body.headerZoom, 1, 3, 1),
        headerX: clampNum(body.headerX, 0, 100, 50),
        headerY: clampNum(body.headerY, 0, 100, 50),
        bodyZoom: clampNum(body.bodyZoom, 1, 3, 1),
        bodyX: clampNum(body.bodyX, 0, 100, 50),
        bodyY: clampNum(body.bodyY, 0, 100, 50),
        updatedAt: new Date().toISOString()
      };

      const { apiUrl, authToken } = await authorize();
      await uploadJson(apiUrl, authToken, bucketId, CONFIG_FILE, config);
      return res.status(200).json({ success: true, ...config });
    }

    return res.status(405).json({ error: '不支持的方法' });
  } catch (error) {
    console.error('[Site Config Error]', error);
    return res.status(error.status || 500).json({
      error: '站点配置失败',
      code: error.code || 'site_config_failed',
      message: error.message
    });
  }
}
