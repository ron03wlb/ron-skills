// 哪些改動不論審查怎麼說都要問擁有者：決定「檢查、權限、合併」的檔案、鑰匙、測試的刪除與搬移、合併規則本身。
// 預設要問：只有程式能確定改動純粹是註解、空白或排版時才不問，不靠列舉放寬的寫法來猜。
// 其他保護檔案由審查工作逐檔寫「沒有放寬」；規則見 docs/cloud-flow.md 的「誰決定合併」。
import { isDeepStrictEqual } from 'node:util';
import { matchesAny, namesOf } from './paths.mjs';

/** 合併判斷、保護清單比對、主線核對、角色鎖，以及產生它們的工具與設定。 */
const RULES = ['.github/cloud-flow.json', '.claude/cloud-flow-sync.json', 'scripts/cloud/**', 'scripts/cloud-sync.mjs'];
const KEYS = ['**/.env*', '**/*.pem', '**/*.key', '**/*.p12', '**/.npmrc', '**/.netrc', '**/*credential*', '**/*secret*'];
const TESTS = ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/*_spec.*', '**/test_*', '**/*Test.*', '**/*Tests.*'];
/** 測試資料夾裡的輔助檔與資料：刪除、搬移、改名要問；內容的改動由審查看。 */
const TEST_DIRS = ['**/test/**', '**/tests/**', '**/__tests__/**', '**/spec/**'];
const SETTINGS = ['.claude/settings*.json'];
const DECISIVE = ['.github/**', '**/action.yml', '**/action.yaml', ...SETTINGS, 'hooks/**', '.githooks/**'];
/** 用檔名認出來的檢查與 hook；它們自己的測試（check-x.test.mjs）照測試的規則。 */
const NAMED = ['**/claude-hook-*', '**/check-*'];

/** 檢查入口：設定檔的 check_command 指到的檔。 */
export const checkEntries = config => ['bin/check', ...config.check_command.filter(word => /^[\w.][\w./-]*\/[\w./-]+$/.test(word)).map(word => word.replace(/^\.\//, ''))];
/** 改到這些時，PR 自己的 GitHub 檢查不能單獨採信。 */
export const checkPaths = config => ['.github/**', ...checkEntries(config)];

const lines = text => text.replaceAll('\r', '').split('\n');
const indent = line => line.match(/^[ \t]*/)[0].length;

/** 註解裡會影響檢查工具的指令字（`# zizmor: ignore`、`# yamllint disable`）；含這些字的註解當成內容。 */
const DIRECTIVE = /ignore|disable|enable|skip|noqa|nosec|nolint|shellcheck|allow/i;
/**
 * YAML 裡有意義的每一行，去掉整行註解與空行；看不出某一行是不是註解時 null。
 * 只認得 `key: 值`、`- 值` 與多行區塊（`|`、`>`，裡面逐字保留）；跨行的字串、括號與其他寫法都算看不懂。
 */
function yamlLines(text) {
  // YAML 把單獨的 \r 與這幾個 Unicode 字元也當換行，註解後面可以藏一行真的內容。
  if (/[\t\r\u0085\u2028\u2029]/.test(text)) return null;
  const found = [];
  let block = null;
  let deepest = Infinity;
  for (const line of text.split('\n')) {
    if (block !== null) {
      if (!line.trim() || indent(line) > block) { found.push(`|${line}`); continue; }
      block = null;
    }
    const body = line.trim();
    if (!body || (body.startsWith('#') && !DIRECTIVE.test(body))) continue;
    if (body.startsWith('#')) { found.push(line); continue; }
    const dashes = body.match(/^(?:- +)*/)[0];
    const pair = body.slice(dashes.length).match(/^(?:[\w.$/-]+|"[^"\\]*"|'[^']*') *:(?: +(.*))?$/);
    const value = pair ? pair[1] ?? '' : dashes ? body.slice(dashes.length) : body === '-' ? '' : null;
    // 上一行的值還沒結束（同一個值接著寫在更裡面的下一行）時，中間的 # 與空行會改變它的意思。
    if (value === null || indent(line) > deepest) return null;
    const plain = value.replace(/ +#.*$/, '');
    if (/^(?:[&!]\S+ +)*[|>]/.test(value)) block = indent(line);
    else if (/^["'[{]/.test(value) && !/^(?:"[^"\\]*"|'[^']*'|\[[^[\]{}"'#]*\]|\{[^[\]{}"'#]*\})$/.test(plain)) return null;
    deepest = plain && block === null ? indent(line) + (pair ? dashes.length : 0) : Infinity;
    found.push(line);
  }
  return found;
}
/** 流程檔的改動為什麼要問；確定只動到整行註解或空行時 null。 */
export function workflowReason(base, head) {
  if (head === null) return '刪除流程檔';
  if (base === null) return '新增流程檔';
  if (base === head) return null;
  const [before, after] = [yamlLines(base), yamlLines(head)];
  return before && after && isDeepStrictEqual(before, after) ? null : '流程檔的改動不只是整行註解或空行';
}

/** settings 的改動為什麼要問；內容相同、只差排版時 null。 */
export function settingsReason(base, head) {
  if (head === null) return '刪除 Claude 設定檔';
  if (base === null) return '新增 Claude 設定檔';
  try { return isDeepStrictEqual(JSON.parse(base), JSON.parse(head)) ? null : '改到 Claude 設定檔的權限、hook 或其他內容'; } catch { return '讀不懂 Claude 設定檔'; }
}

const count = (text, pattern) => (text.match(pattern) ?? []).length;
const CASE = /^[ \t]*(?:for \(.*\) )?(?:(?:await )?(?:\w+\.)?(?:test|it|describe)(?:\.\w+)*[( ]|(?:async )?def test_|func (?:Test|Fuzz)|(?:public )?void test|@(?:Parameterized)?Test\b|#\[(?:\w+::)?test\b|t\.Run\()/;
/** 會讓測試不執行的常見寫法。只是加強：認不得的寫法靠下面的結構比對與審查的 owner_gate。 */
const SKIP = new RegExp([
  String.raw`\.(?:skip|todo|only|skipIf|runIf|fixme|fails)\b`, String.raw`\b(?:skip|only|todo)\s*:`, String.raw`\b[xf](?:it|test|describe|context)\s*\(`,
  String.raw`mark\.(?:skip|xfail)`, String.raw`pytest\.(?:skip|importorskip|exit)`, String.raw`@(?:Disabled|Ignore)\b`, String.raw`\bskipTest\b|SkipTest|\.skip(?:If|Unless)\b`, String.raw`\.Skip(?:f|Now)?\(`, String.raw`#\[ignore`,
  String.raw`\b(?:process|os|sys)\.(?:_?[eE]xit)\b`, String.raw`^[ \t]*exit\b`, String.raw`\bif\s*\(?\s*(?:false|False|0|!1)\b`, String.raw`(?:^|[\s;{(])/\*(?!.*\*/)`, String.raw`^[^"\n]*"""[^"\n]*$|^[^'\n]*'''[^'\n]*$`, String.raw`^[ \t]*:\s*<<`,
].join('|'), 'gm');
const OPENS = /(?:[{([:`]|=>|\b(?:then|do|else))$/;
/** 每個案例的那一行，加上直接包著它的那一行；案例被包進別的東西裡時就對不上。 */
function casesOf(text) {
  const all = lines(text).map(line => line.trimEnd());
  return all.flatMap((line, at) => {
    if (!CASE.test(line)) return [];
    const outer = all.slice(0, at).findLast(other => other && indent(other) <= indent(line)) ?? '';
    return [`${line}\n${OPENS.test(outer) ? outer : ''}`];
  });
}
/** 測試檔的改動為什麼要問：既有的案例不見、改寫或被包起來，多了會略過的寫法，或認不出案例而又不是單純新增。 */
export function testReason(base, head) {
  if (count(head, SKIP) > count(base, SKIP)) return '測試多了會略過、只跑一部分或提早結束的寫法';
  const left = casesOf(head);
  const kept = casesOf(base).every(item => { const at = left.indexOf(item); if (at >= 0) left.splice(at, 1); return at >= 0; });
  if (!kept) return '既有的測試案例不見、改寫或被包起來';
  if (casesOf(base).length) return null;
  const rest = lines(head).filter(line => line.trim());
  const all = lines(base).filter(line => line.trim()).every(line => { const at = rest.indexOf(line); if (at >= 0) rest.splice(0, at + 1); return at >= 0; });
  return all ? null : '認不出這個測試檔的案例，無法確定沒有少測';
}
const DECIDES = /只有.{0,12}(?:擁有者|使用者|owner)|(?:擁有者|使用者|owner).{0,16}(?:決定|同意|核准|授權|批准)|(?:ask|only).{0,16}\b(?:owner|human)\b|\b(?:owner|human)\b.{0,16}(?:only|decid|approv|consent)/i;
/** 改到「誰能決定」的規則。 */
export function decisionReason(base, head) {
  const pick = text => lines(text).filter(line => DECIDES.test(line)).map(line => line.trim());
  return isDeepStrictEqual(pick(base), pick(head)) ? null : '改到「只有擁有者能決定」的規則';
}

/**
 * 一個 PR 要問擁有者的原因：[{ path, why }]，空陣列表示程式判定不必問。
 * files：REST `pulls/<n>/files` 的項目；opaque：判斷不了的情形（清單不完整、symlink…）；links：主線的 symlink，
 * 規則用解開 symlink 後的每個名稱比對；read(path, side) 讀 side（'base'｜'head'）的內容，沒有那個檔時 null，讀不到時 undefined。
 */
export async function ownerReasons({ files, opaque, config, links = [], read }) {
  const reasons = opaque.map(path => ({ path, why: '判斷不了改了什麼' }));
  const decisive = [...DECISIVE, ...checkEntries(config)];
  for (const file of files) {
    const paths = [file.previous_filename, file.filename].filter(Boolean);
    const [from, to] = [paths[0], file.filename];
    const any = (globs, of = paths) => of.some(path => namesOf(path, links).some(name => matchesAny(name, globs)));
    const add = why => { if (why) reasons.push({ path: to, why }); };
    const removed = file.status === 'removed';
    const isTest = any(TESTS);
    const isDecisive = any(decisive) || (!isTest && (any(NAMED) || any(config.protected_paths, paths.filter(path => !/\.md$/i.test(path)))));
    if (any(RULES)) add('合併規則、總管、角色鎖或它們的設定');
    else if (any(KEYS)) add('看起來和鑰匙有關');
    else if ((removed || paths.length > 1) && (isDecisive || isTest || any(TEST_DIRS))) add('刪除、搬移或改名檢查、hook 或測試');
    else {
      const settings = any(SETTINGS);
      if (isDecisive && !settings && !/\.ya?ml$/i.test(to)) { add('決定檢查、權限或合併的檔案，程式無法確定只改了註解'); continue; }
      const rule = settings ? settingsReason : isDecisive ? workflowReason : isTest ? testReason : any(config.protected_paths) ? decisionReason : null;
      if (!rule) continue;
      const [base, head] = [file.status === 'added' ? null : await read(from, 'base'), removed ? null : await read(to, 'head')];
      if (base === undefined || head === undefined) add('讀不到改動前後的內容');
      else if (isDecisive) add(rule(base, head));
      else if (base === null) continue;
      else if (isTest && base === head) add('測試檔只改了檔案權限，可能不再執行');
      else add(rule(base, any(isTest ? TESTS : config.protected_paths, [to]) ? head ?? '' : ''));
    }
  }
  return reasons;
}
