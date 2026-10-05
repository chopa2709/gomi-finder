// 不要ファイルのルール判定（APIを使わないモードの中身）。
// main プロセスと scanner worker の両方から読む。パスの比較はすべて小文字で行う。
const path = require('path');

const DAY = 24 * 60 * 60 * 1000;

function lower(p) { return (p || '').toLowerCase().replace(/[\\/]+$/, ''); }

function isUnder(p, dir) {
  if (!dir) return false;
  if (p === dir) return true;
  return p.startsWith(dir.endsWith('\\') ? dir : dir + '\\');
}

function makeCtx(env) {
  const home = env.USERPROFILE || '';
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const windir = env.SystemRoot || env.windir || 'C:\\Windows';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pdata = env.ProgramData || 'C:\\ProgramData';

  const tempRoots = [...new Set([
    path.join(local, 'Temp'), path.join(windir, 'Temp'), env.TEMP, env.TMP,
  ].filter(Boolean).map(lower))];

  const userFolders = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos',
    'OneDrive', 'AppData', 'Favorites', 'Contacts', 'Saved Games', 'Searches', 'Links']
    .map((n) => lower(path.join(home, n)));

  return {
    home: lower(home),
    homeRaw: home,
    local: lower(local),
    roaming: lower(roaming),
    windir: lower(windir),
    downloads: lower(path.join(home, 'Downloads')),
    tempRoots,
    // 「システムフォルダを除外」で読み飛ばす場所
    systemDirs: [windir, pf, pf86, pdata].map(lower),
    // それ自体を削除させない場所
    protectedExact: new Set([lower(home), lower(local), lower(roaming), lower(path.join(home, 'AppData', 'LocalLow')),
      ...userFolders, ...tempRoots, lower(env.PUBLIC || 'C:\\Users\\Public'), lower(path.dirname(home))]),
    protectedTrees: [lower(windir), lower(pf), lower(pf86), lower(pdata)],
    protectedTreeExceptions: [lower(path.join(windir, 'Temp')), lower(path.join(windir, 'SoftwareDistribution', 'Download')),
      lower(path.join(pdata, 'Microsoft', 'Windows', 'WER'))],
  };
}

// どこにあっても読まない（触れない／触るべきでない）フォルダ名
const ALWAYS_SKIP = new Set(['$recycle.bin', 'system volume information', '$winreagent', '$windows.~bt',
  '$windows.~ws', '$sysreset', 'config.msi', 'msocache', 'recovery', 'windowsapps']);

const CACHE_NAMES = new Set(['cache', 'cache2', 'caches', 'code cache', 'gpucache', 'dawncache', 'dawnwebgpucache',
  'dawngraphitecache', 'grshadercache', 'shadercache', 'cachestorage', 'scriptcache', 'inetcache', 'jumplistcache',
  'cachedata', 'cacheddata', 'crashpad', 'logs']);

// ディレクトリをまとめて「1つの不要候補」として扱うかどうか。
// 戻り値: null | { skip:true } | { junk:true, score, reason }
function classifyDir(full, name, parent, ctx, opts) {
  if (ALWAYS_SKIP.has(name)) return { skip: true };
  if (opts && opts.skipSystem && ctx.systemDirs.includes(full)) return { skip: true };

  if (ctx.tempRoots.includes(parent)) return { junk: true, score: 85, reason: '一時フォルダの中のフォルダ' };
  if (name === 'node_modules') return { junk: true, score: 40, reason: 'npmのパッケージ置き場（npm install で作り直せます）' };
  if (name === '__pycache__') return { junk: true, score: 85, reason: 'Pythonのキャッシュ（自動で作り直されます）' };
  if (name === '.pytest_cache' || name === '.mypy_cache' || name === '.ruff_cache' || name === '.parcel-cache')
    return { junk: true, score: 80, reason: '開発ツールのキャッシュ（自動で作り直されます）' };
  if (name === 'crashdumps') return { junk: true, score: 85, reason: 'アプリが落ちたときの記録' };
  if (full === lower(path.join(ctx.windir, 'SoftwareDistribution', 'Download')))
    return { junk: true, score: 55, reason: 'Windows Update のダウンロード済みファイル' };

  const inAppData = isUnder(full, ctx.local) || isUnder(full, ctx.roaming) || isUnder(full, ctx.home + '\\appdata\\locallow');
  if (inAppData) {
    if (parent.endsWith('\\microsoft\\windows\\wer') && (name === 'reportarchive' || name === 'reportqueue'))
      return { junk: true, score: 85, reason: 'Windowsのエラー報告の記録' };
    if (full === ctx.local + '\\npm-cache' || full === ctx.local + '\\pip\\cache' || full === ctx.local + '\\yarn\\cache'
      || full === ctx.local + '\\pnpm\\store' || full === ctx.roaming + '\\npm-cache')
      return { junk: true, score: 65, reason: 'パッケージのダウンロードキャッシュ（必要なら再取得されます）' };
    if (name === 'd3dscache' || name === 'dxcache' || name === 'glcache' || name === 'nv_cache')
      return { junk: true, score: 75, reason: 'GPUのシェーダーキャッシュ（自動で作り直されます）' };
    if (CACHE_NAMES.has(name)) {
      if (name === 'logs') return { junk: true, score: 55, reason: 'アプリのログ置き場' };
      return { junk: true, score: 70, reason: 'アプリのキャッシュ（自動で作り直されます。アプリ起動中は消せないことがあります）' };
    }
  }
  if (full.endsWith('\\.gradle\\caches')) return { junk: true, score: 55, reason: 'Gradleのキャッシュ' };
  if (full.endsWith('\\.nuget\\packages')) return { junk: true, score: 35, reason: 'NuGetパッケージのキャッシュ' };
  if (full.endsWith('\\.cache') && isUnder(full, ctx.home)) return { junk: true, score: 50, reason: '各種ツールのキャッシュ' };
  return null;
}

const SKIP_FILES = new Set(['pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'dumpstack.log', 'dumpstack.log.tmp', 'ntuser.dat']);
const INSTALLER = new Set(['.exe', '.msi', '.msix', '.msixbundle', '.appx', '.appxbundle']);
const ARCHIVE = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.lzh', '.xz', '.bz2']);
// 空であることに意味がある目印のファイル
const EMPTY_OK = new Set(['__init__.py', 'py.typed', 'lock', '.gitkeep', '.keep', 'placeholder', 'marker']);
const COPY_NAME =/( - コピー| - copy|のコピー|\(\d+\)|（\d+）)(\.[^.]+)?$/i;

function scoreFile(full, name, ext, size, mtime, now, parent, ctx) {
  const reasons = [];
  let max = 0;
  const add = (s, r) => { reasons.push(r); if (s > max) max = s; };
  const age = (now - mtime) / DAY;

  if (ctx.tempRoots.includes(parent)) add(85, '一時フォルダの中のファイル');
  if (ext === '.tmp' || ext === '.temp' || name.startsWith('~$')) add(85, '一時ファイル');
  if (ext === '.dmp' || ext === '.mdmp' || ext === '.hdmp') add(85, 'アプリが落ちたときのダンプ');
  if (ext === '.log' || ext === '.etl') add(age > 30 ? 65 : 45, age > 30 ? '1か月以上前のログ' : 'ログファイル');
  if (ext === '.bak' || ext === '.old' || ext === '.orig' || ext === '.bkp') add(45, 'バックアップ・旧版らしいファイル');
  if (ext === '.crdownload' || ext === '.part' || ext === '.partial' || ext === '.download' || ext === '.opdownload')
    add(80, '途中で止まったダウンロード');
  if (name === 'thumbs.db' || name === 'ehthumbs.db' || name === '.ds_store') add(80, '縮小画像のキャッシュ');
  if ((name.startsWith('thumbcache_') || name.startsWith('iconcache_')) && ext === '.db') add(50, 'アイコン・縮小画像のキャッシュ');

  const inDl = isUnder(full, ctx.downloads);
  if (inDl && INSTALLER.has(ext) && age > 14) add(60, 'ダウンロード済みのインストーラー（インストール後は不要なことが多い）');
  if (inDl && ARCHIVE.has(ext) && age > 30) add(40, 'ダウンロードした圧縮ファイル（展開済みなら不要）');
  if (inDl && age > 180) add(30, 'ダウンロードフォルダに半年以上置かれている');
  if ((ext === '.iso' || ext === '.img') && size > 100 * 1024 * 1024) add(35, 'ディスクイメージ（インストール後は不要なことが多い）');
  if (size === 0 && !EMPTY_OK.has(name) && !name.startsWith('.')) add(20, '中身が空のファイル');
  if (COPY_NAME.test(name)) add(25, 'コピーらしい名前');
  if (size >= 100 * 1024 * 1024 && age > 365) add(35, '大きく、1年以上更新されていない');

  const score = max === 0 ? 0 : Math.min(99, max + 5 * (reasons.length - 1));
  return { score, reasons };
}

function isProtected(p, ctx) {
  const l = lower(p);
  if (/^[a-z]:$/.test(l) || /^[a-z]:\\?$/.test(l)) return true;
  if (ctx.protectedExact.has(l)) return true;
  if (SKIP_FILES.has(path.basename(l))) return true;
  if (ctx.protectedTrees.some((d) => isUnder(l, d)) && !ctx.protectedTreeExceptions.some((d) => isUnder(l, d) && l !== d)) return true;
  return false;
}

const CATEGORIES = [
  ['video', '動画', ['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.mpg', '.mpeg', '.ts', '.m2ts', '.3gp']],
  ['image', '画像', ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.heic', '.heif', '.tif', '.tiff', '.raw', '.cr2', '.nef', '.arw', '.dng', '.psd', '.svg', '.ico']],
  ['audio', '音楽・音声', ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.wma', '.opus', '.aiff']],
  ['doc', '文書', ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.rtf', '.odt', '.ods', '.csv', '.pages', '.key', '.numbers', '.epub']],
  ['archive', '圧縮・イメージ', ['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.lzh', '.xz', '.bz2', '.iso', '.img', '.vhd', '.vhdx', '.vmdk', '.dmg']],
  ['installer', 'インストーラー・プログラム', ['.exe', '.msi', '.msix', '.msixbundle', '.appx', '.appxbundle', '.dll', '.sys', '.cab', '.apk']],
  ['temp', '一時・ログ・キャッシュ', ['.tmp', '.temp', '.log', '.etl', '.dmp', '.mdmp', '.hdmp', '.bak', '.old', '.crdownload', '.part', '.cache']],
  ['dev', '開発', ['.js', '.ts', '.py', '.java', '.c', '.cpp', '.h', '.cs', '.go', '.rs', '.php', '.rb', '.json', '.xml', '.yml', '.yaml', '.html', '.css', '.map', '.pyc', '.class', '.o', '.obj', '.pdb', '.lib', '.jar']],
];
const EXT_CAT = new Map();
for (const [key, , exts] of CATEGORIES) for (const e of exts) if (!EXT_CAT.has(e)) EXT_CAT.set(e, key);
const CATEGORY_LABELS = Object.fromEntries([...CATEGORIES.map(([k, l]) => [k, l]), ['other', 'その他'], ['folder', 'フォルダ（まとめて）']]);

function category(ext) { return EXT_CAT.get(ext) || 'other'; }

module.exports = { makeCtx, classifyDir, scoreFile, isProtected, isUnder, lower, category, CATEGORY_LABELS, SKIP_FILES };
