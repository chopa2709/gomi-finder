// スキャン本体（worker_threads で動かす）。
// 全ファイルを画面に渡すと重すぎるので、ここで「候補」「大きい順」「古い順」「重複」「フォルダ集計」に絞って返す。
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const R = require('./rules');

const { roots, options, cancelBuf } = workerData;
const cancelFlag = new Int32Array(cancelBuf);
const cancelled = () => Atomics.load(cancelFlag, 0) === 1;
const ctx = R.makeCtx(process.env);
const now = Date.now();
const MB = 1024 * 1024;

const TOP_SIZE = 5000;
const TOP_OLD = 3000;
const MAX_CANDIDATES = 30000;
const MAX_FOLDERS = 30000;

class TopK {
  // better(a, b): a の方が残すべきなら true
  constructor(k, better) { this.k = k; this.better = better; this.h = []; }
  push(x) {
    const h = this.h;
    if (h.length < this.k) { h.push(x); this.up(h.length - 1); return; }
    if (this.better(x, h[0])) { h[0] = x; this.down(0); }
  }
  up(i) {
    const h = this.h;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.better(h[p], h[i])) break; // 根に「一番残す価値が低いもの」を置く
      [h[p], h[i]] = [h[i], h[p]]; i = p;
    }
  }
  down(i) {
    const h = this.h;
    for (;;) {
      const l = i * 2 + 1, r = l + 1;
      let m = i;
      if (l < h.length && this.better(h[m], h[l])) m = l;
      if (r < h.length && this.better(h[m], h[r])) m = r;
      if (m === i) break;
      [h[m], h[i]] = [h[i], h[m]]; i = m;
    }
  }
}

const dirPath = [], dirParent = [], dirSize = [], dirFiles = [], dirJunk = [];
function addDir(p, parent, junk) {
  dirPath.push(p); dirParent.push(parent); dirSize.push(0); dirFiles.push(0); dirJunk.push(junk);
  return dirPath.length - 1;
}

const junks = [];
const cands = [];
const sizeTop = new TopK(TOP_SIZE, (a, b) => a.s > b.s);
const oldTop = new TopK(TOP_OLD, (a, b) => a.m < b.m);
const bySize = new Map();
const catStats = {};
const extStats = new Map();
const AGE_BUCKETS = [['1か月以内', 30], ['1〜6か月', 182], ['6か月〜1年', 365], ['1〜3年', 365 * 3], ['3年以上', Infinity]];
const ageStats = AGE_BUCKETS.map(([label]) => ({ label, count: 0, bytes: 0 }));

let files = 0, dirs = 0, bytes = 0, errors = 0;
let lastPost = 0;
let currentDir = '';

function progress(phase, extra) {
  const t = Date.now();
  if (t - lastPost < 250) return;
  lastPost = t;
  parentPort.postMessage({ type: 'progress', phase, files, dirs, bytes, dir: currentDir, ...extra });
}

function walk() {
  const stack = [];
  for (const r of roots) {
    const full = path.resolve(r);
    stack.push({ p: full, l: R.lower(full), di: addDir(full, -1, -1), junk: -1 });
  }
  while (stack.length) {
    if (cancelled()) return;
    const cur = stack.pop();
    currentDir = cur.p;
    let ents;
    try { ents = fs.readdirSync(cur.p, { withFileTypes: true }); } catch { errors++; continue; }
    dirs++;
    for (const e of ents) {
      if (e.isSymbolicLink()) continue; // ジャンクション・シンボリックリンクは辿らない（二重計上と無限ループ防止）
      const full = path.join(cur.p, e.name);
      if (e.isDirectory()) {
        if (cur.junk >= 0) { stack.push({ p: full, l: '', di: cur.di, junk: cur.junk }); continue; }
        const l = R.lower(full);
        const c = R.classifyDir(l, e.name.toLowerCase(), cur.l, ctx, options);
        if (c && c.skip) continue;
        if (c && c.junk) {
          const j = junks.push({ p: full, score: c.score, reason: c.reason, s: 0, count: 0, m: 0 }) - 1;
          stack.push({ p: full, l, di: addDir(full, cur.di, j), junk: j });
        } else {
          stack.push({ p: full, l, di: addDir(full, cur.di, -1), junk: -1 });
        }
        continue;
      }
      if (!e.isFile()) continue;
      const st = (() => { try { return fs.statSync(full, { throwIfNoEntry: false }); } catch { return null; } })();
      if (!st) { errors++; continue; }
      const size = st.size, mtime = st.mtimeMs;
      files++; bytes += size;
      dirSize[cur.di] += size; dirFiles[cur.di]++;

      const nameL = e.name.toLowerCase();
      const ext = path.extname(nameL);
      const cat = R.category(ext);
      const cs = catStats[cat] || (catStats[cat] = { count: 0, bytes: 0 });
      cs.count++; cs.bytes += size;
      const es = extStats.get(ext) || { count: 0, bytes: 0 };
      es.count++; es.bytes += size; extStats.set(ext, es);
      const ageDays = (now - mtime) / 86400000;
      for (let i = 0; i < AGE_BUCKETS.length; i++) {
        if (ageDays < AGE_BUCKETS[i][1]) { ageStats[i].count++; ageStats[i].bytes += size; break; }
      }

      if (cur.junk >= 0) {
        const J = junks[cur.junk];
        J.s += size; J.count++; if (mtime > J.m) J.m = mtime;
      } else if (!R.SKIP_FILES.has(nameL)) {
        const l = cur.l + '\\' + nameL;
        const r = R.scoreFile(l, nameL, ext, size, mtime, now, cur.l, ctx);
        const rec = { p: full, s: size, m: mtime, sc: r.score, rs: r.reasons, ext, cat };
        if (r.score > 0) cands.push(rec);
        sizeTop.push(rec);
        if (size >= MB) oldTop.push(rec);
        if (options.dupes && size >= options.dupMin) {
          const arr = bySize.get(size);
          if (arr) arr.push(rec); else bySize.set(size, [rec]);
        }
      }
      if ((files & 255) === 0) progress('scan');
    }
  }
}

// ---- 重複検出 ----
const CHUNK = 64 * 1024;
const buf = Buffer.allocUnsafe(1024 * 1024);

function quickHash(p, size) {
  const fd = fs.openSync(p, 'r');
  try {
    const h = crypto.createHash('sha1');
    const offs = size <= CHUNK * 3 ? [0] : [0, Math.floor(size / 2), size - CHUNK];
    for (const o of offs) {
      const n = fs.readSync(fd, buf, 0, size <= CHUNK * 3 ? size : CHUNK, o);
      h.update(buf.subarray(0, n));
    }
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}

function fullHash(p) {
  const fd = fs.openSync(p, 'r');
  try {
    const h = crypto.createHash('sha1');
    let pos = 0, n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, pos)) > 0) {
      h.update(buf.subarray(0, n)); pos += n;
      if (cancelled()) throw new Error('cancelled');
    }
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) {
    let k;
    try { k = keyFn(x); } catch { continue; }
    const a = m.get(k); if (a) a.push(x); else m.set(k, [x]);
  }
  return [...m.values()].filter((a) => a.length > 1);
}

function findDupes() {
  const groups = [...bySize.values()].filter((a) => a.length > 1);
  const total = groups.length;
  const out = [];
  let done = 0;
  for (const g of groups) {
    if (cancelled()) break;
    done++;
    currentDir = g[0].p;
    progress('hash', { done, total });
    for (const q of groupBy(g, (r) => quickHash(r.p, r.s))) {
      // 256MB以下は全体を読んで確かめる。それより大きいものは先頭・中央・末尾の一致で判断する
      const finals = q[0].s <= 256 * MB ? groupBy(q, (r) => fullHash(r.p)) : [q];
      out.push(...finals.map((f) => ({ members: f, exact: q[0].s <= 256 * MB })));
    }
  }
  return out;
}

function run() {
  const t0 = Date.now();
  walk();
  let dupGroups = [];
  if (options.dupes && !cancelled()) {
    try { dupGroups = findDupes(); } catch (e) { if (e.message !== 'cancelled') throw e; }
  }

  // ---- 候補をまとめる ----
  const recs = new Map();
  cands.sort((a, b) => b.sc - a.sc || b.s - a.s);
  for (const r of cands.slice(0, MAX_CANDIDATES)) recs.set(r.p, r);
  for (const r of sizeTop.h) recs.set(r.p, r);
  for (const r of oldTop.h) recs.set(r.p, r);

  const dupOut = [];
  let gid = 0;
  for (const g of dupGroups) {
    gid++;
    const m = g.members.sort((a, b) => a.m - b.m || a.p.length - b.p.length);
    const keeper = m[0];
    m.forEach((r, i) => {
      r.dup = gid; r.keeper = i === 0;
      if (i > 0) {
        r.rs = [...r.rs, `同じ内容のファイルが他にもあります（元: ${path.basename(keeper.p)}）`];
        r.sc = r.sc > 0 ? Math.min(99, Math.max(r.sc, 55) + 5) : 55;
      }
      recs.set(r.p, r);
    });
    dupOut.push({ id: gid, size: keeper.s, count: m.length, wasted: keeper.s * (m.length - 1), exact: g.exact });
  }

  const items = [];
  let id = 0;
  for (const r of recs.values()) {
    items.push({
      id: ++id, path: r.p, name: path.basename(r.p), ext: r.ext, cat: r.cat, size: r.s, mtime: r.m, dir: false,
      score: r.sc, reasons: r.rs, dup: r.dup || 0, keeper: !!r.keeper, prot: R.isProtected(r.p, ctx),
    });
  }
  for (const j of junks) {
    if (j.s === 0 && j.count === 0) continue;
    items.push({
      id: ++id, path: j.p, name: path.basename(j.p), ext: '', cat: 'folder', size: j.s, mtime: j.m, dir: true, count: j.count,
      score: j.score, reasons: [j.reason], dup: 0, keeper: false, prot: R.isProtected(j.p, ctx),
    });
  }

  // ---- フォルダ集計（子は必ず親より後に登録されているので、後ろから足し上げればよい）----
  const cumFiles = dirFiles.slice();
  for (let i = dirPath.length - 1; i > 0; i--) {
    const p = dirParent[i];
    if (p >= 0) { dirSize[p] += dirSize[i]; cumFiles[p] += cumFiles[i]; }
  }
  const idx = [];
  for (let i = 0; i < dirPath.length; i++) if (dirSize[i] >= MB || dirParent[i] < 0) idx.push(i);
  idx.sort((a, b) => dirSize[b] - dirSize[a]);
  const folders = idx.slice(0, MAX_FOLDERS).map((i) => ({
    id: i, path: dirPath[i], name: dirParent[i] < 0 ? dirPath[i] : path.basename(dirPath[i]), parent: dirParent[i],
    size: dirSize[i], files: cumFiles[i], junk: dirJunk[i] >= 0, prot: R.isProtected(dirPath[i], ctx),
  }));

  const exts = [...extStats.entries()].map(([ext, v]) => ({ ext: ext || '(拡張子なし)', ...v }))
    .sort((a, b) => b.bytes - a.bytes).slice(0, 40);

  parentPort.postMessage({
    type: 'done',
    result: {
      cancelled: cancelled(),
      stats: { files, dirs, bytes, errors, ms: Date.now() - t0, roots, at: now },
      items, folders, dupGroups: dupOut, categories: catStats, exts, ages: ageStats,
    },
  });
}

try { run(); } catch (e) { parentPort.postMessage({ type: 'error', message: String(e && e.stack || e) }); }
