// api/comments.js
// 留言 / 卡片评论：按“每个内容一个 JSON 线程文件”存储，列表一次读取，避免逐条下载。
// 私密条目只对管理员可见。
import { verifyToken } from './_auth.js';

const B2_AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const GUESTBOOK_FILE = 'guestbook/thread.json';
const MAX_NAME = 30;
const MAX_TEXT = 1000;
const MAX_ITEMS = 200;
const RATE_WINDOW = 10 * 60 * 1000;
const RATE_MAX = 8;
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
  return verifyToken(req.headers && req.headers['x-gallery-token']);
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
          await new Promise((r) => setTimeout(r, attempt * 1000));
          continue;
        }
        throw err;
      }
      return data;
    } catch (error) {
      lastError = error;
      if (attempt >= 3) break;
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }
  throw lastError || fail('upload_failed', '写入评论失败', 502);
}

function downloadUrl(bucketName, fileName) {
  return `https://f005.backblazeb2.com/file/${encodeURIComponent(bucketName)}/${String(fileName).split('/').map(encodeURIComponent).join('/')}`;
}

async function readThread(bucketName, fileName) {
  const res = await fetch(downloadUrl(bucketName, fileName), { cache: 'no-store' });
  if (res.status === 404) return [];
  if (!res.ok) throw fail('read_failed', '读取评论失败', 502);
  const data = await res.json().catch(() => null);
  return Array.isArray(data && data.items) ? data.items : [];
}

function threadFile(type, postId) {
  return type === 'guestbook' ? GUESTBOOK_FILE : `comments/${postId}.json`;
}

function publicItem(item) {
  return {
    id: String(item.id || ''),
    name: String(item.name || '').slice(0, MAX_NAME),
    text: String(item.text || '').slice(0, MAX_TEXT),
    time: item.time || '',
    private: Boolean(item.private)
  };
}

function checkRate(ip) {
  const now = Date.now();
  const list = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW);
  if (list.length >= RATE_MAX) return false;
  list.push(now);
  rateBuckets.set(ip, list);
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
        const guestbook = await readThread(bucketName, GUESTBOOK_FILE);
        const listing = await call(apiUrl, authToken, 'b2_list_file_names', { bucketId, prefix: 'comments/', maxFileCount: 1000 });
        const files = (listing.files || [])
          .map((file) => String(file.fileName))
          .filter((name) => /^comments\/[^/]+\.json$/.test(name));

        const threads = await mapLimit(files, 6, async (name) => {
          const pid = name.slice('comments/'.length, -'.json'.length);
          return [pid, await readThread(bucketName, name)];
        });

        const counts = {};
        const latest = {};
        for (const entry of threads) {
          if (!entry) continue;
          const [pid, items] = entry;
          const visible = items.filter((item) => authorized || !item.private);
          if (!visible.length) continue;
          counts[pid] = visible.length;
          const first = visible.slice().sort((a, b) => new Date(b.time) - new Date(a.time))[0];
          latest[pid] = publicItem(first);
        }

        const visibleGuestbook = guestbook.filter((item) => authorized || !item.private);
        return res.status(200).json({ guestbook: visibleGuestbook.length, counts, latest });
      }

      if (type !== 'guestbook' && !/^[A-Za-z0-9_-]{1,80}$/.test(postId)) {
        return res.status(400).json({ error: 'postId 不合法' });
      }

      const items = await readThread(bucketName, threadFile(type, postId));
      const visible = items
        .filter((item) => authorized || !item.private)
        .map(publicItem)
        .sort((a, b) => new Date(b.time) - new Date(a.time))
        .slice(0, MAX_ITEMS);

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ items: visible });
    }

    if (req.method === 'POST') {
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      if (body.action === 'delete') {
        if (!isAuthorized(req)) {
          return res.status(401).json({ error: '未授权', code: 'unauthorized', message: '请重新登录' });
        }

        const type = body.type === 'card' ? 'card' : 'guestbook';
        const postId = String(body.postId || '');
        const id = String(body.id || '');
        if (!id) return res.status(400).json({ error: '缺少评论 id' });
        if (type === 'card' && !/^[A-Za-z0-9_-]{1,80}$/.test(postId)) {
          return res.status(400).json({ error: 'postId 不合法' });
        }

        const fileName = threadFile(type, postId);
        const items = await readThread(bucketName, fileName);
        const next = items.filter((item) => String(item.id) !== id);
        if (next.length === items.length) return res.status(404).json({ error: '评论不存在' });
        await uploadJson(apiUrl, authToken, bucketId, fileName, { items: next });
        return res.status(200).json({ success: true });
      }

      if (String(body.website || '').trim()) {
        return res.status(200).json({ success: true });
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
      const item = {
        id: `${stamp}-${Math.random().toString(16).slice(2, 8)}`,
        name,
        text,
        time: new Date(stamp).toISOString(),
        private: isPrivate
      };

      const fileName = threadFile(type, postId);
      const items = await readThread(bucketName, fileName);
      await uploadJson(apiUrl, authToken, bucketId, fileName, { items: [item, ...items].slice(0, MAX_ITEMS) });

      return res.status(200).json({ success: true, item: publicItem(item) });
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
