#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// setup-workflow 正本。coordinator 以 `pilot-batch close-nochange` 結案一個 `stop` 成員（不重派）時，對它最後的 worker session 補跑 `/retro <session id>`（#824）：
// worker 印 STOP 時不跑 retro（等人），之後直接結案的單就永遠沒有 retro（investing#420 的 STOP session 事後補跑才開出 #838）。
//
// 用法：node scripts/pilot-stop-retro.mjs <coordinator checkout> <成員 worktree> <n>
//       node scripts/pilot-stop-retro.mjs <coordinator checkout> --start <n> <session id>
//   偵測（pilot-batch close-nochange 對 stop 成員在結案前呼叫 detect()，同一行印在 CLOSED_NOCHANGE 之前）：
//     transcript 目錄是 `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<worktree 絕對路徑，英數以外換成 ->/`（同 lib/claude-projects.mjs）；
//     其中含 `DONE <n> …` 或 `STOP <n> …` 結果行（assistant 文字訊息裡獨立的一行）的 jsonl 取 mtime 最新的一個，就是該單最後的 worker session
//     （人或 retro 在同一 worktree 開、沒有結果行的 session 不遮住它），它最後一個結果行要是 STOP；
//     coordinator checkout 的 `.scratch/retro/stop-retro/<session id>`（--start 寫的）不在；
//     tracker（docs/agents/issue-tracker.md：glab 是 GitLab，gh 是 GitHub；其他不查；origin 是另一種 host 時以該文件裡的專案網址帶 --repo／-R）沒有任何開著或已關的 `retro-candidates` Issue 標題以 `retro <session 前 8 碼>` 開頭（retro 的標題規則）。
//   --start：在 coordinator checkout 開新分頁（orca-session-split.mjs 的 openCountedSession，標題 `處理中｜retro-<n>`，帳本 kind retro），第一個 prompt `/retro <session id>`，
//     `/retro` 送達後才寫 `.scratch/retro/stop-retro/<session id>`（`<ISO 時刻> <handle>`）；分頁開了才失敗（tui-timeout、send、orca）時不寫，
//     START_FAILED 行帶那個 handle（原因裡沒有時接在行尾）：先關掉那個分頁再重跑 --start，免得同一個 session 留兩個分頁。
// stdout（一律一行）：
//   STOP_RETRO <n> <session id> → node scripts/pilot-stop-retro.mjs <checkout> --start <n> <session id>
//   STOP_RETRO_SKIP <n> <原因>：no-transcript（沒有 transcript 目錄或 jsonl）、no-result（jsonl 都沒有這張單的結果行）、last-done <session id>、
//     started <session id>（已開過分頁）、retro-exists #<m> <session id>、tracker <錯誤>（查不到 tracker；要補跑就照 STOP_RETRO 的指令手動跑 --start）
//   --start（開分頁前再查一次 tracker，並以 `<標記>.starting` 原子預留）：STOP_RETRO_STARTED <n> <handle>；已有候選時 SKIP retro-exists，另一個 --start 正在開時 SKIP starting <session id>，
//     tracker 查不到時 STOP_RETRO_START_FAILED <n> tracker <錯誤>；STOP_RETRO_START_FAILED <n> <原因>（exit 4；no-orca 時請人在主 checkout 輸入 `/retro <session id>`）；已開過時同上 SKIP started。
// exit：0 印完；2 用法錯誤；4 STOP_RETRO_START_FAILED。
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDir } from './lib/claude-projects.mjs';
import { codeHost, projectInDoc, trackerKind } from './lib/hosts.mjs';
import { openCountedSession, recordFix } from './orca-session-split.mjs';

export const MARKER_DIR = '.scratch/retro/stop-retro';
const SESSION_ID = /^[0-9a-f]{8}[0-9a-f-]*$/i;
const USAGE = '用法：node scripts/pilot-stop-retro.mjs <coordinator checkout> <成員 worktree> <n>｜<coordinator checkout> --start <n> <session id>';

/** 成員 worktree 的 Claude Code transcript 目錄。 */
export const transcriptDir = (worktree, configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')) =>
  join(configDir, 'projects', projectDir(worktree));

/** 印在箭頭指令裡的路徑：含 shell 特殊字元（空白等）時加單引號。 */
const shellArg = value => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/** jsonl 內容裡 assistant 文字訊息的最後一個 `DONE|STOP <n>` 行：{ kind, line } 或 null。 */
export function lastResult(text, n) {
  const pattern = new RegExp(`^(DONE|STOP) ${n}(?:\\s|$)`);
  let last = null;
  for (const raw of text.split('\n')) {
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
    for (const part of entry.message.content) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue;
      for (const line of part.text.split('\n').map(item => item.trim())) {
        const match = pattern.exec(line);
        if (match) last = { kind: match[1], line };
      }
    }
  }
  return last;
}

/** 最後的 worker session：{ session, kind } 或 { skip }。 */
export function latestWorker(worktree, n, configDir) {
  const dir = transcriptDir(worktree, configDir);
  const files = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.jsonl')) : [];
  if (!files.length) return { skip: 'no-transcript' };
  const ordered = files.map(name => ({ name, mtime: statSync(join(dir, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  for (const { name } of ordered) {
    const result = lastResult(readFileSync(join(dir, name), 'utf8'), n);
    if (result) return { session: name.replace(/\.jsonl$/, ''), kind: result.kind };
  }
  return { skip: 'no-result' };
}

/** 標題以 `retro <id8>` 開頭的 retro-candidates Issue（開著或已關）的編號，沒有時 null；tracker 失敗時 throw。 */
export function retroIssue(checkout, session) {
  const prefix = `retro ${session.slice(0, 8)}`;
  const doc = existsSync(join(checkout, 'docs/agents/issue-tracker.md')) ? readFileSync(join(checkout, 'docs/agents/issue-tracker.md'), 'utf8') : null;
  const kind = trackerKind(doc);
  if (kind !== 'github' && kind !== 'gitlab') return null;
  // 程式碼與 tracker 不同種 host 時（同 issue-pool 的 trackerOf），tracker 專案取 issue-tracker.md 的網址；不帶 --repo 時 gh／glab 依 origin 會查錯專案或失敗。
  const origin = spawnSync('git', ['-C', checkout, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  const project = codeHost(origin.status === 0 ? origin.stdout : '').value !== kind ? projectInDoc(doc, kind) : null;
  // 自架 GitLab 要帶完整專案網址（協定與連接埠，HOSTS.md、issue-pool 的 gitlab()）；gh 接受 [HOST/]OWNER/REPO。
  const target = project ? (kind === 'gitlab' ? ['-R', `${project.origin}/${project.path}`] : ['--repo', project.host === 'github.com' ? project.path : `${project.host}/${project.path}`]) : [];
  const [bin, args] = kind === 'gitlab'
    ? ['glab', ['issue', 'list', ...target, '--all', '--label', 'retro-candidates', '--search', prefix, '--per-page', '100', '-O', 'json']]
    : ['gh', ['issue', 'list', ...target, '--state', 'all', '--label', 'retro-candidates', '--limit', '100', '--search', prefix, '--json', 'number,title']];
  const run = spawnSync(bin, args, { cwd: checkout, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`${bin} exit ${run.status ?? run.error?.code ?? run.signal}：${(run.stderr ?? '').trim().split('\n').at(-1) ?? ''}`);
  const hit = JSON.parse(run.stdout || '[]').find(issue => typeof issue.title === 'string' && issue.title.startsWith(prefix));
  return hit ? hit.number ?? hit.iid : null;
}

const marker = (checkout, session) => join(checkout, MARKER_DIR, session);

/** 偵測：一行 STOP_RETRO 或 STOP_RETRO_SKIP。`checkoutArg` 是印在箭頭指令裡的 checkout（預設同 checkout）。 */
export function detect({ checkout, worktree, n, configDir, checkoutArg = checkout }) {
  const worker = latestWorker(worktree, n, configDir);
  if (worker.skip) return `STOP_RETRO_SKIP ${n} ${worker.skip}`;
  if (worker.kind !== 'STOP') return `STOP_RETRO_SKIP ${n} last-done ${worker.session}`;
  if (existsSync(marker(checkout, worker.session))) return `STOP_RETRO_SKIP ${n} started ${worker.session}`;
  let issue;
  try {
    issue = retroIssue(checkout, worker.session);
  } catch (error) {
    return `STOP_RETRO_SKIP ${n} tracker ${error.message}`;
  }
  if (issue) return `STOP_RETRO_SKIP ${n} retro-exists #${issue} ${worker.session}`;
  // 查 tracker 要時間：期間該單若有較新的 worker session 寫了結果行（例如重派後的 DONE），以重讀的為準。
  const again = latestWorker(worktree, n, configDir);
  if (again.session !== worker.session || again.kind !== 'STOP') return detect({ checkout, worktree, n, configDir, checkoutArg });
  return `STOP_RETRO ${n} ${worker.session} → node scripts/pilot-stop-retro.mjs ${shellArg(checkoutArg)} --start ${n} ${worker.session}`;
}

/** 偵測行根據的最後 worker session：{ session, kind }；no-transcript／no-result 是 {}；tracker、error 等不依 session 的行是 null。 */
function basis(line) {
  const go = /^STOP_RETRO \S+ (\S+) /.exec(line);
  if (go) return { session: go[1], kind: 'STOP' };
  const skip = /^STOP_RETRO_SKIP \S+ (no-transcript|no-result|last-done|started|retro-exists #\S+) ?(\S*)$/.exec(line);
  if (!skip) return null;
  if (skip[1].startsWith('no-')) return {};
  return { session: skip[2], kind: skip[1] === 'last-done' ? 'DONE' : 'STOP' };
}

/** close-nochange 拿鎖、結案之後（#824）：偵測行根據的 session 已不是最後的 worker session（等鎖時有較新的結果行）時重新偵測，否則原行照回。
 *  SKIP 行也重查：舊 STOP 已有候選（retro-exists）時，等鎖期間出現的新 STOP 不能沿用舊的 SKIP。 */
export function recheck({ line, checkout, worktree, n, configDir, checkoutArg = checkout }) {
  const before = basis(line ?? '');
  if (!before) return line;
  const worker = latestWorker(worktree, n, configDir);
  return worker.session === before.session && worker.kind === before.kind ? line : detect({ checkout, worktree, n, configDir, checkoutArg });
}

export const STARTING_STALE_MS = 15 * 60_000;

const stale = (path, now) => now.getTime() - statSync(path).mtimeMs > STARTING_STALE_MS;

/**
 * 以 `<標記>.starting` 原子預留（wx）：兩個並行的 --start 只有一個開分頁；中斷留下、超過 STARTING_STALE_MS 的預留作廢。
 * 回收過期預留要先以 wx 拿 `<預留>.reclaim` 鎖（拿不到表示別人正在回收，回 null），鎖內再判一次過期才刪：
 * 預留在、又有鎖時沒有別人能寫入或回收，刪掉的一定是過期的那份，也沒有「暫時移走別人的預留」的空檔（review 第 1 輪）。
 * 回 { release }（在同一把鎖內、內容仍是自己 token 時才刪）或 null（別人正在開或正在回收）。`beforeReclaim` 只給測試在鎖內模擬競爭。
 */
export function reserve(starting, now, { beforeReclaim } = {}) {
  if (existsSync(starting) && stale(starting, now)) {
    const done = withReclaimLock(starting, () => {
      beforeReclaim?.();
      if (existsSync(starting) && stale(starting, now)) rmSync(starting, { force: true });
    });
    if (!done) return null;
  }
  const token = `${now.toISOString()} ${process.pid} ${randomUUID()}\n`;
  try {
    writeFileSync(starting, token, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
  return {
    release() {
      // 拿不到鎖（別人正在回收）時留著：它過期後由下一個 --start 回收。
      withReclaimLock(starting, () => {
        if (existsSync(starting) && readFileSync(starting, 'utf8') === token) rmSync(starting, { force: true });
      });
    },
  };
}

/** 拿 `<預留>.reclaim` 鎖（wx）跑 fn，跑完放鎖；鎖被別人拿著時不跑、回 false。 */
function withReclaimLock(starting, fn) {
  const lock = `${starting}.reclaim`;
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    fn();
    return true;
  } finally {
    rmSync(lock, { force: true });
  }
}

/** --start：開分頁送 `/retro <session id>`；{ line, code }。 */
export async function start({ checkout, n, session, cli, now = new Date() }) {
  if (existsSync(marker(checkout, session))) return { line: `STOP_RETRO_SKIP ${n} started ${session}`, code: 0 };
  if (!cli) return { line: `STOP_RETRO_START_FAILED ${n} no-orca（沒有 ORCA_CLI_COMMAND；請人在主 checkout 輸入 /retro ${session}）`, code: 4 };
  mkdirSync(join(checkout, MARKER_DIR), { recursive: true });
  const reserved = reserve(`${marker(checkout, session)}.starting`, now);
  if (!reserved) return { line: `STOP_RETRO_SKIP ${n} starting ${session}`, code: 0 };
  try {
    return await startReserved({ checkout, n, session, cli, now });
  } finally {
    reserved.release();
  }
}

async function startReserved({ checkout, n, session, cli, now }) {
  if (existsSync(marker(checkout, session))) return { line: `STOP_RETRO_SKIP ${n} started ${session}`, code: 0 };
  // 偵測之後、重跑之前可能已有 retro 開出候選：開分頁前再查一次 tracker。
  let issue;
  try {
    issue = retroIssue(checkout, session);
  } catch (error) {
    return { line: `STOP_RETRO_START_FAILED ${n} tracker ${error.message}`, code: 4 };
  }
  if (issue) return { line: `STOP_RETRO_SKIP ${n} retro-exists #${issue} ${session}`, code: 0 };
  const capacity = { repo: basename(checkout), kind: 'retro' };
  const opened = await openCountedSession({ cli }, { title: `retro-${n}`, prompt: `/retro ${session}`, main: checkout, newTab: true }, capacity);
  if (opened.recordError) console.error(`WARN capacity-record ${opened.recordError} → ${recordFix({ ...capacity, ...opened })}`);
  // 標記只在 /retro 送達後寫：分頁開了卻沒送出（tui-timeout）時寫標記，重跑會被當成已啟動而永遠不補。
  // 分頁開了才失敗時行裡一定要有 handle（orca 例外的 stop 文字不帶），人才關得掉它再重跑。
  if (opened.stop) return { line: `STOP_RETRO_START_FAILED ${n} ${opened.stop}${opened.handle && !opened.stop.includes(opened.handle) ? ` ${opened.handle}` : ''}`, code: 4 };
  mkdirSync(join(checkout, MARKER_DIR), { recursive: true });
  writeFileSync(marker(checkout, session), `${now.toISOString()} ${opened.handle}\n`);
  return { line: `STOP_RETRO_STARTED ${n} ${opened.handle}`, code: 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [checkoutArg, second, third, fourth, ...more] = process.argv.slice(2);
  const fail = () => {
    console.error(USAGE);
    process.exit(2);
  };
  if (!checkoutArg || checkoutArg.startsWith('--') || more.length) fail();
  const checkout = resolve(checkoutArg);
  if (second === '--start') {
    if (!/^\d+$/.test(third ?? '') || !SESSION_ID.test(fourth ?? '')) fail();
    const { line, code } = await start({ checkout, n: third, session: fourth, cli: process.env.ORCA_CLI_COMMAND });
    console.log(line);
    process.exit(code);
  }
  if (!second || second.startsWith('--') || !/^\d+$/.test(third ?? '') || fourth !== undefined) fail();
  console.log(detect({ checkout, worktree: second, n: third, checkoutArg }));
}
