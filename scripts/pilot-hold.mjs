#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// pilot 的 hold 旗標（PILOT-STORE.md 的 `.scratch/pilot/hold`）：檔案存在就是 hold，Integrate 前一步不 merge。
// 以及 main 暫停旗標（`.scratch/pilot/main-paused`，#379）：main 依決定暫停推送時，Probe 把 NOT_IN_MAIN／RESUME_PUSH 收成一行 MAIN_PAUSED，
// issue-pool 帶 --integration 時把 landed 桶收成 LANDED_COUNT；until 當天仍有效，過期自動失效（判斷在 issue-pool 的 mainPause，這支只寫）。
// 用法：node scripts/pilot-hold.mjs <checkout> show | set <reason> | clear | pause <reason> --by <來源> | resume --by <來源> | set-main <reason> --until <YYYY-MM-DD> | clear-main
//   set 寫一行 JSON {since,reason,session}（session 取 $CLAUDE_CODE_SESSION_ID），已有 hold 時覆寫；reason 是一行、不含三個連續空白。
//   pause（#724）：hold 的超集，寫同一個 hold 檔 {since,reason,session,kind:"pause",by}，在 sessions.md 附加 `<time>   pause session <id>   reason <reason>   by <來源>`
//     （id 同 JSON 的 session，沒有時 `-`；不代表退役），再印開著的（current 不是 closed）每個 batch 與成員的停點摘要，給 decisions.md。來源是一個詞。
//   resume（#724）：--by 要在白名單：主 checkout 的 adapter（docs/agents/issue-run.md 的 Pilot 段與它連到的檔，同 pilot-probe 的 pilotFiles）第一個
//     `Resume by: <來源>, <來源>…`，沒有宣告時只有 owner；在白名單才刪 hold、附加 `<time>   resume session <id>   by <來源>`（id 取 hold 的 session）。
//     coordinator 不在白名單就不能 resume 自己。clear 也清 pause，這時附加 `by clear` 的 resume 行（sessions.md 末行才不會一直是 pause）。
//   set-main 寫一行 JSON {since,reason,until,session}，已有時覆寫；until 要是存在的日期、不早於本機今天。
// stdout：show 印 `HOLD <since>   <reason>`（JSON 沒有 since 時 since 印 `(no since)`）、`HOLD (no reason)`（舊的空檔或內容讀不懂）、
//   pause 的 hold 印 `PAUSED <since>   <reason>   by <來源>`，或 `NO_HOLD`；
//   set 印 `HOLD_SET`；clear 印 `HOLD_CLEARED`，本來就沒有時印 `NO_HOLD`；
//   pause 印 `PAUSE_SET`，接著每個開著的 batch 一行 `PAUSE_BATCH <key> <current>`、其下每個成員一行 `PAUSE_WORKER <key> <n> <state> <candidate|-> <worktree|->`；
//   resume 印 `RESUMED`，沒有 hold 時 `NO_HOLD`、hold 不是 pause 時 `NOT_PAUSED`（都不動檔）；--by 不在白名單印 `STOP resume-by <來源> allowed <白名單,…>`、exit 4；
//   set-main 印 `MAIN_PAUSE_SET`；clear-main 印 `MAIN_PAUSE_CLEARED`，本來就沒有時印 `NO_MAIN_PAUSE`。exit 0；STOP exit 4；用法錯誤 exit 2。
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { batchMembers, isField, now, storeDir, usage } from './lib/pilot-store.mjs';

const USAGE = '用法：node scripts/pilot-hold.mjs <checkout> show | set <reason> | clear | pause <reason> --by <來源> | resume --by <來源> | set-main <reason> --until <YYYY-MM-DD> | clear-main';
const [checkout, command, ...rest] = process.argv.slice(2);
if (!checkout || checkout.startsWith('--')) usage(USAGE);
const file = join(storeDir(checkout), 'hold');
const mainFile = join(storeDir(checkout), 'main-paused');
// today、isDate 與 issue-pool.mjs 的 localDate、isDate 同一個判斷（讀端 mainPause 在那裡）；pilot-hold 在 L3 不一定帶著 issue-pool，所以各寫一份，改時兩邊一起改。
const pad = n => String(n).padStart(2, '0');
const today = (at => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`)(new Date());
const isDate = text => /^\d{4}-\d\d-\d\d$/.test(text) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;

const sessionsFile = join(storeDir(checkout), 'sessions.md');
const isSource = text => /^[^\s-][^\s]*$/.test(text ?? '');
/** hold 檔的 JSON；空檔或讀不懂時 undefined（仍是 hold）。 */
const readHold = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const isPause = value => value?.kind === 'pause';
/** sessions.md 附加一行（append-only；上一行沒換行時先補）。 */
function appendSession(line) {
  const text = existsSync(sessionsFile) ? readFileSync(sessionsFile, 'utf8') : '';
  appendFileSync(sessionsFile, `${text && !text.endsWith('\n') ? '\n' : ''}${now()}   ${line}\n`);
}
const resumeLine = (value, by) => appendSession(`resume session ${typeof value?.session === 'string' && value.session ? value.session : '-'}   by ${by}`);

/** resume 白名單：主 checkout 工作樹的 adapter Pilot 段與它連到的檔裡第一個 `Resume by:`；沒有宣告（或讀不到 pilot-probe）時只有 owner。 */
async function resumeAllowed() {
  let section = () => '', files = () => [], adapter = 'docs/agents/issue-run.md';
  try { ({ pilotSection: section, pilotFiles: files, ADAPTER: adapter } = await import('./pilot-probe.mjs')); } catch { /* L3 之外沒有 pilot-probe：當成沒宣告 */ }
  const read = path => (existsSync(join(checkout, path)) ? readFileSync(join(checkout, path), 'utf8') : '');
  const text = [section(read(adapter)), ...files(read(adapter)).map(read)].join('\n');
  const declared = text.match(/Resume by:[ \t]*([^`\n]+)/)?.[1];
  const list = declared ? declared.split(/[,，\s]+/).filter(Boolean) : [];
  return list.length ? list : ['owner'];
}

/** 開著的 batch 與成員的停點摘要（pause 印給 decisions.md）。 */
function stopPoints() {
  const dir = storeDir(checkout);
  const out = [];
  for (const name of readdirSync(dir).filter(name => /^batch-.+\.md$/.test(name)).sort()) {
    const text = readFileSync(join(dir, name), 'utf8');
    const current = text.match(/^current:[ \t]*(.*?)[ \t]*$/m)?.[1] ?? '';
    if (/^closed\b/.test(current)) continue;
    const key = name.slice('batch-'.length, -'.md'.length);
    out.push(`PAUSE_BATCH ${key} ${current || '-'}`);
    for (const m of batchMembers(text, { requests: true })) out.push(`PAUSE_WORKER ${key} ${m.n} ${m.state || '-'} ${m.candidate || '-'} ${m.worktree || '-'}`);
  }
  return out;
}

if (command === 'show' && !rest.length) {
  if (!existsSync(file)) console.log('NO_HOLD');
  else {
    let value;
    try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 空檔或壞內容：仍是 hold */ }
    if (isPause(value) && typeof value.reason === 'string' && value.reason) console.log(`PAUSED ${typeof value.since === 'string' && value.since ? value.since : '(no since)'}   ${value.reason}   by ${value.by ?? '?'}`);
    else console.log(typeof value?.reason === 'string' && value.reason ? `HOLD ${typeof value.since === 'string' && value.since ? value.since : '(no since)'}   ${value.reason}` : 'HOLD (no reason)');
  }
} else if (command === 'set' && rest.length === 1 && isField(rest[0])) {
  mkdirSync(storeDir(checkout), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ since: now(), reason: rest[0], session: process.env.CLAUDE_CODE_SESSION_ID ?? '' })}\n`);
  console.log('HOLD_SET');
} else if (command === 'clear' && !rest.length) {
  const value = existsSync(file) ? readHold() : undefined;
  console.log(existsSync(file) ? 'HOLD_CLEARED' : 'NO_HOLD');
  rmSync(file, { force: true });
  if (isPause(value)) resumeLine(value, 'clear');
} else if (command === 'pause' && rest.length === 3 && rest[1] === '--by' && isField(rest[0]) && !rest[0].startsWith('--') && isSource(rest[2])) {
  mkdirSync(storeDir(checkout), { recursive: true });
  const session = process.env.CLAUDE_CODE_SESSION_ID ?? '';
  writeFileSync(file, `${JSON.stringify({ since: now(), reason: rest[0], session, kind: 'pause', by: rest[2] })}\n`);
  appendSession(`pause session ${session || '-'}   reason ${rest[0]}   by ${rest[2]}`);
  console.log(['PAUSE_SET', ...stopPoints()].join('\n'));
} else if (command === 'resume' && rest.length === 2 && rest[0] === '--by' && isSource(rest[1])) {
  const allowed = await resumeAllowed();
  const value = existsSync(file) ? readHold() : undefined;
  if (!allowed.includes(rest[1])) {
    console.log(`STOP resume-by ${rest[1]} allowed ${allowed.join(',')}`);
    process.exit(4);
  }
  if (!existsSync(file)) console.log('NO_HOLD');
  else if (!isPause(value)) console.log('NOT_PAUSED');
  else {
    rmSync(file, { force: true });
    resumeLine(value, rest[1]);
    console.log('RESUMED');
  }
} else if (command === 'set-main' && rest.length === 3 && rest[1] === '--until' && isField(rest[0]) && !rest[0].startsWith('--')
  && isDate(rest[2]) && rest[2] >= today) {
  mkdirSync(storeDir(checkout), { recursive: true });
  writeFileSync(mainFile, `${JSON.stringify({ since: now(), reason: rest[0], until: rest[2], session: process.env.CLAUDE_CODE_SESSION_ID ?? '' })}\n`);
  console.log('MAIN_PAUSE_SET');
} else if (command === 'clear-main' && !rest.length) {
  console.log(existsSync(mainFile) ? 'MAIN_PAUSE_CLEARED' : 'NO_MAIN_PAUSE');
  rmSync(mainFile, { force: true });
} else usage(USAGE);
