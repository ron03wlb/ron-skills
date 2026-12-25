// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// pilot 存檔（issue-pilot 的 PILOT-STORE.md）正本 script 共用的小工具：存檔目錄、時間格式、用法錯誤，requests.md、gates.md 的解析（probe 與 pilot-request、pilot-gate 共用），以及 checkpoint 讀改寫的加鎖與原子寫入（withCheckpointLock、updateCheckpoint，#345）與 land 存活標記（regressingMark、landAlive，#361），以及 pilot-land 的執行鎖 landing.pid（landingHolder、acquireLanding，#693）、脫離的工作行程是否還在（workerStart、workerAlive，#965、#1008）。
// 存檔一律在 coordinator checkout 的 `.scratch/pilot/`；checkout 由呼叫者傳入，不寫死任何專案路徑。
import { spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Push gate 的入口轉交：從主 checkout 的 `scripts/<x>.mjs` 跑時，改跑 stage worktree（分支是整合分支或 pilot/stage-*）的同名腳本，以它的 exit code 結束。
 * stage worktree 停在整合分支，就是要推的內容，推的 batch 改了這支腳本時 main 上的舊版會誤判（#239）；coordinator 不必自己從 porcelain 算路徑（#275：每任都手算，
 * awk 只比 pilot/integration 時，停在 pilot/stage-* 會撈空）。不是主 checkout 的副本（已在 stage worktree、正本、測試）、沒有 stage worktree、或那邊沒有這支腳本時直接返回，照常跑本檔。
 * @param {string} scriptUrl 呼叫端的 import.meta.url
 * @param {string[]} args 原樣轉交的參數
 * @param {{integration?: string, env?: NodeJS.ProcessEnv}} [options] 整合分支名稱；env 是轉交行程的環境（省略時繼承本行程）
 */
export function runInStageWorktree(scriptUrl, args, { integration = 'pilot/integration', env } = {}) {
  const list = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (list.status !== 0) return;
  const trees = list.stdout.split(/\n\n+/).map(block => ({ path: block.match(/^worktree (.*)$/m)?.[1], branch: block.match(/^branch refs\/heads\/(.*)$/m)?.[1] })).filter(({ path }) => path);
  const self = realpathSync(fileURLToPath(scriptUrl));
  const main = trees[0]?.path;
  if (!main || !existsSync(main) || self !== join(realpathSync(main), 'scripts', basename(self))) return;
  const stage = trees.slice(1).find(({ path, branch }) => existsSync(path) && (branch === integration || branch?.startsWith('pilot/stage-')));
  const target = stage && join(stage.path, 'scripts', basename(self));
  if (!target || !existsSync(target)) return;
  process.exit(spawnSync(process.execPath, [target, ...args], { stdio: 'inherit', env }).status ?? 1);
}

export const storeDir = checkout => join(resolve(checkout), '.scratch/pilot');

/** checkpoint 鎖的預設逾時（毫秒）；`PILOT_STORE_LOCK_TIMEOUT_MS` 可改。 */
export const CHECKPOINT_LOCK_TIMEOUT_MS = 10000;
/** 鎖檔讀不出 pid（剛建還沒寫入、或損壞）時，超過這麼久才當成殘留鎖。 */
const EMPTY_LOCK_MS = 2000;
const heldLocks = new Set();
let exitHook = false;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** pid 還在：kill 0 成功，或 EPERM（別的使用者的行程）。 */
export const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/** 等到逾時還拿不到鎖：`message` 是 `CHECKPOINT_LOCKED <lock> <持鎖內容>`。 */
export class CheckpointLocked extends Error {}

function lockHolder(lock) {
  try {
    const raw = readFileSync(lock, 'utf8');
    return { raw, mtime: statSync(lock).mtimeMs, pid: Number(/^pid=(\d+)/.exec(raw)?.[1]) || null };
  } catch { return null; } // 剛被釋放
}

/** 殘留鎖先改名搬開再刪：兩個等待者同時判定殘留時只有一個搬得到；搬到的已是別人剛建的新鎖（內容不同）就放回去。 */
function breakLock(lock, holder) {
  const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
  try { renameSync(lock, aside); } catch { return; }
  let raw = null;
  try { raw = readFileSync(aside, 'utf8'); } catch { /* 讀不到就當不同 */ }
  if (raw !== holder.raw) { try { linkSync(aside, lock); } catch { /* 原位已有新鎖 */ } }
  rmSync(aside, { force: true });
}

/**
 * 持有 `files` 每個檔的 `<file>.lock` 執行 action（#345，PILOT-STORE.md 的 Checkpoint lock）：依路徑排序逐一以 O_EXCL 建立，內容 `pid=<pid> at=<ISO> <script>`。
 * 占用中每 20–50 ms 重試；持鎖 pid 已不存在、或讀不出 pid 且超過 2 秒時搬開重搶，pid 還活著就不論鎖齡一直等，到逾時 throw CheckpointLocked。
 * 同一程序重入已持有的鎖直接執行；action 中 process.exit 時由 exit hook 放鎖。
 */
export function withCheckpointLock(files, action, { timeout = Number(process.env.PILOT_STORE_LOCK_TIMEOUT_MS) || CHECKPOINT_LOCK_TIMEOUT_MS } = {}) {
  const locks = [...new Set((Array.isArray(files) ? files : [files]).map(file => `${resolve(file)}.lock`))].sort().filter(lock => !heldLocks.has(lock));
  const taken = [];
  try {
    for (const lock of locks) {
      for (const deadline = Date.now() + timeout; ;) {
        try {
          const fd = openSync(lock, 'wx');
          try { writeSync(fd, `pid=${process.pid} at=${new Date().toISOString()} ${basename(process.argv[1] ?? 'node')}\n`); } finally { closeSync(fd); }
          break;
        } catch (error) {
          // 存檔目錄還沒建（第一次寫 coordinator、或 batch 檔不存在而要印 STOP missing）：建了再搶。
          if (error.code === 'ENOENT') { mkdirSync(dirname(lock), { recursive: true }); continue; }
          if (error.code !== 'EEXIST') throw error;
        }
        const holder = lockHolder(lock);
        if (!holder) continue;
        if (holder.pid ? !pidAlive(holder.pid) : Date.now() - holder.mtime > EMPTY_LOCK_MS) { breakLock(lock, holder); continue; }
        if (Date.now() > deadline) throw new CheckpointLocked(`CHECKPOINT_LOCKED ${lock} ${holder.raw.trim()}`);
        pause(20 + Math.floor(Math.random() * 30));
      }
      taken.push(lock);
      heldLocks.add(lock);
    }
    if (taken.length && !exitHook) {
      exitHook = true;
      process.on('exit', () => { for (const held of heldLocks) rmSync(held, { force: true }); });
    }
    return action();
  } finally {
    for (const lock of taken) { heldLocks.delete(lock); rmSync(lock, { force: true }); }
  }
}

/**
 * 寫 `<file>.tmp-<pid>` 再改名：不加鎖的讀者（probe 不帶 --apply、status）不會讀到半份檔。
 * 原檔不可寫時照直接寫入一樣丟 EACCES（改名會繞過唯讀，pilot-land 的 sync-main 靠這個錯誤印 STOP checkpoint）。
 */
export function writeCheckpoint(file, text) {
  if (existsSync(file)) accessSync(file, constants.W_OK);
  const temp = `${resolve(file)}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, text);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 帶鎖的讀改寫：鎖內重讀 file，edit(目前內容) 傳回新內容（不是字串或內容相同時不寫）；傳回寫後（或沒改）的內容。 */
export function updateCheckpoint(file, edit, options) {
  return withCheckpointLock(file, () => {
    const before = readFileSync(file, 'utf8');
    const after = edit(before);
    if (typeof after !== 'string') return before;
    if (after !== before) writeCheckpoint(file, after);
    return after;
  }, options);
}

/**
 * batch checkpoint 的 land 存活標記（#361）：pilot-land 寫 `current: staged` 時同一次寫入留 `regressing: <staged sha> pid <pid>`，
 * 追加 regression 行時同一次寫入拿掉。傳回最後一個標記 `{ sha, pid }`，沒有時 undefined。
 */
export function regressingMark(text) {
  const match = [...text.matchAll(/^regressing:[ \t]*([0-9a-f]{7,40}) pid (\d+)\b/gm)].at(-1);
  return match && { sha: match[1], pid: Number(match[2]) };
}

/** 拿掉 regressing 標記行（追加 regression 行、重新 stage 時用）。 */
export const dropRegressing = text => text.replace(/^regressing:.*\n?/gm, '');

/**
 * 標記的 pid 還是一支 pilot-land：行程在（kill 0 成功或 EPERM），而且 `ps` 印的命令列含 `pilot-land`
 * （land 被 kill -9、重開機之後 pid 可能被別的行程重用，只看 pid 會一直印 REGRESSING）。ps 跑不起來時只看 kill 0。
 * `-ww` 讓命令列不依 COLUMNS 或終端寬度截短：截短時 node 的長路徑就把 `pilot-land` 擠掉，活著的 land 被當成已死（#844）。
 */
export function landAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  const ps = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (ps.error) return true;
  return ps.status === 0 && ps.stdout.includes('pilot-land');
}

/**
 * `/proc/<pid>/stat` 的狀態與開始時間（開機後的 clock ticks，不隨牆鐘調整而變）。
 * 有 /proc 而 pid 不在時 'gone'；沒有 /proc（macOS）或讀不了時 undefined，改用 ps。
 */
function procStat(pid) {
  let text;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8'); // portability-ok: 沒有 /proc（macOS）時 procStat 回 undefined，改用 ps
  } catch (error) {
    return error.code === 'ENOENT' && existsSync('/proc/self/stat') ? 'gone' : undefined; // portability-ok: 只在有 /proc 時把 ENOENT 當成行程不在
  }
  // 命令名（第 2 欄）在括號裡、可能含空白與括號：從最後一個 ')' 之後數，第 3 欄是狀態、第 22 欄是 starttime。
  const fields = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
  return /^\d+$/.test(fields[19] ?? '') ? { state: fields[0], start: fields[19] } : undefined;
}

/**
 * pilot-land、pilot-land-main 的前景那支判斷自己起的工作行程還在不在，共用這一份（#1008）。行程的身分：有 /proc 時 `proc <starttime ticks>`，否則 `ps <lstart>`；讀不到時 undefined。
 * 只在沒有 /proc 時比 lstart：它是 btime + starttime 算出來的，WSL 牆鐘被調整時 btime 跟著變，同一個行程的 lstart 就變了（#965）。
 */
export function workerStart(pid) {
  const proc = procStat(pid);
  if (proc && proc !== 'gone') return `proc ${proc.start}`;
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const start = ps.status === 0 ? ps.stdout.trim() : '';
  return start ? `ps ${start}` : undefined;
}

/**
 * 自己起的工作行程還在：true；確定不在了（kill 0 失敗、殭屍、或身分不是起它時讀到的，pid 被重用）：false；
 * 查不出來（沒有 /proc 而 ps 非 0 結束或沒輸出，kill 0 仍成功）：undefined，呼叫端當成還在、下一輪再查。
 * 不看命令列：`--title` 或 ps 的輸出寬度都會讓命令列裡沒有腳本名，活著的工作行程被當成已死（#844 review）。ps 跑不起來時只看 kill 0。
 * @param {number} pid
 * @param {string | undefined} since workerStart 在起它時讀到的身分
 */
export function workerAlive(pid, since) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  const proc = procStat(pid);
  if (proc === 'gone') return false;
  // /proc 讀得到時只信它：起它時只拿到 ps 身分（那次 /proc 讀不了）也不改比 lstart，寧可少認一次 pid 重用，也不讓牆鐘調整判它已死（#965 review）。
  if (proc) return proc.state !== 'Z' && (!since?.startsWith('proc ') || since === `proc ${proc.start}`);
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (ps.error) return true;
  const [, stat, start] = ps.stdout.trim().match(/^(\S+)\s+(.*)$/) ?? [];
  if (ps.status !== 0 || !stat) return undefined;
  if (stat.startsWith('Z')) return false;
  return !since?.startsWith('ps ') || `ps ${start}` === since;
}

/** pilot-land 執行鎖的檔名（#693），在 coordinator checkout 的存檔目錄下。 */
export const LANDING_LOCK = 'landing.pid';
const LANDING_LINE = /^pid=(\d+) command=(\S+) key=(\S+) out=(.+)$/;

/**
 * 讀 pilot-land 執行鎖 `<checkout>/.scratch/pilot/landing.pid`（一行 `pid=<pid> command=<push|sync-main|stage> key=<key> out=<輸出檔>`）：
 * 傳回 `{ raw, mtime, pid, command, key, out }`（讀不懂時只有 raw、mtime，pid 是 null），沒有鎖時 undefined。不判斷存活，存活用 landAlive(pid)。
 * `name` 是鎖的檔名：pilot-land-main.mjs 的整條落地鏈用同一種格式、另一個檔 `land-main.pid`（#891），省略時是 landing.pid。
 */
export function landingHolder(checkout, name = LANDING_LOCK) {
  const lock = join(storeDir(checkout), name);
  let raw;
  let mtime;
  try {
    raw = readFileSync(lock, 'utf8');
    mtime = statSync(lock).mtimeMs;
  } catch { return undefined; }
  const match = LANDING_LINE.exec(raw.trim());
  return match ? { raw, mtime, pid: Number(match[1]), command: match[2], key: match[3], out: match[4] } : { raw, mtime, pid: null };
}

/**
 * 取得 pilot-land 執行鎖（#693：push、sync-main、Stage 互斥，Probe 據此印 PUSHING）：以 O_EXCL 建立，內容是本行程的 pid、command、key 與 out。
 * 鎖已在而持有者還是活著的 pilot-land（landAlive）時不動任何東西，傳回那份鎖（`{ pid, command, key, out }`）；pid 已死、或讀不懂且超過 2 秒時搬開重搶。
 * 拿到時傳回 undefined，行程結束（含 process.exit、未捕捉的例外）時由 exit hook 移除；只移除內容仍是自己寫的那份。
 * `name` 同 landingHolder（省略時是 landing.pid）。
 */
export function acquireLanding(checkout, { command, key, out }, name = LANDING_LOCK) {
  const lock = join(storeDir(checkout), name);
  const line = `pid=${process.pid} command=${command} key=${key} out=${out}\n`;
  mkdirSync(dirname(lock), { recursive: true });
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      try { writeSync(fd, line); } finally { closeSync(fd); }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const holder = landingHolder(checkout, name);
    if (!holder) continue;
    if (holder.pid ? landAlive(holder.pid) : Date.now() - holder.mtime <= EMPTY_LOCK_MS) {
      if (holder.pid) return holder;
      pause(50);
      continue;
    }
    breakLock(lock, holder);
  }
  process.on('exit', () => {
    try { if (readFileSync(lock, 'utf8') === line) rmSync(lock, { force: true }); } catch { /* 已不在 */ }
  });
  return undefined;
}

/** CLI 的頂層 catch：CheckpointLocked 印它的訊息並 exit 3（可動手：等持鎖者結束後重跑同一條指令，鎖住的那個檔沒寫）；其他錯誤直接返回，由呼叫端照原本的方式處理。 */
export function exitIfLocked(error) {
  if (!(error instanceof CheckpointLocked)) return;
  console.log(error.message);
  process.exit(3);
}

/** 帶本地時差的 ISO 8601，與 `date -Iseconds` 同形（2026-10-30T21:12:24+08:00）。 */
export function now(date = new Date()) {
  const pad = n => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const zone = `${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${zone}`;
}

export function usage(text, message) {
  console.error(message ? `${message}\n${text}` : text);
  process.exit(2);
}

/** batch checkpoint 表格下方的 `postland: #<n> <command>` 行（#502，pilot-watch 從 worker 的 `POSTLAND <n> <command>` 記下），依檔案順序。 */
export const postlandEntries = text => [...text.matchAll(/^postland: #(\d+) (.*\S)[ \t]*$/gm)].map(([, n, command]) => ({ n, command }));

/** 在 checkpoint 尾端補上成員 #n 還沒記過的 postland 行；都記過時原樣傳回（同一個 <n> 重跑 watch 不重複記）。 */
export function addPostland(text, n, commands) {
  const have = new Set(postlandEntries(text).filter(entry => entry.n === String(n)).map(entry => entry.command));
  const add = [...new Set(commands)].filter(command => !have.has(command));
  return add.length ? `${text.replace(/\n*$/, '\n')}${add.map(command => `postland: #${n} ${command}\n`).join('')}` : text;
}

/** 成員 #n 的 `held: #<n> <time> <原因>` 行（#765，pilot-batch hold 寫在表格下方：stop 成員停住的原因，Probe 有它就不印 UNBLOCKED）。 */
export const heldLine = n => new RegExp(`^held: #${n} `, 'm');

/** 成員 #n 停住的原因（held 行時間之後的文字）；沒有時 undefined。done 成員有它就不能 Stage（#1059：pilot-probe 印 HELD、pilot-land 印 STOP held）。 */
export const heldReason = (text, n) => text.match(new RegExp(`^held: #${n} \\S+ (.*)$`, 'm'))?.[1];

/** 成員 #n 的 `keep-open: #<n> <time> <原因>` 行（#1053，pilot-batch keep-open 寫）：合入後 Issue 先不關，pilot-pr-body 寫 `Refs`、pilot-close 不關單。 */
export const keepOpenLine = n => new RegExp(`^keep-open: #${n} `, 'm');
export const dropKeepOpen = (text, n) => text.replace(new RegExp(`^keep-open: #${n} .*\\n?`, 'gm'), '');
/** pilot-close 除了關單都做完時寫的 `kept-open: <time>` 行：Probe 改印 IN_MAIN_OPEN；allow-close 刪掉它，Probe 就再印 IN_MAIN。 */
export const KEPT_OPEN = /^kept-open: .*\n?/m;

/** 拿掉成員 #n 的 held 行（unhold；成員離開 stop、搬走或重派時）；沒有時原樣傳回。 */
export const dropHeld = (text, n) => text.replace(new RegExp(`^held: #${n} .*\\n?`, 'gm'), '');

/** 欄位值不能含三個連續空白或換行（行格式以三個空白分欄）。 */
export const isField = value => typeof value === 'string' && value.trim() !== '' && !/ {3}|\n/.test(value);

/**
 * requests.md 的一行是不是還開著的 request：不是空行或 `#` 標題，而且最後一個 ` source ` 之後沒有 ` applied <字>`／` declined <字>`
 * （request 內文提到這兩個字或 source 都不算）。新格式以三個空白分欄，舊格式兩個空白，都接受。
 */
export const isOpenRequest = line => Boolean(line.trim()) && !line.startsWith('#')
  && !/\s(?:applied|declined)\s+\S/.test(line.split(/\ssource\s/).slice(1).at(-1) ?? '');

/** Markdown 表格一列的各欄（去掉首尾的 `|` 與空白）；不是表格列時回空陣列。 */
export const tableCells = line => line.split('|').slice(1, -1).map(cell => cell.trim());

/** worker checkpoint 的預設路徑（issue-run ADAPTER.md 的預設 checkpoint）；`--worker-state` 可換，`<worktree>`、`<n>` 是成員列的 worktree 與號碼。 */
export const WORKER_STATE = '<worktree>/.scratch/issue-run-<n>/state.md';

/** 成員的 worker checkpoint 路徑：pattern 的 `<worktree>`、`<n>` 換成成員列的 worktree 與號碼；成員沒有 worktree 時 undefined。 */
export const workerCheckpointPath = (member, pattern = WORKER_STATE) =>
  (member.worktree ? pattern.replaceAll('<worktree>', member.worktree).replaceAll('<n>', member.n) : undefined);

/** 成員的 worker checkpoint 內容（pilot-probe 的 stateResult 與下面的 unaskedConfirms 共用，#743）；成員沒有 worktree 或檔案讀不到時 undefined。 */
export function readWorkerCheckpoint(member, pattern = WORKER_STATE) {
  const path = workerCheckpointPath(member, pattern);
  if (!path) return undefined;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** issue-run checkpoint 裡 `[confirm]` ruling 的行數（行首，前面可有 `- `／`* `）。 */
export const confirmRulings = text => (text.match(/^[ \t]*(?:[-*][ \t]+)?\[confirm\]/gm) ?? []).length;

/**
 * checkpoint 有 `[confirm]` ruling、gates.md 卻沒有 gate 指向它的成員 `[{ n, count }]`，依 `members` 的順序。pilot-land 的 operator-questions 關卡（#406，
 * 取第一個）與 pilot-probe 的 CONFIRM_OPEN（#881）共用這一份，兩邊的筆數才會相同。`gated` 是 gateIssues 的結果（開著或已 resolved 都算）；
 * 請求分支（n 不是號碼）沒有 issue-run checkpoint，不檢查；成員沒有 worktree 或 checkpoint（`pattern`，同 readWorkerCheckpoint）讀不到時算 0 筆。
 */
export function unaskedConfirms(members, gated, pattern = WORKER_STATE) {
  const found = [];
  for (const m of members) {
    if (!/^\d+$/.test(String(m.n)) || gated.has(String(m.n)) || !m.worktree) continue;
    const text = readWorkerCheckpoint(m, pattern);
    const count = text === undefined ? 0 : confirmRulings(text);
    if (count) found.push({ n: m.n, count });
  }
  return found;
}

/**
 * worker checkpoint 記的 candidate SHA（7–40 碼十六進位），沒有時 undefined。兩種寫法，以檔案裡最後出現的為準：
 * `State:` 行（行首可有 `- `／`* `）是 `done, candidate <sha>` 時取 sha，其他 State 行表示沒有結果（#466）；
 * issue-run 的表格列（第一格是成員號碼 `n`）有一格恰為 `candidate` 或 `done`、下一格是 SHA（可包在反引號裡）時取那一格，號碼相符卻沒有這兩格的列表示沒有結果（#743：consumer 的 checkpoint 沒有 State 行）。
 */
export function checkpointCandidate(text, n) {
  let found;
  for (const line of String(text).split(/\r?\n/)) {
    const state = line.match(/^[ \t]*(?:[-*][ \t]+)?State:[ \t]*(.*)$/)?.[1];
    if (state !== undefined) {
      found = state.match(/^done,\s*candidate\s+([0-9a-f]{7,40})\b/)?.[1];
      continue;
    }
    if (!line.trimStart().startsWith('|')) continue;
    const cells = tableCells(line.trim());
    if (cells[0] !== String(n)) continue;
    const at = cells.findIndex((cell, i) => i > 0 && (cell === 'candidate' || cell === 'done') && /^`?[0-9a-f]{7,40}`?$/.test(cells[i + 1] ?? ''));
    found = at > 0 ? cells[at + 1].replaceAll('`', '') : undefined;
  }
  return found;
}

const isMemberRow = line => tableCells(line).length >= 8 && /^\d+$/.test(tableCells(line)[0]);

/**
 * batch checkpoint 的成員列（欄位見 PILOT-STORE.md），依表格順序：每列 `{ n, branch, worktree, handle, started, stuckAfter, state, candidate }`，n 一律是字串。
 * pilot-land 的 readCheckpoint 與 pilot-probe 的 parseBatch 共用（#453 第 1 項：一邊轉 Number、一邊留字串，照 probe 寫的 `held.has(m.n)` 在 pilot-land 不中）。
 * 預設只收 Issue 欄是號碼的列；`requests` 時也收 Issue 欄是 `-` 的請求分支列，n 是分支名稱；
 * `requestKey`（請求 batch 的 key `req-<n>`，見 requestBatchKey）時也收 `-` 列，n 是這個 key（#590：worker 回報 `DONE req-<n> <sha>`，Probe 與 pilot-watch 以它比對結果行）。
 */
export function batchMembers(text, { requests = false, requestKey } = {}) {
  return text.split('\n').map(tableCells)
    .filter(cells => cells.length >= 8 && (/^\d+$/.test(cells[0]) || ((requests || requestKey) && cells[0] === '-')))
    .map(([n, branch, worktree, handle, started, stuckAfter, state, candidate]) => ({ n: n === '-' ? requestKey ?? branch : n, branch, worktree, handle, started, stuckAfter, state, candidate }));
}

/** 請求 batch（pilot-dispatch --unit、pilot-land `req-<n> --branch` 開的 batch-req-<n>.md）的 key：標題行 `# batch req-<n>` 的 `req-<n>`，其他 batch 是 undefined（#590）。 */
export const requestBatchKey = text => String(text).match(/^# batch (req-\d+)[ \t]*$/m)?.[1];

/**
 * batch checkpoint 的行陣列裡成員全是 `moved …` 時，把 `current:` 就地寫成 `closed moved`；傳回這次是否改了。
 * pilot-batch 的 move／park 與 pilot-dispatch 的 --fresh 共用（#205：--fresh 搬走全部成員的舊 batch 留在 dispatched，status.md 一直列成開著）。
 */
export function closeIfAllMoved(lines) {
  const members = lines.filter(isMemberRow);
  if (!members.length || !members.every(line => /^moved\b/.test(tableCells(line)[6]))) return false;
  const i = lines.findIndex(line => /^current:/.test(line));
  if (i < 0 || /^current:\s*closed moved$/.test(lines[i])) return false;
  lines[i] = 'current: closed moved';
  return true;
}
/** gates.md 的每個 `## G<n>` 段落：id、標題行（不含 `## `）、內文、段落在檔案中的起訖位置（訖點是下一個 `## ` 或檔尾）。 */
export const gateSections = text => [...text.matchAll(/^## (G\d+\b.*)\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)]
  .map(match => ({ id: match[1].match(/^G\d+/)[0], title: match[1].trim(), body: match[2], start: match.index, end: match.index + match[0].length }));
/** 表格形式的 gate 列（第一欄是 `G<n>`）的各欄；不是時回 undefined。 */
export const gateRow = line => (/^G\d+$/.test(tableCells(line)[0] ?? '') ? tableCells(line) : undefined);
/** 表格 gate 列的 status 欄（最後一欄）以 `resolved` 開頭。 */
export const isResolvedRow = cells => /^resolved\b/.test(cells.at(-1));
/** `## G<n>` 段落內文有 `- resolved …` 那一行（寫進別的欄位的 resolved 不算）。 */
export const isResolvedSection = body => /^- (?:G\d+ )?resolved\b/m.test(body);

/**
 * gates.md 還開著的 gate：表格 status 欄不以 `resolved` 開頭的列，或 `## G<n>` 段落裡沒有 `resolved` 那一行的 gate。
 * 每個 `{ line, id, issue, title, parked, opened, hold, malformed }`：`line` 是 GATE 行去掉前綴的內容；表格列的 title 是 question 欄，段落的是標題去掉 id；
 * `parked` 是表格的 parks 欄或段落的 `- parked：` 那一行；`hold` 是段落 `- hold：#<n>` 的號碼（pilot-gate open --hold，#367），沒有時空字串（表格列沒有這欄）；
 * `malformed` 是段落裡寫壞的行（GATE_MALFORMED 指出的那一行），依出現順序：resolved 寫進別的欄位（retro a6），以及 hold 欄不是單獨一個 `#<n>`
 * （#453 第 2 項：`- hold：320`、`- hold：#320（等 G28）` 舊版靜默忽略，Probe 又印回 STAGEABLE）；表格列是空陣列。
 */
export function openGates(text) {
  const gates = [];
  for (const cells of text.split('\n').map(gateRow)) {
    if (cells && !isResolvedRow(cells)) {
      gates.push({ line: `${cells[0]} ${cells[1]} ${cells[2]}`, id: cells[0], issue: cells[1], title: cells[2], parked: cells[5] ?? '', opened: cells[6] ?? '', hold: '', malformed: [] });
    }
  }
  for (const { id, title, body } of gateSections(text)) {
    if (isResolvedSection(body)) continue;
    // resolved 寫進別的欄位（`- status：resolved …`）不算解除；指出那一行（retro a6）。hold 欄解析不出號碼也指出（#453 第 2 項）。
    const hold = /^- hold[：:]\s*(.*)$/m;
    const malformed = body.split('\n').filter(line => /^- [^：:\n]+[：:]\s*resolved\s+\d{4}-\d\d-\d\dT/.test(line) || (hold.test(line) && !/^#\d+$/.test(line.match(hold)[1].trim())))
      .map(line => line.trim());
    const field = name => body.match(new RegExp(`^- ${name}[：:]\\s*(.*)$`, 'm'))?.[1].trim() ?? '';
    gates.push({ line: title, id, issue: field('Issue').match(/#\d+/)?.[0] ?? '', title: title.slice(id.length).trim(), parked: field('parked'), opened: field('opened'), hold: field('hold').match(/^#(\d+)$/)?.[1] ?? '', malformed });
  }
  return gates;
}

/**
 * 開著的 gate hold 住的 Issue（#367）：號碼字串 → 第一個 hold 它的 gate id（照 openGates 的順序）。
 * pilot-probe 對其中 done 的 batch 成員印 `HELD <n> G<k>`、不印 STAGEABLE；pilot-land 對其中的 done 成員 `STOP held <n> G<k>`。
 */
export function heldIssues(gates) {
  const held = new Map();
  for (const gate of gates) if (gate.hold && !held.has(gate.hold)) held.set(gate.hold, gate.id);
  return held;
}

/** gate 的 parked 以固定寫法 `all-push` 開頭：擋住所有 push（例如 GitHub Actions 帳務），probe 把沒進主分支的 batch 合成一行 PUSH_PARKED（#136）。 */
export const parksAllPush = gate => /^all-push(?![\w-])/.test(gate.parked);

/**
 * gates.md 裡有 gate 指向的 Issue 號碼字串（不分開著或已 resolved；#406）：表格列的 Issue 欄、`## G<n>` 段落的 `- Issue：` 那一行裡的每個 `#<n>`。
 * pilot-land 的 operator-questions 關卡與 pilot-probe 的 CONFIRM_OPEN（unaskedConfirms）用它判斷成員的 `[confirm]` ruling 有沒有開過 gate。
 */
export function gateIssues(text) {
  const issues = new Set();
  const add = cell => { for (const [, n] of String(cell).matchAll(/#(\d+)/g)) issues.add(n); };
  for (const cells of text.split('\n').map(gateRow)) if (cells) add(cells[1]);
  for (const { body } of gateSections(text)) add(body.match(/^- Issue[：:]\s*(.*)$/m)?.[1] ?? '');
  return issues;
}

/** sessions.md 裡當過 coordinator 的 session id（start 行與舊格式 start 行，PILOT-STORE.md；#466）。 */
export function coordinatorSessions(text) {
  const ids = new Set();
  for (const line of text.split('\n')) {
    const id = line.match(/^\S+ {3}session (\S+) {3}pid \d+\b/)?.[1] ?? line.match(/^\S+ {2}(\S+) {2}.* {2}coordinator start\s*$/)?.[1];
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * `## G<n>` 段落的最新答案（#942）：最後一個 `- resolved` 或 `- superseded`（pilot-gate resolve --supersede 的改判）行；沒有時 undefined。
 * `how` 是該行時間之後的文字，`resolver` 是緊接其後的 `- resolver：<session>`（沒有時 undefined），
 * `applied` 是該行之後有沒有 `- applied` 行：前一個答案的 applied 不算，改判後要重新套用。
 */
export function latestAnswer(body) {
  const lines = body.split('\n');
  const answer = /^- (?:(?:G\d+ )?resolved|superseded) \S+(?: (.*))?$/;
  const index = lines.findLastIndex(line => answer.test(line));
  if (index < 0) return undefined;
  return {
    how: lines[index].match(answer)[1] ?? '',
    resolver: lines[index + 1]?.match(/^- resolver[：:]\s*(\S+)/)?.[1],
    applied: lines.slice(index + 1).some(line => /^- applied\b/.test(line)),
  };
}

/**
 * 別人代為 resolve、答案還沒套用的 gate（#466 第 3 項，investing G80）：`## G<n>` 段落有 `- by：<session>`（pilot-gate open 記的開啟者）而那是
 * sessions.md 的 coordinator session、已 resolved，最新答案（latestAnswer：最後的 resolved 或 superseded 行，#942）之後沒有 `- applied` 行，
 * 而且緊接最新答案的 `- resolver：<session>` 不在或不是任何 coordinator session 時，每個印 `GATE_RESOLVED G<n> by <resolver|?> <how>`（how 是最新答案行時間之後的文字）。
 * coordinator 自己 resolve 或改判的當場套用，不印；表格列沒有這些欄，不印。
 */
export function resolvedGateLines(text, sessions) {
  const coordinators = coordinatorSessions(sessions);
  return gateSections(text).flatMap(({ id, body }) => {
    const by = body.match(/^- by[：:]\s*(\S+)/m)?.[1];
    const answer = isResolvedSection(body) ? latestAnswer(body) : undefined;
    if (!answer || !by || !coordinators.has(by) || answer.applied) return [];
    if (answer.resolver && coordinators.has(answer.resolver)) return [];
    return [`GATE_RESOLVED ${id} by ${answer.resolver ?? '?'} ${answer.how}`.trimEnd()];
  });
}

/**
 * pilot-probe 與 pilot-gate list 印的 gate 行：每個開著的 gate 一行 `GATE <line>`，段落裡每個寫壞的行（resolved 寫錯欄位、hold 欄解析不出號碼）
 * 再各加一行 `GATE_MALFORMED <id> <那一行>`。
 */
export const gateLines = text => openGates(text)
  .flatMap(gate => [`GATE ${gate.line}`, ...gate.malformed.map(line => `GATE_MALFORMED ${gate.id} ${line}`)]);

/**
 * gates.md 已 resolved 的 gate（#417 第 1 項）：每個 `{ id, issue, resolved }`，`issue` 是表格列的 Issue 欄或段落 `- Issue：` 那一行的原文，
 * `resolved` 是 resolved 標記的時間（表格 status 欄 `resolved <time> …`、段落 `- resolved <time> …`）。
 * pilot-probe 的 HUMAN_NO_GATE 用它判斷 ready-for-human 的單是不是已經問過人、人決定維持現狀。
 */
export function resolvedGates(text) {
  const gates = [];
  for (const cells of text.split('\n').map(gateRow)) {
    if (cells && isResolvedRow(cells)) gates.push({ id: cells[0], issue: cells[1] ?? '', resolved: cells.at(-1).match(/^resolved\s+(\S+)/)?.[1] ?? '' });
  }
  for (const { id, body } of gateSections(text)) {
    const resolved = body.match(/^- (?:G\d+ )?resolved\s+(\S+)/m)?.[1];
    if (resolved) gates.push({ id, issue: body.match(/^- Issue[：:]\s*(.*)$/m)?.[1] ?? '', resolved });
  }
  return gates;
}
