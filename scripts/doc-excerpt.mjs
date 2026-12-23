#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// setup-workflow 正本。在單行很長的文件裡只取比對處前後的字：docs/agents/*.md 的條目都是單行（**Probe lines.** 約 5 KB），直接 grep 會印整行。
// `grep -o '.\\{0,60\\}<詞>.\\{0,60\\}'` 在 ugrep 報 `exceeds complexity limits`、exit 2（#295，兩個 session 都踩到），所以不靠 grep 的引擎。
// 用法：node scripts/doc-excerpt.mjs [--width <n>] [--entry '<名稱>'] [--] <regex> <檔案或目錄>...（前後各取 n 個字，預設 60）
//   第一個位置參數就是 regex，即使以 `-` 開頭（`'--pause'` 可直接用）；只有 `--width <n>` 與 `--entry <名稱>` 是選項；`--` 之後全是位置參數（連 `--width`、`--entry` 也是）。
//   `--entry '<名稱>'`：只搜條目行 `- **<名稱>.**` 或 `- **<名稱>**`（可有前置縮排，名稱精確、區分大小寫），其他行略過；重複給則以最後一個為準，沒給值是用法錯誤（#935：`doc-excerpt.mjs '`OVERLAP' docs/agents/pilot-exceptions.md` 先命中 Dispatch stops 條目（第 9 行），規則在 Probe lines（第 21 行））；條目內沒相符照舊 exit 1。
//   regex 先以 `gu` 編譯，失敗再退回 `g`（`\-` 在 u 旗標下是非法跳脫，#729）；兩者都失敗印 `DOC_EXCERPT_BAD_REGEX <regex>: <錯誤>` 到 stderr、exit 2，不再只印用法。
//   目錄參數遞迴讀底下的 *.md（略過 node_modules、.git、.scratch；#586：`doc-excerpt.mjs RECORDED docs skills` 原本只印 EISDIR）；檔案參數照舊，不限副檔名。
//   整次沒相符、而目錄參數略過了非 .md 的文字檔時，stderr 印一行 `DOC_EXCERPT_SKIPPED <n> …`（exit 仍是 1、stdout 仍是空的；#1016：查程式目錄沒有輸出，看起來像沒有殘留）。
//     只算一般檔案；開頭 4 KB 含 NUL 的視為二進位檔不算，不讀整檔。
// stdout：每個有相符的行印一行 `<檔案>:<行號>: …<前後文>…`。同一行的多處相符，前後文重疊或相鄰的併成一段，不相鄰的各段以 `…` 串接在同一行
//   （#528：一行 18 KB 的 **Probe lines.** 命中八次，原本各印一份大半重疊的前後文）。exit：0 有相符；1 沒有；2 用法錯誤（stderr 以 `DOC_EXCERPT_USAGE ` 起頭）、regex 不合法或讀不到檔。
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';

const args = process.argv.slice(2);
let width = 60;
let entry;
let entryMissing = false;
const positional = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--') { positional.push(...args.slice(i + 1)); break; }
  if (args[i] === '--entry') {
    if (args[i + 1] === undefined) entryMissing = true; else entry = args[i + 1];
    i += 1;
  } else if (args[i] === '--width') { width = Number(args[i + 1]); i += 1; } else positional.push(args[i]);
}
const [pattern, ...files] = positional;
const USAGE = 'DOC_EXCERPT_USAGE 用法：node scripts/doc-excerpt.mjs [--width <n>] [--entry \'<名稱>\'] [--] <regex> <檔案或目錄>...';
if (entryMissing || entry === '' || !pattern || !files.length || !Number.isInteger(width) || width < 0) {
  console.error(USAGE);
  process.exit(2);
}
const entryLine = entry === undefined ? undefined : new RegExp(`^\\s*- \\*\\*${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.?\\*\\*`);
let regex;
try { regex = new RegExp(pattern, 'gu'); } catch (unicodeError) {
  try { regex = new RegExp(pattern, 'g'); } catch {
    console.error(`DOC_EXCERPT_BAD_REGEX ${pattern}: ${unicodeError.message}`);
    process.exit(2);
  }
}
const SKIP = new Set(['node_modules', '.git', '.scratch']);
const skipped = new Set();
const isText = path => {
  let fd;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(4096);
    return !head.subarray(0, readSync(fd, head, 0, head.length, 0)).includes(0);
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
};
const expand = path => {
  let stat;
  try { stat = statSync(path); } catch (error) { console.error(error.message); process.exit(2); }
  if (!stat.isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap(entry => {
    if (SKIP.has(entry.name)) return [];
    const child = `${path.replace(/\/$/, '')}/${entry.name}`;
    if (entry.isDirectory()) return expand(child);
    if (entry.name.endsWith('.md')) return [child];
    if (entry.isFile()) skipped.add(child);
    return [];
  });
};
let found = false;
for (const file of files.flatMap(expand)) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) { console.error(error.message); process.exit(2); }
  text.split('\n').forEach((line, index) => {
    if (entryLine && !entryLine.test(line)) return;
    const windows = [];
    for (const match of line.matchAll(regex)) {
      if (!match[0]) continue;
      const start = Math.max(0, match.index - width);
      const end = Math.min(line.length, match.index + match[0].length + width);
      const last = windows.at(-1);
      if (last && start <= last.end) last.end = Math.max(last.end, end);
      else windows.push({ start, end });
    }
    if (!windows.length) return;
    found = true;
    const body = windows.map(({ start, end }) => line.slice(start, end)).join('…');
    console.log(`${file}:${index + 1}: ${windows[0].start ? '…' : ''}${body}${windows.at(-1).end < line.length ? '…' : ''}`);
  });
}
if (!found) {
  const count = [...skipped].filter(isText).length;
  if (count) console.error(`DOC_EXCERPT_SKIPPED ${count} 個非 .md 文字檔沒有搜（目錄參數只搜 *.md）：改把檔案本身當參數傳入，或用不截斷的 grep（grep -rl，或把輸出導到檔案）。`);
}
process.exit(found ? 0 : 1);
