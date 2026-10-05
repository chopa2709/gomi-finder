'use strict';
// api は preload.js が window.api として公開している
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// ---------------------------------------------------------------- state
const S = {
  targets: [], places: null, settings: null,
  data: null, items: [], folders: [],
  itemById: new Map(), folderById: new Map(), childrenOf: new Map(), folderByLower: new Map(),
  tab: 'rank', rankSrc: 'rule',
  display: { rank: 'table', size: 'table', old: 'table', folders: 'list' },
  q: '', minSize: 0, minScore: 0,
  sort: { rank: null, size: { key: 'size', dir: -1 }, old: { key: 'mtime', dir: 1 } },
  folderCwd: null, typeCat: null, tileLimit: 300,
  sel: new Set(), selF: new Set(), delMode: 'trash',
  busy: false, list: null, rows: [],
  bulk: { th: 70, src: 'auto', scope: 'visible', skipKeeper: true },
};

// ---------------------------------------------------------------- utils
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function human(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n < 10 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
}
const num = (n) => Number(n || 0).toLocaleString('ja-JP');
function fmtDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}
const lower = (p) => p.toLowerCase().replace(/[\\/]+$/, '');
const under = (l, dir) => l === dir || l.startsWith(dir.endsWith('\\') ? dir : dir + '\\');
const parentDir = (p) => p.replace(/[\\/][^\\/]*$/, '');
const scoreClass = (v) => (v == null ? 's-none' : v >= 70 ? 's-hi' : v >= 40 ? 's-mid' : v > 0 ? 's-lo' : 's-none');
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const CAT = {
  video: ['動画', '#d0605e'], image: ['画像', '#4f8fd6'], audio: ['音楽・音声', '#9a6bd0'], doc: ['文書', '#3fa37a'],
  archive: ['圧縮・イメージ', '#d99a3a'], installer: ['インストーラー・プログラム', '#6c7bd8'],
  temp: ['一時・ログ・キャッシュ', '#c76b9e'], dev: ['開発', '#4aa5b5'], other: ['その他', '#8d939b'], folder: ['フォルダ（まとめて）', '#b0705e'],
};

// 不要度の表示値。不要度ランキングでは選んだ判定元、それ以外ではAIがあればAIを優先
function shownScore(it) {
  if (S.tab === 'rank') return S.rankSrc === 'ai' ? { v: it.ai, ai: true } : { v: it.score, ai: false };
  return it.ai != null ? { v: it.ai, ai: true } : { v: it.score, ai: false };
}

// ---------------------------------------------------------------- init
async function init() {
  [S.settings, S.places] = await Promise.all([api.getSettings(), api.places()]);
  S.delMode = S.settings.deleteMode || 'trash';
  $('#optSkip').checked = S.settings.skipSystem !== false;
  $('#optDupes').checked = S.settings.dupes !== false;
  if (S.places.shortcuts[0]) S.targets = [S.places.shortcuts[0].path];
  renderTargets();
  renderPlaceMenu();
  renderMode();
  renderDelMode();
  renderEmpty();
  updateSelbar();
}

function renderTargets() {
  $('#targetChips').innerHTML = S.targets.length
    ? S.targets.map((t, i) => `<span class="chip" title="${esc(t)}"><span>${esc(t)}</span><button data-rm="${i}" title="外す">×</button></span>`).join('')
    : '<span class="muted">（場所を追加してください）</span>';
  $('#btnScan').disabled = S.busy || !S.targets.length;
}

function renderPlaceMenu() {
  const m = $('#placeMenu');
  m.innerHTML = '<h4>ドライブ全体</h4>'
    + S.places.drives.map((d) => `<button data-place="${esc(d)}">${esc(d)}</button>`).join('')
    + '<h4>よく使う場所</h4>'
    + S.places.shortcuts.map((s) => `<button data-place="${esc(s.path)}">${esc(s.label)}<small>${esc(s.path)}</small></button>`).join('')
    + '<h4>そのほか</h4><button data-place="__pick">フォルダを選ぶ…</button>';
}

function addTargets(paths) {
  for (const p of paths) if (!S.targets.some((t) => lower(t) === lower(p))) S.targets.push(p);
  renderTargets();
}

$('#btnAddTarget').onclick = (e) => { e.stopPropagation(); $('#placeMenu').hidden = !$('#placeMenu').hidden; };
document.addEventListener('click', () => { $('#placeMenu').hidden = true; });
$('#placeMenu').onclick = async (e) => {
  const b = e.target.closest('[data-place]');
  if (!b) return;
  if (b.dataset.place === '__pick') addTargets(await api.pickFolders());
  else addTargets([b.dataset.place]);
};
$('#targetChips').onclick = (e) => {
  const b = e.target.closest('[data-rm]');
  if (b) { S.targets.splice(Number(b.dataset.rm), 1); renderTargets(); }
};

function renderMode() {
  const s = S.settings;
  const pill = $('#modePill');
  if (!s.aiEnabled) { pill.textContent = 'APIを使わないモード'; pill.className = 'pill'; }
  else if (!s.hasKey) { pill.textContent = 'Gemini: キー未設定'; pill.className = 'pill'; }
  else { pill.textContent = `Gemini（${s.sendMode === 'content' ? '中身まで' : '情報だけ'}）`; pill.className = 'pill on'; }
  $('#btnAi').disabled = S.busy;
}

function renderEmpty() {
  const home = S.places.shortcuts[0];
  const c = S.places.drives[0];
  $('#view').innerHTML = `
    <div class="empty">
      <h1>PCの中の要らないファイルを探します</h1>
      <p>スキャンした結果から、不要と思われるもの・大きいもの・重複しているものを一覧にします。<br>
      確認してチェックを入れたものだけを削除します。勝手に消すことはありません。</p>
      <div class="quick">
        ${home ? `<button data-quick="${esc(home.path)}"><b>ユーザーフォルダを調べる</b><small>${esc(home.path)}</small></button>` : ''}
        ${c ? `<button data-quick="${esc(c)}"><b>${esc(c)} ドライブ全体を調べる</b><small>時間がかかります</small></button>` : ''}
      </div>
      <p class="muted">${S.settings.aiEnabled ? 'Gemini APIを使うモードです。スキャンのあと「AIで判定」を押すと、AIの判定が加わります。'
        : 'いまはAPIを使わないモードです（ルール判定だけで、外部には何も送りません）。右上の ⚙ からGeminiを使うよう切り替えられます。'}</p>
    </div>`;
}

// ---------------------------------------------------------------- progress
let cancelFn = null;
function showProgress(title, detail, frac, onCancel) {
  $('#progress').hidden = false;
  $('#pTitle').textContent = title;
  $('#pDetail').textContent = detail || '';
  const bar = $('.pbar');
  bar.classList.toggle('indeterminate', frac == null);
  $('#pFill').style.width = frac == null ? '' : Math.round(frac * 100) + '%';
  cancelFn = onCancel || null;
  $('#pCancel').hidden = !onCancel;
}
function hideProgress() { $('#progress').hidden = true; cancelFn = null; }
$('#pCancel').onclick = () => { if (cancelFn) { cancelFn(); $('#pTitle').textContent = '中止しています…'; } };

function setBusy(b) {
  S.busy = b;
  $('#btnScan').disabled = b || !S.targets.length;
  $('#btnAi').disabled = b;
  $('#btnDelete').disabled = b || (S.sel.size + S.selF.size === 0);
}

// ---------------------------------------------------------------- scan
async function startScan() {
  if (S.busy || !S.targets.length) return;
  setBusy(true);
  showProgress('スキャン中', '準備しています…', null, () => api.scanCancel());
  try {
    const r = await api.scanStart(S.targets, { skipSystem: $('#optSkip').checked, dupes: $('#optDupes').checked });
    setData(r);
    if (r.cancelled) message('スキャンを中止しました', '<p>途中までの結果を表示しています。</p>');
  } catch (e) {
    message('スキャンに失敗しました', `<p>${esc(e.message)}</p>`);
  } finally {
    hideProgress();
    setBusy(false);
  }
}
$('#btnScan').onclick = startScan;

api.onScanProgress((p) => {
  if (p.phase === 'hash') {
    showProgress('重複を確認中', `${num(p.done)} / ${num(p.total)} グループ — ${p.dir}`, p.total ? p.done / p.total : null, () => api.scanCancel());
  } else {
    showProgress(`スキャン中 ${num(p.files)} ファイル / ${human(p.bytes)}`, p.dir, null, () => api.scanCancel());
  }
});

function setData(r) {
  S.data = r;
  S.items = r.items;
  S.folders = r.folders;
  S.sel.clear(); S.selF.clear();
  S.folderCwd = null; S.typeCat = null;
  rebuildMaps();
  $('#summary').hidden = false;
  $('#tabs').hidden = false;
  $('#toolbar').hidden = false;
  renderAll();
}

function rebuildMaps() {
  S.itemById = new Map(S.items.map((i) => [i.id, i]));
  S.folderById = new Map(S.folders.map((f) => [f.id, f]));
  S.folderByLower = new Map(S.folders.map((f) => [lower(f.path), f]));
  S.childrenOf = new Map();
  for (const f of S.folders) {
    const p = S.folderById.has(f.parent) ? f.parent : -1;
    if (!S.childrenOf.has(p)) S.childrenOf.set(p, []);
    S.childrenOf.get(p).push(f);
  }
  for (const a of S.childrenOf.values()) a.sort((x, y) => y.size - x.size);
}

function renderAll() { renderSummary(); renderTabs(); renderToolbar(); renderView(); updateSelbar(); }

// ---------------------------------------------------------------- summary
function renderSummary() {
  const d = S.data;
  if (!d) return;
  const st = d.stats;
  const cand = S.items.filter((i) => i.score >= 50 && !i.prot);
  const aiDone = S.items.filter((i) => i.ai != null);
  const aiHigh = aiDone.filter((i) => i.ai >= 70 && !i.prot);
  const wasted = d.dupGroups.reduce((a, g) => a + g.wasted, 0);
  const sum = (a) => a.reduce((x, i) => x + i.size, 0);
  $('#summary').innerHTML = `
    <div class="stat"><div class="k">調べたファイル</div><div class="v">${num(st.files)}</div><div class="s">${num(st.dirs)} フォルダ・${(st.ms / 1000).toFixed(1)} 秒${st.errors ? `・読めなかった ${num(st.errors)}` : ''}</div></div>
    <div class="stat"><div class="k">合計サイズ</div><div class="v">${human(st.bytes)}</div><div class="s">${st.roots.map(esc).join('、')}</div></div>
    <div class="stat warn"><div class="k">不要候補（ルール判定50以上）</div><div class="v">${human(sum(cand))}</div><div class="s">${num(cand.length)} 件</div></div>
    <div class="stat"><div class="k">重複で無駄になっている容量</div><div class="v">${human(wasted)}</div><div class="s">${num(d.dupGroups.length)} グループ</div></div>
    <div class="stat ai"><div class="k">AIが不要と判定（70以上）</div><div class="v">${aiDone.length ? human(sum(aiHigh)) : '—'}</div><div class="s">${aiDone.length ? `${num(aiDone.length)} 件を判定済み` : S.settings.aiEnabled ? 'まだ判定していません' : 'APIを使わないモード'}</div></div>`;
}

// ---------------------------------------------------------------- tabs & toolbar
function renderTabs() { $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === S.tab)); }
$('#tabs').onclick = (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  S.tab = b.dataset.tab; S.tileLimit = 300;
  renderTabs(); renderToolbar(); renderView();
};

const SIZE_OPTS = [[0, 'すべての大きさ'], [1 << 20, '1MB以上'], [10 << 20, '10MB以上'], [100 << 20, '100MB以上'], [1 << 30, '1GB以上']];

function renderToolbar() {
  const t = S.tab;
  const parts = [];
  if (t !== 'types') {
    parts.push(`<input type="search" id="q" placeholder="名前・場所で絞り込み" value="${esc(S.q)}">`);
    parts.push(`<select id="minSize">${SIZE_OPTS.map(([v, l]) => `<option value="${v}" ${S.minSize === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`);
  }
  if (t === 'rank') {
    parts.push(`<div class="seg ai" id="rankSrc"><button data-v="rule" class="${S.rankSrc === 'rule' ? 'on' : ''}">ルール判定</button><button data-v="ai" class="${S.rankSrc === 'ai' ? 'on' : ''}">AI判定</button></div>`);
    parts.push(`<select id="minScore">${[[0, 'すべての不要度'], [30, '不要度30以上'], [50, '不要度50以上'], [70, '不要度70以上']]
      .map(([v, l]) => `<option value="${v}" ${S.minScore === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`);
  }
  if (t === 'rank' || t === 'size' || t === 'old') {
    parts.push(`<div class="seg" id="disp"><button data-v="table" class="${S.display[t] === 'table' ? 'on' : ''}">表</button><button data-v="tile" class="${S.display[t] === 'tile' ? 'on' : ''}">タイル</button></div>`);
  }
  if (t === 'folders') {
    parts.push(`<div class="seg" id="disp"><button data-v="list" class="${S.display.folders === 'list' ? 'on' : ''}">リスト</button><button data-v="treemap" class="${S.display.folders === 'treemap' ? 'on' : ''}">ツリーマップ</button></div>`);
    parts.push(`<div class="crumbs" id="crumbs"></div>`);
  }
  if (t === 'dupes') parts.push('<button id="pickAllDupes" class="ghost">すべてのグループで「元」以外を選択</button>');
  if (t !== 'folders') parts.push(bulkHtml());
  parts.push('<span class="grow"></span><span class="count" id="count"></span>');
  if (t !== 'types') parts.push('<button id="selVisible" class="ghost small">表示中をすべて選択</button><button id="csv" class="ghost small">CSVに書き出す</button>');
  $('#toolbar').innerHTML = parts.join('');

  const q = $('#q');
  if (q) q.oninput = debounce(() => { S.q = q.value.trim().toLowerCase(); S.tileLimit = 300; renderView(); }, 150);
  const ms = $('#minSize');
  if (ms) ms.onchange = () => { S.minSize = Number(ms.value); renderView(); };
  const sc = $('#minScore');
  if (sc) sc.onchange = () => { S.minScore = Number(sc.value); renderView(); };
  const rs = $('#rankSrc');
  if (rs) rs.onclick = (e) => { const b = e.target.closest('[data-v]'); if (b) { S.rankSrc = b.dataset.v; renderToolbar(); renderView(); } };
  const ds = $('#disp');
  if (ds) ds.onclick = (e) => { const b = e.target.closest('[data-v]'); if (b) { S.display[t] = b.dataset.v; renderToolbar(); renderView(); } };
  const pd = $('#pickAllDupes');
  if (pd) pd.onclick = () => { for (const it of S.items) if (it.dup && !it.keeper && !it.prot) S.sel.add(it.id); afterSel(); };
  const sv = $('#selVisible');
  if (sv) sv.onclick = selectVisible;
  const cv = $('#csv');
  if (cv) cv.onclick = exportCsv;
  bindBulk();
}

// ---------------------------------------------------------------- 一括選択（しきい値）
function bulkScore(it) {
  const s = S.bulk.src;
  return s === 'rule' ? it.score : s === 'ai' ? it.ai : (it.ai ?? it.score);
}
function bulkMatches() {
  const b = S.bulk;
  const pool = b.scope === 'visible' ? S.rows.filter((r) => r && !r.g && !r.rest && S.itemById.get(r.id) === r) : S.items;
  return pool.filter((it) => {
    if (it.prot) return false;
    if (b.skipKeeper && it.dup && it.keeper) return false;
    const v = bulkScore(it);
    return v != null && v > 0 && v >= b.th;
  });
}

function bulkHtml() {
  const b = S.bulk;
  const seg = (id, opts, cur) => `<div class="seg" id="${id}">${opts.map(([v, l]) => `<button data-v="${v}" class="${cur === v ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  return `<div class="dropdown">
    <button id="bulkBtn" class="ghost">一括選択 ▾</button>
    <div id="bulkMenu" class="menu bulk" hidden>
      <div class="bulk-row"><span class="bl">不要度</span>
        <input type="range" id="bulkTh" min="0" max="100" step="5" value="${b.th}">
        <b id="bulkThV" class="bv">${b.th} 以上</b></div>
      <div class="bulk-row"><span class="bl"></span><div class="quick-th">${[90, 70, 50, 30].map((v) => `<button data-th="${v}" class="small ${b.th === v ? 'on' : ''}">${v}以上</button>`).join('')}</div></div>
      <div class="bulk-row"><span class="bl">判定</span>${seg('bulkSrc', [['auto', 'AIがあればAI'], ['rule', 'ルール'], ['ai', 'AIだけ']], b.src)}</div>
      <div class="bulk-row"><span class="bl">対象</span>${seg('bulkScope', [['visible', 'いま表示中の一覧'], ['all', 'すべての候補']], b.scope)}</div>
      <label class="check"><input type="checkbox" id="bulkKeep" ${b.skipKeeper ? 'checked' : ''}> 重複ファイルの「元」は選ばない</label>
      <div class="bulk-prev" id="bulkPrev"></div>
      <div class="bulk-actions">
        <button id="bulkAdd" class="primary">選択に追加</button>
        <button id="bulkOnly">これだけを選択</button>
        <button id="bulkDel" class="ghost">選択から外す</button>
      </div>
    </div>
  </div>`;
}

function bindBulk() {
  const menu = $('#bulkMenu');
  if (!menu) return;
  const prev = () => {
    const m = bulkMatches();
    const already = m.filter((i) => S.sel.has(i.id)).length;
    $('#bulkThV').textContent = `${S.bulk.th} 以上`;
    $$('[data-th]', menu).forEach((x) => x.classList.toggle('on', Number(x.dataset.th) === S.bulk.th));
    $('#bulkPrev').innerHTML = `該当 <b>${num(m.length)}件</b>・${human(m.reduce((a, i) => a + i.size, 0))}`
      + (already ? `<span class="muted">（うち ${num(already)}件は選択済み）</span>` : '')
      + (S.bulk.src === 'ai' && !S.items.some((i) => i.ai != null) ? '<br><span class="muted">AIの判定がまだありません</span>' : '');
    $('#bulkAdd').disabled = $('#bulkOnly').disabled = !m.length;
  };
  $('#bulkBtn').onclick = (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; if (!menu.hidden) prev(); };
  menu.onclick = (e) => {
    e.stopPropagation();
    const th = e.target.closest('[data-th]');
    if (th) { S.bulk.th = Number(th.dataset.th); $('#bulkTh').value = S.bulk.th; prev(); return; }
    const sv = e.target.closest('#bulkSrc [data-v], #bulkScope [data-v]');
    if (sv) {
      const key = sv.parentElement.id === 'bulkSrc' ? 'src' : 'scope';
      S.bulk[key] = sv.dataset.v;
      $$('[data-v]', sv.parentElement).forEach((x) => x.classList.toggle('on', x === sv));
      prev();
    }
  };
  $('#bulkTh').oninput = (e) => { S.bulk.th = Number(e.target.value); prev(); };
  $('#bulkKeep').onchange = (e) => { S.bulk.skipKeeper = e.target.checked; prev(); };
  const apply = (mode) => {
    const m = bulkMatches();
    if (mode === 'only') S.sel.clear();
    for (const it of m) mode === 'remove' ? S.sel.delete(it.id) : S.sel.add(it.id);
    menu.hidden = true;
    afterSel();
  };
  $('#bulkAdd').onclick = () => apply('add');
  $('#bulkOnly').onclick = () => apply('only');
  $('#bulkDel').onclick = () => apply('remove');
}
document.addEventListener('click', () => { const m = $('#bulkMenu'); if (m) m.hidden = true; });

function setCount(text) { const c = $('#count'); if (c) c.textContent = text; }

// ---------------------------------------------------------------- rows
function filterItems(list) {
  const q = S.q, ms = S.minSize;
  return list.filter((i) => i.size >= ms && (!q || i.path.toLowerCase().includes(q)));
}

function sortRows(rows, s) {
  if (!s) return rows;
  const k = s.key, d = s.dir;
  const val = (i) => (k === 'score' ? (shownScore(i).v ?? -1) : k === 'name' ? i.name.toLowerCase() : i[k]);
  return rows.sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * d || b.size - a.size; });
}

function listRows() {
  const t = S.tab;
  let rows;
  if (t === 'rank') {
    if (S.rankSrc === 'ai') rows = S.items.filter((i) => i.ai != null && i.ai >= S.minScore).sort((a, b) => b.ai - a.ai || b.size - a.size);
    else rows = S.items.filter((i) => i.score > 0 && i.score >= S.minScore).sort((a, b) => b.score - a.score || b.size - a.size);
  } else if (t === 'size') rows = S.items.slice();
  else if (t === 'old') rows = S.items.filter((i) => !i.dir && i.size >= 1 << 20);
  rows = filterItems(rows);
  return sortRows(rows, S.sort[t]);
}

// ---------------------------------------------------------------- virtual list
const ROW_H = 46;
function mountList(container, rows, { cols, header, row }) {
  container.innerHTML = `<div class="list"><div class="lhead" style="grid-template-columns:${cols}">${header}</div>
    <div class="lbody"><div class="spacer"></div><div class="rows"></div></div></div>`;
  const body = $('.lbody', container), spacer = $('.spacer', container), rowsEl = $('.rows', container);
  spacer.style.height = rows.length * ROW_H + 'px';
  let raf = 0;
  const draw = () => {
    raf = 0;
    const st = body.scrollTop, h = body.clientHeight || 600;
    const a = Math.max(0, Math.floor(st / ROW_H) - 8);
    const b = Math.min(rows.length, Math.ceil((st + h) / ROW_H) + 8);
    rowsEl.style.transform = `translateY(${a * ROW_H}px)`;
    let html = '';
    for (let i = a; i < b; i++) html += row(rows[i], i);
    rowsEl.innerHTML = html;
  };
  body.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(draw); });
  draw();
  return { redraw: draw, rows };
}

// ---------------------------------------------------------------- item table
const ITEM_COLS = '28px 44px 118px minmax(220px,2.2fr) 84px 88px minmax(170px,1.6fr) 74px';

function scoreHtml(it) {
  const { v, ai } = shownScore(it);
  return `<div class="score ${scoreClass(v)}"><b>${v == null ? '—' : v}</b><span class="track"><i style="width:${v || 0}%"></i></span>${ai && v != null ? '<span class="src">AI</span>' : ''}</div>`;
}
function whyHtml(it) {
  const r = (it.reasons || []).join('、');
  return `<div class="why">${it.aiReason ? `<span class="ai">${esc(it.aiReason)}</span>${r ? ' <span class="rule">／ ' + esc(r) + '</span>' : ''}` : `<span>${esc(r) || '<span class="muted">—</span>'}</span>`}</div>`;
}
function tagsHtml(it) {
  return (it.dir ? `<span class="tag dir">フォルダ・${num(it.count)}ファイル</span>` : '')
    + (it.dup ? `<span class="tag ${it.keeper ? 'keep' : ''}">${it.keeper ? '重複の元' : '重複'}</span>` : '')
    + (it.prot ? '<span class="tag lock">削除不可</span>' : '');
}

function sortHead(label, key) {
  const s = S.sort[S.tab];
  const on = s && s.key === key;
  return `<span class="sortable ${on ? 'on' : ''}" data-sort="${key}">${label}${on ? (s.dir > 0 ? ' ▲' : ' ▼') : ''}</span>`;
}

function itemRow(it, i) {
  const sel = S.sel.has(it.id);
  return `<div class="row ${sel ? 'sel' : ''} ${it.prot ? 'prot' : ''}" data-id="${it.id}" style="grid-template-columns:${ITEM_COLS}">
    <input type="checkbox" class="cb" data-id="${it.id}" ${sel ? 'checked' : ''} ${it.prot ? 'disabled title="Windowsやアプリに必要な場所なので削除できません"' : ''}>
    <span class="num">${i + 1}</span>
    ${scoreHtml(it)}
    <div class="nm" title="${esc(it.path)}"><div class="n">${esc(it.name)}${tagsHtml(it)}</div><div class="p">${esc(parentDir(it.path))}</div></div>
    <span class="size">${human(it.size)}</span>
    <span class="date">${fmtDate(it.mtime)}</span>
    ${whyHtml(it)}
    <span class="acts"><button data-act="reveal" data-path="${esc(it.path)}" title="エクスプローラーで場所を開く">場所</button></span>
  </div>`;
}

function headerCb() { return '<input type="checkbox" class="cball" title="表示中をすべて選択／解除">'; }

function renderItemTable(container, rows) {
  S.rows = rows;
  S.list = mountList(container, rows, {
    cols: ITEM_COLS,
    header: `${headerCb()}<span>#</span>${sortHead('不要度', 'score')}${sortHead('名前・場所', 'name')}<span style="text-align:right">${sortHead('サイズ', 'size')}</span>${sortHead('更新日', 'mtime')}<span>理由</span><span></span>`,
    row: itemRow,
  });
  syncHeaderCb();
}

function renderTiles(container, rows) {
  S.rows = rows;
  S.list = null;
  const shown = rows.slice(0, S.tileLimit);
  container.innerHTML = `<div class="tiles">${shown.map((it) => {
    const sel = S.sel.has(it.id);
    const color = (CAT[it.cat] || CAT.other)[1];
    const label = it.dir ? 'DIR' : (it.ext || '').replace('.', '').slice(0, 4) || '?';
    return `<div class="tile ${sel ? 'sel' : ''} ${it.prot ? 'prot' : ''}" data-tile="${it.id}" title="${esc(it.path)}">
      <input type="checkbox" class="cb" data-id="${it.id}" ${sel ? 'checked' : ''} ${it.prot ? 'disabled' : ''}>
      <div class="t-top"><span class="ext" style="background:${color}">${esc(label)}</span>${scoreHtml(it)}<span class="t-size">${human(it.size)}</span></div>
      <div class="t-name">${esc(it.name)}${tagsHtml(it)}</div>
      <div class="t-path">${esc(parentDir(it.path))}</div>
      ${whyHtml(it)}
      <div class="muted" style="font-size:11px">更新 ${fmtDate(it.mtime)}</div>
    </div>`;
  }).join('')}${rows.length > shown.length ? `<button class="more ghost" data-act="more">さらに表示（残り ${num(rows.length - shown.length)} 件）</button>` : ''}</div>`;
}

// ---------------------------------------------------------------- views
function renderView() {
  const v = $('#view');
  S.list = null; S.rows = [];
  if (!S.data) return renderEmpty();
  const t = S.tab;
  if (t === 'rank' || t === 'size' || t === 'old') {
    const rows = listRows();
    const total = rows.reduce((a, i) => a + i.size, 0);
    setCount(`${num(rows.length)} 件・${human(total)}`);
    if (t === 'rank' && S.rankSrc === 'ai' && !S.items.some((i) => i.ai != null)) {
      v.innerHTML = `<div class="hint"><p>まだAIの判定がありません。</p>${S.settings.aiEnabled
        ? '<p>右上の「AIで判定」を押すと、ルール判定の上位と大きいファイルをGeminiが判定します。</p><button class="accent" data-act="ai">AIで判定する</button>'
        : '<p>いまはAPIを使わないモードです。⚙ 設定からGemini APIを使うように切り替えてください。</p><button class="ghost" data-act="settings">設定を開く</button>'}</div>`;
      return;
    }
    if (!rows.length) { v.innerHTML = '<div class="hint">条件に合うものはありません。</div>'; return; }
    if (S.display[t] === 'tile') renderTiles(v, rows); else renderItemTable(v, rows);
    return;
  }
  if (t === 'folders') return renderFolders(v);
  if (t === 'types') return renderTypes(v);
  if (t === 'dupes') return renderDupes(v);
}

// ---- folders
const F_COLS = '28px minmax(260px,3fr) 92px 56px 96px 74px';
function folderRow(f, i, parentSize) {
  if (f.rest) {
    return `<div class="row" style="grid-template-columns:${F_COLS}"><span></span>
      <div class="nm"><div class="n leaf muted">（直下のファイルと、1MB未満のフォルダ）</div><div class="sizebar"><i style="width:${(f.size / parentSize * 100).toFixed(1)}%"></i></div></div>
      <span class="size">${human(f.size)}</span><span class="num">${(f.size / parentSize * 100).toFixed(0)}%</span><span></span><span></span></div>`;
  }
  const sel = S.selF.has(f.id);
  const hasKids = S.childrenOf.has(f.id);
  const pct = parentSize ? f.size / parentSize * 100 : 100;
  return `<div class="row frow ${sel ? 'sel' : ''} ${f.prot ? 'prot' : ''}" style="grid-template-columns:${F_COLS}">
    <input type="checkbox" class="cb" data-f="${f.id}" ${sel ? 'checked' : ''} ${f.prot ? 'disabled title="Windowsやアプリ、ユーザーの基本フォルダなので削除できません"' : ''}>
    <div class="nm" ${hasKids ? `data-nav="${f.id}"` : ''} title="${esc(f.path)}"><div class="n ${hasKids ? '' : 'leaf'}">${hasKids ? '▸ ' : ''}${esc(f.name)}${f.junk ? '<span class="tag lock" style="background:var(--danger-soft)">不要候補</span>' : ''}${f.prot ? '<span class="tag lock">削除不可</span>' : ''}</div>
      <div class="sizebar"><i style="width:${pct.toFixed(1)}%;${f.junk ? 'background:var(--bar-junk)' : ''}"></i></div></div>
    <span class="size">${human(f.size)}</span>
    <span class="num">${pct.toFixed(0)}%</span>
    <span class="num">${num(f.files)} ファイル</span>
    <span class="acts"><button data-act="reveal" data-path="${esc(f.path)}">場所</button></span>
  </div>`;
}

function folderChildren() {
  const cur = S.folderCwd != null ? S.folderById.get(S.folderCwd) : null;
  let kids = (S.childrenOf.get(cur ? cur.id : -1) || []).slice();
  const q = S.q;
  kids = kids.filter((f) => f.size >= S.minSize && (!q || f.path.toLowerCase().includes(q)));
  const parentSize = cur ? cur.size : kids.reduce((a, f) => a + f.size, 0);
  const rest = cur ? cur.size - (S.childrenOf.get(cur.id) || []).reduce((a, f) => a + f.size, 0) : 0;
  return { cur, kids, parentSize, rest };
}

function renderCrumbs(cur) {
  const chain = [];
  for (let f = cur; f; f = S.folderById.get(f.parent)) chain.unshift(f);
  $('#crumbs').innerHTML = `<button data-nav="-1">すべての場所</button>`
    + chain.map((f) => `<span>›</span><button data-nav="${f.id}">${esc(f.name)}</button>`).join('');
}

function renderFolders(v) {
  if (S.folderCwd != null && !S.folderById.has(S.folderCwd)) S.folderCwd = null;
  const { cur, kids, parentSize, rest } = folderChildren();
  renderCrumbs(cur);
  setCount(cur ? `${esc(cur.path)} — ${human(cur.size)}` : `${num(kids.length)} か所`);
  if (S.display.folders === 'treemap') return renderTreemap(v, kids, rest);
  const rows = kids.slice();
  if (rest > 0 && cur) rows.push({ rest: true, size: rest });
  rows.sort((a, b) => b.size - a.size);
  S.rows = kids;
  S.list = mountList(v, rows, {
    cols: F_COLS,
    header: `${headerCb()}<span>フォルダ（クリックで中へ）</span><span style="text-align:right">サイズ</span><span style="text-align:right">割合</span><span style="text-align:right">ファイル数</span><span></span>`,
    row: (f, i) => folderRow(f, i, parentSize),
  });
  syncHeaderCb();
}

function squarify(items, x, y, w, h) {
  const total = items.reduce((a, i) => a + i.v, 0);
  if (!total || w <= 0 || h <= 0) return [];
  const scale = (w * h) / total;
  const rest = items.map((i) => ({ ...i, a: i.v * scale }));
  const out = [];
  const worst = (row, len) => {
    const s = row.reduce((a, r) => a + r.a, 0);
    let mx = 0;
    for (const r of row) mx = Math.max(mx, (len * len * r.a) / (s * s), (s * s) / (len * len * r.a));
    return mx;
  };
  while (rest.length) {
    const len = Math.min(w, h);
    let row = [rest[0]];
    let best = worst(row, len);
    while (row.length < rest.length) {
      const next = row.concat(rest[row.length]);
      const r = worst(next, len);
      if (r > best) break;
      row = next; best = r;
    }
    rest.splice(0, row.length);
    const s = row.reduce((a, r) => a + r.a, 0);
    if (w >= h) {
      const rw = s / h; let yy = y;
      for (const r of row) { const rh = r.a / rw; out.push({ ...r, x, y: yy, w: rw, h: rh }); yy += rh; }
      x += rw; w -= rw;
    } else {
      const rh = s / w; let xx = x;
      for (const r of row) { const rw = r.a / rh; out.push({ ...r, x: xx, y, w: rw, h: rh }); xx += rw; }
      y += rh; h -= rh;
    }
  }
  return out;
}

function renderTreemap(v, kids, rest) {
  S.list = null; S.rows = kids;
  v.innerHTML = '<div class="treemap" id="tm"></div>';
  const el = $('#tm');
  const W = el.clientWidth, H = el.clientHeight;
  const items = kids.filter((f) => f.size > 0).map((f, i) => ({ v: f.size, f, i }));
  if (rest > 0) items.push({ v: rest, rest: true, i: items.length });
  items.sort((a, b) => b.v - a.v);
  const total = items.reduce((a, i) => a + i.v, 0);
  el.innerHTML = squarify(items, 0, 0, W, H).map((r) => {
    const pct = (r.v / total * 100).toFixed(1);
    const small = r.w < 70 || r.h < 34;
    if (r.rest) return `<div class="tm" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;background:#8d939b" title="直下のファイルと小さいフォルダ ${human(r.v)}">${small ? '' : `<b>（直下のファイルなど）</b><small>${human(r.v)}</small>`}</div>`;
    const f = r.f;
    const hue = (r.i * 47 + 210) % 360;
    const bg = f.junk ? 'hsl(4 58% 50%)' : `hsl(${hue} 38% 44%)`;
    return `<div class="tm ${S.selF.has(f.id) ? 'sel' : ''}" data-tm="${f.id}" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;background:${bg}"
      title="${esc(f.path)}\n${human(f.size)}（${pct}%）\n${S.childrenOf.has(f.id) ? 'クリックで中へ／' : ''}右クリックで選択">
      ${small ? '' : `<b>${esc(f.name)}</b><small>${human(f.size)} ・ ${pct}%</small>`}</div>`;
  }).join('') || '<div class="hint">表示できるフォルダがありません。</div>';
}

// ---- types
function bars(rows, total, { key, on, click }) {
  return `<div class="bars">${rows.map((r) => `<div class="bar ${on === r[key] ? 'on' : ''}" ${click ? `data-cat="${esc(r[key])}"` : ''}>
    <span class="lbl">${esc(r.label)}<small>${num(r.count)}件</small></span>
    <span class="tr"><i style="width:${total ? (r.bytes / total * 100).toFixed(1) : 0}%;background:${r.color || 'var(--bar)'}"></i></span>
    <span class="val">${human(r.bytes)}</span></div>`).join('')}</div>`;
}

function renderTypes(v) {
  const d = S.data;
  const cats = Object.entries(d.categories).map(([k, x]) => ({ k, label: (CAT[k] || CAT.other)[0], color: (CAT[k] || CAT.other)[1], ...x }))
    .sort((a, b) => b.bytes - a.bytes);
  const tot = cats.reduce((a, c) => a + c.bytes, 0);
  const max = Math.max(...cats.map((c) => c.bytes), 1);
  const ages = d.ages.map((a, i) => ({ ...a, color: `hsl(${210 - i * 45} 45% 52%)` }));
  const amax = Math.max(...ages.map((a) => a.bytes), 1);
  setCount(`合計 ${human(tot)}`);
  v.innerHTML = `<div class="types">
    <div class="card"><h3>ファイルの種類（クリックで下に一覧）</h3>${bars(cats, max, { key: 'k', on: S.typeCat, click: true })}</div>
    <div class="card"><h3>最後に更新されてからの期間</h3>${bars(ages, amax, { key: 'label' })}
      <h3 style="margin-top:18px">容量の大きい拡張子</h3>
      <table class="exttable">${d.exts.slice(0, 12).map((x) => `<tr><td>${esc(x.ext)}</td><td>${num(x.count)}件</td><td><b>${human(x.bytes)}</b></td></tr>`).join('')}</table></div>
    <div class="card full" id="typeList"></div>
  </div>`;
  const box = $('#typeList');
  if (!S.typeCat) {
    box.innerHTML = '<div class="hint">左上の種類をクリックすると、その種類の大きいファイルを一覧します。</div>';
    return;
  }
  const rows = sortRows(filterItems(S.items.filter((i) => i.cat === S.typeCat)).sort((a, b) => b.size - a.size), S.sort.types);
  box.innerHTML = `<h3>${esc((CAT[S.typeCat] || CAT.other)[0])} — 大きい順（${num(rows.length)}件）</h3><div style="flex:1;display:flex;min-height:0" id="typeListInner"></div>`;
  if (rows.length) renderItemTable($('#typeListInner'), rows);
  else $('#typeListInner').innerHTML = '<div class="hint">一覧に載せる対象のファイルはありません（候補・大きい順・古い順のどれにも入らなかったもの）。</div>';
}

// ---- dupes
const D_COLS = '28px 76px minmax(260px,3fr) 84px 88px 74px';
function renderDupes(v) {
  const groups = new Map();
  for (const it of S.items) if (it.dup) { if (!groups.has(it.dup)) groups.set(it.dup, []); groups.get(it.dup).push(it); }
  const q = S.q;
  const list = [...groups.entries()]
    .filter(([, m]) => m.length > 1 && m[0].size >= S.minSize && (!q || m.some((i) => i.path.toLowerCase().includes(q))))
    .map(([id, m]) => ({ id, m: m.sort((a, b) => (b.keeper - a.keeper) || a.mtime - b.mtime), wasted: m[0].size * (m.length - 1) }))
    .sort((a, b) => b.wasted - a.wasted);
  const rows = [];
  for (const g of list) { rows.push({ g }); for (const it of g.m) rows.push(it); }
  setCount(`${num(list.length)} グループ・無駄 ${human(list.reduce((a, g) => a + g.wasted, 0))}`);
  if (!S.data.dupGroups.length && !$('#optDupes').checked) { v.innerHTML = '<div class="hint">「重複を探す」をオンにしてスキャンすると表示されます。</div>'; return; }
  if (!rows.length) { v.innerHTML = '<div class="hint">重複ファイルは見つかりませんでした。</div>'; return; }
  S.rows = rows.filter((r) => !r.g);
  const exact = new Map(S.data.dupGroups.map((g) => [g.id, g.exact]));
  S.list = mountList(v, rows, {
    cols: D_COLS,
    header: `${headerCb()}<span></span><span>ファイル（上が「元」＝いちばん古いもの）</span><span style="text-align:right">サイズ</span><span>更新日</span><span></span>`,
    row: (r) => {
      if (r.g) {
        const g = r.g;
        return `<div class="row ghead" style="grid-template-columns:1fr auto"><span>${esc(g.m[0].name)} <span class="gsub">— ${human(g.m[0].size)} × ${g.m.length}件・無駄 ${human(g.wasted)}${exact.get(g.id) === false ? '・256MB超のため先頭/中央/末尾の一致で判定' : ''}</span></span>
          <button class="ghost small" data-act="pickdup" data-g="${g.id}">「元」以外を選択</button></div>`;
      }
      const it = r, sel = S.sel.has(it.id);
      return `<div class="row ${sel ? 'sel' : ''} ${it.prot ? 'prot' : ''}" style="grid-template-columns:${D_COLS}">
        <input type="checkbox" class="cb" data-id="${it.id}" ${sel ? 'checked' : ''} ${it.prot ? 'disabled' : ''}>
        <span>${it.keeper ? '<span class="tag keep">元（残す）</span>' : '<span class="tag">コピー</span>'}</span>
        <div class="nm" title="${esc(it.path)}"><div class="n">${esc(it.name)}${it.prot ? '<span class="tag lock">削除不可</span>' : ''}</div><div class="p">${esc(parentDir(it.path))}</div></div>
        <span class="size">${human(it.size)}</span><span class="date">${fmtDate(it.mtime)}</span>
        <span class="acts"><button data-act="reveal" data-path="${esc(it.path)}">場所</button></span></div>`;
    },
  });
  syncHeaderCb();
}

// ---------------------------------------------------------------- view events
const view = $('#view');
view.addEventListener('change', (e) => {
  const cb = e.target;
  if (cb.classList.contains('cball')) {
    const on = cb.checked;
    for (const r of S.rows) {
      if (r.prot || r.rest) continue;
      const set = S.tab === 'folders' ? S.selF : S.sel;
      if (on) set.add(r.id); else set.delete(r.id);
    }
    afterSel();
    return;
  }
  if (!cb.classList.contains('cb')) return;
  if (cb.dataset.f != null) { const id = Number(cb.dataset.f); cb.checked ? S.selF.add(id) : S.selF.delete(id); }
  else { const id = Number(cb.dataset.id); cb.checked ? S.sel.add(id) : S.sel.delete(id); }
  const row = cb.closest('.row, .tile');
  if (row) row.classList.toggle('sel', cb.checked);
  syncHeaderCb();
  updateSelbar();
});

view.addEventListener('click', (e) => {
  const a = e.target.closest('[data-act]');
  if (a) {
    const act = a.dataset.act;
    if (act === 'reveal') api.reveal(a.dataset.path);
    else if (act === 'more') { S.tileLimit += 300; renderView(); }
    else if (act === 'ai') runAI();
    else if (act === 'settings') openSettings();
    else if (act === 'pickdup') { for (const it of S.items) if (it.dup === Number(a.dataset.g) && !it.keeper && !it.prot) S.sel.add(it.id); afterSel(); }
    return;
  }
  const q = e.target.closest('[data-quick]');
  if (q) { S.targets = [q.dataset.quick]; renderTargets(); startScan(); return; }
  const s = e.target.closest('[data-sort]');
  if (s) {
    const k = s.dataset.sort, cur = S.sort[S.tab];
    S.sort[S.tab] = cur && cur.key === k ? { key: k, dir: -cur.dir } : { key: k, dir: k === 'name' || k === 'mtime' ? 1 : -1 };
    renderView();
    return;
  }
  const nav = e.target.closest('[data-nav]');
  if (nav) { S.folderCwd = Number(nav.dataset.nav); renderView(); return; }
  const tm = e.target.closest('[data-tm]');
  if (tm) {
    const id = Number(tm.dataset.tm);
    if (S.childrenOf.has(id)) { S.folderCwd = id; renderView(); }
    else toggleFolderSel(id);
    return;
  }
  const cat = e.target.closest('[data-cat]');
  if (cat) { S.typeCat = S.typeCat === cat.dataset.cat ? null : cat.dataset.cat; renderView(); return; }
  const tile = e.target.closest('[data-tile]');
  if (tile && !e.target.matches('input')) {
    const it = S.itemById.get(Number(tile.dataset.tile));
    if (it && !it.prot) { S.sel.has(it.id) ? S.sel.delete(it.id) : S.sel.add(it.id); afterSel(); }
  }
});

view.addEventListener('contextmenu', (e) => {
  const tm = e.target.closest('[data-tm]');
  if (tm) { e.preventDefault(); toggleFolderSel(Number(tm.dataset.tm)); }
});

view.addEventListener('dblclick', (e) => {
  const row = e.target.closest('.row[data-id]');
  if (row && !e.target.closest('input,button')) { const it = S.itemById.get(Number(row.dataset.id)); if (it) api.reveal(it.path); }
});

$('#toolbar').addEventListener('click', (e) => {
  const nav = e.target.closest('[data-nav]');
  if (nav) { S.folderCwd = Number(nav.dataset.nav) < 0 ? null : Number(nav.dataset.nav); renderView(); }
});

function toggleFolderSel(id) {
  const f = S.folderById.get(id);
  if (!f || f.prot) return;
  S.selF.has(id) ? S.selF.delete(id) : S.selF.add(id);
  afterSel();
}

function afterSel() {
  if (S.list) S.list.redraw(); else renderView();
  syncHeaderCb();
  updateSelbar();
}

function syncHeaderCb() {
  const h = $('.cball', view);
  if (!h) return;
  const set = S.tab === 'folders' ? S.selF : S.sel;
  const sel = S.rows.filter((r) => !r.prot && !r.rest);
  const n = sel.filter((r) => set.has(r.id)).length;
  h.checked = sel.length > 0 && n === sel.length;
  h.indeterminate = n > 0 && n < sel.length;
}

function selectVisible() {
  const set = S.tab === 'folders' ? S.selF : S.sel;
  for (const r of S.rows) if (!r.prot && !r.rest) set.add(r.id);
  afterSel();
}

window.addEventListener('resize', debounce(() => {
  if (S.tab === 'folders' && S.display.folders === 'treemap') renderView();
  else if (S.list) S.list.redraw();
}, 120));

// ---------------------------------------------------------------- selection bar
function selection() {
  const items = [...S.sel].map((id) => S.itemById.get(id)).filter(Boolean);
  const folders = [...S.selF].map((id) => S.folderById.get(id)).filter(Boolean);
  return { items, folders, size: items.reduce((a, i) => a + i.size, 0) + folders.reduce((a, f) => a + f.size, 0) };
}

function updateSelbar() {
  const { items, folders, size } = selection();
  const n = items.length + folders.length;
  $('#selCount').textContent = `${num(n)}件`;
  $('#selSize').textContent = n ? `（${human(size)}${folders.length ? `・うちフォルダ ${folders.length}` : ''}）` : '';
  $('#btnDelete').disabled = S.busy || n === 0;
}

function renderDelMode() {
  for (const id of ['#delMode', '#delMode2']) $$(id + ' [data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.delMode));
  const perm = S.delMode === 'permanent';
  $('#delConfirmWrap').hidden = !perm;
  if (!perm) $('#delConfirm').checked = false;
  updateDeleteButton();
}
$('#delMode').onclick = (e) => { const b = e.target.closest('[data-mode]'); if (b) { S.delMode = b.dataset.mode; renderDelMode(); } };
$('#delMode2').onclick = (e) => { const b = e.target.closest('[data-mode]'); if (b) { S.delMode = b.dataset.mode; renderDelMode(); } };
$('#btnClearSel').onclick = () => { S.sel.clear(); S.selF.clear(); afterSel(); };

// ---------------------------------------------------------------- delete
let pendingCount = 0;
function updateDeleteButton() {
  const b = $('#btnDoDelete');
  const perm = S.delMode === 'permanent';
  b.textContent = `${perm ? '完全に削除する' : 'ごみ箱に移す'}（${num(pendingCount)}件）`;
  b.disabled = perm && !$('#delConfirm').checked;
}
$('#delConfirm').onchange = updateDeleteButton;

$('#btnDelete').onclick = () => {
  const { items, folders, size } = selection();
  pendingCount = items.length + folders.length;
  if (!pendingCount) return;
  const low = items.filter((i) => (i.ai ?? i.score) < 30 && !(i.dup && !i.keeper));
  const groups = new Map();
  for (const it of S.items) if (it.dup) groups.set(it.dup, (groups.get(it.dup) || 0) + 1);
  const selByGroup = new Map();
  for (const it of items) if (it.dup) selByGroup.set(it.dup, (selByGroup.get(it.dup) || 0) + 1);
  const wipeGroups = [...selByGroup].filter(([g, n]) => n >= groups.get(g)).length;

  const warns = [];
  if (low.length) warns.push(`<div class="warn">不要度が低い（必要かもしれない）ものが <b>${num(low.length)}件</b> 含まれています。下の赤い行を確認してください。</div>`);
  if (wipeGroups) warns.push(`<div class="warn">重複グループ <b>${wipeGroups}組</b> で、コピーも「元」も全部選ばれています。このまま消すと、そのファイルは1つも残りません。</div>`);
  if (folders.length) warns.push(`<div class="warn">フォルダ <b>${folders.length}個</b> は中身ごと消えます。</div>`);
  warns.push(`<div class="info">合計 <b>${num(pendingCount)}件・${human(size)}</b>。使用中のファイルは消せずにスキップされることがあります。</div>`);
  $('#delWarn').innerHTML = warns.join('');

  const lowSet = new Set(low.map((i) => i.id));
  const lis = [
    ...folders.map((f) => `<li><span title="${esc(f.path)}">📁 ${esc(f.path)}</span><span class="sz">${human(f.size)}</span></li>`),
    ...items.sort((a, b) => b.size - a.size).map((i) => `<li class="${lowSet.has(i.id) ? 'low' : ''}"><span title="${esc(i.path)}">${esc(i.path)}</span><span class="sz">不要度 ${i.ai ?? i.score} ・ ${human(i.size)}</span></li>`),
  ];
  $('#delList').innerHTML = lis.slice(0, 500).join('') + (lis.length > 500 ? `<li><span>…ほか ${num(lis.length - 500)} 件</span></li>` : '');
  $('#delConfirm').checked = false;
  renderDelMode();
  $('#dlgDelete').showModal();
};

$('#btnDoDelete').onclick = async () => {
  $('#dlgDelete').close();
  const itemIds = [...S.sel], folderIds = [...S.selF];
  const mode = S.delMode;
  setBusy(true);
  showProgress(mode === 'trash' ? 'ごみ箱に移しています' : '削除しています', '', 0);
  try {
    const r = await api.deleteItems({ itemIds, folderIds, mode });
    const freed = applyDeleted(r.done);
    S.sel.clear(); S.selF.clear();
    renderAll();
    const verb = mode === 'trash' ? 'ごみ箱に移しました' : '完全に削除しました';
    message(`${num(r.done.length)}件を${verb}`, `<p>${human(freed)} を整理しました。${mode === 'trash' ? '容量を空けるには、最後にごみ箱を空にしてください。' : ''}</p>`
      + (r.failed.length ? `<div class="warn">${num(r.failed.length)}件は削除できませんでした。</div><div class="faillist">${r.failed.map((f) => `<div>${esc(f.path)}<small>${esc(f.error)}</small></div>`).join('')}</div>` : ''));
  } catch (e) {
    message('削除に失敗しました', `<p>${esc(e.message)}</p>`);
  } finally {
    hideProgress();
    setBusy(false);
  }
};

api.onDeleteProgress((p) => {
  if (!$('#progress').hidden) showProgress($('#pTitle').textContent, `${num(p.done)} / ${num(p.total)} ${p.path || ''}`, p.total ? p.done / p.total : 0);
});

// 消えたものを一覧・フォルダ集計から外し、親フォルダのサイズを減らす
function applyDeleted(donePaths) {
  let freed = 0;
  const gone = donePaths.map(lower);
  for (const g of gone) {
    const f = S.folderByLower.get(g);
    const it = f ? null : S.items.find((i) => lower(i.path) === g);
    const size = f ? f.size : it ? it.size : 0;
    const files = f ? f.files : 1;
    freed += size;
    let anc = f ? S.folderById.get(f.parent) : null;
    if (!f) {
      for (let p = parentDir(g); p && !anc; p = p.includes('\\') ? parentDir(p) : '') anc = S.folderByLower.get(p);
    }
    for (; anc; anc = S.folderById.get(anc.parent)) { anc.size -= size; anc.files -= files; }
    S.data.stats.bytes -= size;
    S.data.stats.files -= files;
  }
  const isGone = (p) => { const l = lower(p); return gone.some((g) => under(l, g)); };
  S.items = S.items.filter((i) => !isGone(i.path));
  S.folders = S.folders.filter((f) => !isGone(f.path));
  S.data.items = S.items; S.data.folders = S.folders;
  // 重複グループの集計を残りの数で更新する
  const left = new Map();
  for (const it of S.items) if (it.dup) left.set(it.dup, (left.get(it.dup) || 0) + 1);
  S.data.dupGroups = S.data.dupGroups.filter((g) => (left.get(g.id) || 0) > 1).map((g) => ({ ...g, count: left.get(g.id), wasted: g.size * (left.get(g.id) - 1) }));
  rebuildMaps();
  return freed;
}

// ---------------------------------------------------------------- AI
async function runAI() {
  if (S.busy) return;
  if (!S.settings.aiEnabled || !S.settings.hasKey) {
    openSettings(!S.settings.aiEnabled ? 'AIで判定するには「Gemini APIを使う」を選んで、APIキーを入れてください。' : 'GeminiのAPIキーを入れてください。');
    return;
  }
  if (!S.data) { message('先にスキャンしてください', '<p>スキャンした結果の中から、Geminiに判定させるものを選びます。</p>'); return; }
  setBusy(true);
  const what = S.settings.sendMode === 'content' ? '中身も送信' : '情報だけ送信';
  showProgress(`AIで判定中（${what}）`, '', 0, () => api.aiCancel());
  try {
    const r = await api.aiAnalyze({});
    let n = 0;
    for (const [id, v] of Object.entries(r.results)) {
      const it = S.itemById.get(Number(id));
      if (it) { it.ai = v.score; it.aiReason = v.reason; n++; }
    }
    if (r.count === 0) message('AI判定', '<p>判定していない候補はもうありません。</p>');
    else if (!r.errors.length && r.models && r.models.length > 1) message(`${num(n)}件を判定しました`, `<p>混雑していたため、途中でモデルを切り替えました（${r.models.map(esc).join(' → ')}）。</p>`);
    else if (r.errors.length) message(n ? `${num(n)}件を判定しました（一部失敗）` : 'AI判定に失敗しました', `<div class="warn">${esc(r.errors[0])}</div>${r.errors.length > 1 ? `<p class="muted">ほか ${r.errors.length - 1} 件のエラー</p>` : ''}`);
    if (n) { S.tab = 'rank'; S.rankSrc = 'ai'; }
    renderAll();
  } catch (e) {
    message('AI判定に失敗しました', `<p>${esc(e.message)}</p>`);
  } finally {
    hideProgress();
    setBusy(false);
  }
}
$('#btnAi').onclick = runAI;
api.onAiProgress((p) => {
  if (!$('#progress').hidden) showProgress($('#pTitle').textContent, `${num(p.done)} / ${num(p.total)} 件${p.model ? ` — ${p.model}` : ''}`, p.total ? p.done / p.total : 0, () => api.aiCancel());
});

// ---------------------------------------------------------------- settings
function openSettings(note) {
  const s = S.settings;
  const d = $('#dlgSettings');
  $('#settingsNote').hidden = !note;
  $('#settingsNote').textContent = note || '';
  $$('input[name=aiEnabled]', d).forEach((r) => { r.checked = (r.value === 'on') === !!s.aiEnabled; });
  $$('input[name=sendMode]', d).forEach((r) => { r.checked = r.value === (s.sendMode || 'meta'); });
  $$('input[name=deleteMode]', d).forEach((r) => { r.checked = r.value === (s.deleteMode || 'trash'); });
  $('#setKey').value = '';
  $('#setKey').placeholder = s.hasKey ? `保存済み（${s.keyHint}）。変えるときだけ入力` : 'Google AI Studio で発行したキー';
  $('#keyState').textContent = '';
  fillModels(S.models || [], s.model || '');
  $('#setMax').value = s.aiMaxItems || 200;
  $('#setDupMin').value = s.dupMinMB ?? 1;
  $('#btnDelKey').hidden = !s.hasKey;
  syncAiFields();
  d.showModal();
  if (s.hasKey && !S.models) loadModels('', true);
}

function fillModels(list, current) {
  const sel = $('#setModel');
  const opts = [['', '自動（おすすめ）']].concat(list.map((m) => [m.id, `${m.label || m.id}（${m.id}）`]));
  if (current && !list.some((m) => m.id === current)) opts.push([current, `${current}（保存済み・一覧に無い）`]);
  sel.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
  sel.value = current;
}

async function loadModels(key, quiet) {
  const st = $('#keyState');
  st.textContent = quiet ? 'モデルの一覧を読み込んでいます…' : '確認しています…';
  st.style.color = '';
  try {
    const models = await api.aiModels(key);
    S.models = models;
    fillModels(models, $('#setModel').value);
    st.textContent = `接続できました。判定に使えるモデルが ${models.length} 個あります。`;
    st.style.color = 'var(--ok)';
  } catch (e) {
    st.textContent = '接続できません: ' + e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    st.style.color = 'var(--danger)';
  }
}
function syncAiFields() { $('#aiFields').disabled = $('input[name=aiEnabled]:checked').value !== 'on'; }
$$('input[name=aiEnabled]').forEach((r) => { r.onchange = syncAiFields; });
$('#btnSettings').onclick = () => openSettings();

$('#btnTestKey').onclick = () => loadModels($('#setKey').value, false);

$('#btnSaveSettings').onclick = async () => {
  const d = $('#dlgSettings');
  const patch = {
    aiEnabled: $('input[name=aiEnabled]:checked', d).value === 'on',
    sendMode: $('input[name=sendMode]:checked', d).value,
    deleteMode: $('input[name=deleteMode]:checked', d).value,
    model: $('#setModel').value,
    aiMaxItems: Math.max(10, Math.min(2000, Number($('#setMax').value) || 200)),
    dupMinMB: Math.max(0, Number($('#setDupMin').value) || 0),
  };
  const key = $('#setKey').value.trim();
  if (key) patch.apiKey = key;
  if (patch.aiEnabled && !key && !S.settings.hasKey) {
    $('#keyState').textContent = 'APIキーを入れてください';
    $('#keyState').style.color = 'var(--danger)';
    return;
  }
  const prevDel = S.settings.deleteMode;
  S.settings = await api.setSettings(patch);
  if (prevDel !== S.settings.deleteMode) { S.delMode = S.settings.deleteMode; renderDelMode(); }
  d.close();
  renderMode();
  if (S.data) { renderSummary(); renderView(); } else renderEmpty();
};

$('#btnDelKey').onclick = async () => {
  S.settings = await api.setSettings({ apiKey: '', aiEnabled: false });
  $('#dlgSettings').close();
  renderMode();
  message('キーを消しました', '<p>保存していたGeminiのAPIキーを消して、APIを使わないモードに戻しました。</p>');
};

// ---------------------------------------------------------------- misc
function message(title, html) {
  $('#msgTitle').textContent = title;
  $('#msgBody').innerHTML = html;
  $('#dlgMsg').showModal();
}

async function exportCsv() {
  let rows;
  if (S.tab === 'folders') {
    rows = [['フォルダ', 'サイズ(バイト)', 'サイズ', 'ファイル数', '不要候補']]
      .concat(S.rows.map((f) => [f.path, f.size, human(f.size), f.files, f.junk ? 'はい' : '']));
  } else {
    rows = [['パス', '種類', 'サイズ(バイト)', 'サイズ', '更新日', 'ルール不要度', 'ルール理由', 'AI不要度', 'AI理由', '重複']]
      .concat(S.rows.map((i) => [i.path, i.dir ? 'フォルダ' : 'ファイル', i.size, human(i.size), fmtDate(i.mtime), i.score,
        (i.reasons || []).join(' / '), i.ai ?? '', i.aiReason || '', i.dup ? (i.keeper ? '元' : 'コピー') : '']));
  }
  const names = { rank: '不要度ランキング', size: '大きい順', old: '古い順', folders: 'フォルダ別', dupes: '重複ファイル' };
  const saved = await api.exportCsv({ name: `GomiFinder_${names[S.tab] || S.tab}_${fmtDate(Date.now()).replace(/\//g, '')}.csv`, rows });
  if (saved) message('CSVに書き出しました', `<p>${esc(saved)}</p>`);
}

init();
