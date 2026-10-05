const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu } = require('electron');
const { Worker } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const R = require('./rules');
const gemini = require('./gemini');

const ctx = R.makeCtx(process.env);
let win;
let scan = null;      // 実行中のスキャン { worker, cancel }
let last = null;      // 直近のスキャン結果
let byId = new Map(); // item id -> item
let folderById = new Map();
let aiAbort = null;

// ---------- 設定 ----------
const DEFAULTS = {
  aiEnabled: false, apiKeyEnc: '', model: '', sendMode: 'meta', aiMaxItems: 200,
  deleteMode: 'trash', skipSystem: true, dupes: true, dupMinMB: 1,
};
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  let s;
  try { s = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { return { ...DEFAULTS }; }
  // 1.0.0 は gemini-2.5-flash を既定値として保存していた（新規ユーザーには提供終了）。自分で選んだもの以外は「自動」に戻す
  if (!s.modelUserSet) s.model = '';
  return s;
}
function saveSettings(s) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}
function getApiKey(s) {
  if (!s.apiKeyEnc) return '';
  try {
    const b = Buffer.from(s.apiKeyEnc, 'base64');
    return s.apiKeyPlain ? b.toString('utf8') : safeStorage.decryptString(b);
  } catch { return ''; }
}
function publicSettings(s) {
  const { apiKeyEnc, apiKeyPlain, ...rest } = s;
  const key = getApiKey(s);
  return { ...rest, hasKey: !!key, keyHint: key ? key.slice(0, 4) + '…' + key.slice(-4) : '' };
}

// ---------- ウィンドウ ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 980, minHeight: 620,
    title: 'GomiFinder', backgroundColor: '#f6f6f4', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };

// ---------- 場所の候補 ----------
ipcMain.handle('places', () => {
  const drives = [];
  for (let c = 67; c <= 90; c++) { // C〜Z
    const d = String.fromCharCode(c) + ':\\';
    try { fs.accessSync(d); drives.push(d); } catch { /* 無い */ }
  }
  const home = process.env.USERPROFILE || app.getPath('home');
  return {
    drives,
    shortcuts: [
      { label: 'ユーザーフォルダ', path: home },
      { label: 'ダウンロード', path: app.getPath('downloads') },
      { label: 'デスクトップ', path: app.getPath('desktop') },
      { label: 'ドキュメント', path: app.getPath('documents') },
      { label: 'AppData\\Local', path: process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local') },
    ].filter((s) => fs.existsSync(s.path)),
  };
});

ipcMain.handle('pick-folders', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'], title: '調べるフォルダを選ぶ' });
  return r.canceled ? [] : r.filePaths;
});

// ---------- スキャン ----------
ipcMain.handle('scan-start', (_e, roots, opts) => {
  if (scan) throw new Error('スキャン中です');
  const s = loadSettings();
  Object.assign(s, { skipSystem: !!opts.skipSystem, dupes: !!opts.dupes });
  saveSettings(s);

  // 親子関係にあるフォルダを両方選ばれたら親だけにする（二重計上を防ぐ）
  const norm = [...new Set(roots.map((r) => path.resolve(r)))];
  const uniq = norm.filter((r) => !norm.some((o) => o !== r && R.isUnder(R.lower(r), R.lower(o))));

  const cancelBuf = new SharedArrayBuffer(4);
  const worker = new Worker(path.join(__dirname, 'scanner.js'), {
    workerData: { roots: uniq, options: { skipSystem: s.skipSystem, dupes: s.dupes, dupMin: (s.dupMinMB || 1) * 1024 * 1024 }, cancelBuf },
  });
  scan = { worker, cancel: new Int32Array(cancelBuf) };
  return new Promise((resolve, reject) => {
    worker.on('message', (m) => {
      if (m.type === 'progress') send('scan-progress', m);
      else if (m.type === 'done') {
        last = m.result;
        byId = new Map(last.items.map((i) => [i.id, i]));
        folderById = new Map(last.folders.map((f) => [f.id, f]));
        scan = null;
        resolve(last);
      } else if (m.type === 'error') { scan = null; reject(new Error(m.message)); }
    });
    worker.on('error', (e) => { scan = null; reject(e); });
    worker.on('exit', (code) => { if (scan && scan.worker === worker) { scan = null; reject(new Error('スキャンが異常終了しました: ' + code)); } });
  });
});

ipcMain.handle('scan-cancel', () => { if (scan) Atomics.store(scan.cancel, 0, 1); });

// ---------- 設定 ----------
ipcMain.handle('settings-get', () => publicSettings(loadSettings()));

ipcMain.handle('settings-set', (_e, patch) => {
  const s = loadSettings();
  const allowed = ['aiEnabled', 'model', 'sendMode', 'aiMaxItems', 'deleteMode', 'skipSystem', 'dupes', 'dupMinMB'];
  for (const k of allowed) if (k in patch) s[k] = patch[k];
  if ('model' in patch) s.modelUserSet = !!patch.model;
  if (typeof patch.apiKey === 'string') {
    const key = patch.apiKey.trim();
    if (!key) { s.apiKeyEnc = ''; delete s.apiKeyPlain; }
    else if (safeStorage.isEncryptionAvailable()) { s.apiKeyEnc = safeStorage.encryptString(key).toString('base64'); delete s.apiKeyPlain; }
    else { s.apiKeyEnc = Buffer.from(key, 'utf8').toString('base64'); s.apiKeyPlain = true; }
  }
  saveSettings(s);
  return publicSettings(s);
});

// モデル一覧はキーごとに覚えておく（使えるモデルはアカウントや時期で変わるので、名前を決め打ちしない）
const modelCache = new Map();
async function modelsFor(key) {
  if (!modelCache.has(key)) modelCache.set(key, await gemini.listModels(key));
  return modelCache.get(key);
}
const isStableFlash = (id) => /flash/.test(id) && !/preview|exp|latest/.test(id);

ipcMain.handle('ai-models', async (_e, apiKey) => {
  const key = (apiKey && apiKey.trim()) || getApiKey(loadSettings());
  if (!key) throw new Error('APIキーが入力されていません');
  modelCache.delete(key);
  return modelsFor(key);
});

// ---------- AI判定 ----------
ipcMain.handle('ai-analyze', async (_e, { ids, force }) => {
  const s = loadSettings();
  const apiKey = getApiKey(s);
  if (!s.aiEnabled) throw new Error('AIモードがオフです（設定でGeminiを使うにしてください）');
  if (!apiKey) throw new Error('GeminiのAPIキーが設定されていません');
  if (!last) throw new Error('先にスキャンしてください');

  let targets;
  if (ids && ids.length) {
    targets = ids.map((id) => byId.get(id)).filter(Boolean);
  } else {
    // ルール判定の上位と、大きいものの上位を混ぜて送る
    const pool = last.items.filter((i) => force || i.ai == null);
    const n = Math.max(1, Math.min(2000, s.aiMaxItems | 0));
    const byScore = pool.filter((i) => i.score > 0).sort((a, b) => b.score - a.score || b.size - a.size);
    const picked = new Set(byScore.slice(0, Math.ceil(n * 0.7)));
    for (const i of pool.slice().sort((a, b) => b.size - a.size)) { if (picked.size >= n) break; picked.add(i); }
    targets = [...picked];
  }
  if (!targets.length) return { results: {}, errors: [], count: 0 };

  // 「自動」なら一番新しい安定版 Flash。混雑時の予備も同じ一覧から選ぶ
  let list = [];
  try { list = (await modelsFor(apiKey)).map((m) => m.id); } catch { /* 一覧が取れなくても、指定モデルで試す */ }
  const stable = list.filter(isStableFlash);
  const model = s.model || stable[0] || list[0];
  if (!model) throw new Error('使えるモデルが見つかりません。設定の「接続テスト」でキーを確認してください');
  // 上限（1日あたりの回数）はモデルごとなので、予備を多めに持っておく
  const fallbacks = stable.filter((m) => m !== model).slice(0, 6);

  aiAbort = new AbortController();
  try {
    const r = await gemini.analyze(targets, { apiKey, model, fallbacks, sendMode: s.sendMode }, ctx.homeRaw,
      (p) => send('ai-progress', p), aiAbort.signal);
    for (const [id, v] of Object.entries(r.results)) {
      const it = byId.get(Number(id));
      if (it) { it.ai = v.score; it.aiReason = v.reason; }
    }
    return { ...r, count: targets.length };
  } finally { aiAbort = null; }
});

ipcMain.handle('ai-cancel', () => { if (aiAbort) aiAbort.abort(); });

// ---------- 削除 ----------
ipcMain.handle('delete', async (_e, { itemIds = [], folderIds = [], mode }) => {
  if (mode !== 'trash' && mode !== 'permanent') throw new Error('削除方法が不正です');
  const paths = [
    ...itemIds.map((id) => byId.get(id)).filter(Boolean).map((i) => i.path),
    ...folderIds.map((id) => folderById.get(id)).filter(Boolean).map((f) => f.path),
  ];
  // 選ばれたフォルダの中にあるものは、フォルダごと消えるので外す
  const uniq = [...new Set(paths)];
  const lowers = uniq.map(R.lower);
  const targets = uniq.filter((p, i) => !lowers.some((o, j) => j !== i && lowers[i] !== o && R.isUnder(lowers[i], o)));

  const done = [];
  const failed = [];
  for (let i = 0; i < targets.length; i++) {
    const p = targets[i];
    send('delete-progress', { done: i, total: targets.length, path: p });
    if (R.isProtected(p, ctx)) { failed.push({ path: p, error: 'Windowsやアプリの動作に必要な場所なので削除しません' }); continue; }
    try {
      if (mode === 'trash') await shell.trashItem(p);
      else await fs.promises.rm(p, { recursive: true, force: false, maxRetries: 2 });
      done.push(p);
    } catch (e) {
      if (e.code === 'ENOENT') { done.push(p); continue; }
      const msg = e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES'
        ? '使用中か、権限が無いため削除できませんでした' : e.message;
      failed.push({ path: p, error: msg });
    }
  }
  send('delete-progress', { done: targets.length, total: targets.length });

  if (last) {
    const gone = done.map(R.lower);
    const isGone = (p) => { const l = R.lower(p); return gone.some((g) => R.isUnder(l, g)); };
    last.items = last.items.filter((i) => !isGone(i.path));
    byId = new Map(last.items.map((i) => [i.id, i]));
  }
  return { done, failed };
});

// ---------- その他 ----------
ipcMain.handle('reveal', (_e, p) => { shell.showItemInFolder(p); });
ipcMain.handle('open-path', (_e, p) => shell.openPath(p));

ipcMain.handle('export-csv', async (_e, { name, rows }) => {
  const r = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('documents'), name || 'gomifinder.csv'),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (r.canceled || !r.filePath) return null;
  const esc = (v) => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  fs.writeFileSync(r.filePath, '﻿' + rows.map((row) => row.map(esc).join(',')).join('\r\n'));
  return r.filePath;
});
