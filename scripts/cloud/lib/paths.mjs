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

/**
 * 一路跟著 symlink 走到底：{ paths, loop }。paths 是途中與最後的每個 repo 內路徑（不含起點），指到 repo 外就停；繞圈或太深時 loop 是 true。
 * links：路徑 → symlink 內容。路徑中間的資料夾是 symlink 時也跟。
 */
export function followLinks(path, links) {
  const paths = [];
  let current = path;
  for (let hops = 0; hops < 40; hops += 1) {
    const parts = current.split('/');
    const at = parts.findIndex((_, i) => links.has(parts.slice(0, i + 1).join('/')));
    if (at < 0) return { paths, loop: false };
    const link = parts.slice(0, at + 1).join('/');
    const target = links.get(link);
    if (posix.isAbsolute(target)) return { paths, loop: false };
    current = posix.normalize(posix.join(posix.dirname(link), target, ...parts.slice(at + 1))).replace(/\/$/, '');
    if (current === '..' || current.startsWith('../')) return { paths, loop: false };
    paths.push(current);
  }
  return { paths, loop: true };
}

const same = text => text.normalize('NFC').toLowerCase();
/**
 * 一個檔在主線上的每個名稱：自己，加上經過 symlink 指到它的路徑，一層一層往回找。規則用名稱比對，內容仍讀實際的檔。
 * links：主線的 symlink [{ path, target }]。同一條路上每個 symlink 只走一次，繞圈時會停。
 */
export function namesOf(path, links) {
  const resolved = links.filter(({ target }) => !posix.isAbsolute(target))
    .map(link => ({ path: link.path, to: posix.normalize(posix.join(posix.dirname(link.path), link.target)).replace(/\/$/, '') }));
  const names = new Map([[path, []]]);
  for (const [name, used] of names) {
    for (const link of resolved) {
      if (used.includes(link.path)) continue;
      const rest = link.to === '.' ? `/${name}` : same(name) === same(link.to) ? '' : same(name).startsWith(`${same(link.to)}/`) ? name.slice(link.to.length) : null;
      const alias = rest === null ? null : `${link.path}${rest}`;
      if (alias !== null && !names.has(alias)) names.set(alias, [...used, link.path]);
    }
  }
  return [...names.keys()];
}

/**
 * 保護路徑經過 symlink 時實際指到的地方：{ via, broken }。via 是 [{ from, glob }]，from 是那個 symlink 或保護樣式；broken 是解不開的。
 * 總管（classifyHits）與雲端 hook（config.mjs 的 withLinks）都用這一支，兩邊的判斷才會一致。links：[{ path, target }]。
 */
export function linkedGlobs(links, protectedPaths) {
  const map = new Map(links.map(({ path, target }) => [path, target]));
  const via = [];
  const broken = [];
  const follow = from => {
    const { paths, loop } = followLinks(from, map);
    if (loop) broken.push(from);
    return paths;
  };
  for (const { path } of links) if (matchesAny(path, protectedPaths)) for (const to of follow(path)) via.push({ from: path, glob: to }, { from: path, glob: `${to}/**` });
  // `docs/agents/**` 而 docs 本身是 symlink：檔案實際在它指到的地方。
  for (const glob of protectedPaths) if (links.some(({ path }) => glob.startsWith(`${path}/`))) for (const to of follow(glob)) via.push({ from: glob, glob: to });
  return { via, broken };
}

/**
 * PR 碰到的保護檔案：files 是改到的保護路徑，opaque 是判斷不了、一定要問擁有者的情形（給人看的一行）。
 * files：REST `pulls/<n>/files` 的項目（改名時 previous_filename 是舊路徑，刪除也在列表裡）；complete：列表有沒有取完整。
 * headModes：PR head 的 路徑 → git mode；null 表示取不到完整的樹。
 * mainLinks：main 上全部的 symlink [{ path, target }]：保護路徑是 symlink、或中間經過 symlink 時，實際指到的檔也受保護。
 */
export function classifyHits({ files, complete, headModes, mainLinks }, protectedPaths) {
  const hits = [];
  const opaque = [];
  if (!complete) opaque.push('（檔案清單不完整，無法確認）');
  if (!headModes) opaque.push('（讀不到完整的檔案樹，無法確認 symlink）');
  const { via, broken } = linkedGlobs(mainLinks, protectedPaths);
  opaque.push(...broken.map(name => `${name}（symlink 繞圈或太深，解不開）`));
  const globs = [...protectedPaths, ...via.map(({ glob }) => glob)];
  for (const file of files) {
    for (const path of new Set([file.filename, file.previous_filename].filter(Boolean))) {
      if (matchesAny(path, globs)) hits.push(path);
    }
    const mode = headModes?.get(file.filename);
    if (mode === SYMLINK) opaque.push(`${file.filename}（symlink）`);
    if (mode === SUBMODULE) opaque.push(`${file.filename}（submodule）`);
  }
  return { files: [...new Set(hits)], opaque: [...new Set(opaque)] };
}
/** 同上，合成一份清單；沒碰到時是空陣列。 */
export function protectedHits(pr, protectedPaths) { const { files, opaque } = classifyHits(pr, protectedPaths); return [...opaque, ...files]; }
