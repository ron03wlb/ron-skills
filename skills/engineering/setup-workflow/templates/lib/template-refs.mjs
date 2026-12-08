// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// setup-workflow 正本（#851）：範本「檔名＋文字 → 引用」的解析，規則只有這一份。三個消費端都 import 它，各自只負責讀檔與走訪：
//   - setup-workflow/scripts/copy-templates.mjs 的 references()（複製時走訪工作樹的正本，缺檔時印 `<引用檔>:<行>`）
//   - pilot-probe.mjs 的 templateClosure()（TEMPLATES_BEHIND：走訪來源 ref 的 git tree）
//   - test/script-deps.mjs 的 scriptClosure()（測試 fixture 依相依閉包複製腳本，範圍是 SCRIPT_DEPS_SCOPE）
// 先前三處各抄一份 regex：#746 兩份都要改，script-deps 那份少了 inCode（它檔頭註解裡的動態 import 範例被當成引用）；#845 為了讓 probe 的結果和
// `copy-templates.mjs --all --dry-run --no-tests` 一致派工三次，每輪 review 都在找照抄版和原版差在哪。
// 純函式：不讀檔、不呼叫 git，只依賴 node:path。改規則只改這裡；消費端不再各寫 regex（tests/template-refs.test.mjs 守）。
import { posix } from 'node:path';

// 範圍（scope）：哪幾種引用要追。消費端之間的差異只能寫成下面的範圍，不另寫 regex：
//   parent：也認 `../` 開頭的引用（否則只認 `./`）。
//   js：也解析 `.js` 檔（否則只解析 `.mjs`，以及 sh 允許的 `.sh`）。
//   sh：解析 `.sh` 檔（`"$(dirname "$0")/<檔名>"` 與 `#` 開頭的 requires 宣告）。
//   urls：追 `new URL` 的引數（引號裡 `./` 開頭的路徑）。
//   fixtures：回報引用的 fixtures 目錄（dirs）。

/** copy-templates.mjs 與 pilot-probe.mjs 的範圍（預設）：複製到 consumer 時要帶的檔。 */
export const COPY_SCOPE = Object.freeze({ parent: false, js: false, sh: true, urls: true, fixtures: true });
/**
 * test/script-deps.mjs 的範圍，照它抽出共用模組之前追的引用種類（#851 不改各消費端追的範圍）。唯一改變的行為是動態 import 現在也過 inCode
 * （共用規則，不是選項）：先前它檔頭註解裡的動態 import 範例被當成引用，22 支範本的閉包會丟「不存在」。範圍：測試 fixture 把腳本複製到暫存 repo 時
 * 跟著 import 與 requires 宣告走，也跟 `../`、也解析 `.js`；fixtures 目錄、`.sh` 的內容與 `new URL` 的引數不追。
 * `new URL` 的引數有些是「旁邊有才用」的檔（pilot-probe.mjs 的 heavy-slot.mjs），測試靠「不帶它」固定行為，要用時由呼叫端放進 names。
 */
export const SCRIPT_DEPS_SCOPE = Object.freeze({ parent: true, js: true, sh: false, urls: false, fixtures: false });

/** 這個檔要不要解析引用：`.mjs`，以及範圍允許的 `.sh`、`.js`。其他檔（資料、fixtures）沒有引用。 */
export const hasRefs = (file, scope = COPY_SCOPE) => file.endsWith('.mjs') || (scope.sh && file.endsWith('.sh')) || (scope.js && file.endsWith('.js'));

/**
 * 動態 import 只認程式碼：註解行（`//`、`*`、`/*` 開頭）與同一行前面有未閉合 `'`／`"`／`` ` `` 字串的出現不算。
 * 由左往右追目前在哪種引號裡，別種引號在字串內不算（#746：引數也可用雙引號後，`'… import("./x") …'` 寫得出來，
 * 而逐種計數會讓 `"it's"` 後面同一行真正的 import 被當成在字串裡）。
 * （retro spay2 ff00a288#1(a)：claude-hook-git-bypass 的註解與測試 fixture 字串含 `import('./scripts/batch-watch.mjs')`，recopy 失敗兩次）。
 * 測試真的要動態載入的檔照常用 import，fixture 字串裡要帶的檔改寫 `// copy-templates: requires` 宣告。
 */
export function inCode(text, index) {
  const start = text.lastIndexOf('\n', index - 1) + 1;
  const before = text.slice(start, index);
  if (/^\s*(?:\/\/|\/\*|\*)/.test(before)) return false;
  let quote = null;
  for (let i = 0; i < before.length; i++) {
    const char = before[i];
    if (char === '\\') i++;
    else if (quote) { if (char === quote) quote = null; }
    else if (char === "'" || char === '"' || char === '`') quote = char;
  }
  return quote === null;
}

const REQUIRES = /^(?:\/\/|#) copy-templates: requires (.+)$/gm;
const SHELL = /"\$\(dirname "\$0"\)\/([\w.-]+)"/g;
const FIXTURE_DIRS = [/'(fixtures\/[^'/]+)'/g, /new URL\(\s*`\.\/((?:[^`$/]+\/)*fixtures\/[^`$/]+)\//g];
/** 單引號或雙引號裡的相對路徑（第 2 組）：`./…`，parent 時也認 `../…`。 */
const quoted = parent => `(['"])(${parent ? '\\.\\.?\\/' : '\\.\\/'}(?:(?!\\1).)+)\\1`;
/** JS 的引用 pattern：[regex, 過濾]，依序是靜態 import／export、動態 import、`new URL`。 */
const jsPatterns = ({ parent, urls }) => [
  [new RegExp(`${/^\s*(?:(?:import|export)\b[^'"`;]*?\bfrom|\}\s*from|import)\s*/.source}${quoted(parent)}`, 'gm')],
  [new RegExp(`${/\bimport\(\s*/.source}${quoted(parent)}${/\s*\)/.source}`, 'g'), inCode],
  ...(urls ? [[new RegExp(`${/new URL\(\s*/.source}${quoted(parent)}`, 'g')]] : []),
];

/**
 * `file`（相對走訪根目錄的路徑，例如 templates/ 下的 `test/fake-orca.mjs`）的文字 `text` 引用了什麼：
 * { files, dirs }，每項 { path, index }：path 以走訪根目錄為基準（`posix.join(dirname(file), 引用)`），index 是引用在 text 的位置
 * （呼叫端要行號時自己換算）。files 是引用的檔，dirs 是整個讀取的 fixtures 目錄（裡面有哪些檔由呼叫端列）；兩者都照出現規則的順序、不去重。
 * `hasRefs(file, scope)` 為 false 的檔回傳空的。
 * - 宣告：註解行 `// copy-templates: requires <檔名> ...`（shell 用 `#`；空白分隔），列出執行時一定要在旁邊的檔（#281）。
 *   `join(here, '<檔名>')` 這類呼叫不自動算：有些是「旁邊有才用」的選用檔（例如只支援 GitHub 的 gh-tracker.mjs），必要的才寫進宣告。
 * - shell：`"$(dirname "$0")/<檔名>"`。
 * - JS：行首的靜態 import／export（多行 import 的 `} from` 行與沒有 from 的副作用 import 也算）、動態 import（引數是引號裡 `./` 開頭的路徑，inCode 才算）、`new URL` 同樣形式的第一個引數。
 *   單引號與雙引號都算（#746：isolate-git-env.mjs 的 `import "./isolate-claude-env.mjs";` 曾漏帶），反引號不算。
 *   import 只認行首，字串或註解裡的 import 不算（#277：check-portability.test.mjs 的 fixture 字串）。
 * - fixtures 目錄：整個單引號字串就是 `fixtures/<名稱>`，以及 `new URL` 的 template literal 引數以 `./…/fixtures/<名稱>/` 開頭（#277：issue-pool.test.mjs）。
 *   本檔自己也是範本：註解不要照字面寫出這些形式（`new URL` 與 fixtures 兩條不看 inCode，會被當成真的引用）。
 */
export function templateRefs(file, text, scope = COPY_SCOPE) {
  if (!hasRefs(file, scope)) return { files: [], dirs: [] };
  const found = (match, name) => ({ path: posix.join(posix.dirname(file), name), index: match.index });
  const files = [...text.matchAll(REQUIRES)].flatMap(m => m[1].trim().split(/\s+/).map(name => found(m, name)));
  if (file.endsWith('.sh')) return { files: [...files, ...[...text.matchAll(SHELL)].map(m => found(m, m[1]))], dirs: [] };
  files.push(...jsPatterns(scope).flatMap(([pattern, keep]) => [...text.matchAll(pattern)].filter(m => !keep || keep(text, m.index)).map(m => found(m, m[2]))));
  const dirs = scope.fixtures ? FIXTURE_DIRS.flatMap(pattern => [...text.matchAll(pattern)].map(m => found(m, m[1]))) : [];
  return { files, dirs };
}
