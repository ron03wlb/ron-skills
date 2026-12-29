// 會留在公開 Issue 或 PR 上的回報：拿掉不能公開的部分。寧可多拿掉，完整的內容在那個 session 自己的紀錄裡看。
// 認不出來的還是要靠角色檔：沒有前後文的私人 repo 名稱與一般網域的主機名、沒加引號又含空白的路徑、名稱看不出是鑰匙的值、沒有固定開頭又單獨出現的鑰匙。

/** 合併工作的回報只留這些固定格式的行。 */
const MERGE_LINE = /^(?:ACTION merge(?:-skipped|-refused)? .*|MERGE_SKIPPED .*|NOT_HERE .*|TICK_BUSY|DISABLED|exit=\d+)$/;
const GIT = '（git 的輸出已略過）';
const KEY = '（鑰匙）', MAIL = '（信箱）', NET = '（網址）', PATH = '（路徑）';
/** 路徑的一個字元：加了反斜線的空白也算。 */
const CHAR = String.raw`(?:\\ |[^\s/'"\`<>():，。；：、）」])`;
const ROOTS = '(?:Users|home|root|tmp|private|var|opt|etc|mnt|srv|usr|workspace)';
const WORD = String.raw`[^\s'"\`<>()，。；、）」]+`;

/** 名稱後面接的是「從哪裡讀」而不是值本身：環境變數、`${{ secrets.X }}` 這類寫法留著。 */
const REFERENCE = String.raw`(?!["'\x60]?(?:process\.env|import\.meta\.env|os\.environ|secrets\.|env\.|github\.token|\$\{|\$\(|\$[A-Z_][A-Z0-9_]*(?![^\s"',;)\x60])|(?:null|undefined|true|false|none|string|required)(?![\w-])))`;
const ASSIGN = String.raw`["']?\s*[:=]\s*`;
/** 至少 n 個 ASCII 字元的值；加了引號時含空白，整段都算。 */
const valueOf = n => String.raw`(?:"[ !#-~]{${n},}"?|'[ -&(-~]{${n},}'?|\x60[ -_a-~]{${n},}\x60?|[!-~]{${n},})`;

const SECRETS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, KEY],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|sk-|[sr]k_(?:live|test)_|xox[a-z]-|AKIA|ASIA|AIza)[\w-]{12,}/g, KEY],
  // 開頭短、容易撞到一般名稱（npm_config_…）的，要後面一長串都沒有底線才算。
  [/\b(?:npm|hf)_[A-Za-z0-9]{20,}/g, KEY],
  [/\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, KEY],
  [/\b((?:Proxy-)?Authorization["']?\s*[:=]\s*).+$/gim, `$1${KEY}`],
  [/\b((?:Bearer|Basic)\s+)[\w.~+/=-]{12,}/gi, `$1${KEY}`],
  [/\b((?:Set-)?Cookie["']?\s*:\s*["']?)[^\s=;]+=.+$/gim, `$1${KEY}`],
  // 密碼可以很短、含符號；其他名稱要夠長才算，免得把說明文字也遮掉。
  [new RegExp(`((?:password|passwd|passphrase|pwd)s?${ASSIGN})${REFERENCE}${valueOf(4)}`, 'gi'), `$1${KEY}`],
  [new RegExp(`((?:token|secret|api[_-]?key|(?:secret[_-]?)?access[_-]?key(?:[_-]?id)?|private[_-]?key|credential)s?${ASSIGN})${REFERENCE}${valueOf(16)}`, 'gi'), `$1${KEY}`],
  [/(:\/\/)[^\s/@'"`]+@/g, `$1${KEY}@`],
  [/[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}(?![\w-])/gi, MAIL],
  // 私人網路的裝置名稱；其他主機名只在 scrub 拿掉。
  [/(?:\b[a-z][a-z0-9+.-]*:\/\/)?\b(?:[\w-]+\.)+ts\.net\b(?::\d+)?(?:\/[^\s'"`<>，。）」]*)?/gi, NET],
];
const PRIVATE = [
  [/(?:\b(?:fatal|error|remote|hint|warning): |^git: |^\s*! \[|^\s*To (?=\S+$)).*$/gm, GIT],
  [new RegExp(`(?:${GIT}\\n)+${GIT}`, 'g'), GIT],
  [/[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>，。）」]+/gi, NET],
  [/（信箱）:[\w./-]+/g, NET],
  // 主機名和檔名長得一樣，只認錯誤訊息裡的位置與內部網域。
  [new RegExp(`\\b((?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|getaddrinfo|resolve host:|resolve proxy:|connect(?:ing)? to)\\s+)(?!（|E[A-Z_]+\\b)${WORD}`, 'gi'), `$1${NET}`],
  [/\b(?:[\w-]+\.)+(?:internal|corp|local|lan|intranet)\b(?::\d+)?/gi, NET],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, NET],
  // 至少要有一個數字：`a::b` 是程式裡的名稱，不是位址。
  [/(?<![\w:])\[?(?=[0-9a-f:]*\d)(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){7}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*|[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*::)(?![\w:])(?:\](?::\d+)?)?/gi, NET],
  [/\b(repos\/)(?!\{)[\w.-]+\/[\w.-]+/g, '$1（repo）'],
  // 加了引號的整段拿掉，含空白也不會只遮一半。
  [/(['"`])(?:~\/|\/|[a-z]:\\)[^'"`\n]*\1/gi, `$1${PATH}$1`],
  [new RegExp(String.raw`\b[a-z]:\\${WORD}|\\\\[\w.-]+\\${WORD}`, 'gi'), PATH],
  [new RegExp(`(?<![\\w/])(?:\\.\\./)+${CHAR}*(?:/${CHAR}*)*`, 'g'), PATH],
  [new RegExp(`(?<=(?:^|\\s)-[A-Za-z])/${CHAR}+(?:/${CHAR}*)*`, 'gm'), PATH],
  [new RegExp(`(?<![\\w./}-])(?:~|/${CHAR}+)(?:/${CHAR}*)+`, 'g'), PATH],
  [new RegExp(`(?<![\\w./-])/${ROOTS}(?![\\w/-])`, 'g'), PATH],
];
const replace = (text, rules) => rules.reduce((result, [pattern, to]) => result.replace(pattern, to), text.replaceAll('\r', ''));

/** 每一種公開回報都拿掉鑰匙與信箱；連結和檔案位置留著，審查意見要用。 */
export const redact = text => replace(text, SECRETS);
/** 做不到的說明與錯誤訊息：另外拿掉網址、主機、路徑與 git 的原始輸出。 */
export const scrub = text => replace(redact(text), PRIVATE);

/** 合併工作的回報內文：不論檔案裡寫了什麼，只留固定格式的行。 */
export function mergeReport(text) {
  const kept = text.replaceAll('\r', '').split('\n').map(line => line.trimEnd()).filter(line => MERGE_LINE.test(line));
  return scrub(kept.length ? kept.join('\n') : '沒有固定格式的結果行，原因看這個 session 自己的紀錄。');
}
