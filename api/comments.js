// api/comments.js
// 留言板 + 每张卡片的评论，数据直接存 B2：
//   guestbook/<ts>-<rand>.json
//   comments/<postId>/<ts>-<rand>.json

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const ADMIN_HASH = '8d84b4842f6536d00ecf8ab68c1756696090d4487ddef4b12ba918b2ea917f90';
const MAX_NAME = 30;
const MAX_TEXT = 1000;
const MAX_ITEMS = 300;

const rateBuckets = new Map();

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
      try { data = JSON.parse(text); } catch (e) { throw fail('bad_upload_response', '写入评论失败', 502); }
      if (!res.ok) {
        const err = fail(data.code || 'upload_failed', `写入评论失败：${data.code || res.status}`, 502);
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

  throw lastError || fail('upload_failed', '写入评论失败', 502);
}

function prefixFor(type, postId) {
  if (type === 'guestbook') return 'guestbook/';
  return `comments/${postId}/`;
}

function checkRate(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const bucket = (rateBuckets.get(ip) || []).filter((t) => now - t < windowMs);
  if (bucket.length >= 8) return false;
  bucket.push(now);
  rateBuckets.set(ip, bucket);
  return true;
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
      const type = String((req.query && req.query.type) || 'guestbook');
      const postId = String((req.query && req.query.postId) || '');
      const authorized = isAuthorized(req);

      if (type === 'counts') {
        const [gb, cm] = await Promise.all([
          call(apiUrl, authToken, 'b2_list_file_names', { bucketId, prefix: 'guestbook/', maxFileCount: 1000 }),
          call(apiUrl, authToken, 'b2_list_file_names', { bucketId, prefix: 'comments/', maxFileCount: 1000 })
        ]);

        const counts = {};
        const latestFile = new Map();
        for (const file of cm.files || []) {
          const parts = String(file.fileName).split('/');
          if (parts.length < 3 || !parts[1]) continue;
          if (!authorized && parts[2].startsWith('p-')) continue;
          counts[parts[1]] = (counts[parts[1]] || 0) + 1;
          const prev = latestFile.get(parts[1]);
          if (!prev || file.uploadTimestamp > prev.uploadTimestamp) latestFile.set(parts[1], file);
        }

        const guestbookCount = (gb.files || []).filter((file) => {
          const base = String(file.fileName).split('/').pop() || '';
          return authorized || !base.startsWith('p-');
        }).length;

        const latest = {};
        const previews = await mapLimit([...latestFile.entries()], 6, async ([pid, file]) => {
          const url = `https://f005.backblazeb2.com/file/${encodeURIComponent(bucketName)}/${file.fileName.split('/').map(encodeURIComponent).join('/')}`;
          const r = await fetch(url, { cache: 'no-store' });
          if (!r.ok) return null;
          const data = await r.json();
          return [pid, {
            name: String(data.name || '').slice(0, MAX_NAME),
            text: String(data.text || '').slice(0, 200),
            time: data.time || new Date(file.uploadTimestamp).toISOString(),
            private: String(file.fileName).split('/').pop().startsWith('p-')
          }];
        });
        for (const entry of previews) {
          if (entry) latest[entry[0]] = entry[1];
        }

        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ guestbook: guestbookCount, counts, latest });
      }

      let prefix;
      if (type === 'guestbook') {
        prefix = 'guestbook/';
      } else {
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(postId)) {
          return res.status(400).json({ error: 'postId 不合法' });
        }
        prefix = `comments/${postId}/`;
      }

      const listing = await call(apiUrl, authToken, 'b2_list_file_names', { bucketId, prefix, maxFileCount: MAX_ITEMS });
      const files = (listing.files || []).filter((file) => {
        const base = String(file.fileName).split('/').pop() || '';
        return authorized || !base.startsWith('p-');
      });

      const downloadUrl = 'https://f005.backblazeb2.com';
      const items = await mapLimit(files, 8, async (file) => {
        const url = `${downloadUrl}/file/${encodeURIComponent(bucketName)}/${file.fileName.split('/').map(encodeURIComponent).join('/')}`;
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) return null;
        const data = await r.json();
        return {
          file: file.fileName,
          name: String(data.name || '').slice(0, MAX_NAME),
          text: String(data.text || '').slice(0, MAX_TEXT),
          time: data.time || new Date(file.uploadTimestamp).toISOString(),
          private: String(file.fileName).split('/').pop().startsWith('p-')
        };
      });

      const list = items.filter(Boolean).sort((a, b) => new Date(b.time) - new Date(a.time));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ items: list });
    }

    if (req.method === 'POST') {
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      if (body.action === 'delete') {
        if (!isAuthorized(req)) {
          return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '请重新登录' });
        }
        const file = String(body.file || '');
        if (!/^(guestbook|comments)\/[^\r\n]+\.json$/.test(file) || file.includes('..')) {
          return res.status(400).json({ error: 'file 不合法' });
        }
        const found = await call(apiUrl, authToken, 'b2_list_file_names', { bucketId, prefix: file, maxFileCount: 10 });
        const target = (found.files || []).find((f) => f.fileName === file);
        if (!target) return res.status(404).json({ error: '找不到这条评论' });
        await call(apiUrl, authToken, 'b2_delete_file_version', { fileName: target.fileName, fileId: target.fileId });
        return res.status(200).json({ success: true });
      }

      if (String(body.website || '').trim()) {
        return res.status(200).json({ success: true }); // 机器人蜜罐
      }

      const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket?.remoteAddress || 'unknown');
      if (!checkRate(ip)) {
        return res.status(429).json({ error: '发得太快了，稍后再试' });
      }

      const type = body.type === 'card' ? 'card' : 'guestbook';
      const postId = String(body.postId || '');
      const name = String(body.name || '').trim().slice(0, MAX_NAME) || '匿名';
      const text = String(body.text || '').trim().slice(0, MAX_TEXT);
      const isPrivate = Boolean(body.private);

      if (!text) return res.status(400).json({ error: '内容不能为空' });
      if (type === 'card' && !/^[A-Za-z0-9_-]{1,80}$/.test(postId)) {
        return res.status(400).json({ error: 'postId 不合法' });
      }

      const stamp = Date.now();
      const prefix = isPrivate ? 'p-' : '';
      const baseName = `${prefix}${stamp}-${Math.random().toString(16).slice(2, 8)}.json`;
      const fileName = type === 'guestbook'
        ? `guestbook/${baseName}`
        : `comments/${postId}/${baseName}`;

      const item = { name, text, time: new Date(stamp).toISOString(), private: isPrivate };
      await uploadJson(apiUrl, authToken, bucketId, fileName, item);

      return res.status(200).json({ success: true, item: { ...item, file: fileName } });
    }

    return res.status(405).json({ error: '不支持的方法' });
  } catch (error) {
    console.error('[Comments Error]', error);
    return res.status(error.status || 500).json({
      error: '评论服务失败',
      code: error.code || 'comments_failed',
      message: error.message
    });
  }
}
