#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// /issue-pilot coordinator 交接給乾淨的 session：達到 adapter Pilot Defaults 的交接條件時，舊 session 在安全點呼叫它，自己就此退役。
// setup-workflow 正本，合併 ron-skills 與 spay2 兩邊的版本（#57）；`.scratch/pilot/` 的 coordinator、sessions.md 照 issue-pilot 的 PILOT-STORE.md 讀寫。
// pilot 的狀態都在 `.scratch/pilot/` 與批次 checkpoint，新 session 從磁碟接手，不需要舊 context。
// 步驟：確認 `.scratch/pilot/coordinator` 的 pid 是呼叫者 → 有 `--held-check` 時確認整合分支沒有合併進行中 → 有 `--to` 時找出對象分頁
//   → 改寫為 handoff 行（不含 `pid ` 欄，新 session 視為無人占用）
//   → 沒有 `--to`：記下主 checkout 現有的分頁 → orca-session-split 在主 checkout 新開分頁 `issue-pilot coordinator` 跑 claude 並送出 `/loop /issue-pilot`
//     （標題前面由 orca-session-split 加上「處理中｜」；create 失敗時依快照與標題找回已開的分頁關掉）；有 `--to`：orca-session-send 把 `/loop /issue-pilot` 送給既有 session
//     新開分頁時，主 checkout 的 adapter（Pilot 段與它連到的檔，同 pilot-probe.mjs 的 pilotFiles）宣告 `Coordinator model: <model id>` 就跑 `claude --model <model id>`，
//     沒宣告跑裸 `claude`；宣告值不只英數字與 `._-`，或宣告了不同的值，stderr 印 `WARN coordinator-model-invalid <值>` 或 `WARN coordinator-model-conflict <值>…`，照裸 `claude` 交接
//     （不 STOP：宣告寫錯不該擋住交接，舊 coordinator 的 context 已經到上限）。`--to` 交給既有 session，不換模型。
//   → 等新 session 把 `pid ` 行寫進 coordinator 檔，才算交接完成，這時在 `sessions.md` 附加 handoff 行、在 stderr 提醒停掉 watcher。
//     等滿 WAIT_MS 還沒登記時先讀接手分頁的畫面（`terminal read --screen`，步驟上限 ORCA_STEP_MS）：畫面顯示 Claude 還在跑（`esc to interrupt`
//     或工作中的 spinner，同 orca-session-send.mjs 判斷送達的那組）就用同一個 WAIT_MS 再等一次（不超過總預算，留兩個步驟上限給讀畫面與關分頁），
//     不關、不重開分頁；延長最多一次。高負載下新 session 跑到登記常超過 5 分鐘，舊碼直接 STOP 並關分頁，畫面跟著消失、看不出原因（#819，investing#823）。
//     等待期間每個輪詢週期也查接手分頁的 status（`terminal read`，步驟上限同讀畫面；查詢失敗或逾時視同還活著）：已 exited 而還沒登記時，
//     關掉這次開的分頁、在同一次總預算內重開一次（剩餘預算要夠 CREATE_MS 加兩個步驟上限；有 `--held-check` 時重開前再查一次，合併中就照它 STOP），重新等 WAIT_MS
//     （重開吃掉預留、重新等的時間算成 0 時也先查一次 status）；重開的分頁也 exited、
//     預算不夠或 `--to` 的既有 session exited（不重開、不關）就 STOP tab-exited，不等滿 WAIT_MS（#962，investing#1001）。
// 任一步失敗就還原 coordinator 檔、關掉這次開的分頁（`--to` 的既有 session 不關）並 STOP，舊 session 照常繼續當 coordinator（新分頁若留著，`/loop` 之後仍可能接手，變成兩個 coordinator）。
// 沒有 coordinator 檔也是 STOP not-coordinator。
// 總時間有上限：Bash 工具最多等 600 秒，被殺就來不及還原，所以預算到了（STOP timeout）或收到 SIGTERM、SIGINT（STOP signal <名稱>）都中止進行中的步驟（terminal create 例外，見 BUDGET_MS）、走同一條還原路徑，
// 最壞在 540 秒內結束。因此全程用 async：同步等待會擋住訊號處理。
//
// 用法：node scripts/pilot-handoff.mjs --session <舊 session id> --pid <舊 CLAUDE_PID> --reason <原因> [--to <name|handle>] [--held-check <指令>]
//   --to          交給已經開著的 session：本 repo 任一 worktree 上 handle 相同，或標題去掉分頁狀態前綴與 `[類別] ` 後相同的分頁，不開新分頁。
//                 標題比對 Orca 的自動標題與 tab-state.mjs 記錄的標題（Orca 讀不回 rename 設的標題）。
//   --held-check  adapter 指定的「整合分支合併進行中」檢查，在主 checkout 以 shell 執行：exit 0 合併中、1 沒有、其他無法判斷；沒帶就不檢查。
// stdout 最後一行：HANDED_OFF <terminal handle> [name <name>]（name 是接手 session 經 pilot-register 寫進 coordinator 檔的 `name` 欄，沒有就省略），或 STOP <原因>（not-coordinator、held-merge、held-check、to-not-found、to-ambiguous、to-self、
//   create、tui-timeout、send、orca、pid-timeout、tab-exited、timeout、signal）。
//   `orca` 逾時時帶出步驟與已花時間：`STOP orca timeout terminal list 10003ms`（#535）；單獨的 `STOP timeout` 是總預算。
//   `tui-timeout` 時 stderr 先印新分頁關掉前的畫面尾巴 `SCREEN_TAIL <handle>`（或 `SCREEN_TAIL_UNAVAILABLE`，#536）。
//   `pid-timeout` 的完整寫法是 `STOP pid-timeout <handle> screen <尾巴>`：<尾巴> 是關分頁前最後讀到的畫面（screenTail），讀不到時是 `unavailable`（#819）。
//   `tab-exited` 的完整寫法是 `STOP tab-exited <handle>`：<handle> 是最後一個 exited 的接手分頁；新分頁 exited 時先重開一次，重開的也 exited、剩餘預算不夠重開或 `--to` 的對象 exited 時印（#962）。
//   HANDED_OFF 行由 claude-hook-tab-state.mjs（旁邊的正本）的 DEFAULT_TRIGGERS['pilot-handoff'] 以 regex 逐行比對，把舊 coordinator 分頁切成待 Retro；
//   改這行的格式時一起改那裡的 regex 與 claude-hook-tab-state.test.mjs（#440）。
// stderr：交接完成時提醒停掉本 session 的 watcher；Coordinator model 宣告寫錯時的 WARN（見上）。
// exit：0 交接完成；4 STOP；2 用法錯誤或沒有 ORCA_CLI_COMMAND；1 其他失敗。
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { SPINNER, orca, sendToSession } from './orca-session-send.mjs';
import { ADAPTER, pilotFiles, pilotSection } from './pilot-probe.mjs';
import { MODEL_ID, openSession } from './orca-session-split.mjs';
import { recordLaunchPrompt, recordedTitle, sameTopic, withState } from './tab-state.mjs';

const USAGE = '用法：node scripts/pilot-handoff.mjs --session <id> --pid <pid> --reason <原因> [--to <name|handle>] [--held-check <指令>]（需要 ORCA_CLI_COMMAND）';
export const LOOP_COMMAND = '/loop /issue-pilot';
export const TITLE = '[維運] issue-pilot coordinator';

/** 新 session 啟動、TUI 就緒後跑完 /issue-pilot 的 Entry 才寫 pid 行；送達後最多等 5 分鐘（仍受總預算限制）。 */
const WAIT_MS = Number(process.env.PILOT_HANDOFF_WAIT_MS || 300000);
const POLL_MS = Number(process.env.PILOT_HANDOFF_POLL_MS || 5000);

/**
 * 總預算 510 秒，到了就中止。create 不被預算中止（殺掉它，Orca 可能已開好分頁卻沒回 handle，就關不掉），
 * 只受自己的上限：預設 90 秒（WSL 上常超過 10 秒）。其他每步 Orca 呼叫預設最多 10 秒。
 * create 前只有一次快照 list，不會撞上預算；預設值下最壞是預算 510 秒加還原時關分頁 10 秒，低於 540 秒。
 */
const BUDGET_MS = Number(process.env.PILOT_HANDOFF_BUDGET_MS || 510000);
const CREATE_MS = Number(process.env.PILOT_HANDOFF_CREATE_MS || 90000);
const ORCA_STEP_MS = Number(process.env.PILOT_HANDOFF_STEP_MS || 10000);

/** 本 repo 每個 worktree 的路徑；第一個是主 checkout，從任何 worktree 呼叫都指回同一處。 */
function worktrees() {
  const result = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git worktree list 失敗：${result.stderr.trim()}`);
  return result.stdout.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length));
}

/** coordinator 行的 `name` 欄（pilot-register 寫在行尾）；沒有時傳回 undefined。 */
const nameOf = text => text.match(/   name (.+)$/m)?.[1].trim() || undefined;

/**
 * adapter 文字裡的 `Coordinator model: <model id>` 宣告（值可以包在反引號裡）：沒宣告時 `{}`；
 * 合法時 `{ model }`；不合法（不只英數字與 `._-`）或宣告了不同的值時 `{ warn }`，呼叫者照裸 `claude` 開。
 */
export function declaredModel(text) {
  const values = [...new Set([...String(text ?? '').matchAll(/\bCoordinator model:[ \t]*`?([^\s`]*)/g)].map(match => match[1]))];
  if (!values.length) return {};
  if (values.length > 1) return { warn: `coordinator-model-conflict ${values.join(' ')}` };
  return MODEL_ID.test(values[0]) ? { model: values[0] } : { warn: `coordinator-model-invalid ${values[0] || '(空白)'}` };
}

/** 主 checkout 的 adapter 的 Pilot 段與它連到的檔宣告的後繼 coordinator 模型（declaredModel）；檔案不在就當沒宣告。 */
export function coordinatorModel(main) {
  const read = file => (existsSync(join(main, file)) ? readFileSync(join(main, file), 'utf8') : '');
  const adapter = read(ADAPTER);
  return declaredModel([pilotSection(adapter), ...pilotFiles(adapter).map(read)].join('\n'));
}

/** waitNewCoordinator 的結果：接手分頁已結束（status exited）而 coordinator 檔仍沒有新的 pid 行。 */
const EXITED = Symbol('exited');

/** coordinator 檔裡別人的 `pid ` 行；沒有時傳回 null。 */
function newOwner(file, pid) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const owner = text.match(/^pid (\d+)\b/m)?.[1];
  return owner && owner !== pid ? text : null;
}

/**
 * 等 coordinator 檔出現別人的 `pid ` 行，最多 `ms`，傳回當時的檔案內容；逾時傳回 null，中止時丟出 AbortError。
 * 有 `exited`（查分頁 status 的函式，參數是這次查詢的時間上限）時每個輪詢週期也查一次（`ms` 是 0 也查一次）：分頁已結束、重讀 coordinator 檔仍沒登記就傳回 EXITED（#962）。
 * 查詢與 sleep 都不超過這次等待剩下的時間：查 status 吃掉的時間不能把等待拉長到撞上總預算，否則 pid-timeout 會變成 timeout（#962 審查 r1）；
 * 週期從讀 coordinator 檔算起，查詢花掉的時間從這一週期的 sleep 扣掉，不疊加在 POLL_MS 上（#962 審查 r2）。
 */
async function waitNewCoordinator(file, pid, signal, ms, exited) {
  const deadline = Date.now() + ms;
  for (let first = true; ; first = false) {
    const cycle = Date.now();
    const taken = newOwner(file, pid);
    if (taken) return taken;
    // 第一個週期一定查一次 status（上限至少 ORCA_STEP_MS，仍受總預算限制）：重開吃掉預留、`ms` 算成 0 時，exited 的分頁才不會報成 pid-timeout（#962 審查 r4）。
    if (exited && (first || Date.now() < deadline) && await exited(Math.max(deadline - Date.now(), first ? ORCA_STEP_MS : 0))) return newOwner(file, pid) ?? EXITED;
    if (Date.now() >= deadline) return null;
    await sleep(Math.max(0, Math.min(cycle + POLL_MS, deadline) - Date.now()), undefined, { signal });
  }
}

/**
 * 分頁的 status 是 `exited`（`terminal read` 的 `terminal.status`，同 pilot-probe、pilot-watch 的判斷）；查詢失敗或逾時視同還活著，傳回 false（#962）。
 * 上限同 readScreen，也不超過 `limit`（這次等待剩下的時間）；`signal` 中止時照樣丟出，STOP 原因才是 timeout／signal。
 */
async function tabExited(cli, handle, signal, deadline, limit) {
  const ms = Math.min(ORCA_STEP_MS, deadline - Date.now() - 1000, limit);
  if (ms <= 0) return false;
  try {
    return (await orca({ cli, signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) }, 'terminal', 'read', '--terminal', handle)).terminal?.status === 'exited';
  } catch (error) {
    if (signal.aborted) throw error;
    return false;
  }
}

/**
 * 接手分頁的畫面（`terminal read --screen` 的 tail，拆成單行）；讀不到（失敗、步驟逾時）傳回 null。
 * `signal` 中止（總預算、SIGTERM、SIGINT）時照樣丟出，走 STOP 的原路：吞掉的話，接著重讀到 pid 行會回 HANDED_OFF（#819 驗證輪）。
 * 上限是 ORCA_STEP_MS 與「總預算剩下的時間減 1 秒」的較小值：讀到預算用完，STOP 原因會被蓋成 `timeout`，pid-timeout 的診斷就丟了（#819 審查 r2）。
 */
async function readScreen(cli, handle, signal, deadline) {
  const ms = Math.min(ORCA_STEP_MS, deadline - Date.now() - 1000);
  if (ms <= 0) return null;
  try {
    const { tail = [] } = (await orca({ cli, signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) }, 'terminal', 'read', '--terminal', handle, '--screen')).terminal ?? {};
    return tail.flatMap(line => String(line).split('\n'));
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

/** 畫面顯示 Claude 還在跑：保守子集，只認 `esc to interrupt` 與工作中的 spinner；閒置提示列、對話框、shell 都不算（#819）。 */
const stillRunning = lines => lines.some(line => line.includes('esc to interrupt') || SPINNER.test(line));

/** STOP pid-timeout 的畫面尾巴：最後 5 行非空行、行內空白壓成一格、以 ` ⏎ ` 連成一行，截到 200 字元；沒有非空行時是 `unavailable`。 */
export function screenTail(tail) {
  const lines = tail.flatMap(line => String(line).split('\n')).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return [...lines.slice(-5).join(' ⏎ ')].slice(0, 200).join('') || 'unavailable';
}

/** 主 checkout 目前的 Orca 分頁。 */
async function listTerminals(cli, main) {
  return (await orca({ cli, signal: AbortSignal.timeout(ORCA_STEP_MS) }, 'terminal', 'list', '--worktree', `path:${main}`)).terminals;
}

/** 關掉分頁；失敗時傳回附在 STOP 原因的說明，成功傳回空字串。 */
async function closeTerminal(cli, handle) {
  try {
    await orca({ cli, signal: AbortSignal.timeout(ORCA_STEP_MS) }, 'terminal', 'close', '--terminal', handle);
    return '';
  } catch (error) {
    return `（關閉 ${handle} 失敗：${error.message}，請手動關掉）`;
  }
}

/**
 * create 失敗（含逾時被殺）時，Orca 可能已開好分頁卻沒回 handle：關掉快照之後才出現、標題是 TITLE 的分頁。
 * 標題相同的既有分頁（例如前次 handoff 開出的現任 coordinator）不碰；新出現但標題不同的（Claude 啟動後會改標題，也可能是人剛開的）
 * 不關，傳回附在 STOP 原因的說明。用標題找有兩個漏洞：分頁已被 Claude 改名，或 create 被殺時 Orca 還沒建好、list 看不到；
 * 所以 create 是被中止而這裡沒關掉任何分頁時，一律提醒人去確認。
 */
async function closeOrphans(cli, main, before, aborted) {
  const remind = `（請確認有沒有留下標題 ${withState(TITLE, '處理中')} 或剛由 create 開出的分頁）`;
  let note = '', closed = 0;
  try {
    for (const terminal of (await listTerminals(cli, main)).filter(terminal => !before.has(terminal.handle))) {
      if (!sameTopic(terminal.title, TITLE)) { note += `（新分頁 ${terminal.handle} 標題不符，未關閉，請確認後手動關掉）`; continue; }
      const failed = await closeTerminal(cli, terminal.handle);
      note += failed;
      if (!failed) closed++;
    }
  } catch (error) {
    return `（terminal list 失敗：${error.message}）${remind}`;
  }
  return aborted && !closed ? note + remind : note;
}

/**
 * adapter 指定的「整合分支合併進行中」檢查（可選的 hook）：在主 checkout 以 shell 執行。
 * exit 0 是合併中，傳回 `held-merge <stdout>`；1 是沒有，傳回空字串；其他 exit code 無法判斷，傳回 `held-check exit <code>`（被訊號殺掉時是 `held-check signal <名稱>`）。
 */
async function heldMerge(command, main, signal) {
  const child = spawn(command, { cwd: main, shell: true, stdio: ['ignore', 'pipe', 'inherit'], signal });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  const [status, killed] = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (...end) => resolve(end)); });
  if (status === 0) return `held-merge ${stdout.trim().split('\n').join(' / ')}`.trim();
  if (status === 1) return '';
  return status === null ? `held-check signal ${killed}` : `held-check exit ${status}`;
}

/**
 * `--to` 的對象：本 repo 任一 worktree 上 handle 與 `to` 相同，或自動標題、記錄的標題與 `to` 是同一主題（sameTopic）的分頁（別的 repo 同名分頁不算）。
 * 傳回 `{ handle }`，或 `{ stop }`：to-not-found、to-ambiguous（附各 handle）、to-self（只對到呼叫者自己的分頁，或 coordinator 檔裡自己的名字；同時對到自己與別人時排除自己）。
 */
async function resolveTarget(cli, paths, to, { self, name }, signal) {
  if (to === name || sameTopic(to, name)) return { stop: `to-self ${to}` };
  const { terminals } = await orca({ cli, signal: AbortSignal.any([signal, AbortSignal.timeout(ORCA_STEP_MS)]) }, 'terminal', 'list');
  const all = terminals.filter(terminal => paths.includes(terminal.worktreePath)
    && (terminal.handle === to || sameTopic(terminal.title, to) || sameTopic(recordedTitle(terminal.handle), to)));
  if (!all.length) return { stop: `to-not-found ${to}` };
  // 新開的 coordinator 分頁標題都相同，交接雙方因此同主題：先排除自己，再判斷 ambiguous。
  const matches = all.filter(terminal => terminal.handle !== self);
  if (!matches.length) return { stop: `to-self ${to}` };
  if (matches.length > 1) return { stop: `to-ambiguous ${to} ${matches.map(terminal => terminal.handle).join(' ')}` };
  return { handle: matches[0].handle };
}

/** `signal` 中止時（reason 為 `timeout` 或 `signal <名稱>`）進行中的步驟丟錯，STOP 原因改用 reason。 */
async function handoff(cli, paths, { session, pid, reason, heldCheck, to, deadline }, signal) {
  const [main] = paths;
  const file = join(main, '.scratch/pilot/coordinator');
  const original = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (!new RegExp(`^pid ${pid}\\b`, 'm').test(original)) return `STOP not-coordinator ${original.trim().split('\n').join(' / ')}`;
  // 整合分支合併進行中時交接，新 coordinator 會在半途接手；coordinator 檔還沒動，STOP 不必還原。
  if (heldCheck) {
    try {
      const held = await heldMerge(heldCheck, main, signal);
      if (held) return `STOP ${held}`;
    } catch (error) {
      return `STOP ${signal.aborted ? signal.reason : `held-check ${error.message}`}`;
    }
  }
  let target;
  if (to) {
    try {
      target = await resolveTarget(cli, paths, to, { self: process.env.ORCA_TERMINAL_HANDLE, name: nameOf(original) }, signal);
    } catch (error) {
      return `STOP ${signal.aborted ? signal.reason : `orca ${error.message}`}`;
    }
    if (target.stop) return `STOP ${target.stop}`;
  }
  const line = `handoff   from-session ${session}   from-pid ${pid}   at ${new Date().toISOString()}   reason ${reason}\n`;
  writeFileSync(file, line);
  // 新 session 可能已寫入自己的 pid 行；只在檔案仍是本次 handoff 行時還原，不蓋掉別人。
  // `handle` 只記這次開的分頁，STOP 時關掉；`--to` 的既有 session 不是這次開的，不關。
  let handle;
  const ctx = { cli, signal };
  const stop = async cause => {
    if (signal.aborted) cause = signal.reason;
    if (handle) {
      cause += await closeTerminal(cli, handle);
    }
    if (!existsSync(file) || readFileSync(file, 'utf8') === line) writeFileSync(file, original);
    return `STOP ${cause}`;
  };
  // 開新 coordinator 分頁（交接時一次，接手分頁 exited 時再一次）：傳回 STOP 原因，成功傳回空字串。
  let before, open;
  if (!target) {
    try {
      before = new Set((await listTerminals(cli, main)).map(terminal => terminal.handle));
    } catch (error) {
      return stop(`orca ${error.message}`);
    }
    const { model, warn } = coordinatorModel(main);
    if (warn) console.error(`WARN ${warn}`);
    open = async () => {
      const opened = await openSession(ctx, { title: TITLE, prompt: LOOP_COMMAND, main, newTab: true, createSignal: AbortSignal.timeout(CREATE_MS), model });
      handle = opened.handle;
      return opened.stop ? (handle ? opened.stop : opened.stop + await closeOrphans(cli, main, before, opened.aborted)) : '';
    };
    const failed = await open();
    if (failed) return stop(failed);
  } else {
    const sent = await sendToSession(ctx, target.handle, LOOP_COMMAND);
    if (sent.stop) return stop(sent.stop);
    recordLaunchPrompt(target.handle, LOOP_COMMAND); // 新分頁由 openSession 記；Orca 的 draft 殘留這段時 tab-sweep 靠它分辨（#713）
  }
  let receiver = target?.handle ?? handle;
  let reopened = false;
  // 等新 session 登記，每個輪詢週期也查接手分頁的 status（#962）。分頁已 exited：這次開的分頁先關掉，剩餘預算還夠再做一輪 create
  // （create 不受預算中止，扣掉 CREATE_MS 與兩個步驟上限）就在同一次預算內重開一次、重新等 WAIT_MS；`--to` 的既有 session、重開過、預算不夠時
  // 丟出 `tab-exited <handle>`，由下面的 catch 走 stop() 還原。
  const wait = async ms => {
    for (;;) {
      const taken = await waitNewCoordinator(file, pid, signal, ms, limit => tabExited(cli, receiver, signal, deadline, limit));
      if (taken !== EXITED) return taken;
      if (target || reopened || deadline - Date.now() - CREATE_MS - 2 * ORCA_STEP_MS <= 0) throw new Error(`tab-exited ${receiver}`);
      reopened = true;
      const note = await closeTerminal(cli, handle);
      if (note) console.error(`tab-exited ${handle}${note}`);
      handle = undefined;
      // create 不受總預算中止：關分頁期間已中止（預算、SIGTERM）就不再開（#962 審查 r1）。
      signal.throwIfAborted();
      // 等第一個分頁期間整合分支可能開始合併：重開前重跑 `--held-check`，被擋時結果行同第一次開分頁前（held-merge／held-check），
      // 但期間已有別人登記就照常交接，不蓋掉它（#962 審查 r4）。順序同第一次開分頁：先 held-check 再拍快照，快照是 create 前最後一步，
      // closeOrphans 才不會拿 held-check 期間過期的快照關到別人剛開的分頁；held-check 前先重讀 coordinator 檔，慢的 held-check 不會把已完成的登記拖成 timeout（#962 審查 r5）。
      const early = newOwner(file, pid);
      if (early) return early;
      if (heldCheck) {
        let held;
        try {
          held = await heldMerge(heldCheck, main, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          held = `held-check ${error.message}`;
        }
        if (held) {
          const late = newOwner(file, pid);
          if (late) return late;
          throw new Error(held);
        }
      }
      // 等待期間別人可能開了同標題的分頁；重開前重拍快照，create 失敗時 closeOrphans 才不會關到它（#962 審查 r1）。
      let listFailed = '';
      try {
        before = new Set((await listTerminals(cli, main)).map(terminal => terminal.handle));
      } catch (error) {
        if (signal.aborted) throw error;
        listFailed = `orca ${error.message}`;
      }
      // 關分頁、held-check 與快照都要花時間：create 前再查一次中止，重讀 coordinator 檔（期間已有別人登記就不重開，快照失敗也照常交接），
      // 再用同一個門檻重算剩餘預算，不夠就不重開（#962 審查 r2、r3）。
      signal.throwIfAborted();
      const late = newOwner(file, pid);
      if (late) return late;
      if (listFailed) throw new Error(listFailed);
      if (deadline - Date.now() - CREATE_MS - 2 * ORCA_STEP_MS <= 0) throw new Error(`tab-exited ${receiver}`);
      const failed = await open();
      if (failed) throw new Error(failed);
      receiver = handle;
      // 重開的分頁重新等 WAIT_MS，但同延長那次一樣留兩個步驟上限給讀畫面與關分頁，pid-timeout 才不會變成 timeout（#962 審查 r2）。
      ms = Math.max(0, Math.min(WAIT_MS, deadline - Date.now() - 2 * ORCA_STEP_MS));
    }
  };
  let taken;
  try {
    taken = await wait(WAIT_MS);
    if (taken === null) {
      // 關分頁前先讀畫面：還在跑就再等一次；STOP 時附上畫面尾巴，分頁關掉後才看得出當時卡在哪（#819）。
      // 讀畫面最多花一個步驟上限，新 session 可能在這段期間登記：每次讀完都重讀 coordinator 檔（等 0 毫秒），不拿讀畫面前的結果關分頁。
      let screen = await readScreen(cli, receiver, signal, deadline);
      taken = await waitNewCoordinator(file, pid, signal, 0);
      const extra = Math.min(WAIT_MS, deadline - Date.now() - 2 * ORCA_STEP_MS);
      if (taken === null && screen && stillRunning(screen) && extra > 0) {
        taken = await wait(extra);
        if (taken === null) {
          screen = await readScreen(cli, receiver, signal, deadline);
          taken = await waitNewCoordinator(file, pid, signal, 0);
        }
      }
      if (taken === null) return stop(`pid-timeout ${receiver} screen ${screen ? screenTail(screen) : 'unavailable'}`);
    }
  } catch (error) {
    return stop(error.message);
  }
  // 契約（PILOT-STORE.md）：handoff 行只在交接完成後附加；STOP 時不記，否則照常繼續的自己會被判為已退役。
  appendFileSync(join(main, '.scratch/pilot/sessions.md'), `${new Date().toISOString()}   handoff from-session ${session} → terminal ${receiver}   reason ${reason}\n`);
  // 接手 session 經 pilot-register 寫入的 name，讓別的 session 不必另查就能 SendMessage；舊格式的 coordinator 檔沒有 name，照舊只印 handle。
  const name = nameOf(taken);
  return `HANDED_OFF ${receiver}${name ? ` name ${name}` : ''}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const options = { session: value('--session'), pid: value('--pid'), reason: value('--reason'), heldCheck: value('--held-check'), to: value('--to') };
  const cli = process.env.ORCA_CLI_COMMAND;
  const missing = ['--to', '--held-check'].some(flag => args.includes(flag) && !value(flag));
  if (!options.session || !/^\d+$/.test(options.pid ?? '') || !options.reason || !cli || missing) {
    console.error(USAGE);
    process.exit(2);
  }
  const controller = new AbortController();
  options.deadline = Date.now() + BUDGET_MS;
  const budget = setTimeout(() => controller.abort('timeout'), BUDGET_MS);
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => controller.abort(`signal ${name}`));
  try {
    const line = await handoff(cli, worktrees(), options, controller.signal);
    clearTimeout(budget);
    if (!line.startsWith('STOP')) console.error('提醒：停掉本 session 的背景 watcher 與 /loop 喚醒（ScheduleWakeup stop: true），退役後它們回報進來也沒人處理');
    console.log(line);
    process.exit(line.startsWith('STOP') ? 4 : 0);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
