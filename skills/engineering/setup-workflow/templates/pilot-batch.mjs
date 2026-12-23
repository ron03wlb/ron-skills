#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// pilot 的 batch checkpoint（PILOT-STORE.md 的 `.scratch/pilot/batch-<key>.md`）搬移成員：coordinator 不再手抄表頭與成員行（#163：三個 coordinator
// 各自用 sed、head、python 拼，抄過去的 state 還是 done，probe 又印 STAGEABLE；全員搬走的 batch 沒有固定的 current: 值）。
// 用法：node scripts/pilot-batch.mjs <checkout> move <key> <n> [--state stop]
//       node scripts/pilot-batch.mjs <checkout> park <key> <n> --after <m> [--fresh] --reason <原因>
//       node scripts/pilot-batch.mjs <checkout> unpark <n>
//       node scripts/pilot-batch.mjs <checkout> resume <key> <n> --note <text>（需要 ORCA_CLI_COMMAND）
//       node scripts/pilot-batch.mjs <checkout> accept <key> <n> <sha>
//       node scripts/pilot-batch.mjs <checkout> close-nochange <key> <n>
//       node scripts/pilot-batch.mjs <checkout> hold <key> <n> --reason <原因>
//       node scripts/pilot-batch.mjs <checkout> unhold <key> <n>
//       node scripts/pilot-batch.mjs <checkout> rehandle <key> <n> [<handle>]（需要 ORCA_CLI_COMMAND）
//       node scripts/pilot-batch.mjs <checkout> gone <key> <n>（需要 ORCA_CLI_COMMAND）
//   move   把 batch-<key> 的成員 #n 搬到 batch-<n>.md：表頭（標題換成 `# batch <n>`、current:、integration:）與成員行照抄，
//          `--state stop` 時新行的 state 寫 stop、candidate 清空；舊行的 state 改成 `moved batch-<n>`，其他格不動。成員最後一行 `resumed:`（見 resume）與它的每一行 `postland:`（#502）也抄到新檔；`held:` 行（見 hold）在新列是 stop 時抄過去，舊檔的移除。
//          沒帶 --state、成員是 running、有 ORCA_CLI_COMMAND 時（#437：watcher 已印 DONE、Probe 還沒寫回就搬，新列仍是 running，pilot-land 只會 STOP member running），
//          拿鎖前先讀該列 handle 的畫面最後一個結果行（pilot-probe 的 resultMatch；就是 resumed 記下的那一行時不算）：`DONE <n> <sha>` 的 sha 是成員分支（branch 欄）在 checkout 的 HEAD 時
//          新行寫 done＋完整 SHA，不是 HEAD 或分支不存在時 `STOP <n> unapplied-result <結果行>`、不動檔（先查清楚或跑 pilot-probe.mjs --apply）；`STOP <n> <cause>` 寫 stop、candidate 不動。
//          讀不到畫面時 stderr 印 `WARN move <n> orca <錯誤>`，照舊搬成 running。
//   park   同 move，但新行的 state 寫 `parked after #<m>`、candidate 保留，表格下方加一行 `parked: after #<m> <time> <原因>`；
//          成員要是 done（暫緩已完成、等 #m 先合入的成員）。<key> 就是 <n> 時就地改 state，不搬；這時 batch 要只有它一個成員。
//          `--fresh`（#482：等 #m 合入後要 fresh 重派、不該 unpark 再 stage 的成員）讓 state 寫成 `parked after #<m> fresh`，Probe 對它印 UNPARK_FRESH 而不是 UNPARK。
//          就地 park 也收已是 `parked after #<k>[ fresh]` 的成員（#469：不必先 unpark，中間不會有一瞬間是 done）：改寫 state 與最後一行 `parked:`，
//          印 `PARKED_MEMBER <n> after #<m> (was #<k>)`；after 與 fresh 都沒變時當作重跑，不寫檔。
//   unpark 把 batch-<n>.md 裡 `parked after #<m>` 的成員 #n 改回 done（probe 印 UNPARK <n> 之後），candidate 不動。
//   resume 請停下的 worker 繼續（#356）：batch-<key> 的成員 #n 要是 stop 或 done。先讀該列 handle 的畫面，記下最後一個結果行（`DONE <n> <sha>`／`STOP <n> <cause>`，
//          pilot-probe 的 resultMatch；畫面上沒有時往回讀累積輸出，同 pilot-probe 的 scrollbackMatch，#643 第 1 項），再以 orca-session-send 的 sendToSession 送 --note（等 tui-idle、讀畫面確認送達；不用 --wait-submit，WSL 上它常不送出）。
//          送達後才在鎖內改列：state running、candidate 清空、started 設為現在，表格下方加 `resumed: #<n> <time> <那一行|->`；
//          列要從開始到寫入都沒被改寫（#994）：讀完畫面後與每次真正送出之前重驗，不符時 `STOP <n> state <state>`／`STOP <n> changed`，note 沒送出。
//          送達後鎖內重檢失敗（`STOP <n> delivered …`）或等鎖逾時（CHECKPOINT_LOCKED，resume 只在送達後才拿鎖）時檔案不動，但 note 已送到：不要重跑（會再送一次），手動改列。
//          記下的那一行與比對時都經 pilot-probe 的 resultText 去掉 `│` 之後的側欄（同一行在畫面與累積輸出裡側欄尾巴不同）。
//          Probe 與 pilot-watch 讀到最後一個結果行就是它時不算結果（畫面或累積輸出殘留的舊 STOP／DONE 不再被 --apply 寫回），之後出現的新結果行照常寫回。
//   accept 採用 worker 已回報的 candidate（#338 第 1 項：coordinator 代決 STOP decision、選了候選的做法）：成員要是 running 或 stop，
//          <sha> 要等於成員分支（branch 欄）在 checkout 的 HEAD；寫 state done、candidate 完整 SHA，Probe 下一輪照常印 STAGEABLE。
//          done 成員也收（#740：Operator 在 gate 後於同一分支補的 commit）：舊 candidate 要在 repo 裡、是新 HEAD 的祖先，才換成新完整 SHA、state 仍 done；
//          舊 candidate 不在 repo 裡或不是祖先時 `STOP <n> state done`，<sha> 不是 HEAD 時同上 `STOP <n> sha …`。
//   close-nochange 收尾 No-change decision 的成員（#744：結論無 diff、coordinator 已用 consumer 的結案指令關掉 Issue；手改成 stop 的列讓 probe 只印 MOVE、不印 STAGEABLE）：
//          成員要是 stop 或 done，state 改成 `moved nochange`，其他格與其他成員不動；probe 與 pilot-land 照既有規則略過 moved 成員，其餘成員照常 STAGEABLE。
//          已是 `moved nochange` 時重跑不寫檔、照印同一行（batch 全員 moved 卻沒關時補寫 closed moved）。
//          成員是 stop、同目錄有 pilot-stop-retro.mjs 時（#824：STOP 後直接結案的單沒有 retro），拿鎖前以它的 detect() 看成員 worktree 最後的 worker session，
//          鎖內確認這一次把成員從 stop 改成 moved nochange 時，在 CLOSED_NOCHANGE 之前多印它的一行（`STOP_RETRO <n> <session id> → <指令>` 或 `STOP_RETRO_SKIP <n> <原因>`）；結案失敗、並行或重跑（成員已不是 stop）時不印。
//          偵測拋錯時印 `STOP_RETRO_SKIP <n> error <訊息>`；結果行與 exit code 都和沒有偵測時相同。
//   hold   記下 stop 成員停住的原因（#765：暫緩、資料等，blocker 全關也不能重派）：表格下方寫（已有時覆寫）一行 `held: #<n> <time> <原因>`，Probe 對它不印 UNBLOCKED。
//   unhold 刪掉那一行；沒有時不寫檔、照印同一行。成員被 move、accept、resume（與 pilot-dispatch 重派）、close-nochange 離開 stop 時那一行也隨之移除。
//   rehandle 分頁還在、handle 換掉的成員（#994：重開機後 Orca 換掉全部 handle）：成員要是 running、stop 或 done，該列的 handle 已失效（terminal_handle_stale），
//          worktree 裡剛好一個分頁是 agent session（pilot-probe 的 locateAgent；空 shell 不算），給了 <handle> 時還要就是它。只改 handle 格、state 不動，
//          表格下方寫一行 `rehandled: #<n> <time> <舊 handle> -> <新 handle>`：這一行的新 handle 等於列上的 handle 時，resume 也收 running 的成員（session 重開後多半停著等輸入），送達後刪掉它。
//          resume 這種 running 成員時，新畫面的結果行不是 resumed 記下的那一行，或有 watch 存下的結果，就 `STOP <n> unapplied-result <結果行>`、不送（先跑 pilot-probe.mjs --apply）；送出期間才存下時是 `STOP <n> delivered unapplied-result <結果行>`。
//   gone   worker 已不在的 running 成員（#994）：worktree 確實不存在而且 handle 已失效時，state 寫 stop，其他格不動（已是 stop 時不寫檔）；要接著做就重派。<n> 也收請求 batch 的 `req-<n>`（rehandle、resume 同）。
//   rehandle、gone 在鎖內重驗列、worktree、已存下的結果與 handle 才寫；寫完以整個 repo 實際在跑的成員數（pilot-probe 的 countRunning，同 Probe）改寫全機帳本
//          <checkout 目錄名> 那一列，接著就能派工，不必再跑 Probe。帳本寫不進去時 stderr 印 `WARN capacity-report <原因>`、exit 1（列已改好）：修好後重跑同一行，它不再改列、只補帳本。
//   搬完舊 batch 的成員全是 moved 時，把 `current:` 寫成 `closed moved`（重跑已做完的 move 也補寫，pilot-dispatch --fresh 共用同一個函式，#205；close-nochange 同）。
// stdout：`MOVED <key> <n> batch-<n>`，舊 batch 因此關閉時行尾加 ` closed`，照畫面結果行寫了新列時前面多一行 `APPLIED <n> done <完整 sha>` 或 `APPLIED <n> stop`；park 就地改時印 `PARKED_MEMBER <n> after #<m>`（改寫已 parked 的成員時加 ` (was #<k>)`）；`UNPARKED <n>`；
//   `RESUMED <key> <n>`；`ACCEPTED <key> <n> <完整 sha>`（done 成員換 candidate 時加 ` (was <舊 sha>)`）；`CLOSED_NOCHANGE <key> <n>`（batch 因此關閉時行尾加 ` closed`）；`HELD_MEMBER <n> <原因>`；`UNHELD <n>`；
//   `REHANDLED <key> <n> <舊 handle> -> <新 handle>`、`GONE <key> <n>`，兩者之後各接一行 `REPORTED <repo> <running> <合計>/<上限>`。
//   重跑已做完的 move／park 照樣印同一行（中斷在寫新檔與改舊行之間時只補完舊行，目標檔已有這個成員就不重寫）。
//   重跑以目標檔已有這個成員為準，不核對那一列的 state（probe --apply 可能已改過它）：中斷後要換成另一個子命令或 --state 時，先看目標檔。
//   STOP（檔案不動）：`STOP <key> missing`（沒有 batch-<key>.md）、`STOP <n> rows <列數>`（成員列不是剛好一列）、`STOP <n> same-batch`（move 的 <key> 就是 <n>）、
//   `STOP <n> members <數目>`（就地 park 的 batch 還有別的成員）、`STOP <n> state <state>`（park 的成員不是 done（就地 park 也收 parked）、unpark 的不是 parked、move／park 的成員已移到別處）、`STOP <n> target batch-<n>.md`（目標檔已存在卻沒有這個成員）、
//   `STOP <n> unapplied-result <結果行>`（move 見上）、`STOP <n> state missing`（resume／accept／close-nochange／hold／unhold 的成員不在 batch 裡）、hold 的成員不是 stop、resume／close-nochange 的不是 stop／done 或 accept 的不是 running／stop／done 時 `STOP <n> state <state>`（accept 的 done 成員見上）、
//   `STOP <n> orca <錯誤碼>`／`STOP <n> send <handle>`／`STOP <n> tui-timeout <handle>`（resume 讀不到畫面或沒送達；tui-timeout 的就緒由 Orca 的 tui-idle 判斷，本 repo 不重判，#593）、`STOP <n> sha <分支 HEAD|missing>`（accept 的 SHA 不是分支 HEAD、分支不存在）、`STOP <n> delivered <原因>`（resume 送達 note 後鎖內重檢失敗，例如 `delivered state running`：note 已送到，不要重跑）。
//   rehandle、gone 另有 `STOP <n> handle-live <handle>`（該列的 handle 還有效）、`STOP <n> handle missing`（該列沒有 handle：--unit 正在派）、`STOP <n> worktree <present|gone|unknown> <路徑>`、
//   `STOP <n> <no-agent|many-agents|unreadable-tab> [<handle>=<kind>...]`、`STOP <n> list <錯誤>`、`STOP <n> agent <handle>`（唯一的 agent 分頁不是給的 <handle>）、
//   `STOP <n> changed`（讀分頁期間該列已被改寫；resume 等 Orca 期間列被改寫而 state 沒變時同，note 已送出時是 `STOP <n> delivered changed`）、`STOP <n> orca <錯誤>`、`STOP <n> unapplied-result <結果行>`（running 成員已有存下的結果，先跑 pilot-probe.mjs --apply）。
//   讀改寫都在 batch-<key>.md 與 batch-<n>.md 的 checkpoint 鎖內（lib/pilot-store.mjs 的 withCheckpointLock，#345）：逾時印 `CHECKPOINT_LOCKED <lock> <持鎖內容>`，什麼都沒寫。
// exit：0 成功；1 rehandle、gone 的帳本寫不進去（見上）；4 STOP；3 CHECKPOINT_LOCKED；2 用法錯誤（--reason 不能空白、含換行、三個連續空白或 `|`；--note 不能空白或含換行；resume、rehandle、gone 沒有 ORCA_CLI_COMMAND；accept 的 <sha> 不是 7–40 碼十六進位）。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closeIfAllMoved, dropHeld, exitIfLocked, heldLine, isField, now, requestBatchKey, storeDir, tableCells, usage, withCheckpointLock, writeCheckpoint } from './lib/pilot-store.mjs';
import { orca, orcaResult, sendToSession } from './orca-session-send.mjs';
import { ledgerPath, report } from './pilot-capacity.mjs';
import { HANDLE_STALE, agentScreen, countRunning, locateAgent, parseBatch, resultMatch, resultText, savedResult, screenLines, scrollbackMatch, worktreePresence } from './pilot-probe.mjs';

const USAGE = '用法：node scripts/pilot-batch.mjs <checkout> move <key> <n> [--state stop] | <checkout> park <key> <n> --after <m> [--fresh] --reason <原因> | <checkout> unpark <n>'
  + ' | <checkout> resume <key> <n> --note <text> | <checkout> accept <key> <n> <sha> | <checkout> close-nochange <key> <n>'
  + ' | <checkout> hold <key> <n> --reason <原因> | <checkout> unhold <key> <n>'
  + ' | <checkout> rehandle <key> <n> [<handle>] | <checkout> gone <key> <n>';
/** rehandle、gone 在鎖內每次讀 Orca 的上限：最多讀兩次，要低於別人等 checkpoint 鎖的 10 秒。 */
const ORCA_MS = Number(process.env.PILOT_BATCH_ORCA_MS || 4000);
/** 鎖外讀分頁的上限：rehandle 找 agent 分頁、改列之後重數帳本各算一次；重數到上限時還沒讀到的成員照在跑計入。 */
const COUNT_MS = Number(process.env.PILOT_BATCH_COUNT_MS || 60000);

class Stop extends Error {}

/** 讀 batch 檔成行陣列；`rows(n)` 是成員 #n 的列號，請求 batch 的 `-` 列以 `req-<n>` 當號碼。 */
function load(file) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const request = requestBatchKey(text);
  const rows = n => lines.flatMap((line, i) => (tableCells(line).length >= 8 && (tableCells(line)[0] === n || (tableCells(line)[0] === '-' && n === request)) ? [i] : []));
  return { lines, rows };
}

/** 成員 #n 唯一的那一列號；不是剛好一列時 STOP。 */
function onlyRow(batch, n) {
  const rows = batch.rows(n);
  if (rows.length !== 1) throw new Stop(`${n} rows ${rows.length}`);
  return rows[0];
}

/** 成員 #n 的 `rehandled:` 行（#994）；`rehandled(text, n)` 是最後一行的 `{ from, to }`（舊、新 handle），沒有時 undefined。 */
const rehandledLine = n => new RegExp(`^rehandled: #${n} \\S+ (?<from>\\S+) -> (?<to>\\S+)\\n?`, 'gm');
const rehandled = (text, n) => [...text.matchAll(rehandledLine(n))].at(-1)?.groups;

/** 把一列的 state（與給了的 candidate、started）換掉，其他格的 byte 不動；`split('|')` 的第 5、7、8 段是 started、state、candidate。 */
function setCells(line, state, candidate, started) {
  const parts = line.split('|');
  parts[7] = ` ${state} `;
  if (candidate !== undefined) parts[8] = candidate ? ` ${candidate} ` : ' ';
  if (started !== undefined) parts[5] = ` ${started} `;
  return parts.join('|');
}

const isMember = line => tableCells(line).length >= 8 && /^\d+$/.test(tableCells(line)[0]);
const stateOf = line => tableCells(line)[6];
const isMoved = line => /^moved\b/.test(stateOf(line));

/** `ref` 在 checkout 解析出的完整 SHA，解析不到時空字串。 */
function rev(checkout, ref) {
  const result = spawnSync('git', ['-C', checkout, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

/**
 * move 前在鎖外讀 running 成員的畫面（#437）：傳回最後一個結果行（pilot-probe 的 resultMatch），resume 記下的舊結果行不算。
 * 成員不是剛好一列 running、沒有 ORCA_CLI_COMMAND 時 undefined；讀不到畫面時 stderr 印 `WARN move <n> orca <錯誤>`，也是 undefined（照舊搬）。
 */
async function screenResult(pilot, key, n) {
  const cli = process.env.ORCA_CLI_COMMAND;
  const file = join(pilot, `batch-${key}.md`);
  if (!cli || !existsSync(file)) return undefined;
  const source = load(file);
  const rows = source.rows(n);
  if (rows.length !== 1 || stateOf(source.lines[rows[0]]) !== 'running') return undefined;
  let tail;
  try {
    tail = (await orca({ cli }, 'terminal', 'read', '--terminal', tableCells(source.lines[rows[0]])[3], '--screen')).terminal?.tail ?? [];
  } catch (error) {
    console.error(`WARN move ${n} orca ${error.message}`);
    return undefined;
  }
  const resumed = source.lines.map(line => line.match(new RegExp(`^resumed: #${n} \\S+ (.*)$`))?.[1]).filter(Boolean).at(-1);
  const match = resultMatch(tail, n);
  return match && match.line !== (resumed && resultText(resumed)) ? match : undefined;
}

/**
 * move 與 park 的搬移：`state` 是新行的 state，`candidate` 給了就換掉 candidate 格，`note` 是加在新檔表格下方的一行。
 * `result`（screenResult）給了、成員仍是 running 時照它寫新列：DONE 的 sha 要是成員分支在 `checkout` 的 HEAD，寫 done＋完整 SHA，否則 STOP unapplied-result；STOP 寫 stop。
 */
function move(pilot, key, n, { state, candidate, note, requireDone, result, checkout }) {
  const file = join(pilot, `batch-${key}.md`);
  if (!existsSync(file)) throw new Stop(`${key} missing`);
  const source = load(file);
  const i = onlyRow(source, n);
  const target = join(pilot, `batch-${n}.md`);
  const moved = `moved batch-${n}`;
  const memberState = stateOf(source.lines[i]);
  // 目標檔已有這個成員：之前的 move 寫好了新檔（之後 probe --apply 可能改過它），這次只補舊行，不重寫目標檔。
  const copied = existsSync(target) && load(target).rows(n).length === 1;
  // 重跑已做完的搬移時也補關舊 batch：#205 之前 --fresh 搬走全部成員卻沒寫 `closed moved` 的舊 batch，對任一成員重跑就關掉。
  if (memberState === moved && copied) {
    const closed = closeIfAllMoved(source.lines);
    if (closed) writeCheckpoint(file, source.lines.join('\n'));
    return `MOVED ${key} ${n} batch-${n}${closed ? ' closed' : ''}`;
  }
  if (isMoved(source.lines[i])) throw new Stop(`${n} state ${memberState}`);
  if (existsSync(target) && !copied) throw new Stop(`${n} target batch-${n}.md`);
  let applied = '';
  if (!copied) {
    if (requireDone && memberState !== 'done') throw new Stop(`${n} state ${memberState}`);
    const header = source.lines.slice(0, source.lines.findIndex(isMember)).map(line => (/^# batch /.test(line) ? `# batch ${n}` : line));
    let member = state === undefined ? source.lines[i] : setCells(source.lines[i], state, candidate);
    // watcher 已印結果、Probe 還沒寫回的 running 成員（#437）：搬過去仍是 running，pilot-land 只會 STOP member running。
    if (state === undefined && result && memberState === 'running') {
      if (result.kind === 'DONE') {
        const head = rev(checkout, `refs/heads/${tableCells(source.lines[i])[1]}^{commit}`);
        if (!head || rev(checkout, `${result.value}^{commit}`) !== head) throw new Stop(`${n} unapplied-result ${result.line}`);
        member = setCells(member, 'done', head);
        applied = `APPLIED ${n} done ${head}\n`;
      } else {
        member = setCells(member, 'stop');
        applied = `APPLIED ${n} stop\n`;
      }
    }
    // resume 記下的那一行跟著成員走（#356）：搬走的 running 成員在新檔也要忽略畫面上的舊結果行。
    const resumed = source.lines.filter(line => line.startsWith(`resumed: #${n} `)).slice(-1);
    // 換過 handle 的那一行（#994）也是：搬走之後 resume 才認得。
    const rehandles = source.lines.filter(line => line.startsWith(`rehandled: #${n} `)).slice(-1);
    // POSTLAND 指令（#502）也跟著成員走：park 之後落地的 batch 才印得出 POSTLAND_PENDING。
    const postland = source.lines.filter(line => line.startsWith(`postland: #${n} `));
    // 停住原因（#765）跟著 stop 成員走；新列不是 stop 時丟掉。
    const held = stateOf(member) === 'stop' ? source.lines.filter(line => heldLine(n).test(line)) : [];
    writeCheckpoint(target, `${[...header, member, ...resumed, ...rehandles, ...postland, ...held, ...(note ? [note] : [])].join('\n')}\n`);
  }
  source.lines[i] = setCells(source.lines[i], moved);
  const closed = closeIfAllMoved(source.lines);
  writeCheckpoint(file, dropHeld(source.lines.join('\n'), n));
  return `${applied}MOVED ${key} ${n} batch-${n}${closed ? ' closed' : ''}`;
}

/** park 的 <key> 就是 <n>：就地把 done 改成 parked、加上原因行；已 parked 的改寫 state 與最後一行 `parked:`（#469）。 */
function parkInPlace(pilot, n, after, parked, note) {
  const file = join(pilot, `batch-${n}.md`);
  if (!existsSync(file)) throw new Stop(`${n} missing`);
  const batch = load(file);
  const i = onlyRow(batch, n);
  const members = batch.lines.filter(isMember).length;
  if (members !== 1) throw new Stop(`${n} members ${members}`);
  const state = stateOf(batch.lines[i]);
  if (state === parked) return `PARKED_MEMBER ${n} after #${after}`;
  const was = state.match(/^parked after #(\d+)(?: fresh)?$/)?.[1];
  if (was) {
    batch.lines[i] = setCells(batch.lines[i], parked);
    const last = batch.lines.findLastIndex(line => line.startsWith('parked: '));
    if (last >= 0) batch.lines[last] = note;
    else batch.lines.splice(batch.lines.findLastIndex(line => line.trim()) + 1, 0, note);
    writeCheckpoint(file, batch.lines.join('\n').replace(/\n*$/, '\n'));
    return `PARKED_MEMBER ${n} after #${after} (was #${was})`;
  }
  if (state !== 'done') throw new Stop(`${n} state ${state}`);
  batch.lines[i] = setCells(batch.lines[i], parked);
  const text = batch.lines.join('\n').replace(/\n*$/, '\n');
  writeCheckpoint(file, `${text}${note}\n`);
  return `PARKED_MEMBER ${n} after #${after}`;
}

function unpark(pilot, n) {
  const file = join(pilot, `batch-${n}.md`);
  if (!existsSync(file)) throw new Stop(`${n} missing`);
  const batch = load(file);
  const i = onlyRow(batch, n);
  const state = stateOf(batch.lines[i]);
  if (!/^parked\b/.test(state)) throw new Stop(`${n} state ${state}`);
  batch.lines[i] = setCells(batch.lines[i], 'done');
  writeCheckpoint(file, batch.lines.join('\n'));
  return `UNPARKED ${n}`;
}

/** resume、accept 的成員列：batch 檔不在時 `STOP <key> missing`，沒有這個成員 `STOP <n> state missing`，state 不在 `states` 裡 `STOP <n> state <state>`。 */
function memberRow(file, key, n, states) {
  if (!existsSync(file)) throw new Stop(`${key} missing`);
  const batch = load(file);
  if (!batch.rows(n).length) throw new Stop(`${n} state missing`);
  const i = onlyRow(batch, n);
  const state = stateOf(batch.lines[i]);
  if (!states.includes(state)) throw new Stop(`${n} state ${state}`);
  return { batch, i, cells: tableCells(batch.lines[i]) };
}

/** `batch`（load 的結果）裡成員 #n 經 parseBatch 解析的樣子。 */
const memberOf = (batch, n) => parseBatch(batch.lines.join('\n')).members.find(m => m.n === n);

/** resume 收的列：stop、done，以及剛由 rehandle 換過 handle（rehandled 行的新 handle 就是列上的 handle）的 running（#994）。 */
function resumeRow(file, key, n) {
  const row = memberRow(file, key, n, ['stop', 'done', 'running']);
  const running = row.cells[6] === 'running';
  if (running && rehandled(row.batch.lines.join('\n'), n)?.to !== row.cells[3]) throw new Stop(`${n} state running`);
  return { ...row, running };
}

/**
 * resume：鎖外先檢查列、讀畫面最後一個結果行、送出 note（送達要等數十秒，不持鎖），送達後才在鎖內重讀、改列並記 resumed 行。
 * 讀完畫面後、每次真正送出之前與鎖內都重驗（check）：等待期間列被改寫或存下結果時不送、不改列；已送過一次才發現時 STOP delivered。
 * 送不出時檔案不動，重跑同一行即可。
 */
async function resume(file, key, n, note, ctx) {
  const { cells, running, batch: before, i: at0 } = resumeRow(file, key, n);
  const original = before.lines[at0];
  /** 重讀列：整列要和開始時相同，running 的列不能有存下、還沒寫回的結果；不成立時丟 Stop。 */
  const check = () => {
    const row = resumeRow(file, key, n);
    if (row.cells[6] !== cells[6]) throw new Stop(`${n} state ${row.cells[6]}`);
    if (row.batch.lines[row.i] !== original) throw new Stop(`${n} changed`);
    const member = memberOf(row.batch, n);
    requireNoResult(dirname(file), n, running && member);
    return { ...row, member };
  };
  // note 已送到：與送出前同字樣的 STOP 區分開，讀者才知道不要重跑（重跑會送兩次）。
  const delivered = ({ message }) => new Stop(`${n} delivered ${message.startsWith(`${n} `) ? message.slice(n.length + 1) : message}`);
  const handle = cells[3];
  let last;
  try {
    const { terminal } = await orca(ctx, 'terminal', 'read', '--terminal', handle, '--screen');
    last = resultMatch(terminal?.tail ?? [], n)?.line;
  } catch (error) {
    throw new Stop(`${n} orca ${error.message}`);
  }
  // 畫面上沒有時往回讀累積輸出（#643 第 1 項）：結果行已捲出畫面時記 `-`，之後 Probe 與 pilot-watch 在畫面閒置時讀累積輸出（#537），
  // 舊結果行沒有可略過的記錄就被當成新結果。讀不到累積輸出時照舊記 `-`。
  if (!last) {
    try { last = (await scrollbackMatch(ctx, handle, n))?.line; } catch { /* 照舊記 - */ }
  }
  /** 讀到最後一個結果行 `line` 之後重驗列；running 的成員還沒套用過結果：新畫面上的（watch 存下的由 check 擋），resume 之後就再也不會寫回（#994）。 */
  const checkResult = line => {
    const { member } = check();
    if (running && line && line !== member?.resumed) throw new Stop(`${n} unapplied-result ${line}`);
  };
  checkResult(last);
  // 等 TUI 就緒可達數十秒：每次真正送出之前再驗一次，列已改寫或有新結果就不送（重送前也是）。
  // 結果看 sendPrompt 剛讀到的輸出（和 draft 同一次），這裡不再等 Orca：等了 draft 就過期，可能把別人剛打的字送出去。
  let sends = 0;
  let refused;
  const guard = tail => {
    try {
      checkResult(resultMatch(screenLines(tail), n)?.line);
      sends++;
      return true;
    } catch (error) {
      refused = error;
      return false;
    }
  };
  const sent = await sendToSession(ctx, handle, note, { guard });
  if (refused) throw sends && refused instanceof Stop ? delivered(refused) : refused;
  if (sent.stop && !sends) throw new Stop(`${n} ${sent.stop}`);
  return withCheckpointLock(file, () => {
    let row;
    try {
      // 送出期間 Probe 可能把 running 列寫成 done／stop，rehandle 可能換了 handle，watch 可能存下結果：都不蓋掉（#994）。
      row = check();
    } catch (error) {
      throw error instanceof Stop ? delivered(error) : error;
    }
    // 送出過、卻沒確認送達：列沒變時照原本的原因停下，不改列。
    if (sent.stop) throw new Stop(`${n} ${sent.stop}`);
    const { batch, i } = row;
    const at = now();
    batch.lines[i] = setCells(batch.lines[i], 'running', '', at);
    writeCheckpoint(file, `${dropHeld(batch.lines.join('\n'), n).replace(rehandledLine(n), '').replace(/\n*$/, '\n')}resumed: #${n} ${at} ${last ?? '-'}\n`);
    return `RESUMED ${key} ${n}`;
  });
}

/**
 * accept：成員 running 或 stop，<sha> 要是成員分支的 HEAD；寫 done 與完整 SHA。
 * done 成員（#740：gate 後在同一分支補的 commit）另要舊 candidate 在 repo 裡、是新 HEAD 的祖先；換成新 SHA、state 仍 done，結果行加 ` (was <old>)`。
 */
function accept(checkout, file, key, n, sha) {
  const { batch, i, cells } = memberRow(file, key, n, ['running', 'stop', 'done']);
  const done = stateOf(batch.lines[i]) === 'done';
  const old = done && /^[0-9a-f]{7,40}$/.test(cells[7] ?? '') ? rev(checkout, `${cells[7]}^{commit}`) : '';
  if (done && !old) throw new Stop(`${n} state done`);
  const head = rev(checkout, `refs/heads/${cells[1]}^{commit}`);
  if (!head) throw new Stop(`${n} sha missing`);
  if (rev(checkout, `${sha}^{commit}`) !== head) throw new Stop(`${n} sha ${head}`);
  if (done && spawnSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', old, head]).status !== 0) throw new Stop(`${n} state done`);
  batch.lines[i] = setCells(batch.lines[i], 'done', head);
  writeCheckpoint(file, dropHeld(batch.lines.join('\n'), n));
  return `ACCEPTED ${key} ${n} ${head}${done ? ` (was ${old})` : ''}`;
}

/** close-nochange（#744）：stop／done 成員寫 `moved nochange`、刪掉它的 held 行，其他格不動；已是 `moved nochange` 時不寫檔（全員 moved 卻沒關時只補 closed moved，殘留的 held 行也刪）。 */
function closeNochange(file, key, n) {
  const NOCHANGE = 'moved nochange';
  const { batch, i } = memberRow(file, key, n, ['stop', 'done', NOCHANGE]);
  const changed = stateOf(batch.lines[i]) !== NOCHANGE;
  // 鎖內確認這一次才把 stop 改成 moved nochange（#824）：並行或重跑的 close-nochange 不再印 STOP retro 偵測行。
  closedStop = stateOf(batch.lines[i]) === 'stop';
  if (changed) batch.lines[i] = setCells(batch.lines[i], NOCHANGE);
  const closed = closeIfAllMoved(batch.lines);
  // 成員離開 stop，hold 記的停住原因也不再適用：留著的話 batch 檔多一行指向已收尾成員的 held。
  const before = batch.lines.join('\n');
  const after = dropHeld(before, n);
  if (changed || closed || after !== before) writeCheckpoint(file, after);
  return `CLOSED_NOCHANGE ${key} ${n}${closed ? ' closed' : ''}`;
}

/** close-nochange 之前（#824）：stop 成員交給同目錄 pilot-stop-retro.mjs 的 detect()，回一行；不是 stop、沒有那支或讀不到列時 null。 */
async function stopRetroLine(file, n, checkoutArg) {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'pilot-stop-retro.mjs');
  if (!existsSync(script) || !existsSync(file)) return null;
  const batch = load(file);
  const rows = batch.rows(n);
  if (rows.length !== 1 || stateOf(batch.lines[rows[0]]) !== 'stop') return null;
  try {
    const { detect } = await import(pathToFileURL(script).href);
    return detect({ checkout: resolve(checkoutArg), worktree: tableCells(batch.lines[rows[0]])[2], n, checkoutArg });
  } catch (error) {
    return `STOP_RETRO_SKIP ${n} error ${String(error.message).split('\n')[0]}`;
  }
}

/** 結案後重確認偵測行（#824，STOP_RETRO 與帶 session 的 SKIP 都算）：等鎖期間該單若有較新的結果行，改印重新偵測的一行；失敗時印 error 的 SKIP。 */
async function stopRetroRecheck(line, file, n, checkoutArg) {
  if (/^STOP_RETRO_SKIP \S+ error /.test(line)) return line;
  try {
    const { recheck } = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'pilot-stop-retro.mjs')).href);
    const batch = load(file);
    return recheck({ line, checkout: resolve(checkoutArg), worktree: tableCells(batch.lines[onlyRow(batch, n)])[2], n, checkoutArg });
  } catch (error) {
    return `STOP_RETRO_SKIP ${n} error ${String(error.message).split('\n')[0]}`;
  }
}

/** hold（#765）：stop 成員的停住原因寫成表格下方唯一一行 held（已有時換掉）。 */
function hold(file, key, n, reason) {
  const { batch } = memberRow(file, key, n, ['stop']);
  writeCheckpoint(file, `${dropHeld(batch.lines.join('\n'), n).replace(/\n*$/, '\n')}held: #${n} ${now()} ${reason}\n`);
  return `HELD_MEMBER ${n} ${reason}`;
}

/** unhold：刪掉成員的 held 行，沒有時不寫檔；成員不看 state。 */
function unhold(file, key, n) {
  if (!existsSync(file)) throw new Stop(`${key} missing`);
  const batch = load(file);
  if (!batch.rows(n).length) throw new Stop(`${n} state missing`);
  const before = batch.lines.join('\n');
  const after = dropHeld(before, n);
  if (after !== before) writeCheckpoint(file, after);
  return `UNHELD ${n}`;
}

/** 在 checkpoint 鎖內同步讀一次 handle 的畫面，最多 ORCA_MS：`{ terminal }` 或 `{ error }`（同 orca() 的錯誤碼或訊息）。 */
function readScreen(cli, handle) {
  const child = spawnSync(cli, ['terminal', 'read', '--terminal', handle, '--screen', '--json'], { encoding: 'utf8', timeout: ORCA_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  const timedOut = () => `timeout terminal read ${ORCA_MS}ms`;
  if (child.error) return { error: child.error.code === 'ETIMEDOUT' ? timedOut() : child.error.message };
  try {
    return { terminal: orcaResult(child, timedOut)?.terminal ?? {} };
  } catch (error) {
    return { error: error.message };
  }
}

/** 該列的 handle 要已失效（#994）：沒有 handle、還有效、讀不到都 STOP。 */
function requireStale(cli, n, handle) {
  if (!handle) throw new Stop(`${n} handle missing`);
  const { error } = readScreen(cli, handle);
  if (error === undefined) throw new Stop(`${n} handle-live ${handle}`);
  if (error !== HANDLE_STALE) throw new Stop(`${n} orca ${error}`);
}

/** 成員的 worktree 要是 `wanted`（worktreePresence）；running 成員不能有已存下、還沒寫回的結果。 */
function requireMember(pilot, batch, n, { cells, wanted }) {
  const presence = worktreePresence(cells[2]);
  if (presence !== wanted) throw new Stop(`${n} worktree ${presence} ${cells[2]}`);
  requireNoResult(pilot, n, memberOf(batch, n));
}

/** running 成員有 watch 存下、還沒寫回的結果時 STOP：先跑 pilot-probe.mjs --apply。 */
function requireNoResult(pilot, n, member) {
  const saved = member?.state === 'running' && savedResult(pilot, member);
  if (saved) throw new Stop(`${n} unapplied-result ${saved}`);
}

/** rehandle（#994）：鎖外找 worktree 裡唯一的 agent 分頁（要逐一讀畫面），鎖內重驗後換掉 handle 格、記 rehandled 行。 */
async function rehandle(pilot, file, key, n, wanted, cli) {
  const STATES = ['running', 'stop', 'done'];
  const first = memberRow(file, key, n, STATES);
  const [, , worktree, old, , , state] = first.cells;
  // 重跑已換好的列（上次帳本沒寫進去）：handle 就是 rehandled 行的新 handle、還讀得到，只補帳本。
  const done = rehandled(first.batch.lines.join('\n'), n);
  if (done?.to === old && (wanted === undefined || wanted === old) && !readScreen(cli, old).error) return `REHANDLED ${key} ${n} ${done.from} -> ${old}`;
  requireStale(cli, n, old);
  requireMember(pilot, first.batch, n, { cells: first.cells, wanted: 'present' });
  const { handle, reason } = await locateAgent({ cli, signal: AbortSignal.timeout(COUNT_MS) }, worktree);
  if (!handle) throw new Stop(`${n} ${reason}`);
  if (wanted !== undefined && wanted !== handle) throw new Stop(`${n} agent ${handle}`);
  return withCheckpointLock(file, () => {
    const { batch, i, cells } = memberRow(file, key, n, STATES);
    if (cells[2] !== worktree || cells[3] !== old || cells[6] !== state) throw new Stop(`${n} changed`);
    requireStale(cli, n, old);
    const { terminal, error } = readScreen(cli, handle);
    if (error !== undefined) throw new Stop(`${n} orca ${error}`);
    if (!agentScreen(terminal)) throw new Stop(`${n} no-agent ${handle}`);
    // worktree 與存下的結果不受 checkpoint 鎖保護（watch 不拿鎖）：排在最後一次讀 Orca 之後、寫入之前。
    requireMember(pilot, batch, n, { cells, wanted: 'present' });
    const parts = batch.lines[i].split('|');
    parts[4] = ` ${handle} `;
    batch.lines[i] = parts.join('|');
    const text = batch.lines.join('\n').replace(rehandledLine(n), '').replace(/\n*$/, '\n');
    writeCheckpoint(file, `${text}rehandled: #${n} ${now()} ${old} -> ${handle}\n`);
    return `REHANDLED ${key} ${n} ${old} -> ${handle}`;
  });
}

/** gone（#994）：worktree 不存在、handle 已失效的 running 成員改成 stop，其他格不動；整段在鎖內。 */
function gone(pilot, file, key, n, cli) {
  const { batch, i, cells } = memberRow(file, key, n, ['running', 'stop']);
  requireStale(cli, n, cells[3]);
  // 等 Orca 之後才看：worktree 與存下的結果不受 checkpoint 鎖保護。
  requireMember(pilot, batch, n, { cells, wanted: 'gone' });
  // 已是 stop：重跑（上次帳本沒寫進去），不寫檔，只補帳本。
  if (cells[6] !== 'stop') {
    batch.lines[i] = setCells(batch.lines[i], 'stop');
    writeCheckpoint(file, batch.lines.join('\n'));
  }
  return `GONE ${key} ${n}`;
}

/** rehandle、gone 寫完之後（#994）：重數整個 repo 在跑的成員，改寫帳本那一列；repo 名稱同 pilot-dispatch（checkout 的目錄名）。失敗時警告、exit 1：列已改好，重跑同一行（或下一輪 Probe）補寫。 */
async function reportRunning(checkout, cli) {
  try {
    const repo = basename(resolve(checkout));
    const { running, total, cap } = report(ledgerPath(), repo, await countRunning({ cli, signal: AbortSignal.timeout(COUNT_MS) }, resolve(checkout)));
    return `REPORTED ${repo} ${running} ${total}/${cap}`;
  } catch (error) {
    console.error(`WARN capacity-report ${error.message}`);
    process.exitCode = 1;
    return undefined;
  }
}

/** `--<name> <value>` 旗標：只認 `names`，每個最多一次，值不能缺或以 `--` 開頭。 */
function flags(args, names) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.replace(/^--/, '');
    if (!args[i]?.startsWith('--') || !names.includes(name) || name in values || args[i + 1] === undefined || args[i + 1].startsWith('--')) usage(USAGE, `參數錯誤：${args[i]}`);
    values[name] = args[i + 1];
  }
  return values;
}

const isNumber = value => /^\d+$/.test(value ?? '');
/** 成員號碼，或請求 batch 的 `req-<n>`（resume、rehandle、gone）。 */
const isMemberId = value => isNumber(value) || /^req-\d+$/.test(value ?? '');
const isKey = value => /^[\w-]+$/.test(value ?? '');

const [checkout, command, ...rest] = process.argv.slice(2);
if (!checkout || checkout.startsWith('--')) usage(USAGE);
const pilot = storeDir(checkout);
let run;
let files;
let before = null;
let after = null;
let closedStop = false;
if (command === 'move') {
  const [key, n, ...more] = rest;
  const { state } = flags(more, ['state']);
  if (!isKey(key) || !isNumber(n) || (state !== undefined && state !== 'stop')) usage(USAGE);
  files = [join(pilot, `batch-${key}.md`), join(pilot, `batch-${n}.md`)];
  if (key === n) run = () => { throw new Stop(`${n} same-batch`); };
  // 畫面在拿鎖前讀（#437）：Orca 可能要幾秒，不讓 probe --apply 等鎖；鎖內 move 重讀列，成員已不是 running 時不用它。
  else if (state) run = () => move(pilot, key, n, { state, candidate: '' });
  else {
    const result = await screenResult(pilot, key, n);
    run = () => move(pilot, key, n, { result, checkout });
  }
} else if (command === 'park') {
  const [key, n, ...args] = rest;
  // `--fresh` 不帶值：拿掉後其餘照 `--<name> <value>` 解析，給兩次是用法錯誤。
  const more = args.filter(arg => arg !== '--fresh');
  const fresh = args.length - more.length;
  if (fresh > 1) usage(USAGE, '--fresh 只能給一次');
  const { after, reason } = flags(more, ['after', 'reason']);
  if (!isKey(key) || !isNumber(n) || !isNumber(after) || after === n) usage(USAGE);
  if (!isField(reason) || reason.includes('|')) usage(USAGE, '--reason 要是一行，不能空白、含三個連續空白或 |');
  files = [join(pilot, `batch-${key}.md`), join(pilot, `batch-${n}.md`)];
  const note = `parked: after #${after} ${now()} ${reason}`;
  const parked = `parked after #${after}${fresh ? ' fresh' : ''}`;
  run = key === n ? () => parkInPlace(pilot, n, after, parked, note) : () => move(pilot, key, n, { state: parked, note, requireDone: true });
} else if (command === 'unpark') {
  const [n, ...more] = rest;
  if (!isNumber(n) || more.length) usage(USAGE);
  files = [join(pilot, `batch-${n}.md`)];
  run = () => unpark(pilot, n);
} else if (command === 'resume') {
  const [key, n, ...more] = rest;
  const { note } = flags(more, ['note']);
  if (!isKey(key) || !isMemberId(n)) usage(USAGE);
  if (typeof note !== 'string' || !note.trim() || note.includes('\n')) usage(USAGE, '--note 要是一行文字');
  const cli = process.env.ORCA_CLI_COMMAND;
  if (!cli) usage(USAGE, 'resume 需要 ORCA_CLI_COMMAND');
  const file = join(pilot, `batch-${key}.md`);
  // 鎖在 resume 裡、送達之後才拿：送出要等數十秒，不能讓 probe --apply 一直等到逾時。
  files = [];
  run = () => resume(file, key, n, note, { cli });
} else if (command === 'accept') {
  const [key, n, sha, ...more] = rest;
  if (!isKey(key) || !isNumber(n) || !/^[0-9a-f]{7,40}$/.test(sha ?? '') || more.length) usage(USAGE);
  files = [join(pilot, `batch-${key}.md`)];
  run = () => accept(checkout, files[0], key, n, sha);
} else if (command === 'close-nochange') {
  const [key, n, ...more] = rest;
  if (!isKey(key) || !isNumber(n) || more.length) usage(USAGE);
  files = [join(pilot, `batch-${key}.md`)];
  // 偵測在拿鎖前（要讀 transcript、查 tracker），結案成功後才印。
  const line = await stopRetroLine(files[0], n, checkout);
  if (line) before = () => stopRetroRecheck(line, files[0], n, checkout);
  run = () => closeNochange(files[0], key, n);
} else if (command === 'hold') {
  const [key, n, ...more] = rest;
  const { reason } = flags(more, ['reason']);
  if (!isKey(key) || !isNumber(n)) usage(USAGE);
  // 讀取端的 held 正則以 m 旗標認行首，CR、U+2028、U+2029 也算換行：放行會寫出另一個成員的 held 行。
  if (!isField(reason) || /[|\r\u2028\u2029]/.test(reason)) usage(USAGE, '--reason 要是一行，不能空白、含三個連續空白或 |');
  files = [join(pilot, `batch-${key}.md`)];
  run = () => hold(files[0], key, n, reason);
} else if (command === 'unhold') {
  const [key, n, ...more] = rest;
  if (!isKey(key) || !isNumber(n) || more.length) usage(USAGE);
  files = [join(pilot, `batch-${key}.md`)];
  run = () => unhold(files[0], key, n);
} else if (command === 'rehandle' || command === 'gone') {
  const [key, n, handle, ...more] = rest;
  if (!isKey(key) || !isMemberId(n) || more.length || (handle !== undefined && (command === 'gone' || !/^[^\s|]+$/.test(handle)))) usage(USAGE);
  const cli = process.env.ORCA_CLI_COMMAND;
  if (!cli) usage(USAGE, `${command} 需要 ORCA_CLI_COMMAND`);
  const file = join(pilot, `batch-${key}.md`);
  // rehandle 自己在讀完分頁之後才拿鎖（同 resume）；gone 只讀一次 Orca，整段在鎖內。
  files = command === 'gone' ? [file] : [];
  run = command === 'gone' ? () => gone(pilot, file, key, n, cli) : () => rehandle(pilot, file, key, n, handle, cli);
  after = () => reportRunning(checkout, cli);
} else usage(USAGE);

try {
  const result = await withCheckpointLock(files, run);
  if (before && closedStop) console.log(await before());
  console.log(result);
  const reported = after && await after();
  if (reported) console.log(reported);
} catch (error) {
  if (!(error instanceof Stop)) {
    exitIfLocked(error);
    throw error;
  }
  console.log(`STOP ${error.message}`);
  process.exit(4);
}
