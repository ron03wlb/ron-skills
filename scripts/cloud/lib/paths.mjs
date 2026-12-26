// 路徑比對與「PR 有沒有碰到保護檔案」的判斷。比對不分大小寫：在不分大小寫的檔案系統上 `.Claude/settings.json` 就是 `.claude/settings.json`。
import { posix } from 'node:path';

/**
 * 樣式合不合規定：相對路徑，萬用字元只有 `**`、`*`、`?`。`[…]`、`{…}`、`!`、反斜線不支援，寫了會讓人以為有保護到，所以算無效；
 * 檔名真的有這些字元時用 `?` 代替。
 */
export const validGlob = glob => typeof glob === 'string' && glob !== '' && !/[[\]{}!\\]|\*{3}|^\.{0,2}\/|\/$|\/\//.test(glob);

const cache = new Map();
/** glob 換成 RegExp：`**` 跨目錄（`a/**` 含 a 底下全部，`**` 加 `/x` 含根目錄的 x），`*`、`?` 不跨目錄；都比對得到點開頭的名稱。其他字元照字面。
 * 檔名裡的換行也算一個字元；中文與重音字元先統一成 NFC（macOS 會存成拆開的形式）。 */
function toRegExp(glob) {
  if (!cache.has(glob)) {
    const source = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^$()|]/g, token => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[token] ?? `\\${token}`);
    cache.set(glob, new RegExp(`^${source}$`.normalize('NFC'), 'isu'));
  }
  return cache.get(glob);
}
/**
 * path 符合任一個樣式。樣式無效或比對出錯時當成符合：保護清單寧可多擋。使用端可以匯入這支驗證自己的清單。
 * 不用 node 的 path.posix.matchesGlob：Node 24 的 `**` 比對不到點開頭的項目（`a/.claude/x` 對 `a/**` 是 false）。
 */
export function matchesAny(path, globs) {
  try { return globs.some(glob => !validGlob(glob) || toRegExp(glob).test(path.normalize('NFC'))); } catch { return true; }
}

const SYMLINK = '120000';
const SUBMODULE = '160000';

/** symlink 內容解析成 repo 內的路徑；指到 repo 外時 undefined。 */
export function linkTarget(path, target) {
  if (posix.isAbsolute(target)) return undefined;
  const resolved = posix.normalize(posix.join(posix.dirname(path), target)).replace(/\/$/, '');
  return resolved.startsWith('..') ? undefined : resolved;
}

/**
 * PR 碰到的保護檔案，每項是給人看的一行；沒碰到時是空陣列。
 * files：REST `pulls/<n>/files` 的項目（改名時 previous_filename 是舊路徑，刪除也在列表裡）；complete：列表有沒有取完整。
 * headModes：PR head 的 路徑 → git mode；null 表示取不到完整的樹。
 * mainLinks：main 上的 symlink [{ path, target }]：保護路徑本身是 symlink 時，它指到的檔也受保護。
 */
export function protectedHits({ files, complete, headModes, mainLinks }, protectedPaths) {
  const hits = [];
  if (!complete) hits.push('（檔案清單不完整，無法確認）');
  if (!headModes) hits.push('（讀不到完整的檔案樹，無法確認 symlink）');
  const viaLink = mainLinks.filter(({ path }) => matchesAny(path, protectedPaths)).flatMap(({ path, target }) => {
    const to = linkTarget(path, target);
    return to ? [to, `${to}/**`] : [];
  });
  const globs = [...protectedPaths, ...viaLink];
  for (const file of files) {
    for (const path of new Set([file.filename, file.previous_filename].filter(Boolean))) {
      if (matchesAny(path, globs)) hits.push(path);
    }
    const mode = headModes?.get(file.filename);
    if (mode === SYMLINK) hits.push(`${file.filename}（symlink）`);
    if (mode === SUBMODULE) hits.push(`${file.filename}（submodule）`);
  }
  return [...new Set(hits)];
}
