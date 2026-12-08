#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// copy-templates: requires pilot-probe.mjs pilot-capacity.mjs
// setup-workflow 正本（#377，改寫自 spay2 的 scripts/pilot-idle-wait.mjs，spay2 #868）：/issue-pilot coordinator 連續閒置時的背景等待。
// spay2 實測 27 次閒置喚醒每次重載 `/loop` 全文，輸入 token 從 55603 漲到 152429；閒置時改以 run_in_background 跑本程序，
// 有變化才結束、喚醒 coordinator，不再排 ScheduleWakeup（issue-pilot SKILL 的 Report and sleep）。
// 每 interval 秒讀一次：同目錄 pilot-probe.mjs 的輸出（不帶 --apply、--status，只讀）、`<主 checkout>/.scratch/pilot/gates.md` 的內容、
// 整合分支的 HEAD。第一輪是基準，之後任一項變了就印這一輪的全部變化並結束：
//   probe 只算基準沒有的行（比對前去掉隨時間變動的數字：oldest=、RUNNING／stuck-after 分鐘、SLOT_HELD／SLOT_WAIT 秒、HANDOFF_CONTEXT tokens，#673；少了行不算（#802 例外：候選行被全機上限擋住時，帳本名額空出算，見 WAKE capacity）：gate 被回答、請求處理完會反映在 gates.md 或下一個新行）；gate 檔比整份內容（人回答 gate 不一定改 probe 輸出）。
//
// 用法：node scripts/pilot-idle-wait.mjs <主 checkout> [--integration <分支>] [--main <分支>] [--worker-state <路徑>] [--interval <秒>] [--max-wait <秒>]
//   --integration、--main 原樣交給 probe，--integration 也是要讀 HEAD 的分支（預設 pilot/integration）；
//   --worker-state <路徑>（#871）：給了就原樣交給每一次 probe（`<worktree>`、`<n>` 佔位由 probe 展開，這裡不動），沒給就不帶、probe 用它的預設，空字串是用法錯誤；
//     Probe 指令帶了 --worker-state 的專案這裡要帶同一個值，否則這裡的 probe 讀不到 checkpoint，看不到 `WORKER <n> WAITING until <時間>`，
//     等待中的 worker 會被當成 STUCK，等待結束也不會喚醒；
//   --interval 輪詢間隔秒數（預設 300，可帶小數）；--max-wait 上限秒數（預設 3600，即原本閒置時的 ScheduleWakeup 間隔）。
//   退避（#766）：連續 IDLE_TIMEOUT 讓實際上限加倍（max-wait × 2^min(n,2)，即 3600→7200→14400，封頂 4 倍），輪詢間隔不變，真有變化仍在一個 interval 內喚醒；
//   連續次數記在 `<主 checkout>/.scratch/pilot/idle-wait.json`（`{"timeouts":n,"at":<ms>}`），任何 WAKE 或 ERROR 就刪掉歸零，檔案缺或壞掉當 0；
//   上次逾時已超過 15 分鐘才再起（中間 coordinator 有別的事做）也當 0，不從加倍後的上限開始。
// stdout：WAKE probe <新行>（依 probe 輸出順序）｜WAKE capacity <合計>/<上限>（#802：基準的 probe 有 RETRO_DUE、POOL_READY 或 POOL_TRIAGE 行，且機器帳本（pilot-capacity 的 check，唯讀、不帶 --capacity）基準合計 >= 上限、本輪合計 < 上限＝名額空出；沒有候選行、本來沒滿、仍滿只是組成變了、$PILOT_MACHINE_WORKER_CAP 設壞都不喚醒）｜WAKE gates .scratch/pilot/gates.md｜WAKE integration <舊 SHA 前 7 碼|none> <新 SHA 前 7 碼|none>
//         ｜IDLE_TIMEOUT <實際等的上限秒數，含退避>（到上限仍沒有變化；逾時前至少比對過基準一次，probe 慢過 max-wait 時多跑到比對完才印）｜ERROR probe exit <code> rounds <n> <stderr 第一行>（probe 連續 3 輪失敗）
//   probe 失敗未滿 3 輪：stderr 印 WARN probe exit <code> <stderr 第一行>，該輪不比對。
// exit：0 印出 WAKE 或 IDLE_TIMEOUT（兩者都喚醒 coordinator）；1 ERROR；2 用法錯誤。
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check as capacityCheck, ledgerPath, machineCap } from './pilot-capacity.mjs';

const USAGE = '用法：node scripts/pilot-idle-wait.mjs <主 checkout> [--integration <分支>] [--main <分支>] [--worker-state <路徑>] [--interval <秒>] [--max-wait <秒>]';
const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'pilot-probe.mjs');
const GATES = '.scratch/pilot/gates.md';
const STATE = '.scratch/pilot/idle-wait.json';
const FAIL_LIMIT = 3;
const MAX_DOUBLINGS = 2;
const STREAK_FRESH_MS = 15 * 60_000;

/** 連續 IDLE_TIMEOUT 次數（#766）；檔案缺、壞掉或上次逾時超過 STREAK_FRESH_MS 就是 0。 */
function readStreak(checkout) {
  try {
    const { timeouts: n, at } = JSON.parse(readFileSync(join(checkout, STATE), 'utf8'));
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

/** 命令列 → { checkout, integration, mainBranch, workerState, intervalMs, maxWaitMs }；用法錯誤時 { error }。 */
export function parseArgs(argv) {
  const options = { integration: 'pilot/integration', intervalMs: 300_000, maxWaitMs: 3_600_000 };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (['--integration', '--main', '--worker-state', '--interval', '--max-wait'].includes(arg)) {
      const value = argv[++i];
      // --worker-state 的空字串也算缺值（#871）：probe 對空值 exit 2，這裡當成沒給就會靜默改讀預設 checkpoint。
      if (value === undefined || value.startsWith('--') || (arg === '--worker-state' && !value)) return { error: `${arg} 要有值` };
      if (arg === '--integration') options.integration = value;
      else if (arg === '--main') options.mainBranch = value;
      else if (arg === '--worker-state') options.workerState = value;
      else {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0) return { error: `${arg} 要是正數：${value}` };
        options[arg === '--interval' ? 'intervalMs' : 'maxWaitMs'] = seconds * 1000;
      }
    } else if (arg.startsWith('--')) return { error: `不認得的選項 ${arg}` };
    else positional.push(arg);
  }
  if (positional.length !== 1) return { error: '要剛好一個主 checkout' };
  return { ...options, checkout: positional[0] };
}

/** 讀一輪快照：{ probe: string[], gates, integration } 或 { error: { code, detail } }（probe 失敗）。 */
function snapshot({ checkout, integration, mainBranch, workerState }) {
  const args = [PROBE, checkout, '--integration', integration, ...(mainBranch ? ['--main', mainBranch] : []), ...(workerState ? ['--worker-state', workerState] : [])];
  const probe = spawnSync(process.execPath, args, { cwd: checkout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (probe.status !== 0) return { error: { code: probe.status ?? probe.signal, detail: firstLine(probe.stderr) } };
  let gates = '';
  try { gates = readFileSync(join(checkout, GATES), 'utf8'); } catch { /* 沒有 gate 檔：當成空的 */ }
  const head = spawnSync('git', ['-C', checkout, 'rev-parse', '--verify', '--quiet', `refs/heads/${integration}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  // 全機名額（#802）：probe 不帶 --capacity（會寫帳本）就不印 CAPACITY_FULL／OVER_CAP，所以唯讀讀帳本；上限設壞（machineCap undefined）就沒有 capacity。
  let capacity;
  try {
    const cap = machineCap();
    if (cap !== undefined) capacity = { total: capacityCheck(ledgerPath(), 0, { cap }).total, cap };
  } catch { /* 讀不到帳本：沒有 capacity 比較 */ }
  return { capacity, probe: probe.stdout.split('\n').filter(line => line.trim()), gates, integration: head.status === 0 ? head.stdout.trim() : '' };
}

/** 比對用的 key：去掉隨時間自己變動的數字（#673：`oldest=1.5h` → `oldest=1.6h` 不是新事件，卻約 5 分鐘就 WAKE 一次）。 */
export const stable = line => line
  .replace(/\boldest=\S+/g, 'oldest=*')
  .replace(/^(WORKER \S+ RUNNING) \d+/, '$1 *')
  .replace(/^(WORKER \S+ STUCK stuck-after) \d+/, '$1 *')
  .replace(/^(WORKER \S+ SLOT_(?:HELD|WAIT)) \d+/, '$1 *')
  .replace(/^(SLOT_(?:HELD|WAIT)) \d+/, '$1 *')
  .replace(/^(HANDOFF_CONTEXT) \d+\//, '$1 */');

const CANDIDATE = /^(?:RETRO_DUE|POOL_READY|POOL_TRIAGE)\b/;

/** 基準與本輪快照比較，傳回要印的 WAKE 行（空陣列＝仍閒置）。 */
export function wakeLines(base, now) {
  const seen = new Set(base.probe.map(stable));
  const out = now.probe.filter(line => !seen.has(stable(line))).map(line => `WAKE probe ${line}`);
  // #802：基準有待辦候選又被全機上限擋著，之後名額空出（帳本合計 total >= cap → total < cap）要喚醒；仍滿、只是組成變了不算。
  if (base.capacity && now.capacity && base.probe.some(line => CANDIDATE.test(line)) && base.capacity.total >= base.capacity.cap && now.capacity.total < now.capacity.cap) {
    out.push(`WAKE capacity ${now.capacity.total}/${now.capacity.cap}`);
  }
  if (base.gates !== now.gates) out.push(`WAKE gates ${GATES}`);
  if (base.integration !== now.integration) out.push(`WAKE integration ${base.integration.slice(0, 7) || 'none'} ${now.integration.slice(0, 7) || 'none'}`);
  return out;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.error) {
    process.stderr.write(`${options.error}\n${USAGE}\n`);
    return 2;
  }
  const streak = readStreak(options.checkout);
  const maxWaitMs = options.maxWaitMs * 2 ** Math.min(streak, MAX_DOUBLINGS);
  const deadline = Date.now() + maxWaitMs;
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
    const now = snapshot(options);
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
    const wake = wakeLines(base, now);
    if (wake.length) {
      writeStreak(options.checkout, 0);
      process.stdout.write(wake.map(line => `${line}\n`).join(''));
      return 0;
    }
  }
  writeStreak(options.checkout, streak + 1);
  process.stdout.write(`IDLE_TIMEOUT ${maxWaitMs / 1000}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
