#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// `/retro-collect` 第 5 步（Close）的關來源分頁：掃已關閉 `retro-candidates` Issue body 第一行的 `Orca: <handle>`，
// 標題（tab-state.mjs 的狀態前綴）是 `待關閉｜` 的分頁關掉，其他狀態不動；已不在的分頁刪掉 tab-state 的標題記錄。
// 原本每次 collect 手寫這個迴圈（每個 handle 各跑一次 `tab-state.mjs --title`、`terminal list`），50 個 handle 超過 120 秒前景上限，
// 其中 28 個是過期記錄：tab-sweep.mjs 與 tab-state.mjs 關分頁時都沒刪 `<handle>` 標題記錄（retro 1208a，#843 第 1 項）。
//
// 用法：node scripts/retro-tab-close.mjs [--handles <檔|->]
//   沒帶 --handles 時跑 `gh issue list --state closed --label retro-candidates --limit 50 --json body`，取每個 body 第一行的 `Orca: <handle>`；
//   --handles 改從檔案（`-` 是 stdin）讀，每行一個 handle（GitLab 這類不用 gh 的 tracker、或測試）。重複的 handle 只處理一次。
//   `chat:` 開頭的 handle（Orca 聊天，tab-state.mjs 檔頭）不處理：聊天沒有以 session id 關閉的指令。
//   Orca 只讀一次：`$ORCA_CLI_COMMAND terminal list --include-visual-layouts`（ORCA_CLI_COMMAND 沒設時用 PATH 上的 `orca`）。
//   只處理有標題記錄（TAB_STATE_DIR，預設 ~/.local/state/orca-tab-titles）或在 terminal list 裡的 handle，其他是早已清掉的分頁，只計數。
//   標題照 tab-state.mjs --title：Orca 版面資料的分頁標題，沒涵蓋時退回標題記錄。
// stdout 每個處理的 handle 一行，最後一行 SUMMARY：
//   TAB_CLOSED <handle>             標題是 `待關閉｜…`，`terminal close --terminal <handle> --tab` 成功；刪標題記錄。
//   TAB_GONE <handle>               不在 terminal list（已被關掉、記錄沒清），或 close 回 `terminal_handle_stale`；刪標題記錄。
//   TAB_OPEN <handle> <標題>        還在、標題不是 `待關閉｜`（那個 session 還在做事）；標題空的時候是 terminals[] 的程式標題或空字串。不動。
//   TAB_CLOSE_FAILED <handle> <原因> close 失敗（原因是 Orca 的錯誤碼），或 terminal list 讀不到（`terminal-list <錯誤>`，有記錄的 handle 各一行，前面先印一行 TAB_LIST_FAILED）；不中斷，留著下次再跑。
//   TAB_LIST_FAILED <錯誤第一行>   terminal list 讀不到；只印一次，在各 handle 的行之前，其餘照舊（exit 0）。
//   TAB_HANDLES_FAILED <原因>      gh 或 --handles 的檔讀不到；exit 1，不呼叫 Orca。
//   SUMMARY closed=<n> gone=<n> open=<n> failed=<n> untracked=<n>（untracked：沒記錄也不在 list、不處理的 handle 數；印了 TAB_LIST_FAILED 時 untracked 的 handle 狀態不明，不是已不存在）
// 標題記錄刪不掉時 stderr 印 `TAB_RECORD_KEPT <handle> <錯誤>`，結果行照印。
// exit：0 跑完（含 TAB_CLOSE_FAILED）；1 TAB_HANDLES_FAILED；2 用法錯誤。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { orca as orcaCall } from './orca-session-send.mjs';
import { forgetTitleRecord, isChat, recordedTitle, tabTitleOf } from './tab-state.mjs';

const CLOSE = '待關閉｜';
const STALE = 'terminal_handle_stale';
/** `terminal list` 實測最多 12.8 秒（tab-state.mjs 的 ORCA_LIST_MS），留餘裕；close 一次 3 秒上下。 */
const LIST_MS = 30_000;
const CLOSE_MS = 15_000;
const USAGE = '用法：node scripts/retro-tab-close.mjs [--handles <檔|->]';

const firstLine = error => String(error?.code ?? error?.message ?? error).split('\n')[0];

/** Issue body 第一行的 `Orca: <handle>`；沒有時 null。 */
export const handleOf = body => /^Orca:\s*(\S+)/.exec(String(body ?? '').split('\n')[0].trim())?.[1] ?? null;

/** 去重、去掉空行與聊天 handle。 */
export const uniqueHandles = handles => [...new Set(handles.map(handle => String(handle ?? '').trim()).filter(handle => handle && !isChat(handle)))];

/**
 * 整段流程；Orca（async）、標題記錄的讀與刪都可注入，測試不碰真的 terminal。
 * @param {{ handles: string[], orca: (...args: string[]) => Promise<any>, recorded?: (handle: string) => string|null,
 *   forget?: (handle: string) => void, log?: (line: string) => void, warn?: (line: string) => void }} ctx
 */
export async function closeTabs({ handles, orca, recorded = recordedTitle, forget = forgetTitleRecord, log = () => {}, warn = () => {} }) {
  const lines = [];
  const counts = { closed: 0, gone: 0, open: 0, failed: 0, untracked: 0 };
  const emit = line => { lines.push(line); log(line); };
  const drop = handle => {
    try { forget(handle); } catch (error) { warn(`TAB_RECORD_KEPT ${handle} ${firstLine(error)}`); }
  };
  const wanted = uniqueHandles(handles);
  let list;
  try {
    list = await orca(LIST_MS, 'terminal', 'list', '--include-visual-layouts');
  } catch (error) {
    // 讀不到 list：分不出已關與還在，什麼都不關、不刪；先印一行 TAB_LIST_FAILED，有記錄的 handle 各記一行失敗。
    emit(`TAB_LIST_FAILED ${firstLine(error)}`);
    for (const handle of wanted) {
      if (recorded(handle) === null) { counts.untracked++; continue; }
      counts.failed++;
      emit(`TAB_CLOSE_FAILED ${handle} terminal-list ${firstLine(error)}`);
    }
    emit(summary(counts));
    return { lines, counts };
  }
  const terminals = list?.terminals ?? [];
  for (const handle of wanted) {
    const terminal = terminals.find(t => t.handle === handle);
    const record = recorded(handle);
    if (!terminal) {
      if (record === null) { counts.untracked++; continue; }
      drop(handle);
      counts.gone++;
      emit(`TAB_GONE ${handle}`);
      continue;
    }
    const title = tabTitleOf(list.visualLayouts, handle) ?? record;
    if (!title?.startsWith(CLOSE)) {
      counts.open++;
      emit(`TAB_OPEN ${handle} ${title ?? terminal.title ?? ''}`.trimEnd());
      continue;
    }
    try {
      await orca(CLOSE_MS, 'terminal', 'close', '--terminal', handle, '--tab');
      drop(handle);
      counts.closed++;
      emit(`TAB_CLOSED ${handle}`);
    } catch (error) {
      if (error?.code === STALE || String(error?.message ?? '').includes(STALE)) {
        drop(handle);
        counts.gone++;
        emit(`TAB_GONE ${handle}`);
      } else {
        counts.failed++;
        emit(`TAB_CLOSE_FAILED ${handle} ${firstLine(error)}`);
      }
    }
  }
  emit(summary(counts));
  return { lines, counts };
}

const summary = c => `SUMMARY closed=${c.closed} gone=${c.gone} open=${c.open} failed=${c.failed} untracked=${c.untracked}`;

/** 已關閉 `retro-candidates` Issue 的 handle（gh）；失敗丟錯。 */
function handlesFromGh() {
  const run = spawnSync('gh', ['issue', 'list', '--state', 'closed', '--label', 'retro-candidates', '--limit', '50', '--json', 'body'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`gh exit ${run.status}：${(run.stderr || '').trim().split('\n').at(-1) ?? ''}`);
  return JSON.parse(run.stdout).map(issue => handleOf(issue.body)).filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--handles');
  const source = at >= 0 ? args[at + 1] : undefined;
  if ((at >= 0 && (!source || (source.startsWith('--') && source !== '-'))) || args.length !== (at >= 0 ? 2 : 0)) {
    console.error(USAGE);
    process.exit(2);
  }
  let handles;
  try {
    handles = source === undefined ? handlesFromGh() : readFileSync(source === '-' ? 0 : source, 'utf8').split('\n');
  } catch (error) {
    console.log(`TAB_HANDLES_FAILED ${String(error?.message ?? error).split('\n')[0]}`);
    process.exit(1);
  }
  const cli = process.env.ORCA_CLI_COMMAND || 'orca';
  await closeTabs({
    handles,
    orca: (ms, ...rest) => orcaCall({ cli, signal: AbortSignal.timeout(ms) }, ...rest),
    log: line => console.log(line),
    warn: line => console.error(line),
  });
}
