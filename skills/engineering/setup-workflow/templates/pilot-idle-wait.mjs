#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// copy-templates: requires pilot-probe.mjs pilot-capacity.mjs
// setup-workflow 正本（#377，改寫自 spay2 的 scripts/pilot-idle-wait.mjs，spay2 #868）：/issue-pilot coordinator 連續閒置時的背景等待。
// spay2 實測 27 次閒置喚醒每次重載 `/loop` 全文，輸入 token 從 55603 漲到 152429；閒置時改以 run_in_background 跑本程序，
// 有變化才結束、喚醒 coordinator，不再排 ScheduleWakeup（issue-pilot SKILL 的 Report and sleep）。
// 每 interval 秒讀一次：同目錄 pilot-probe.mjs 的輸出（不帶 --apply、--status，只讀）、`<主 checkout>/.scratch/pilot/gates.md` 的內容、
// 整合分支的 HEAD。第一輪是基準，之後任一項變了就印這一輪的全部變化並結束：
//   probe 只算基準沒有的行（比對前去掉隨時間變動的數字：oldest=、RUNNING／stuck-after 分鐘、SLOT_HELD／SLOT_WAIT 秒、HANDOFF_CONTEXT tokens，#673；SLOW 連同分鐘與來源當成 RUNNING，基準是 RUNNING、SLOT_* 的成員變成 SLOW 不算，#1001；OVERLAP 與兩種 UNCHANGED 行一律不算，#1057：檔數隨 worker 的 commit 增加、沒有可做的事，下一輪 Probe 與 Dispatch、Stage 自己會查；POOL_TRIAGE、TRIAGE_STUCK 只有列出基準沒有的單號才算，#1098；每種行算不算列在 LINE_WAKES；少了行不算（#802 例外：候選行被全機上限擋住時，帳本名額空出算，見 WAKE capacity）：gate 被回答、請求處理完會反映在 gates.md 或下一個新行）；gate 檔比整份內容（人回答 gate 不一定改 probe 輸出）。
//
// 用法：node scripts/pilot-idle-wait.mjs <主 checkout> [--integration <分支>] [--main <分支>] [--worker-state <路徑>] [--interval <秒>] [--max-wait <秒>] [--wait-load [--load-max <n>]] [--capacity <repo> [--repo-cap <n> [--repo-cap-sessions <kind>[,<kind>]]]]
//   --integration、--main 原樣交給 probe，--integration 也是要讀 HEAD 的分支（預設 pilot/integration）；
//   --worker-state <路徑>（#871）：給了就原樣交給每一次 probe（`<worktree>`、`<n>` 佔位由 probe 展開，這裡不動），沒給就不帶、probe 用它的預設，空字串是用法錯誤；
//     Probe 指令帶了 --worker-state 的專案這裡要帶同一個值，否則這裡的 probe 讀不到 checkpoint，看不到 `WORKER <n> WAITING until <時間>`，
//     等待中的 worker 會被當成 STUCK，等待結束也不會喚醒；
//   --capacity <repo> [--repo-cap <n> [--repo-cap-sessions <kind>[,<kind>]]]（#1030）：名稱、檢查與用法錯誤（含帶 --capacity 而 $PILOT_MACHINE_WORKER_CAP 設壞）同 probe、dispatch；
//     只給這支自己算名額，不交給 probe（probe 帶 --capacity 會改寫帳本）。帶 --repo-cap 才算本 repo 名額，算法同 probe 的 REPO_CAP_FULL：pilot-probe 的 countRunning（開著的 batch 在跑的成員）
//     加上帳本裡 <repo>、kind 在清單內的 session 列；session 列先照 probe 的 maintainSessions 清掉分頁已 exited、已不在、已收完的，刷新還在跑的（等待中沒有 probe 幫它們做，
//     超過 2 小時不刷新的活分頁會被當成空位），但只在帳本的暫存副本上做，帳本一個字不寫。全機合計也改取這份副本。
//   --interval 輪詢間隔秒數（預設 300，可帶小數）；--max-wait 上限秒數（預設 3600，即原本閒置時的 ScheduleWakeup 間隔）。
//   退避（#766）：連續 IDLE_TIMEOUT 讓實際上限加倍（max-wait × 2^min(n,2)，即 3600→7200→14400，封頂 4 倍），輪詢間隔不變，真有變化仍在一個 interval 內喚醒；
//   連續次數記在 `<主 checkout>/.scratch/pilot/idle-wait.json`（`{"timeouts":n,"at":<ms>}`），任何 WAKE 或 ERROR 就刪掉歸零，檔案缺或壞掉當 0；
//   上次逾時已超過 15 分鐘才再起（中間 coordinator 有別的事做）也當 0，不從加倍後的上限開始；啟動時只讀一次，次數與比對用的原文出自同一份內容；逾時時檔案若被並行的另一支 wait 改過（歸零或加一）就從重讀的內容再加一，沒改過沿用啟動時的次數（#912）。
//   --wait-load [--load-max <n>]（#912）：pilot-land 印 `STOP load` 後 coordinator 用它背景等負載，1 分鐘 load 降到門檻就喚醒，不再固定 1800/2400 秒重跑；
//     門檻依序取 --load-max、$PILOT_LOAD_MAX、3 × 核心數（node:os availableParallelism），$PILOT_LOAD_MAX 或 --load-max 不是非負數字是用法錯誤；--load-max 沒搭 --wait-load 也是用法錯誤；
//     $PILOT_LOAD_NOW（測試用，逗號序列每讀一次取一個、停在最後一個，全部合格才用，否則讀實測 loadavg）與 pilot-land 同義；
//     每輪（含基準輪）先讀一次 load：<= 門檻就只印 WAKE load 結束（不看 probe，probe 卡住或失敗都擋不住；其他變化留給 coordinator 醒來後的 probe）；
//     load 還高時，probe 改非同步跑（同時最多一個，最多跑 max(--interval, 10 秒)，逾時以 SIGTERM 結束算一次 probe 失敗：WARN probe exit SIGTERM，連 3 次 ERROR），
//     所以 load 約每個 --interval 讀一次，與 probe 快慢無關；probe 一結束就醒來比對（不等下一個 interval），每次醒來都同步讀 gate 檔與整合分支 HEAD。
//     gate 檔與整合分支 HEAD 的基準取自第一輪，probe 的基準（行與 capacity）取自第一個成功的 probe：基準輪 probe 失敗或逾時，之後被回答的 gate 仍會 WAKE gates；
//     probe 失敗那輪 probe 行不比，gate 檔與 HEAD 照比。程序結束時還在跑的 probe 會被殺掉。其餘行為（變化喚醒、--max-wait 上限與退避）不變。不帶 --wait-load 完全不讀 load、沿用同步 probe。
// stdout：WAKE probe <新行>（依 probe 輸出順序）｜WAKE capacity <合計>/<上限>（#802：基準的 probe 有 RETRO_DUE、POOL_READY 或 POOL_TRIAGE 行，且機器帳本（pilot-capacity 的 check，唯讀、不帶 --capacity）基準合計 >= 上限、本輪合計 < 上限＝名額空出；沒有候選行、本來沒滿、仍滿只是組成變了、$PILOT_MACHINE_WORKER_CAP 設壞都不喚醒）｜WAKE repo-cap <合計>/<n>（#1030，只有帶 --repo-cap）｜WAKE gates .scratch/pilot/gates.md｜WAKE integration <舊 SHA 前 7 碼|none> <新 SHA 前 7 碼|none>
//         ｜WAKE load <load> <門檻>（#912，只有 --wait-load）
//         ｜IDLE_TIMEOUT <實際等的上限秒數，含退避>（到上限仍沒有變化；逾時前至少比對過基準一次，probe 慢過 max-wait 時多跑到比對完才印）｜ERROR probe exit <code> rounds <n> <stderr 第一行>（probe 連續 3 輪失敗）
//   probe 失敗未滿 3 輪：stderr 印 WARN probe exit <code> <stderr 第一行>，該輪不比對 probe 行（--wait-load 的 gate 檔與整合分支 HEAD 照比，見上）。
//   名額的喚醒條件（#802、#1030）：派得出工要全機與本 repo（帶 --repo-cap 時）都有空位。基準有候選行、基準時有一邊滿、本輪兩邊都不滿才喚醒，
//     印基準時滿的那幾邊（兩邊都滿過就是 WAKE capacity 與 WAKE repo-cap 兩行）；只空出一邊、另一邊仍滿時派不出去，不喚醒。帳本或成員讀不到時那一輪不做名額比較。
// exit：0 印出 WAKE 或 IDLE_TIMEOUT（兩者都喚醒 coordinator）；1 ERROR；2 用法錯誤。
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check as capacityCheck, ledgerPath, machineCap, repoSessions, sessionKinds, validRepo } from './pilot-capacity.mjs';

const USAGE = '用法：node scripts/pilot-idle-wait.mjs <主 checkout> [--integration <分支>] [--main <分支>] [--worker-state <路徑>] [--interval <秒>] [--max-wait <秒>] [--wait-load [--load-max <n>]] [--capacity <repo> [--repo-cap <n> [--repo-cap-sessions <kind>[,<kind>]]]]';
const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'pilot-probe.mjs');
const GATES = '.scratch/pilot/gates.md';
const STATE = '.scratch/pilot/idle-wait.json';
const FAIL_LIMIT = 3;
const MAX_DOUBLINGS = 2;
const STREAK_FRESH_MS = 15 * 60_000;
const LOAD = /^\d+(\.\d+)?$/;
const PROBE_MIN_MS = 10_000;

/** 已讀過幾次 load：$PILOT_LOAD_NOW 的序列依序取值（與 pilot-land 的 readLoad 同義）。 */
let loadReads = 0;

/** 讀一次 1 分鐘 load，取到小數兩位；$PILOT_LOAD_NOW（測試用，逗號序列每讀一次取一個、停在最後一個）全部合格才取代實測值。 */
function readLoad() {
  const fake = process.env.PILOT_LOAD_NOW?.split(',');
  const index = Math.min(loadReads++, (fake?.length ?? 1) - 1);
  return Math.round((fake?.every(value => LOAD.test(value)) ? Number(fake[index]) : loadavg()[0]) * 100) / 100;
}

/** idle-wait.json 的原始內容（沒有檔案時 undefined）：次數只從這一次讀到的內容解析，逾時時也拿它比對有沒有別支 wait 改過（#912）。 */
function streakText(checkout) {
  try { return readFileSync(join(checkout, STATE), 'utf8'); } catch { return undefined; }
}

/** 連續 IDLE_TIMEOUT 次數（#766）；內容缺、壞掉或上次逾時超過 STREAK_FRESH_MS 就是 0。 */
function streakOf(text) {
  try {
    const { timeouts: n, at } = JSON.parse(text);
    const fresh = Number.isFinite(at) && Date.now() - at <= STREAK_FRESH_MS;
    return fresh && Number.isInteger(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

function writeStreak(checkout, n) {
  try {
    if (n <= 0) rmSync(join(checkout, STATE), { force: true });
    else {
      mkdirSync(join(checkout, '.scratch/pilot'), { recursive: true });
      writeFileSync(join(checkout, STATE), `${JSON.stringify({ timeouts: n, at: Date.now() })}\n`);
    }
  } catch { /* 寫不進去只是退回不加倍 */ }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0] ?? '';

/** 和 probe、dispatch 同名的 repo 名額旗標（#1030）→ options 的欄位。 */
const CAPACITY_FLAGS = new Map([['--capacity', 'capacity'], ['--repo-cap', 'repoCap'], ['--repo-cap-sessions', 'repoCapSessions']]);

/** 命令列 → { checkout, integration, mainBranch, workerState, capacity, repoCap, repoCapSessions, intervalMs, maxWaitMs, waitLoad, loadMax }；用法錯誤時 { error }。 */
export function parseArgs(argv) {
  const options = { integration: 'pilot/integration', intervalMs: 300_000, maxWaitMs: 3_600_000, waitLoad: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--wait-load') options.waitLoad = true;
    else if (CAPACITY_FLAGS.has(arg)) {
      const value = argv[++i];
      const name = CAPACITY_FLAGS.get(arg);
      if (!value || value.startsWith('--')) return { error: `${arg} 要有值` };
      if (name in options) return { error: `${arg} 只能帶一次` };
      options[name] = value;
    }
    else if (['--integration', '--main', '--worker-state', '--interval', '--max-wait', '--load-max'].includes(arg)) {
      const value = argv[++i];
      // --worker-state 的空字串也算缺值（#871）：probe 對空值 exit 2，這裡當成沒給就會靜默改讀預設 checkpoint。
      if (value === undefined || value.startsWith('--') || (arg === '--worker-state' && !value)) return { error: `${arg} 要有值` };
      if (arg === '--integration') options.integration = value;
      else if (arg === '--main') options.mainBranch = value;
      else if (arg === '--worker-state') options.workerState = value;
      else if (arg === '--load-max') {
        if (!LOAD.test(value)) return { error: `--load-max 要是非負數字：${value}` };
        options.loadMax = value;
      } else {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0) return { error: `${arg} 要是正數：${value}` };
        options[arg === '--interval' ? 'intervalMs' : 'maxWaitMs'] = seconds * 1000;
      }
    } else if (arg.startsWith('--')) return { error: `不認得的選項 ${arg}` };
    else positional.push(arg);
  }
  if (positional.length !== 1) return { error: '要剛好一個主 checkout' };
  if (options.capacity !== undefined && !validRepo(options.capacity)) return { error: `--capacity 的 repo 名稱不合法：${options.capacity}` };
  if (options.capacity !== undefined && machineCap() === undefined) return { error: '$PILOT_MACHINE_WORKER_CAP 要是正整數' };
  if (options.repoCap !== undefined) {
    if (!/^[1-9]\d*$/.test(options.repoCap) || options.capacity === undefined) return { error: '--repo-cap 要是正整數，且要和 --capacity 一起帶' };
    options.repoCap = Number(options.repoCap);
  }
  if (options.repoCapSessions !== undefined) {
    options.repoCapSessions = sessionKinds(options.repoCapSessions);
    if (!options.repoCapSessions || options.repoCap === undefined) return { error: '--repo-cap-sessions 要是 fix、retro 的清單，且要和 --repo-cap 一起帶' };
  }
  if (options.loadMax !== undefined && !options.waitLoad) return { error: '--load-max 只能和 --wait-load 一起用' };
  if (options.waitLoad) {
    // 門檻留字串（印出時原樣）；順序 --load-max、$PILOT_LOAD_MAX、3 × 核心數（與 pilot-land 的 loadMax 同）。
    options.loadMax ??= process.env.PILOT_LOAD_MAX || String(3 * availableParallelism());
    if (!LOAD.test(options.loadMax)) return { error: `$PILOT_LOAD_MAX 要是非負數字：${options.loadMax}` };
  }
  return { ...options, checkout: positional[0] };
}

/** probe 的命令列參數（同步與 --wait-load 的非同步共用）。 */
function probeArgs({ checkout, integration, mainBranch, workerState }) {
  return [PROBE, checkout, '--integration', integration, ...(mainBranch ? ['--main', mainBranch] : []), ...(workerState ? ['--worker-state', workerState] : [])];
}

/** gate 檔全文（沒有檔案時當成空的）。 */
function readGates(checkout) {
  try { return readFileSync(join(checkout, GATES), 'utf8'); } catch { return ''; /* 沒有 gate 檔：當成空的 */ }
}

/** 整合分支 HEAD 的 SHA（分支不存在時空字串）。 */
function readTip(checkout, integration) {
  const head = spawnSync('git', ['-C', checkout, 'rev-parse', '--verify', '--quiet', `refs/heads/${integration}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return head.status === 0 ? head.stdout.trim() : '';
}

/**
 * 全機名額（#802）：probe 不帶 --capacity（會寫帳本）就不印 CAPACITY_FULL／OVER_CAP，所以唯讀讀帳本；上限設壞（machineCap undefined）或讀不到帳本就沒有 capacity。
 * 帶 --repo-cap 時另有 repo: { total, cap }（#1030，算法見檔頭）；成員數要讀 terminal，`signal` 中止後讀不回來的照算在跑。
 */
async function readCapacity(options, signal) {
  let scratch;
  try {
    const cap = machineCap();
    if (cap === undefined) return undefined;
    if (options.repoCap === undefined) return { total: capacityCheck(ledgerPath(), 0, { cap }).total, cap };
    const { countRunning, maintainSessions } = await import(pathToFileURL(PROBE).href);
    const ctx = { cli: process.env.ORCA_CLI_COMMAND, workerState: options.workerState, signal };
    // 數成員要等 Orca：數完才抄帳本，抄到的是較新的值（Wait then act）。
    const running = await countRunning(ctx, options.checkout);
    scratch = mkdtempSync(join(tmpdir(), 'pilot-idle-wait-ledger-'));
    const copy = join(scratch, 'ledger.tsv');
    if (existsSync(ledgerPath())) copyFileSync(ledgerPath(), copy);
    await maintainSessions(ctx, options.capacity, copy, new Date(), { collectIn: options.checkout });
    const total = running + repoSessions(copy, options.capacity, options.repoCapSessions ?? []);
    return { total: capacityCheck(copy, 0, { cap }).total, cap, repo: { total, cap: options.repoCap } };
  } catch { /* 讀不到帳本或 checkpoint：沒有 capacity 比較 */ } finally {
    try { if (scratch) rmSync(scratch, { recursive: true, force: true }); } catch { /* 暫存副本刪不掉不影響等待 */ }
  }
  return undefined;
}

/** 一輪名額讀取最多等多久（同非同步 probe 的逾時）：Orca 卡住不能讓整支 wait 卡住。 */
const readTimeout = options => AbortSignal.timeout(Math.ceil(Math.max(options.intervalMs, PROBE_MIN_MS)));

/** 讀一輪快照：{ probe: string[], gates, integration }；probe 失敗時 { error: { code, detail }, gates, integration }。 */
async function snapshot(options) {
  const { checkout, integration } = options;
  const probe = spawnSync(process.execPath, probeArgs(options), { cwd: checkout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const gates = readGates(checkout);
  const tip = readTip(checkout, integration);
  if (probe.status !== 0) return { error: { code: probe.status ?? probe.signal, detail: firstLine(probe.stderr) }, gates, integration: tip };
  return { capacity: await readCapacity(options, readTimeout(options)), probe: probe.stdout.split('\n').filter(line => line.trim()), gates, integration: tip };
}

/**
 * --wait-load（#912）的非同步 probe：不阻塞 load 取樣。逾時（至少 10 秒、不短於 --interval，取整數毫秒）由 spawn 的 timeout 以 SIGTERM 結束，算一次 probe 失敗。
 * 傳回 { done, result, finished, kill }：done 在 probe 結束後變 true，finished 是同時 resolve 的 promise，result 是 snapshot 同形的 { probe, capacity } 或 { error }。
 */
function startProbe(options) {
  let settle;
  const stop = new AbortController();
  const handle = { done: false, result: undefined, finished: new Promise(resolve => { settle = resolve; }), kill: () => { stop.abort(); child.kill(); } };
  const out = [];
  const err = [];
  const finish = result => { if (!handle.done) { handle.done = true; handle.result = result; settle(); } };
  const child = spawn(process.execPath, probeArgs(options), { cwd: options.checkout, stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.ceil(Math.max(options.intervalMs, PROBE_MIN_MS)) });
  child.stdout.on('data', chunk => out.push(chunk));
  child.stderr.on('data', chunk => err.push(chunk));
  child.on('error', error => finish({ error: { code: error.code ?? 'spawn', detail: firstLine(error.message) } }));
  child.on('close', async (status, signal) => {
    if (status !== 0) finish({ error: { code: status ?? signal, detail: firstLine(Buffer.concat(err).toString('utf8')) } });
    // capacity 在 probe 結束當下讀，與同步模式「probe 之後立刻讀帳本」同時點。
    else finish({ capacity: await readCapacity(options, AbortSignal.any([stop.signal, readTimeout(options)])), probe: Buffer.concat(out).toString('utf8').split('\n').filter(line => line.trim()) });
  });
  return handle;
}

/** 比對用的 key：去掉隨時間自己變動的數字（#673：`oldest=1.5h` → `oldest=1.6h` 不是新事件，卻約 5 分鐘就 WAKE 一次；#975：`RETRO_RUNNING … stuck=4.9h` → `stuck=5.0h` 同理，也要遮掉）。 */
export const stable = line => line
  .replace(/\boldest=\S+/g, 'oldest=*')
  .replace(/\bstuck=\S+/g, 'stuck=*')
  .replace(/^(WORKER \S+ RUNNING) \d+/, '$1 *')
  // 慢但在動（#1001）與 RUNNING 同一個 key：沒有可做的事。
  .replace(/^(WORKER \S+) SLOW \d+ \S+$/, '$1 RUNNING *')
  .replace(/^(WORKER \S+ STUCK stuck-after) \d+/, '$1 *')
  .replace(/^(WORKER \S+ SLOT_(?:HELD|WAIT)) \d+/, '$1 *')
  .replace(/^(SLOT_(?:HELD|WAIT)) \d+/, '$1 *')
  .replace(/^(HANDOFF_CONTEXT) \d+\//, '$1 */');

/**
 * pilot-probe 每一種輸出行的第一個字 → 新出現時要不要喚醒。沒列的照樣喚醒，但 probe 多印一種而這裡沒列時 ron-skills 的 tests/pilot-probe-lines.test.mjs 會紅：
 * 新增資訊行的人要當場決定（#1057；#673、#975、#1001 都是事後才補遮罩）。
 */
export const LINE_WAKES = {
  OVERLAP: false,
  // 上一輪已印過完整的那一行，只是說沒變
  CONFLICT_UNCHANGED: false, OVERLAP_UNCHANGED: false,
  // `WORKER <n>` 後面的狀態字；單獨成行的只有 STOP（用法錯誤）。
  DONE: true, PROMPT: true, RUNNING: true, SLOW: true, STOP: true, STUCK: true, WAITING: true,
  ADAPTER_AHEAD: true, ADAPTER_AHEAD_SEEN: true, APPLY_MISS: true, BEHIND_MAIN: true, BLOCKER_OPEN_SCOPE: true, BUDGET: true, CAPACITY_FULL: true,
  CHECKPOINT_LOCKED: true, CONFIRM_OPEN: true, CONFLICT: true, COUNTERPART_BARE: true, DEPS_PROSE: true, DEPS_PROSE_FAILED: true, DIRTY: true,
  EXTERNAL_FIX_SYNCED: true, EXTERNAL_FIX_UNKNOWN: true, FETCH_FAILED: true, GATE_DEADLINE: true, HANDOFF_CONTEXT: true, HANDOFF_COUNT: true,
  HANDOFF_DUE: true, HELD: true, HOLD: true, HOOK_BEHIND: true, HUMAN_LANDED: true, HUMAN_NO_GATE: true, IN_MAIN: true, IN_MAIN_OPEN: true, MAIN_PAUSED: true, MOVE: true,
  NOT_IN_MAIN: true, NOT_MAIN: true, ORCA_UNAVAILABLE: true, OVER_CAP: true, PARENT_APPLY_FAILED: true, PARENT_LABEL: true, PARENT_REOPEN: true,
  PARKED: true, PAUSED: true, POOL_EMPTY: true, POOL_FAILED: true, POOL_READY: true, POOL_TRIAGE: true, TRIAGE_STUCK: true, PUSHING: true, PUSH_PARKED: true,
  REGRESSING: true, REPO_CAP_FULL: true, REQUEST: true, RESTAGE: true, RESUME_PUSH: true, SCOPE_CHANGED: true, SCRIPT_AHEAD: true,
  SETTINGS_INVALID: true, SLOT_HELD: true, SLOT_WAIT: true, STAGEABLE: true, STAGE_WAIT: true, TEMPLATES_BEHIND: true, TEMPLATES_SKIPPED: true,
  UNBLOCKED: true, UNPARK: true, UNPARK_FRESH: true, WORKER: true,
  // 只有 --triage-start、--triage-clear 印，等待中的 probe 不會出現
  TRIAGE_CLEARED: true, TRIAGE_SKIPPED: true, TRIAGE_STARTED: true,
  // Probe 轉印別的腳本產生的行
  CAPACITY_ENV_MISSING: true, GATE: true, GATE_MALFORMED: true, GATE_RESOLVED: true, MEMORY_AUDIT_DUE: true, RETRO_ASKING: true, RETRO_DUE: true,
  RETRO_FAILED: true, RETRO_IDLE: true, RETRO_OFF: true, RETRO_RESUME: true, RETRO_RUNNING: true, RETRO_WAIT: true,
};
const wakes = line => LINE_WAKES[line.split(' ', 1)[0]] !== false;

/** 有名額就能派的行；本 repo 滿時到期的 retro 印成 RETRO_WAIT repo-cap 而不是 RETRO_DUE（#1032），也算（#1030）。 */
const CANDIDATE = /^(?:RETRO_DUE|RETRO_WAIT repo-cap|POOL_READY|POOL_TRIAGE)\b/;

/** 列出要細化或細化不了的單號的行（#1098），拆成 `<行名> <n>` 逐張比。 */
const TRIAGE_LIST = /^(?:POOL_TRIAGE|TRIAGE_STUCK) /;
const triageKeys = line => {
  const [name, ...numbers] = line.split(' ');
  return numbers.map(n => `${name} ${n}`);
};

const full = ({ total, cap }) => total >= cap;
/** 派不出工：全機滿，或本 repo 滿（帶 --repo-cap 時）。 */
const blocked = capacity => full(capacity) || (capacity.repo !== undefined && full(capacity.repo));

/** 基準與本輪快照比較，傳回要印的 WAKE 行（空陣列＝仍閒置）。 */
export function wakeLines(base, now) {
  const seen = new Set(base.probe.map(stable));
  // #1098：細化的行只看有沒有基準沒列過的單號；少了幾張（細化完、派出去）或順序變了沒有新的事。
  const listed = new Set(base.probe.filter(line => TRIAGE_LIST.test(line)).flatMap(triageKeys));
  const sameTriage = line => TRIAGE_LIST.test(line) && triageKeys(line).every(key => listed.has(key));
  // #1001：檢查跑完（SLOT_* 結束）後變成 SLOW 也沒有可做的事；WAITING 不算，等待結束要喚醒（#864）。
  const slotted = line => {
    const worker = line.match(/^(WORKER \S+) SLOW /)?.[1];
    return worker !== undefined && (seen.has(`${worker} SLOT_HELD *`) || seen.has(`${worker} SLOT_WAIT *`));
  };
  const out = now.probe.filter(line => wakes(line) && !seen.has(stable(line)) && !slotted(line) && !sameTriage(line)).map(line => `WAKE probe ${line}`);
  // #802、#1030：基準有待辦候選又被名額上限擋著（全機或本 repo），之後兩邊都有空位（total < cap）才喚醒，印基準時滿的那幾邊；仍滿、只是組成變了不算。
  if (base.capacity && now.capacity && base.probe.some(line => CANDIDATE.test(line)) && blocked(base.capacity) && !blocked(now.capacity)) {
    if (full(base.capacity)) out.push(`WAKE capacity ${now.capacity.total}/${now.capacity.cap}`);
    if (base.capacity.repo && full(base.capacity.repo)) out.push(`WAKE repo-cap ${now.capacity.repo.total}/${now.capacity.repo.cap}`);
  }
  if (base.gates !== now.gates) out.push(`WAKE gates ${GATES}`);
  if (base.integration !== now.integration) out.push(`WAKE integration ${base.integration.slice(0, 7) || 'none'} ${now.integration.slice(0, 7) || 'none'}`);
  return out;
}

/** 印 WAKE 行並把退避連續次數歸零。 */
function wake(checkout, lines) {
  writeStreak(checkout, 0);
  process.stdout.write(lines.map(line => `${line}\n`).join(''));
  return 0;
}

/**
 * --wait-load（#912）的輪詢：每個 --interval 一個 tick，tick 先讀 load（約每個 interval 一次，不受 probe 快慢影響），沒有 probe 在跑就起一個；
 * probe 非同步跑、同時最多一個，一結束就醒來比對（新 probe 行與不帶 --wait-load 一樣約一個 interval 內喚醒，不多等一輪）。
 * 每次醒來都同步讀 gate 檔與整合分支 HEAD；它們的基準取自第一輪，probe 的基準（行與 capacity）取自第一個成功的 probe，
 * 所以基準輪 probe 失敗或逾時不會讓之後已被回答的 gate 變成新基準。傳回要結束的 exit code；到上限沒有變化時傳回 undefined（呼叫端印 IDLE_TIMEOUT）。
 */
async function waitLoadRounds(options, deadline) {
  let probe;
  let probeBase;
  let gitBase;
  let failures = 0;
  let compared = 0;
  let nextTick = Date.now();
  try {
    for (;;) {
      if (gitBase) {
        const left = deadline - Date.now();
        // 逾時前至少完成一次 gate／HEAD 比對（#566）：只有基準不是「沒有變化」的證據。
        if (left <= 0 && compared) return undefined;
        // 等到下一個 tick、上限或 probe 結束，先到者為準；提前醒來時取消計時器，程序結束才不被它拖住。
        const timer = new AbortController();
        const pending = probe && !probe.done ? [probe.finished] : [];
        await Promise.race([sleep(Math.max(0, Math.min(nextTick - Date.now(), left)), undefined, { signal: timer.signal }).catch(() => {}), ...pending]);
        timer.abort();
      }
      const now = Date.now();
      const tick = now >= nextTick || now >= deadline;
      if (tick) {
        nextTick = now + options.intervalMs;
        // tick 先讀 load：降到門檻就只印 WAKE load 結束，不看 probe（probe 卡住或失敗都擋不住）。
        const load = readLoad();
        if (load <= Number(options.loadMax)) return wake(options.checkout, [`WAKE load ${load} ${options.loadMax}`]);
      }
      const gates = readGates(options.checkout);
      const integration = readTip(options.checkout, options.integration);
      if (gitBase) compared++;
      gitBase ??= { gates, integration };
      // 取用已結束的 probe：成功就更新（或建立）probe 基準的比較對象，失敗時 probe 行沿用基準、不比。
      let failure;
      let probeNow = probeBase;
      if (probe?.done) {
        const { result } = probe;
        probe = undefined;
        if (result.error) failure = result.error;
        else {
          failures = 0;
          probeBase ??= result;
          probeNow = result;
        }
      }
      const base = { probe: probeBase?.probe ?? [], capacity: probeBase?.capacity, ...gitBase };
      const lines = wakeLines(base, { probe: probeNow?.probe ?? [], capacity: probeNow?.capacity, gates, integration });
      if (lines.length) return wake(options.checkout, lines);
      if (failure) {
        const { code, detail } = failure;
        if (++failures >= FAIL_LIMIT) {
          writeStreak(options.checkout, 0);
          process.stdout.write(`${`ERROR probe exit ${code} rounds ${failures} ${detail}`.trimEnd()}\n`);
          return 1;
        }
        process.stderr.write(`${`WARN probe exit ${code} ${detail}`.trimEnd()}\n`);
      }
      if (tick) probe ??= startProbe(options);
    }
  } finally {
    // 結束時還在跑的 probe 要殺掉，程序才不會被它拖住。
    if (probe && !probe.done) probe.kill();
  }
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.error) {
    process.stderr.write(`${options.error}\n${USAGE}\n`);
    return 2;
  }
  const streakAtStart = streakText(options.checkout);
  const streak = streakOf(streakAtStart);
  const maxWaitMs = options.maxWaitMs * 2 ** Math.min(streak, MAX_DOUBLINGS);
  const deadline = Date.now() + maxWaitMs;
  if (options.waitLoad) {
    const code = await waitLoadRounds(options, deadline);
    if (code !== undefined) return code;
  } else {
    let base;
    let failures = 0;
    let compared = 0;
    for (let round = 0; ; round++) {
      if (round) {
        const left = deadline - Date.now();
        // 逾時前至少完成一次比對：高負載下 probe 子程序慢過 max-wait 時，只有基準沒有比對，IDLE_TIMEOUT 就不是「沒有變化」的證據（#566）。
        if (left <= 0 && compared) break;
        await sleep(Math.max(0, Math.min(options.intervalMs, left)));
      }
      const now = await snapshot(options);
      if (now.error) {
        const { code, detail } = now.error;
        if (++failures >= FAIL_LIMIT) {
          writeStreak(options.checkout, 0);
          process.stdout.write(`${`ERROR probe exit ${code} rounds ${failures} ${detail}`.trimEnd()}\n`);
          return 1;
        }
        process.stderr.write(`${`WARN probe exit ${code} ${detail}`.trimEnd()}\n`);
        continue;
      }
      failures = 0;
      if (!base) { base = now; continue; }
      compared++;
      const lines = wakeLines(base, now);
      if (lines.length) return wake(options.checkout, lines);
    }
  }
  // Wait then act（#912）：等待中另一支 wait（不同 batch 的等 load）改過計數（WAKE 歸零或自己逾時）就重讀；沒人改過沿用啟動時的計數，
  // 不在逾時時重算 15 分鐘的新鮮度（上限 7200 秒的等待本身就超過 15 分鐘，重算會讓退避停在 2 倍）。
  const streakNow = streakText(options.checkout);
  writeStreak(options.checkout, (streakNow === streakAtStart ? streak : streakOf(streakNow)) + 1);
  process.stdout.write(`IDLE_TIMEOUT ${maxWaitMs / 1000}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
