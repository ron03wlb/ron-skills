#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 分頁狀態（GLOSSARY.md「分頁狀態」）：Orca 分頁標題最前面的 `<狀態>｜` 前綴，狀態是處理中、待 Retro、待關閉。
// 只回答問題、工作區乾淨也沒有 commit 的 session 直接用待關閉，不必為問答跑 /retro（#399）。
// 換目前分頁（ORCA_TERMINAL_HANDLE）標題的狀態前綴，沒有前綴就補上；agent、skill、pilot script 與 claude-hook-tab-state.mjs 都用它。
// Orca 聊天 session（ORCA_STRUCTURED_SESSION，沒有 ORCA_TERMINAL_HANDLE，只有 ORCA_AGENT_SESSION_ID；#335）改用 `chat:<session id>` 當 handle：
//   改名用 `orca chat rename --session <id> --name <標題>`，讀回用 `agent list` 該 session 那列的 title；bot 的聊天（有 ORCA_BOT_TOOLS_TOKEN）那欄是 bot 名稱、
//   不是分頁標題，改讀 `bot chats` 該 id 那列（2026-11-23 macOS Orca 1.4.271 實測：Home Chat 是 `Home`，排程開的是 `每晚 20:30 … run 1`）。
//   聊天沒有 split，也沒有以 session id 關閉的指令，`/retro-collect` 不關它。
// 目前標題以 Orca 的分頁資料為準：`terminal list --include-visual-layouts` 的 tab title；`terminals[].title` 是程式自己的標題（Claude 的自動標題），不是分頁標題。
// 每個 handle 最後設定的標題另記在本機 TAB_STATE_DIR（預設 ~/.local/state/orca-tab-titles）的 `<handle>` 檔：本腳本改名前寫入（改名失敗時還原），hook 從 Bash 的
// `orca terminal rename` 指令擷取寫入；Orca 查不到分頁時才用它，其他會改標題的 hook 也靠它判斷標題歸本腳本管理。
//
// 用法：node scripts/tab-state.mjs <處理中|待 Retro|待關閉> [--topic <主題>]
//       node scripts/tab-state.mjs --title <handle> → 印該分頁目前標題（Orca 的版面資料沒涵蓋的分頁退回記錄）；`/retro-collect` 用它判斷能不能關。
// --topic 把標題整個設成 `<狀態>｜<主題>`，不讀目前標題：session 開頭用它，記錄裡可能還是同一個 handle 上一個 session 的主題（#141）；
// 之後換階段、動作、Issue、⏸ 也帶 --topic（標題格式見 issue-run ADAPTER.md 的 Tab state 段）。
// 不帶 --topic：換成處理中時只換前綴，其他文字不動；換成其他狀態時只留 `<狀態>｜<主題>`，拿掉主題後的 `｜` 段（階段、動作）與 ` ⏸`（#334：`待 Retro` 留下
//   `｜規劃｜grilling`）。hook 與 tab-state-finish 直接呼叫 setState，仍只換前綴。
// 改名後讀回實際分頁標題再回報（2026-11-02：Orca 回 ok、分頁實際沒變，只看回傳就回報了沒發生的事）；只有這個 CLI 入口讀回，hook 與 tab-state-finish 直接呼叫 setState，不多花 Orca 呼叫。
// stdout：改名的結果一行，呼叫端（agent、讀 Bash 輸出的通知 hook）只看這一行與 exit code 就分得出結果：
//   `TAB_STATE <新標題>`                        exit 0：讀回確認已改名；讀不到分頁（舊版 Orca、連不上、太慢）無從比對，照樣算成功。只有這行算「已改名」。
//   `TAB_STATE_UNCONFIRMED <新標題>`            exit 0：改名已送達，`terminal list` 讀到的還是改名前的標題（清單過期），不必重跑。
//   `TAB_STATE_OVERWRITTEN <新標題> actual=<實際標題>` exit 1：改名已送達，分頁卻是第三個標題，另一個寫入者蓋掉了。
//   `TAB_STATE_MISMATCH <新標題> actual=<實際標題>`    exit 1：確認不了改名送達（見下文的判斷），標題不對。
//   讀 `TAB_STATE <標題>` 的呼叫端照舊只認那一行；要把清單過期也當成已改名（例如分頁轉待關閉就送通知），另認 `TAB_STATE_UNCONFIRMED <標題>`。
//   本 pane 不是分頁的第一個 pane（orca-session-split 的 split 模式或手動 split 開出來的）時不改名、不寫記錄，只印 `TAB_STATE_SKIP split`、exit 0：
//   分頁標題一個分頁一份，歸分頁擁有者（#378：worker 的 tab-state --topic 蓋掉 coordinator 分頁的標題）。讀不到分頁時無從判斷，照常改名。
// stderr：Orca 呼叫失敗時印 `TAB_STATE_FAILED <狀態> <原因>`。逾時時腳本自己讀回實際標題：已生效就算成功（#295：沒印 TAB_STATE 卻改成功、和完全沒改，看起來一樣），
//   確定沒生效就再送一次（retro spay2 b1549391#4：agent 只能自己 --title 再重跑）；仍逾時才印，這時改名可能已送達，分頁實際標題要另外看。
//   讀回的標題不符時再送一次、再讀回：別的寫入者可能剛蓋掉（retro 2de453a3#6：orca-tab-title hook 的背景工作在讀到記錄之前就決定要清標題，幾秒後才送出，清掉本腳本剛設的標題）。
//   讀回在 TAB_STATE_VERIFY_MS（預設 5000）內每隔 TAB_STATE_VERIFY_RETRY_MS（預設 400）讀一次，相符就停；重送後同樣輪詢一輪。
//   兩輪都不符時再等 TAB_STATE_MISMATCH_RECHECK_MS（預設 1000）讀最後一次（#520：list 慢到一輪只讀得到一次，兩輪都停在舊標題、之後才讀到新標題）。
//   仍不符、但最後一次 rename 的回傳是應有標題、tabId 和讀回那一列相同（改名已送達，#762）時看讀回的標題：還是改名前的標題（開頭讀到的分頁標題，讀不到時是改名前的記錄）
//   是 `terminal list` 過期，印 `TAB_STATE_UNCONFIRMED`；是第三個標題就是別的寫入者蓋掉，印 `TAB_STATE_OVERWRITTEN`；改名前的標題無從得知時當成過期。
//   別的寫入者剛好寫回改名前的標題時分不出來，會印 UNCONFIRMED。其他不符（tabId 不同、回傳不是應有標題、重送沒有回傳）印 `TAB_STATE_MISMATCH`。
//   三種都不印 TAB_STATE；stderr 印 `TAB_STATE_RENAME <最後一次 rename 的回傳 JSON>`、再下一行 `TAB_STATE_TAB <最後一次讀回時 visualLayouts 裡該分頁那一列的 JSON>`：
//   兩行都帶 tabId，不同表示改名落在別的分頁。Orca 聊天的讀回沒有 tabId，一律 MISMATCH。
//   UNCONFIRMED 另把應有標題與改名前的標題記在標題記錄旁的 `<handle>.unconfirmed`（下一次 setState 清掉）：claude-hook-tab-state.mjs 的 Stop 讀到的仍是那個改名前的標題時，
//   據此當成清單過期，不再補前綴、不要求重跑。
//   原因：2026-11-05 低負載實測 rename 後第一次 list 就是新標題，但 2026-11 investing 高負載（load 約 18）多次 MISMATCH、actual 是上一次要求的標題，
//   約 10 分鐘後 --title 才讀到新標題（#332 第 4 項）；舊版只讀 3 次、間隔 400 ms。另有 actual 一直停在同一個舊標題、重跑也不變的情形（#336 第 1 項，未重現），診斷行就是為它留的。
//   --title 讀不到 Orca（`terminal list` 實測 3–8.5 秒、高負載 7.9 秒（#520）、最多 12.8 秒（#295），上限 ORCA_LIST_MS，不受 TAB_STATE_BUDGET_MS 限制）而退回記錄時，stderr 印 `TAB_TITLE_FROM_RECORD <handle>`：這是最後設定的標題，不代表分頁實際如此（同一 retro 就把它讀成改名已生效）。
// exit：0 已改名，或沒有 ORCA_TERMINAL_HANDLE 也不是 Orca 聊天（不輸出）、Orca 呼叫失敗（不擋 hook 與 script）、改名已送達但讀回過期（TAB_STATE_UNCONFIRMED）；
//   1 讀回的標題不符（TAB_STATE_OVERWRITTEN、TAB_STATE_MISMATCH）；2 狀態不合法、--topic 沒有值。
//   Orca 聊天型 worker（handle 開頭 `structworker_`，或改名回 `terminal_unsupported_for_agent_session` 後記下 `<handle>.unsupported` 標記，分頁關掉清標題記錄時一起刪，#939）不能改分頁標題（#910）：
//   不呼叫 Orca，stderr 印 `TAB_STATE_FAILED <狀態> terminal_unsupported_for_agent_session` 與一行說明、exit 0、stdout 空；claude-hook-tab-state.mjs 也不再要求補前綴。
// ORCA_CLI_COMMAND 沒設時用 PATH 上的 `orca`。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const WORKING = '處理中';
export const UNSUPPORTED = 'terminal_unsupported_for_agent_session';
export const STATES = [WORKING, '待 Retro', '待關閉'];
const SEP = '｜';
const PREFIX = new RegExp(`^(?:${STATES.join('|')})${SEP}`);
/** 一次 tab-state 或 hook 呼叫裡全部 Orca 呼叫共用的上限。 */
const ORCA_BUDGET_MS = Number(process.env.TAB_STATE_BUDGET_MS || 10000);
/**
 * 每次 `terminal list --include-visual-layouts` 另外的上限：它在這台機器花過 12.8 秒（#295），不留時間給改名的話，整次都被中止。逾時就改用記錄的標題。
 * 舊預設 6000 比高負載時實測的 7.9 秒短（#520）：--title 退回記錄印出舊標題，讀回第一次就讀不到而無從比對、直接算成功。
 */
const ORCA_LIST_MS = Number(process.env.TAB_STATE_LIST_BUDGET_MS || 12000);
/** 改名後讀回：輪詢的時間上限與間隔，新標題可能要過一下才反映在 visualLayouts（高負載時更久，#332）。 */
const VERIFY_MS = Number(process.env.TAB_STATE_VERIFY_MS || 5000);
const VERIFY_RETRY_MS = Number(process.env.TAB_STATE_VERIFY_RETRY_MS || 400);
/** 重送後仍不符：等這麼久再讀最後一次才判定不符（#520）。 */
const RECHECK_MS = Number(process.env.TAB_STATE_MISMATCH_RECHECK_MS || 1000);

/**
 * Orca CLI 呼叫；回傳 JSON 的 result，失敗丟出含錯誤碼的 Error，`signal` 中止時殺掉 CLI。
 * 本腳本不 import orca-session-send.mjs：專案可能有自己的（例如同步版）送出腳本，tab-state 與 hook 要能原樣複製進去。
 */
async function orca({ cli, signal }, ...args) {
  const child = spawn(cli, [...args, '--json'], { stdio: ['ignore', 'pipe', 'pipe'], signal });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const status = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  let body;
  try { body = JSON.parse(stdout); } catch { throw new Error((stderr || stdout || '').trim().split('\n').pop() || `exit ${status}`); }
  if (!body.ok) throw new Error(body.error?.code ?? body.error?.message ?? 'orca 失敗');
  return body.result;
}

const CHAT = 'chat:';

/** handle 是不是 Orca 聊天 session（`chat:<session id>`）。 */
export const isChat = handle => String(handle ?? '').startsWith(CHAT);

/**
 * 這個 session 要改標題的對象：terminal 分頁是 ORCA_TERMINAL_HANDLE；Orca 聊天沒有 handle（#335），是 `chat:<ORCA_AGENT_SESSION_ID>`；都不是時 null。
 * 聊天以 ORCA_STRUCTURED_SESSION 認：只看 ORCA_AGENT_SESSION_ID 的話，別的程式帶著它開的 terminal 子行程也會被當成聊天。
 */
export const sessionTarget = (env = process.env) => env.ORCA_TERMINAL_HANDLE
  || (env.ORCA_STRUCTURED_SESSION && env.ORCA_AGENT_SESSION_ID ? `${CHAT}${env.ORCA_AGENT_SESSION_ID}` : null);

/** 去掉標題最前面的狀態前綴。 */
export const stripState = title => String(title ?? '').replace(PREFIX, '');

/** 標題是否以合法的狀態前綴開頭。 */
export const hasState = title => PREFIX.test(String(title ?? ''));

/** 本腳本與 hook 的 Orca 呼叫環境：ORCA_CLI_COMMAND 沒設時用 PATH 上的 `orca`，全部呼叫共用 ORCA_BUDGET_MS。 */
export const orcaContext = () => ({ cli: process.env.ORCA_CLI_COMMAND || 'orca', signal: AbortSignal.timeout(ORCA_BUDGET_MS) });

/** 換成 `state` 的前綴，其他文字不動。 */
export const withState = (title, state) => `${state}${SEP}${stripState(title)}`;

/** 離開處理中時留下的主題：去掉狀態前綴、第一個 `｜` 之後的段（階段、動作）與結尾的 ` ⏸`；去完是空的就不去。 */
export const mainTopic = title => stripState(title).split(SEP)[0].replace(/\s*⏸\s*$/, '').trim() || stripState(title);

/** 去掉狀態前綴與 `[類別] ` 之後比對：`處理中｜[維運] issue-pilot coordinator` 與 `issue-pilot coordinator` 同一個主題。 */
const topic = title => stripState(title).replace(/^\[[^\]]*\]\s*/, '').trim();
export const sameTopic = (a, b) => Boolean(topic(a)) && topic(a) === topic(b);

const dir = () => process.env.TAB_STATE_DIR || join(homedir(), '.local/state/orca-tab-titles');
const file = handle => join(dir(), handle.replace(/[^\w.-]/g, '_'));

/** 這個 handle 最後設定的標題；沒有記錄時為 null。 */
export function recordedTitle(handle) {
  return handle && existsSync(file(handle)) ? readFileSync(file(handle), 'utf8') : null;
}

/** 記下這個 handle 最後設定的標題；記錄只是輔助，寫不進去時傳回 false，不丟錯（開分頁、改名照常算成功）。 */
export function recordTitle(handle, title) {
  try {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(file(handle), title);
    return true;
  } catch {
    return false;
  }
}

/** 刪掉這個 handle 的標題記錄與旁邊的 `.unconfirmed`、`.unsupported` 標記（分頁關了之後用：Orca 會重用 handle，留下的標記會讓新分頁被拒改名，#939）；
 *  沒有記錄或沒給 handle 時什麼都不做，刪不掉時丟錯。 */
export function forgetTitleRecord(handle) {
  if (!handle) return;
  for (const path of [file(handle), `${file(handle)}.unconfirmed`, `${file(handle)}.unsupported`]) rmSync(path, { force: true });
}

/**
 * 清單過期的記錄：改名已送達、讀回仍是改名前的標題（TAB_STATE_UNCONFIRMED）時記下 `{ title: 應有標題, before: 改名前的標題或 null }`，
 * 和標題記錄同一個目錄，檔名 `<handle>.unconfirmed`；setState 改名前清掉。
 */
const unconfirmedFile = handle => `${file(handle)}.unconfirmed`;

/** 這個 handle 記下的清單過期記錄 `{ title, before }`；沒有或讀不懂時為 null。 */
export function unconfirmedRename(handle) {
  try {
    const entry = handle && existsSync(unconfirmedFile(handle)) ? JSON.parse(readFileSync(unconfirmedFile(handle), 'utf8')) : null;
    return typeof entry?.title === 'string' && (entry.before === null || typeof entry.before === 'string') ? entry : null;
  } catch {
    return null;
  }
}

/** 記下清單過期記錄（`entry` 為 null 時清掉）；記錄只是輔助，寫不進去時傳回 false，不丟錯。 */
export function recordUnconfirmed(handle, entry) {
  try {
    if (entry === null) rmSync(unconfirmedFile(handle), { force: true });
    else { mkdirSync(dir(), { recursive: true }); writeFileSync(unconfirmedFile(handle), `${JSON.stringify({ title: entry.title, before: entry.before ?? null })}\n`); }
    return true;
  } catch {
    return false;
  }
}

/** 改名不被支援的標記（#910）：Orca 聊天型 worker 的 rename 回 UNSUPPORTED，記在標題記錄旁的 `<handle>.unsupported`。 */
const unsupportedFile = handle => `${file(handle)}.unsupported`;

/** 這個 handle 的分頁標題改不了：handle 是聊天型 worker（`structworker_` 開頭），或之前改名回過 UNSUPPORTED。讀檔失敗時當成可以改。 */
export function renameUnsupported(handle) {
  try {
    return String(handle ?? '').startsWith('structworker_') || (Boolean(handle) && existsSync(unsupportedFile(handle)));
  } catch {
    return false;
  }
}

/** 記下這個 handle 改不了標題；記錄只是輔助，寫不進去時傳回 false，不丟錯。 */
export function recordUnsupported(handle) {
  try {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(unsupportedFile(handle), `${UNSUPPORTED}\n`);
    return true;
  } catch {
    return false;
  }
}

/** 說明行（stderr）：呼叫端不必重跑，hook 也不再要求補前綴。 */
const unsupportedNote = handle => `這個 session（${handle}）是不能改分頁標題的 Orca 聊天型 worker：分頁狀態 hook 不再要求補前綴，不必重跑。`;

/**
 * `live` 這個讀回的標題是不是清單過期：這個 handle 有清單過期記錄、記錄的標題仍是最後設定的標題，`live` 又是改名前的標題（改名前不知道時不比）。
 * 之後有人把分頁改成別的標題（例如在 Orca 介面手改）就不算。
 */
export function staleListing(handle, live) {
  const entry = unconfirmedRename(handle);
  return entry !== null && entry.title === recordedTitle(handle) && (entry.before === null || entry.before.trim() === String(live ?? '').trim());
}

/**
 * 讀回不符時的判斷（見檔頭）：`reply` 是最後一次 rename 的回傳（`{ rename: { tabId, title } }`），`tab` 是最後讀到的分頁那一列，
 * `before` 是改名前的標題（不知道時 null）。傳回 `unconfirmed`（已送達、清單過期）、`overwritten`（已送達、被別的寫入者蓋掉）或 `mismatch`（確認不了送達）。
 */
export function renameOutcome({ reply, tab, title, before = null }) {
  const rename = reply?.rename;
  const delivered = rename?.tabId != null && rename.tabId === tab?.tabId && rename.title?.trim() === title.trim();
  if (!delivered) return 'mismatch';
  return before === null || tab.title.trim() === before.trim() ? 'unconfirmed' : 'overwritten';
}

/**
 * 啟動 prompt 記錄（#713）：Orca 的 `draft` 會留著分頁啟動時送進去的 prompt（例如交接送的 `/loop /issue-pilot`），畫面輸入框卻是空的；
 * Orca 的 terminal list／show 沒有 launch prompt 欄位，所以開分頁或重啟的流程（orca-session-split 的 openSession、pilot-handoff `--to`）
 * 送達後自己記下，tab-sweep 送 `/retro` 後也記；tab-sweep 拿 draft 與它比對。和標題記錄同一個目錄，檔名 `<handle>.launch`（JSON 陣列，最多 LAUNCH_KEEP 則）。
 */
const LAUNCH_KEEP = 5;
const launchFile = handle => `${file(handle)}.launch`;

/** 這個 handle 記下的啟動 prompt（舊到新）；沒有記錄或讀不懂時為空陣列。 */
export function launchPrompts(handle) {
  try {
    const list = handle && existsSync(launchFile(handle)) ? JSON.parse(readFileSync(launchFile(handle), 'utf8')) : [];
    return Array.isArray(list) ? list.filter(prompt => typeof prompt === 'string') : [];
  } catch {
    return [];
  }
}

/** 記下送進這個 handle 的 prompt（重複的移到最後）；記錄只是輔助，寫不進去時傳回 false，不丟錯。 */
export function recordLaunchPrompt(handle, prompt) {
  try {
    const list = [...launchPrompts(handle).filter(old => old !== prompt), prompt].slice(-LAUNCH_KEEP);
    mkdirSync(dir(), { recursive: true });
    writeFileSync(launchFile(handle), `${JSON.stringify(list)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** 找出含 `handle` 這個 pane 的分頁（有標題的那一層）；visualLayouts 是分割、群組與分頁組成的巢狀結構。 */
function tabOf(node, handle) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const tab = tabOf(item, handle);
      if (tab?.title != null) return tab;
    }
    return null;
  }
  if (node === null || typeof node !== 'object') return null;
  if (node.panes && JSON.stringify(node.panes).includes(JSON.stringify(handle))) return node;
  return tabOf(Object.values(node), handle);
}

/** 含 `handle` 這個 pane 的分頁標題；找不到時為 null。 */
export const tabTitleOf = (node, handle) => tabOf(node, handle)?.title ?? null;

/**
 * 聊天 session 的分頁那一列 `{ id, title }`；讀不到時為 null。bot 的聊天在 `agent list` 的 title 是 bot 名稱，所以讀 `bot chats`；
 * 排程開的聊天也只在 `bot chats` 裡（`agent list` 只列行程還在的）。
 */
async function liveChat(ctx, handle) {
  const id = handle.slice(CHAT.length);
  const rows = process.env.ORCA_BOT_TOOLS_TOKEN
    ? (await orca(ctx, 'bot', 'chats')).chats
    : (await orca(ctx, 'agent', 'list')).agents.map(agent => ({ id: agent.orcaSessionId, title: agent.title }));
  const row = rows.find(chat => chat.id === id);
  return typeof row?.title === 'string' ? { id, title: row.title } : null;
}

/** Orca 裡含 `handle` 的分頁那一列；讀不到時為 null（舊版 Orca 沒有這個旗標、Orca 暫時連不上，或太慢）。 */
async function liveTab(ctx, handle) {
  try {
    const limit = AbortSignal.timeout(ORCA_LIST_MS);
    if (isChat(handle)) return await liveChat({ ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, limit]) : limit }, handle);
    const { visualLayouts } = await orca({ ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, limit]) : limit }, 'terminal', 'list', '--include-visual-layouts');
    const tab = tabOf(visualLayouts, handle);
    return tab?.title != null ? tab : null;
  } catch {
    return null;
  }
}

/** pane 樹（`first` 先於 `second`）的第一個 terminal handle；樹的形狀不認得時為 null。 */
const firstPane = node => node === null || typeof node !== 'object' ? null
  : typeof node.handle === 'string' ? node.handle : firstPane(node.first) ?? firstPane(node.second);

/**
 * `handle` 是不是 split 出來的 pane：分頁的第一個 pane 是分頁擁有者（split 開的新 pane 排在後面），其他 pane 不改分頁標題（#378）。
 * 讀不到分頁、或認不出第一個 pane 時無從判斷，當作擁有者。
 */
export const isSplitChild = (tab, handle) => {
  const first = tab ? firstPane(tab.panes) : null;
  return first !== null && first !== handle;
};

/** Orca 的實際分頁標題；讀不到時為 null。 */
const liveTitle = async (ctx, handle) => (await liveTab(ctx, handle))?.title ?? null;

/** 目前標題：Orca 的實際分頁標題；Orca 查不到時用記錄，再沒有就是 Orca 的自動標題。`ctx` 是 `{ cli, signal? }`。 */
export async function currentTitle(ctx, handle) {
  const live = await liveTitle(ctx, handle);
  if (live !== null) return live;
  const recorded = recordedTitle(handle);
  if (recorded !== null) return recorded;
  if (isChat(handle)) return '';
  const { terminals } = await orca(ctx, 'terminal', 'list');
  return terminals.find(terminal => terminal.handle === handle)?.title ?? '';
}

/** 把分頁標題換成 `state` 的前綴並記下；有 `topic` 時標題是 `<state>｜<topic>`，不讀目前標題。`ctx.onRename` 收到 rename 的回傳。傳回新標題。 */
export async function setState(ctx, handle, state, topic) {
  if (renameUnsupported(handle)) throw new Error(UNSUPPORTED);
  const title = withState(topic ?? await currentTitle(ctx, handle), state);
  // 先記再改名：CLI 一次呼叫要 3 秒，改名送出到生效之間，orca-tab-title hook 靠記錄才知道標題歸本腳本管（retro 2de453a3#6）。改名失敗時還原。
  const previous = recordedTitle(handle);
  recordTitle(handle, title);
  // 新的改名蓋過上一次清單過期的判斷：Stop hook 不再據舊標記略過。
  recordUnconfirmed(handle, null);
  try {
    const reply = isChat(handle)
      ? await orca(ctx, 'chat', 'rename', '--session', handle.slice(CHAT.length), '--name', title)
      : await orca(ctx, 'terminal', 'rename', '--terminal', handle, '--title', title);
    ctx.onRename?.(reply);
  } catch (error) {
    // 還原記錄失敗（例如 TAB_STATE_DIR 寫不進去）時，UNSUPPORTED 不被它蓋掉：呼叫端靠這個錯誤碼停手（#910）；其他錯誤照舊丟出還原的錯。
    try {
      // 只刪暫寫的標題記錄：forgetTitleRecord 連標記一起刪，會擦掉同一 handle 重疊請求剛記下的 `.unsupported`（#939 review）。
      if (previous === null) rmSync(file(handle), { force: true });
      else recordTitle(handle, previous);
    } catch (restoreError) {
      if (error.message !== UNSUPPORTED) throw restoreError;
    }
    if (error.message === UNSUPPORTED) recordUnsupported(handle);
    throw error;
  }
  return title;
}

/**
 * 改名逾時之後：讀回實際標題，已生效傳回它；確定沒生效就再送一次，傳回新標題；讀不到分頁無從判斷，丟回原本的錯。
 * 沒帶 topic 時不知道原本要的完整標題，帶著 `state` 前綴就算生效。
 */
export async function settleTimeout(handle, state, topic, timeout, onRename) {
  const live = await liveTitle(orcaContext(), handle);
  if (live === null) throw timeout;
  if (topic === undefined ? live.startsWith(`${state}${SEP}`) : live.trim() === withState(topic, state).trim()) {
    recordTitle(handle, live);
    return live;
  }
  return setState({ ...orcaContext(), onRename }, handle, state, topic);
}

/**
 * 改名後在 VERIFY_MS 內輪詢讀回：讀到與 `title` 相符時為 null；第一次就讀不到分頁時無從比對，也是 null；
 * 到上限仍不符時傳回最後讀到的實際標題（中途某次讀不到不抹掉先前的不符：高負載時 list 本身就慢，#332）。
 * 每次讀各有 ORCA_LIST_MS 上限；`ctx.signal` 若比輪詢窗口短，到期後的讀取都讀不到，所以 CLI 傳不帶 signal 的 ctx。
 * `seen.tab` 留下最後一次讀到的分頁那一列（MISMATCH 診斷用），再傳進下一輪時當作已讀到的標題。
 */
export async function titleMismatch(ctx, handle, title, seen = {}) {
  const deadline = Date.now() + VERIFY_MS;
  // 重送後的第二輪接著第一輪讀到的不符：開頭讀不到分頁時不算相符。
  let actual = seen.tab?.title ?? null;
  for (;;) {
    const tab = await liveTab(ctx, handle);
    if (tab !== null) {
      seen.tab = tab;
      actual = tab.title;
      if (actual.trim() === title.trim()) return null;
    } else if (actual === null) return null;
    if (Date.now() + VERIFY_RETRY_MS >= deadline) return actual;
    await sleep(VERIFY_RETRY_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === '--title') {
    if (!args[1]) {
      console.error('用法：node scripts/tab-state.mjs --title <handle>');
      process.exit(2);
    }
    const ctx = orcaContext();
    // 讀實際標題只受 ORCA_LIST_MS 限制：共用的 TAB_STATE_BUDGET_MS（10 秒）比 list 最慢的實測短（#520）。
    const live = await liveTitle({ cli: ctx.cli }, args[1]);
    if (live !== null) { console.log(live); process.exit(0); }
    if (recordedTitle(args[1]) !== null) console.error(`TAB_TITLE_FROM_RECORD ${args[1]}`);
    console.log(await currentTitle(ctx, args[1]).catch(() => recordedTitle(args[1]) ?? ''));
    process.exit(0);
  }
  const at = args.indexOf('--topic');
  const state = (at < 0 ? args : args.slice(0, at)).join(' ');
  const topic = at < 0 ? undefined : args.slice(at + 1).join(' ').trim();
  if (!STATES.includes(state) || topic === '') {
    console.error(`用法：node scripts/tab-state.mjs <${STATES.join('|')}> [--topic <主題>]`);
    process.exit(2);
  }
  const handle = sessionTarget();
  if (!handle) process.exit(0);
  if (renameUnsupported(handle)) {
    console.error(`TAB_STATE_FAILED ${state} ${UNSUPPORTED}`);
    console.error(unsupportedNote(handle));
    process.exit(0);
  }
  // split 出來的 pane 不改分頁標題：標題歸分頁擁有者（例如 coordinator），子 session 改了就蓋掉它（#378）。
  const tab = await liveTab({ cli: orcaContext().cli }, handle);
  if (isSplitChild(tab, handle)) {
    console.log('TAB_STATE_SKIP split');
    process.exit(0);
  }
  // 改名前的標題：讀回不符時用來分辨清單過期（仍是它）與別的寫入者蓋掉（第三個標題）。setState 會先改記錄，所以這裡先讀。
  const before = tab?.title ?? recordedTitle(handle);
  try {
    const seen = {};
    const onRename = reply => { seen.rename = reply; };
    const ctx = () => ({ ...orcaContext(), onRename });
    // 離開處理中又沒帶 --topic：先讀目前標題取出主題，之後都當成帶了這個 --topic（拿掉階段、動作與 ⏸，#334）。
    let wanted = topic;
    // 第一次嘗試沿用上面讀到的分頁標題，不再花一次 `terminal list`；重試才重讀。
    let known = tab?.title;
    // 改名是冪等的，失敗或逾時就用新的時間上限再送一次：改名可能已送達卻沒寫記錄，`/retro-collect` 讀到舊狀態就不關分頁（1102b 的 #297）。
    // 讀目前標題與改名共用同一個 context，一次嘗試只用一份 ORCA_BUDGET_MS。
    const attempt = async () => {
      const c = ctx();
      const current = known;
      known = undefined;
      if (wanted === undefined && state !== WORKING) wanted = mainTopic(current ?? await currentTitle(c, handle));
      return setState(c, handle, state, wanted ?? current);
    };
    // UNSUPPORTED 不重試：再送也一樣，重試的其他錯誤反而蓋掉它（#910）。
    const retry = error => { if (error.message === UNSUPPORTED) throw error; return attempt(); };
    const title = await attempt().catch(retry).catch(error => {
      if (error.name !== 'AbortError') throw error;
      return settleTimeout(handle, state, wanted, error, onRename);
    });
    // 讀回不掛共用的時間上限：輪詢由 VERIFY_MS 收尾、每次讀由 ORCA_LIST_MS 收尾，掛上 10 秒上限的話高負載時後段的讀取全被中止。
    const verify = { cli: orcaContext().cli };
    let actual = await titleMismatch(verify, handle, title, seen);
    let resent = false;
    if (actual !== null) {
      // 重送失敗就照實回報不符，不改成 TAB_STATE_FAILED：剛才讀到的標題確實不對。
      // UNSUPPORTED 交給下面的 TAB_STATE_FAILED 與說明行（#910）。
      resent = await setState(ctx(), handle, state, stripState(title)).then(() => true, error => { if (error.message === UNSUPPORTED) throw error; return false; });
      if (resent) actual = await titleMismatch(verify, handle, title, seen);
    }
    if (actual !== null) {
      await sleep(RECHECK_MS);
      const tab = await liveTab(verify, handle);
      if (tab !== null) {
        seen.tab = tab;
        actual = tab.title.trim() === title.trim() ? null : tab.title;
      }
    }
    if (actual !== null) {
      // 最後一次 rename 有回傳、落在讀回的同一個分頁、標題正確：改名已送達（#762），再以讀回的標題分清單過期與被蓋掉。聊天的讀回沒有 tabId，不適用。
      const outcome = renameOutcome({ reply: resent ? seen.rename : null, tab: seen.tab, title, before });
      if (outcome === 'unconfirmed') {
        recordUnconfirmed(handle, { title, before });
        console.log(`TAB_STATE_UNCONFIRMED ${title}`);
      } else console.log(`TAB_STATE_${outcome.toUpperCase()} ${title} actual=${actual}`);
      console.error(`TAB_STATE_RENAME ${JSON.stringify(seen.rename ?? null)}`);
      console.error(`TAB_STATE_TAB ${JSON.stringify(seen.tab ?? null)}`);
      process.exit(outcome === 'unconfirmed' ? 0 : 1);
    }
    console.log(`TAB_STATE ${title}`);
  } catch (error) {
    console.error(`TAB_STATE_FAILED ${state} ${error.name === 'AbortError' ? `逾時（${ORCA_BUDGET_MS} ms），改名可能已送達` : error.message}`);
    if (error.message === UNSUPPORTED) console.error(unsupportedNote(handle));
    process.exit(0);
  }
}
