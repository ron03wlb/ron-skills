#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// pilot 決策紀錄（PILOT-STORE.md 的 `.scratch/pilot/decisions.md`）的唯一寫入者：coordinator 不手寫表格列。
// 用法：node scripts/pilot-decision.mjs <checkout> --decision <text> --reason <text> --evidence <text> --result <text> [--time <time>] [--missing-ok <task id>]...
//       node scripts/pilot-decision.mjs <checkout> --repair
// stdout：附加時檔案不存在或是空的就先寫 `# Decisions` 標題與表頭，再附加一列；印 `DECISION <time>`。欄位不能含 `|` 或換行。
// --repair：把檔案整理成「標題、表頭、全部列」（補上 pilot-unbare.sh 在沒有檔案時只附加列的情形，移除表格中間的空行與重複表頭），
//   有改印 `REPAIRED`、本來就對（或檔案不存在）印 `OK`；有不是五欄表格列的行時每行印 `MALFORMED <行號> <行>`、exit 1、不改檔。
// task id 檢查（#863，只在附加時；--repair 不查）：四個欄位裡自稱背景 task id 的 token，要在 Claude Code 的暫存樹
//   `<tmp>/claude-<uid>/<專案>/<session>/tasks/<id>.output` 找得到（任何專案、任何 session 都算，交接後可以引用前任的 task）；
//   <tmp> 是 $CLAUDE_CODE_TMPDIR，沒設用 /tmp。啟動背景 Bash 的當下這個檔就在，所以查不到的 id 是猜的或抄錯的：
//   每個印一行 `STOP task-id <id> missing`（stderr 說明怎麼處理）、exit 4、不寫列。
//   什麼算自稱 task id：b 開頭的小寫英數 token（前後不接英數、`_`、`-`、`/`，也不是檔名），長度正好 9，
//     或長度 4 以上且緊跟在 `背景`、`task`、`task id`、`Background ID`、`watcher` 之後（中間可有一個編號）；`tasks/<id>.output` 路徑裡的也算。
//     三種不算：只有 hex（commit SHA 片段）、全字母且有母音（一般英文字）、有母音的字接兩位以上數字（batch857x 這類識別字）。
//   只在找得到本 session 的 tasks 目錄時才查：$CLAUDE_CODE_SESSION_ID 有值、有 process.getuid（非 Windows）、
//     而且 `<tmp>/claude-<uid>/*/<session id>/tasks` 存在（Claude Code 的 Bash 跑這支腳本時它已經在）。少一項就不查，行為同沒有這項檢查。
//   --missing-ok <id>（可重複）：這一列刻意引用查不到的 id（更正列引用寫錯的 id、output 已隨重開機清掉的舊 task）時逐個點名放行；
//     點名的 id 這一列沒有、或其實查得到時是用法錯誤。不查的時候不驗這個旗標。
// exit：0 成功；1 MALFORMED；2 用法錯誤；4 STOP task-id。
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { now, storeDir, usage } from './lib/pilot-store.mjs';

const USAGE = '用法：node scripts/pilot-decision.mjs <checkout> --decision <text> --reason <text> --evidence <text> --result <text> [--time <time>] [--missing-ok <task id>]... | <checkout> --repair';
const HEADING = '# Decisions';
const HEADER = ['| time | decision | reason | evidence | result |', '|---|---|---|---|---|'];
// 手寫的表頭與分隔列可能多空白或寫成 `| --- |`；--repair 一律換成 HEADER。
const isHeader = line => /^\|\s*time\s*\|\s*decision\s*\|\s*reason\s*\|\s*evidence\s*\|\s*result\s*\|$/.test(line) || /^\|(?:\s*:?-+:?\s*\|){5}$/.test(line);
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const FIELDS = ['decision', 'reason', 'evidence', 'result'];

// 以下是 task id 檢查（檔頭說明）。
const TOKEN = /(?<=\/tasks\/)(b[a-z0-9]+)(?=\.output(?![A-Za-z0-9]))|(?<![\w.\/-])(b[a-z0-9]+)(?![\w\/-]|\.\w)/g;
const CUE = /(?:背景|task(?:\s*id)?|Background ID|watcher)(?:\s*[是為])?[\s:：=「（(`]*(?:#?\d[\d、,~-]*[\s「（(`]*)?$/i;
const NOT_ID = [/^[0-9a-f]+$/, /^(?=.*[aeiouy])[a-z]+$/, /^(?=[a-z]*[aeiouy])[a-z]{3,}\d{2,}[a-z]?$/];
/** 一段文字裡自稱背景 task id 的 token。 */
function claimedTaskIds(text) {
  const ids = [];
  for (const match of text.matchAll(TOKEN)) {
    const id = match[1] ?? match[2];
    const cued = Boolean(match[1]) || CUE.test(text.slice(0, match.index));
    if ((id.length === 9 || (cued && id.length >= 4)) && !NOT_ID.some(re => re.test(id))) ids.push(id);
  }
  return ids;
}
/** 暫存樹的根目錄與所有 session 的 tasks 目錄；找不到本 session 的 tasks 目錄（不查）時是 null。 */
function taskTree() {
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  if (!session || !process.getuid) return null;
  const base = join(process.env.CLAUDE_CODE_TMPDIR || '/tmp', `claude-${process.getuid()}`);
  const list = dir => { try { return readdirSync(dir); } catch { return []; } };
  const dirs = list(base).flatMap(project => list(join(base, project)).map(name => ({ name, dir: join(base, project, name, 'tasks') })));
  return dirs.some(({ name, dir }) => name === session && existsSync(dir)) ? { base, dirs: dirs.map(({ dir }) => dir) } : null;
}

const [checkout, ...args] = process.argv.slice(2);
if (!checkout || checkout.startsWith('--')) usage(USAGE);
const file = join(storeDir(checkout), 'decisions.md');

if (args.length === 1 && args[0] === '--repair') {
  if (!existsSync(file)) { console.log('OK'); process.exit(0); }
  const lines = readFileSync(file, 'utf8').split('\n');
  const rows = [];
  const malformed = [];
  lines.forEach((line, index) => {
    if (!line.trim() || line === HEADING || isHeader(line)) return;
    if (/^\|.*\|$/.test(line) && line.split('|').length === 7) rows.push(line);
    else malformed.push(`MALFORMED ${index + 1} ${line}`);
  });
  if (malformed.length) { console.log(malformed.join('\n')); process.exit(1); }
  const text = `${[HEADING, '', ...HEADER, ...rows].join('\n')}\n`;
  if (readFileSync(file, 'utf8') === text) console.log('OK');
  else { writeFileSync(file, text); console.log('REPAIRED'); }
  process.exit(0);
}

const values = {};
const missingOk = [];
for (let i = 0; i < args.length; i += 2) {
  const name = args[i]?.replace(/^--/, '');
  if (!args[i]?.startsWith('--') || ![...FIELDS, 'time', 'missing-ok'].includes(name) || args[i + 1] === undefined) usage(USAGE, `不認得的參數：${args[i]}`);
  if (name === 'missing-ok') missingOk.push(args[i + 1]);
  else values[name] = args[i + 1];
}
values.time ??= now();
for (const name of ['time', ...FIELDS]) {
  if (!values[name]?.trim()) usage(USAGE, `缺少 --${name}`);
  if (/[|\n]/.test(values[name])) usage(USAGE, `--${name} 不能含 | 或換行`);
}
if (!TIME.test(values.time)) usage(USAGE, '--time 要是帶時差的 ISO 8601（如 2026-10-30T21:12:24+08:00）');

const tree = taskTree();
if (tree) {
  const claimed = [...new Set(FIELDS.flatMap(name => claimedTaskIds(values[name])))];
  const missing = claimed.filter(id => !tree.dirs.some(dir => existsSync(join(dir, `${id}.output`))));
  const unused = missingOk.filter(id => !missing.includes(id));
  if (unused.length) usage(USAGE, `--missing-ok ${unused.join('、')} 用不上：這一列沒有引用它，或它的 output 查得到`);
  const stopped = missing.filter(id => !missingOk.includes(id));
  if (stopped.length) {
    console.log(stopped.map(id => `STOP task-id ${id} missing`).join('\n'));
    console.error(`${tree.base}/*/*/tasks/ 底下沒有 ${stopped.map(id => `${id}.output`).join('、')}：這一列沒有寫入。task id 等啟動結果回來後照抄再重跑（不和啟動放同一則訊息）；`
      + `刻意引用查不到的 id（更正列引用寫錯的 id、output 已隨重開機清掉的舊 task）時，加 ${stopped.map(id => `--missing-ok ${id}`).join(' ')} 重跑。`);
    process.exit(4);
  }
}

mkdirSync(storeDir(checkout), { recursive: true });
// 只附加不整份改寫：其他 session 或 pilot-unbare.sh 同時附加的列不會被蓋掉。
const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
const prefix = !text.trim() ? `${HEADING}\n\n${HEADER.join('\n')}\n` : text.endsWith('\n') ? '' : '\n';
if (!text.trim()) writeFileSync(file, '');
appendFileSync(file, `${prefix}| ${['time', ...FIELDS].map(name => values[name]).join(' | ')} |\n`);
console.log(`DECISION ${values.time}`);
