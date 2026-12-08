// api/translate.js
// 公开的文本翻译接口：优先 Google 翻译的免密端点，失败时回退 MyMemory。
// 只翻译纯文本（前端会先去掉 HTML 标签），避免破坏排版。

const MAX_CHARS = 4500;
const TARGETS = new Set(['zh-CN', 'ja', 'en']);

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function detectScript(text) {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
  if (/^[\x00-\x7F\s\p{P}\p{S}]+$/u.test(text)) return 'en';
  return '';
}

function looksLikeError(text) {
  return /INVALID SOURCE LANGUAGE|QUERY LENGTH LIMIT|MYMEMORY WARNING|PLEASE SELECT TWO DISTINCT/i.test(text || '');
}

async function googleTranslate(text, target) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(text)}`;
  const upstream = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Accept: 'application/json'
    }
  });
  if (!upstream.ok) throw new Error(`google ${upstream.status}`);
  const data = await upstream.json();
  const translated = (data[0] || []).map((seg) => seg && seg[0] ? seg[0] : '').join('');
  if (!translated) throw new Error('empty translation');
  return { translated, detected: data[2] || '' };
}

async function myMemoryTranslate(text, source, target) {
  const pair = `${source}|${target}`;
  const mm = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 450))}&langpair=${encodeURIComponent(pair)}`);
  const data = await mm.json();
  const translated = data && data.responseData && data.responseData.translatedText;
  if (!translated || looksLikeError(translated)) throw new Error('mymemory failed');
  return translated;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: '只支持 POST 请求' });

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const text = clean(body.text);
  const target = TARGETS.has(body.target) ? body.target : 'zh-CN';

  if (!text) return res.status(400).json({ error: '缺少 text' });
  if (text.length > MAX_CHARS) return res.status(400).json({ error: '文本太长', message: `最多 ${MAX_CHARS} 字` });

  const detected = detectScript(text);

  // 本来就是这个语言，直接返回原文，避免无意义的翻译
  if (detected === target) {
    return res.status(200).json({ translated: text, target, detected, same: true });
  }

  let lastError = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const result = await googleTranslate(text, target);
      res.setHeader('Cache-Control', 'public, s-maxage=86400, max-age=3600');
      return res.status(200).json({ translated: result.translated, target, detected: result.detected || detected });
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, attempt * 500));
    }
  }

  if (detected) {
    try {
      const translated = await myMemoryTranslate(text, detected, target);
      return res.status(200).json({ translated, target, detected, fallback: 'mymemory' });
    } catch (error) {
      lastError = error;
    }
  }

  console.error('[Translate Error]', lastError);
  return res.status(502).json({ error: '翻译服务暂时不可用', message: lastError ? lastError.message : 'unknown' });
}
