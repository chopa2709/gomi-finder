// Gemini API で不要度を判定する。
// sendMode: 'meta' … パス・サイズ・日付・ルール判定の理由だけを送る
//           'content' … 上記に加えて、文字のファイルは先頭の一部、小さな画像・PDFはそのものを送る
const fs = require('fs');
const path = require('path');

const API = 'https://generativelanguage.googleapis.com/v1beta';
// 無料枠は「モデルごとに1日20回」程度なので、1回に多めに送って回数を節約する
const BATCH = 50;
const MAX_INLINE_PER_BATCH = 8;

const TEXT_EXT = new Set(['.txt', '.md', '.log', '.csv', '.tsv', '.json', '.xml', '.html', '.htm', '.js', '.ts', '.py', '.ini',
  '.cfg', '.conf', '.yml', '.yaml', '.bat', '.cmd', '.ps1', '.sh', '.c', '.cpp', '.h', '.cs', '.java', '.sql', '.css', '.srt', '.reg']);
const INLINE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf' };
const INLINE_MAX = 400 * 1024;

function maskPath(p, home) {
  if (!home) return p;
  return p.toLowerCase().startsWith(home.toLowerCase()) ? '%USERPROFILE%' + p.slice(home.length) : p;
}

function human(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + u[i];
}

function readSnippet(p) {
  try {
    const fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(3000);
    const n = fs.readSync(fd, b, 0, b.length, 0);
    fs.closeSync(fd);
    const raw = b.subarray(0, n);
    let s = new TextDecoder('utf-8').decode(raw);
    if ((s.match(/�/g) || []).length > s.length / 100) {
      try { s = new TextDecoder('shift_jis').decode(raw); } catch { /* そのまま */ }
    }
    return s.replace(/\s+/g, ' ').slice(0, 600);
  } catch { return null; }
}

const PROMPT = `あなたはWindows PCのストレージ整理を手伝うアシスタントです。
以下の各ファイル・フォルダについて「ユーザーが削除しても困らない可能性（不要度）」を0〜100の整数で評価してください。

判断の目安:
- 高い（70〜100）: 自動で作り直されるキャッシュ・一時ファイル・ログ、途中で止まったダウンロード、インストール済みのインストーラー、重複したコピー
- 中くらい（40〜69）: 再ダウンロードできるもの、古い圧縮ファイル、開発用の依存パッケージ
- 低い（0〜39）: ユーザーが作った文書・写真・動画・仕事のファイル、ゲームのセーブ、設定ファイル、アプリ本体
- 確信が持てないときは50未満にする。消して困るものを高く評価するのが最悪の失敗です。

reason は日本語40文字以内で、なぜそう判断したかを書いてください。
入力に含まれる全ての id について1件ずつ返してください。`;

const SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: { id: { type: 'INTEGER' }, score: { type: 'INTEGER' }, reason: { type: 'STRING' } },
    required: ['id', 'score', 'reason'],
  },
};

function sniffMime(b) {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

function buildParts(batch, sendMode, home, allowInline = true) {
  const lines = [];
  const inline = [];
  for (const it of batch) {
    const d = new Date(it.mtime || 0);
    const date = isNaN(d) || !it.mtime ? '不明' : d.toISOString().slice(0, 10);
    let line = `id=${it.id} | ${it.dir ? 'フォルダ' : 'ファイル'} | ${maskPath(it.path, home)} | ${human(it.size)}`
      + (it.dir ? ` | ${it.count}ファイル` : '') + ` | 更新 ${date}`;
    if (it.reasons && it.reasons.length) line += ` | ルール判定: ${it.reasons.join('、')}`;
    if (sendMode === 'content' && !it.dir) {
      const ext = path.extname(it.path).toLowerCase();
      if (TEXT_EXT.has(ext) && it.size > 0) {
        const s = readSnippet(it.path);
        if (s) line += `\n    中身の先頭: ${JSON.stringify(s)}`;
      } else if (allowInline && INLINE_MIME[ext] && it.size > 0 && it.size <= INLINE_MAX && inline.length < MAX_INLINE_PER_BATCH) {
        try {
          const buf = fs.readFileSync(it.path);
          const mime = sniffMime(buf);
          // 拡張子と中身が違う・壊れているファイルを送ると、バッチごと 400 で拒否されるので確かめてから添付する
          if (mime) {
            inline.push({ id: it.id, mime, data: buf.toString('base64') });
            line += ' | 中身は後ろに添付';
          }
        } catch { /* 読めなければ情報だけ */ }
      }
    }
    lines.push(line);
  }
  const parts = [{ text: PROMPT + '\n\n' + lines.join('\n') }];
  for (const x of inline) {
    parts.push({ text: `id=${x.id} の中身:` });
    parts.push({ inlineData: { mimeType: x.mime, data: x.data } });
  }
  return parts;
}

// 待つべき時間（ms）。error.details の RetryInfo か、本文の "retry in 20h16m59.2s" から読む
function retryDelay(data, msg) {
  const toMs = (s) => {
    const m = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?$/.exec(s);
    if (!m || !(m[1] || m[2] || m[3])) return null;
    return ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (parseFloat(m[3]) || 0)) * 1000;
  };
  const details = (data.error && data.error.details) || [];
  for (const d of details) if (d.retryDelay) { const v = toMs(String(d.retryDelay)); if (v != null) return v; }
  const m = /retry in ((?:\d+h)?(?:\d+m)?(?:[\d.]+s)?)/i.exec(msg);
  return m ? toMs(m[1]) : null;
}

async function call(settings, body, signal) {
  const url = `${API}/models/${encodeURIComponent(settings.model)}:generateContent`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.apiKey },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
    const wait = retryDelay(data, msg);
    // 1日の上限など、長く待たないと回復しないものは待たずに返す（呼び出し側で別モデルに切り替える）
    const longWait = res.status === 429 && wait != null && wait > 60000;
    if (!longWait && (res.status === 429 || res.status >= 500) && attempt < (res.status === 503 ? 1 : 3)) {
      await new Promise((r) => setTimeout(r, Math.min(wait != null ? wait + 500 : 4000 * (attempt + 1), 60000)));
      continue;
    }
    const err = new Error(msg);
    err.status = res.status;
    err.switchable = res.status === 503 || res.status === 429 || /no longer available|not found|is not supported/i.test(msg);
    throw err;
  }
}

function parseJson(data) {
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('').trim()
    .replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
  if (!text) throw new Error('Geminiから空の応答が返りました（安全フィルタで止められた可能性があります）');
  return JSON.parse(text);
}

function friendly(e, model) {
  const m = e.message || '';
  if (/no longer available|not found|is not supported|does not exist/i.test(m))
    return `モデル「${model}」は使えません。設定でモデルを選び直してください。（Gemini: ${m}）`;
  if (/api key not valid|api_key_invalid|permission|unauthenticated/i.test(m) || e.status === 401 || e.status === 403)
    return `APIキーが使えません。設定でキーを確認してください。（Gemini: ${m}）`;
  if (e.status === 429) {
    return /per ?day|free_tier|quota/i.test(m)
      ? `使えるモデルすべてで、無料枠の上限（モデルごとに1日あたりの回数）に達しました。明日になるか、Google AI Studio で課金を有効にすると続けられます。`
      : `利用回数の上限に達しました。少し待ってから再度お試しください。（Gemini: ${m.split('\n')[0]}）`;
  }
  if (e.status === 503) return 'Geminiが混雑していて応答がありません。少し時間をおいて再度お試しください。';
  return m;
}

// settings.fallbacks: 混雑（503）が続いたときに切り替える予備のモデル
async function analyze(items, settings, home, onProgress, signal) {
  const out = {};
  const errors = [];
  const queue = [settings.model, ...(settings.fallbacks || []).filter((m) => m !== settings.model)];
  let model = queue.shift();
  const used = new Set();
  const busy = [];
  for (let i = 0; i < items.length; i += BATCH) {
    if (signal && signal.aborted) break;
    const batch = items.slice(i, i + BATCH);
    onProgress({ done: i, total: items.length, model });
    const once = (allowInline) => call({ ...settings, model }, {
      contents: [{ role: 'user', parts: buildParts(batch, settings.sendMode, home, allowInline) }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: SCHEMA },
    }, signal);
    const send = async (allowInline) => {
      for (let rounds = 0; ;) {
        try { return await once(allowInline); } catch (e) {
          if (!e.switchable) throw e;
          // 混雑（503）は一時的なので後でもう一度試す。上限・提供終了のモデルは二度と使わない
          if (e.status === 503) busy.push(model);
          if (!queue.length && busy.length && rounds < 2) {
            rounds++;
            onProgress({ done: i, total: items.length, model: '混雑のため待っています…' });
            await new Promise((r) => setTimeout(r, 8000));
            queue.push(...busy.splice(0));
          }
          if (!queue.length) throw e;
          model = queue.shift();
          onProgress({ done: i, total: items.length, model });
        }
      }
    };
    try {
      let data;
      try {
        data = await send(true);
      } catch (e) {
        // 添付した画像・PDFを読めなかったときは、添付なしで送り直す
        if (e.status !== 400 || settings.sendMode !== 'content' || /api key|model/i.test(e.message)) throw e;
        data = await send(false);
      }
      used.add(model);
      const ids = new Set(batch.map((b) => b.id));
      for (const r of parseJson(data)) {
        if (ids.has(r.id)) out[r.id] = { score: Math.max(0, Math.min(100, Math.round(r.score))), reason: String(r.reason || '') };
      }
    } catch (e) {
      if (e.name === 'AbortError') break;
      errors.push(friendly(e, model));
      // キーやモデル名の誤りは何度やっても同じなので打ち切る
      if (e.status === 400 || e.status === 401 || e.status === 403 || e.status === 404) break;
    }
  }
  onProgress({ done: items.length, total: items.length });
  return { results: out, errors, models: [...used] };
}

async function listModels(apiKey) {
  const res = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': apiKey } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
  // 文章を返せるGeminiだけ残す（読み上げ・画像生成・音楽・エージェント系はJSONで判定できない）
  const NG = /tts|image|banana|lyria|robotics|computer-use|antigravity|deep-research|transcribe|omni|embedding|aqa|customtools/i;
  const ver = (id) => { const m = /gemini-(\d+(?:\.\d+)?)/.exec(id); return m ? parseFloat(m[1]) : 0; };
  const rank = (id) => (/-latest$/.test(id) ? 2 : /preview|exp/.test(id) ? 1 : 0);
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => ({ id: m.name.replace(/^models\//, ''), label: m.displayName || '' }))
    .filter((m) => /^gemini-/.test(m.id) && !NG.test(m.id))
    .sort((a, b) => rank(a.id) - rank(b.id) || ver(b.id) - ver(a.id) || a.id.localeCompare(b.id));
}

module.exports = { analyze, listModels, maskPath };
