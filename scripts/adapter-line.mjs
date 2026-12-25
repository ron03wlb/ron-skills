#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// setup-workflow 正本。只印 adapter 的單一條目（#344）：adapter 的條目多是單行長文，coordinator 為了一兩條就整份讀，
// 壓縮後再付一次；doc-excerpt.mjs 只給比對處前後文，切不出整條。必讀核心只留每次都用的條目，其餘搬到拆出檔、核心留一行 pointer，用這支取整條。
// 用法：node scripts/adapter-line.mjs [--root <dir>] [--full | --head] <條目名> [<條目名>…] | --list
//   範圍：scripts/adapter-size-budget.json 列的檔（check-adapter-size.mjs 的預算表；不存在的檔略過），依預算表順序。
//   副本（#1010）：pilot-register 與 pilot-probe 的 ADAPTER_AHEAD 把 adapter ref 較新的檔存在 `<root>/.scratch/pilot/adapter/<檔名>`、之後不會刪；同名副本仍有效時讀它，
//   不讀 checkout 那份，`==` 標頭印副本的路徑與行號（--list 仍印 repo 路徑，名稱取自副本）。有效是兩個條件都成立：內容不是 HEAD 歷史裡這個路徑出現過的任何版本
//   （出現過就是 checkout 已追上或超過它）；mtime 晚於 HEAD 最後一次改這個路徑的 commit（squash 合併後歷史裡沒有那一版；HEAD 從沒有這個路徑時不擋）。
//   只用本地 git、不 fetch；不是 git repo 或 git 失敗時讀 checkout。
//   查法依序：
//   1. 條目：`- **<名稱>.**` 或 `- **<名稱>**` 的 <名稱>，大小寫須相同；縮排子行一起印。每個檔的相符條目都印（核心的 pointer 與拆出檔的本文各一條）。
//   2. 標題：沒有相符條目時，找文字相同的 Markdown 標題（`#`～`######`，程式碼區塊內不算），印到下一個同級或更高標題之前。
//   3. 前綴：仍找不到時，名稱以 <條目名> 開頭、下一字不是英數字的條目只有一種名稱（核心 pointer 與拆出檔本文同名算一種），就先印 `ADAPTER_LINE_PREFIX <條目名> → <實際名稱>`
//      再照 1 的格式印那些條目（資訊輸出；名稱含反引號時引用處可只寫前綴）；有多種名稱時算找不到，stderr 逐條列 `  candidate <檔>:<行> <實際名稱>`。
//   4. 結果行名稱（#459）：仍找不到、名稱第一個字是兩字以上的全大寫（`UNBLOCKED`、`CAPACITY_ENV_MISSING`，或多字的 `STOP conflict`）時，
//      不印整條，改印各檔提及 `` `<名稱>`` 或 `` `WORKER <n> <名稱>`` 的句子（後一字不得是英數字或底線，`UNBLOCKED_X` 不算）：每個條目（或條目外的段落行，名稱取所在標題）
//      先印 `== <檔>:<行> <條目名>`，再一句一行。句子以 `。`、後接空白的 `.`、換行、後接反引號的 `；` 切開（**Probe lines.** 這類條目以
//      `；`<行名>…` 逐行說明；其他 `；` 多接同一行的下一步，不切），行內程式碼與括號內不切（**Probe lines.** 一行 18 KB，
//      coordinator 要的只是 `UNBLOCKED` 那一段）。要讀整條就用印出的條目名再查。資訊輸出。
//      有句子在說明這個結果行時（句首或 `：` 之後就是它，前面只能是並列的其他行名）只印那些句子、從它的行名印起（#1067）；只是在別行的說明裡提到它的句子不印，
//      這個名稱的輸出之後印 `ADAPTER_LINE_MORE <n> ｜ <指令>`：另有 n 句提到它，可能是前提或例外，指令帶 --full 印出全部。沒有這種句子時照舊全印。
// stdout：每條前一行 `== <檔>:<行>`，再印本文。--list 每條印 `<檔> <名稱>`。
//   摘要（#1010）：查法 1～3 找到的條目或標題節，本文以 `Summary:` 或 `摘要：` 起頭時預設只印那一句（內容同 --head）；沒有摘要的照印全文。
//   有任一段只印了摘要時，stdout 末行是 `ADAPTER_LINE_SUMMARY ｜ <指令>`：可直接執行，帶 --full 與那些條目名，印出全文。查法 4 搜的是全文，不受摘要影響。
//   --full：全部印全文，沒有提示行。不能與 --head、--list 同用（exit 2）。舊版不認得它：照印全文，另在 stderr 印 `ADAPTER_LINE_NOT_FOUND --full`、exit 1。
//   --head（#796）：查法 1～3 找到的每處只印開頭一句：條目印 `- **<名稱>.**` 接本文第一句（條目開頭的摘要句；沒有摘要句就是整條的第一句），
//   標題節印標題行再接本文第一句；切句同查法 4。查法 4 的輸出不變。不能與 --list 同用（exit 2）。
// exit：0 全部找到；1 有條目找不到（stderr `ADAPTER_LINE_NOT_FOUND <條目名>`，其他條目照印）；2 用法錯誤或沒有預算表。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BUDGET_FILE = 'scripts/adapter-size-budget.json';
export const COPY_DIR = '.scratch/pilot/adapter';
const ENTRY = /^- \*\*(.+?)\.?\*\*/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** 文件內容 → [{ name, line, text }]：頂層 `- **…**` 開始，縮排行併入，其他行結束。 */
export function entries(content) {
  const found = [];
  let current = null;
  content.split('\n').forEach((text, index) => {
    const head = text.match(ENTRY);
    if (head) { current = { name: head[1], line: index + 1, text }; found.push(current); return; }
    if (current && /^\s+\S/.test(text)) current.text += `\n${text}`;
    else current = null;
  });
  return found;
}

/** 文件中文字等於 title 的標題各節：[{ line, text }]，到下一個同級或更高標題之前（去掉結尾空行）。 */
export function headingSections(content, title) {
  const lines = content.split('\n');
  const found = [];
  let open = null;
  let fence = false;
  const close = end => { if (open) found.push({ line: open.line, text: lines.slice(open.line - 1, end).join('\n').trimEnd() }); open = null; };
  lines.forEach((text, index) => {
    if (FENCE.test(text)) { fence = !fence; return; }
    const match = !fence && text.match(HEADING);
    if (!match) return;
    if (open && match[1].length <= open.level) close(index);
    if (!open && match[2] === title) open = { line: index + 1, level: match[1].length };
  });
  close(lines.length);
  return found;
}

/** root 的 file 有仍有效的副本（條件見檔頭）時回傳副本相對 root 的路徑，否則 undefined。 */
function validCopy(root, file) {
  const copy = `${COPY_DIR}/${basename(file)}`;
  if (!existsSync(join(root, copy))) return undefined;
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, '-c', 'log.showRoot=true', '-c', 'log.showSignature=false', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const changed = git('log', '-1', '--format=%ct', 'HEAD', '--', file);
  if (changed === undefined || statSync(join(root, copy)).mtimeMs <= Number(changed) * 1000) return undefined;
  const blob = git('hash-object', '--no-filters', '--', copy);
  // --full-history -m：只在合併進來的分支上出現過的版本也列；raw 行是 `:<舊 mode> <新 mode> <舊 blob> <新 blob> <狀態>`。
  const versions = git('log', '--full-history', '-m', '--raw', '--no-abbrev', '--no-renames', '--format=', 'HEAD', '--', file);
  if (!blob || versions === undefined || versions.split('\n').some(line => line.split(' ')[3] === blob)) return undefined;
  return copy;
}

/** 預算表列的 adapter 檔中存在的：[{ path, file, content }]，path 是 repo 路徑，file 是實際讀的那份（有效的副本或 path）；沒有預算表時 null。 */
export function adapterFiles(root) {
  const budget = join(root, BUDGET_FILE);
  if (!existsSync(budget)) return null;
  return Object.keys(JSON.parse(readFileSync(budget, 'utf8')))
    .filter(path => existsSync(join(root, path)))
    .map(path => {
      const file = validCopy(root, path) ?? path;
      return { path, file, content: readFileSync(join(root, file), 'utf8') };
    });
}

/** 名稱以 wanted 開頭、下一字不是英數字的條目；完全相符者不算。 */
export function prefixEntries(all, wanted) {
  return all.filter(({ name }) => name.length > wanted.length && name.startsWith(wanted) && !/[\p{L}\p{N}_]/u.test(name[wanted.length]));
}

/** 文件內容 → 區塊 [{ name, line, text }]：每個條目一塊，條目外的非空段落行各一塊（name 取所在標題，沒有標題時空字串）；標題與程式碼區塊不算。 */
export function blocks(content) {
  const owned = new Map(entries(content).map(entry => [entry.line, entry]));
  const found = [];
  let heading = '';
  let fence = false;
  let inEntry = false;
  content.split('\n').forEach((text, index) => {
    if (FENCE.test(text)) { fence = !fence; inEntry = false; return; }
    if (fence) return;
    const entry = owned.get(index + 1);
    if (entry) { found.push(entry); inEntry = true; return; }
    if (inEntry && /^\s+\S/.test(text)) return;
    inEntry = false;
    const match = text.match(HEADING);
    if (match) { heading = match[2]; return; }
    if (text.trim()) found.push({ name: heading, line: index + 1, text });
  });
  return found;
}

/** 名稱像結果行（第一個字是兩字以上的全大寫，例如 `UNBLOCKED`、`STOP conflict`）。 */
export const RESULT_LINE = /^[A-Z][A-Z0-9_]+(?= |$)/;

/** 文字切句：`。`、後接空白或結尾的 `.`、換行、後接反引號的 `；`；行內程式碼與括號內不切。回傳去掉頭尾空白後的非空句子。 */
export function sentences(text) {
  const found = [];
  let current = '';
  let code = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') { found.push(current); current = ''; code = false; depth = 0; continue; }
    if (ch === '`') code = !code;
    current += ch;
    if (code) continue;
    if (ch === '(' || ch === '（') depth += 1;
    if ((ch === ')' || ch === '）') && depth > 0) depth -= 1;
    const next = text[i + 1];
    if (!depth && (ch === '。' || (ch === '.' && (next === undefined || /\s/.test(next))) || (ch === '；' && next === '`'))) { found.push(current); current = ''; }
  }
  found.push(current);
  return found.map(sentence => sentence.trim()).filter(Boolean);
}

/** 行名在行內程式碼裡的開頭：直接是它，或前面有帶參數的行首（`` `WORKER <n> STUCK …` ``）。 */
const NAME_START = '`(?:[A-Z_]+ <[^<>`]+> )?';

/** 區塊文字切句（同 sentences）後，含 `` `<名稱>`` 的句子，去重。 */
export function mentionSentences(text, name) {
  const mention = new RegExp(NAME_START + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9_])');
  return [...new Set(sentences(text).filter(sentence => mention.test(sentence)))];
}

/**
 * 句子裡說明 `` `<名稱>`` 的那一段：從句首或行內程式碼與括號外的 `：` 之後起、開頭就是這個行名（前面可有以 `、`／`／`／「與」「和」「或」並列的其他行名）；
 * 行名前可有帶參數的行首（`` `WORKER <n> STUCK …` ``，這種在 `，` 之後也算）；只在別的說明中間提到它、或說的是它「之前」「之後」時 null。
 */
export function definingClause(sentence, name) {
  const lead = new RegExp('^(?:`[^`]*`(?:（[^（）]*）)?\\s*(?:[、／/,]|與|和|或)\\s*)*' + NAME_START + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9_])(?![^`]*`\\s*(?:之|以)?[前後])');
  const starts = [sentence.match(ENTRY)?.[0].length ?? 0];
  let code = false;
  let depth = 0;
  for (let i = 0; i < sentence.length; i += 1) {
    if (sentence[i] === '`') code = !code;
    if (code) continue;
    if (sentence[i] === '(' || sentence[i] === '（') depth += 1;
    if ((sentence[i] === ')' || sentence[i] === '）') && depth > 0) depth -= 1;
    if (!depth && (sentence[i] === '：' || (sentence[i] === '，' && /^`[A-Z_]+ </.test(sentence.slice(i + 1))))) starts.push(i + 1);
  }
  const found = starts.map(start => sentence.slice(start).trim()).find(text => lead.test(text));
  return found ?? null;
}

/** 查法 4 的區塊只留說明 wanted 的句子：{ shown: 區塊, omitted: 沒印的句數 }；都沒有說明時照原樣全留。 */
export function keepDefiningClauses(mentioned, wanted) {
  const shown = mentioned.map(block => ({ ...block, sentences: block.sentences.map(sentence => definingClause(sentence, wanted)).filter(Boolean) })).filter(({ sentences }) => sentences.length);
  if (!shown.length) return { shown: mentioned, omitted: 0 };
  const count = blocks => blocks.reduce((sum, { sentences }) => sum + sentences.length, 0);
  return { shown, omitted: count(mentioned) - count(shown) };
}

/** --head 的輸出：條目留 `- **<名稱>.**` 接本文第一句，標題節留標題行再接本文第一句；沒有本文時只留開頭。 */
export function headText(text) {
  const entry = text.match(ENTRY);
  const opening = entry ? entry[0] : text.split('\n')[0];
  const [first] = sentences(text.slice(opening.length));
  if (!first) return opening;
  return entry ? `${opening} ${first}` : `${opening}\n${first}`;
}

/** 條目或標題節的文字，本文是否以摘要句（`Summary:` 或 `摘要：`）起頭。 */
export function hasSummary(text) {
  const opening = text.match(ENTRY)?.[0] ?? text.split('\n')[0];
  return /^\s*(?:Summary:|摘要：)/.test(text.slice(opening.length));
}

/** 文件裡有摘要的條目名與標題，依條目在前、標題在後，去重。 */
export function summarizedNames(content) {
  const titles = [];
  let fence = false;
  for (const text of content.split('\n')) {
    if (FENCE.test(text)) fence = !fence;
    const title = !fence && text.match(HEADING)?.[2];
    if (title && headingSections(content, title).some(section => hasSummary(section.text))) titles.push(title);
  }
  return [...new Set([...entries(content).filter(({ text }) => hasSummary(text)).map(({ name }) => name), ...titles])];
}

/** 給 shell 的單一參數：只有安全字元時原樣，否則以單引號包起來。 */
const shellQuote = arg => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

/** 各檔提及 `` `<名稱>`` 的區塊與句子：[{ file, line, name, sentences }]。 */
export function mentions(files, wanted) {
  return files.flatMap(({ file, content }) => blocks(content)
    .map(block => ({ file, line: block.line, name: block.name, sentences: mentionSentences(block.text, wanted) }))
    .filter(({ sentences }) => sentences.length));
}

/** 依查法找 wanted：{ hits: [{ file, line, text }], prefix: 實際名稱或 null, candidates: [{ file, line, name }], mentioned: 查法 4 的區塊（或空陣列） }。 */
export function lookup(files, wanted) {
  const all = files.flatMap(({ file, content }) => entries(content).map(entry => ({ file, ...entry })));
  let hits = all.filter(({ name }) => name === wanted);
  if (!hits.length) hits = files.flatMap(({ file, content }) => headingSections(content, wanted).map(section => ({ file, ...section })));
  if (hits.length) return { hits, prefix: null, candidates: [], mentioned: [] };
  const prefixed = prefixEntries(all, wanted);
  if (new Set(prefixed.map(({ name }) => name)).size === 1) return { hits: prefixed, prefix: prefixed[0].name, candidates: [], mentioned: [] };
  const mentioned = RESULT_LINE.test(wanted) ? mentions(files, wanted) : [];
  return { hits: [], prefix: null, candidates: mentioned.length ? [] : prefixed, mentioned };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--root');
  const root = at >= 0 ? args[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..');
  if (at >= 0) args.splice(at, 2);
  const flag = name => { const found = args.includes(name); if (found) args.splice(args.indexOf(name), 1); return found; };
  const head = flag('--head');
  const full = flag('--full');
  if (!args.length || !root || (head && full) || ((head || full) && args.includes('--list'))) {
    console.error('用法：node scripts/adapter-line.mjs [--root <dir>] [--full | --head] <條目名> [<條目名>…] | --list');
    process.exit(2);
  }
  const files = adapterFiles(root);
  if (!files) { console.error(`找不到 ${join(root, BUDGET_FILE)}：adapter 檔的範圍取自它`); process.exit(2); }
  if (args[0] === '--list') {
    for (const { path, content } of files) for (const { name } of entries(content)) console.log(`${path} ${name}`);
    process.exit(0);
  }
  let missing = false;
  const summarized = new Set();
  const more = [];
  for (const wanted of args) {
    const { hits, prefix, candidates, mentioned } = lookup(files, wanted);
    if (prefix) console.log(`ADAPTER_LINE_PREFIX ${wanted} → ${prefix}`);
    const { shown, omitted } = full ? { shown: mentioned, omitted: 0 } : keepDefiningClauses(mentioned, wanted);
    if (omitted) more.push([wanted, omitted]);
    for (const { file, line, name, sentences } of shown) console.log(`== ${file}:${line} ${name}\n${sentences.join('\n')}`);
    if (!hits.length && !mentioned.length) {
      console.error(`ADAPTER_LINE_NOT_FOUND ${wanted}`);
      for (const { file, line, name } of candidates) console.error(`  candidate ${file}:${line} ${name}`);
      missing = true;
    }
    for (const { file, line, text } of hits) {
      const summary = !full && !head && hasSummary(text);
      if (summary) summarized.add(prefix ?? wanted);
      console.log(`== ${file}:${line}\n${head || summary ? headText(text) : text}`);
    }
  }
  const fullCommand = names => {
    const self = relative(process.cwd(), process.argv[1]);
    return ['node', self.startsWith('..') ? process.argv[1] : self, ...(at >= 0 ? ['--root', root] : []), '--full', ...names].map(shellQuote).join(' ');
  };
  for (const [name, omitted] of more) console.log(`ADAPTER_LINE_MORE ${omitted} ｜ ${fullCommand([name])}`);
  if (summarized.size) console.log(`ADAPTER_LINE_SUMMARY ｜ ${fullCommand(summarized)}`);
  process.exit(missing ? 1 : 0);
}
