#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// setup-workflow 正本（CoS item 41，owner 2026-11-20 核准）：未收集的 retro 達 N 則（預設 5），或最舊一則已滿 H 小時（預設 8，至少 1 則）時，
// issue-pilot coordinator 在安全點（一個 tick 的 Drain 與 Project tick hooks 之後、Pick 之前）開一個分頁跑 `/retro-collect`。
// 舊規則「retro-candidates 累積 ≥3（POOL_EMPTY 時 ≥1）」只寫在 issue-pilot SKILL 的 prose，沒有 script，ron-skills 的 adapter 也沒有 Retro trigger 條目，從沒觸發過。
//
// 用法：node scripts/pilot-retro-due.mjs <coordinator checkout> [--collect-in <checkout>] [--start]
//       node scripts/pilot-retro-due.mjs <Retro collect checkout> --log-collect <key> [--stopped] [--item <Issue 或名單項>=<結果>]...
//       node scripts/pilot-retro-due.mjs <Retro collect checkout> --pause <key> [--reason <原因>]
//   <coordinator checkout>：`.scratch/pilot/` 與 adapter（工作樹的 docs/agents/issue-run.md 及其 Pilot 段連到、再連到的同目錄 .md）所在。
//   --collect-in：Retro collect 條目指定 `/retro-collect` 跑的 checkout（Roster command 在這裡跑、分頁在這裡開、紀錄寫在這裡），預設同上。
//   啟用：adapter 有 `- **Retro trigger.**` 條目；沒有時印 RETRO_OFF no-trigger-entry。門檻是同一批檔裡的宣告行 `Retro trigger: count=<n> age=<h>h`，
//     沒宣告時 count=5 age=8h；宣告了卻不是這個格式時 RETRO_FAILED bad-declaration。
//     行尾可再加 ` repo-cap=<n>`（正整數，#1032）：帳本（pilot-capacity.mjs）裡本 repo（coordinator checkout 的目錄名）那一列加上它所有 session 列再加 1 超過 <n> 時，
//     本來要印 RETRO_DUE 或 RETRO_RESUME 的改印 RETRO_WAIT repo-cap；--start 開分頁前在帳本鎖裡以同一個上限再擋一次。沒寫時只查全機上限（只在 --start 時）。
//   未收集的 retro：
//     Retro collect 條目宣告了 `Roster command:`（ADR 0003 的 Declared roster）時，在 --collect-in 以 sh -c 跑它（反引號內的指令），
//       輸出裡第一個字在同一條目 `Roster due: <TOKEN>[,<TOKEN>…]` 列出的行各算一則（例如 spay2 的 `DONE`）；年齡取該行第一個 ISO 8601 時刻，
//       沒有時取該行第一個存在的檔案（絕對路徑或相對 --collect-in）的 mtime，都沒有時只計數、不算年齡。有 Roster command 卻沒有 Roster due 時 RETRO_FAILED roster-due-missing。
//     否則是開著的 `retro-candidates` Issue（tracker 照 docs/agents/issue-tracker.md：寫 glab 是 GitLab，其他用 gh，`--limit 1000`：gh 預設只回 30 張，
//       1123a 開著 42 張只看到 30 張），內文有 `From: retro-collect` 行的不算
//       （收集者自己的 retro，不讓一次收集觸發下一次），年齡取建立時間。掛 `cloud` label 的由雲端流程收，也不算，stderr 印 `CLOUD_SKIPPED <數量> #<n>…`。
//   安全點：`.scratch/pilot/batch-*.md` 有 `current: staged …` 的 batch（stage 到整合分支合入之間，含 regression 在跑）時，到期也只印 RETRO_WAIT。
//     批次狀態不在這裡的 repo（spay2 #1227：`.scratch/batch-<key>/state.md`，`current:` 在行中段，預設判定從來看不到）在 Retro trigger 條目宣告
//     `Retro safe point: \`<command>\``：到期時才在 coordinator checkout 以 sh -c 跑它，輸出第一個字是 `BUSY` 時印 `RETRO_WAIT busy <第二個字>`，
//     其他輸出（含沒有輸出）算安全；exit 非 0 或逾時印 `RETRO_FAILED safe-point exit <code>：<stderr 最後一行>`。宣告了就不再讀 .scratch/pilot/batch-*.md。
//   已有收集者：--collect-in 的 `.scratch/retro/collector`（`--start` 寫的 `<ISO 時刻> <handle>`）的 handle 還在 `orca terminal list`、標題是 `處理中｜` 開頭時，
//     到期也只印 RETRO_RUNNING；收集者跑完會把分頁換成待 Retro／待關閉，就不算在跑。讀不到 Orca（沒有 ORCA_CLI_COMMAND 或呼叫失敗）時當作沒有在跑。
//     標題沒換（#649：收完的分頁停在處理中｜，狀態列殘留「1 shell still running」或「← 1 agent」，連續 12 小時印 RETRO_RUNNING）時，
//     以檔案為準：紀錄的啟動時刻之後 reports/ 有檔、或 triggers.log 有 collect 行，就是收完了（collectedSince）。
//     例外（#907）：啟動後最新一筆 collect 行帶 `"stopped": true`（落地沒完成：收集者還在等 CI、或被 --pause 暫停）時，報告和那一行都不算收完，
//     除非那個 key 的 retro commit 已落在非 retro、非 `ci/` 分支上（retroLanded）；沒有 stopped 欄位的舊行照舊算收完。同一條規則也用在 key 的判斷（finishedKey）：
//     stopped 後 --pause 的 key 印 RETRO_RESUME <key>（pilot 暫停中印 RETRO_WAIT paused <key>），不是 RETRO_DUE。
//     手動開的收集者（沒經 --start、分頁標題沒有狀態前綴；CoS item 89：term_41eb9968「Retro-collect retro-candidates issues」收 20 張時這裡印了 RETRO_DUE）
//     由計畫檔認：--collect-in 的 `.scratch/retro/plan-<key>.md` 最近 4 小時內改過，而且還沒有 `reports/<日期>-<key>.md`、triggers.log 也沒有這個 key 的
//     collect 行（retro-collect 的 Close 兩者都寫，落地失敗也寫），而且這個 key 的 retro commit 還沒落在非 retro、非 `ci/` 分支上（retroLanded，#874：別的 repo 的收集借這裡落地時，這裡永遠不會有報告或 collect 行；
//     本機 refs/heads、refs/remotes 底下短名稱不含 `retro/`、也不是 CI 暫存分支 `ci/<sha>`（#1014）的 ref 上有 commit message 符合 `retro[ /]<key>` 的 commit 就算落地，不 fetch）時印 RETRO_RUNNING plan-<key>；超過 4 小時沒動的計畫檔當作中斷，不擋下一次。
//   空手收集（#913：認領全被搶，最新一筆 collect 行的每一項都是 `left out`）後一小時內印 RETRO_RUNNING empty-<key>：認領者還活著時不一輪開一個空手分頁，滿一小時後認領者已停就由下一個收集者 --take-stale 接手。
//   暫停中的收集（#725：1127a 暫停在安全點，恢復後這裡印 RETRO_DUE、開新分頁送 /retro-collect，和接手 worker 撞同一批候選）：
//     --collect-in 的 `.scratch/retro/<key>/paused`（--pause 寫，`<ISO 時刻> <原因>`；不改計畫檔格式）在、而且該 key 還沒有報告或 collect 行時，
//     不看門檻印 RETRO_RESUME <key>（多個時取標記最早的）；pilot 暫停中（hold 是 pilot-hold pause 寫的）印 RETRO_WAIT paused <key>，安全點照樣先判斷（RETRO_WAIT）。該 key 已有接手的收集者時印 RETRO_RUNNING：
//     收集者分頁同上（#649 的判斷），或 plan-<key>.md 在標記之後、4 小時內改過（暫停時剛寫的計畫檔不算接手）。
// stdout（一律一行）：
//   RETRO_OFF no-trigger-entry
//   RETRO_IDLE <則數> oldest=<小時|-> threshold count=<n> age=<h>h
//   RETRO_DUE <則數> oldest=<小時|-> → node scripts/pilot-retro-due.mjs <coordinator checkout> [--collect-in <checkout>] --start
//   RETRO_WAIT staged <batch key> <則數> oldest=<小時|->（到期，但 land 中；下一個 tick 再看）
//   RETRO_WAIT busy <key> <則數> oldest=<小時|->（到期，但宣告的 Retro safe point 印了 BUSY <key>）
//   RETRO_WAIT paused <key> <則數> oldest=<小時|->（有暫停的收集，但 pilot 還在暫停；恢復後印 RETRO_RESUME）
//   RETRO_WAIT repo-cap <合計>/<n> <則數> oldest=<小時|->（到期或有暫停的收集，但宣告的 repo-cap 已滿；合計含要開的這一個，名額空出後恢復，#1032）
//   RETRO_RUNNING <handle> <則數> oldest=<小時|->（到期，但已有收集者在跑）
//   RETRO_ASKING <handle> <問句，截 160 字> → 讀該分頁畫面，依規則在該分頁回答（#983：收集者在跑、畫面閒置在輸入框、輸入框上方最後一句助理文字以 ？ 或 ? 結尾；不看 2 小時 stuck 門檻，
//     取代 RETRO_RUNNING；讀畫面失敗時退回 RETRO_RUNNING）
//   RETRO_RESUME <key> <則數> oldest=<小時|-> → node scripts/pilot-retro-due.mjs <coordinator checkout> [--collect-in <checkout>] --start（暫停中的收集，接續它）
//     收集者啟動滿 2 小時、啟動後沒有 plan-*.md 寫入時行尾加 ` stuck=<小時>h → 讀該分頁畫面…`（spay2 followups 1157：分頁停在自動完成選單，印了約 14 小時）；
//     啟動後寫過計畫檔、但最新的一份超過 4 小時沒動時也加（#784：寫了計畫就死掉的收集者）。
//   RETRO_FAILED <原因>（tracker 或 Roster command 失敗、宣告格式錯；exit 1）
//   `STOP retro-collect-in <path> missing`（#881：帶了 --collect-in 而它不是既有的目錄，`<path>` 是旗標原值；什麼都不讀、不開分頁，exit 4。
//     investing 傳了打錯的路徑，照印 `RETRO_IDLE 0 oldest=-`、exit 0，和路徑正確時分不出來。沒帶旗標時不檢查）
//   --start：重新判斷，到期時開分頁（orca-session-split.mjs 的 openSession，新分頁、標題 `處理中｜retro-collect`，第一個 prompt `/retro-collect`），
//     寫 `.scratch/retro/collector`，印 RETRO_STARTED <handle>；沒到期時印上面那一行、不開；開分頁失敗印 RETRO_START_FAILED <原因>（exit 4）。
//     分頁已開才失敗（tui-timeout、send、orca，帶 handle）時照樣寫 collector（#784：沒紀錄時下一輪照印 RETRO_DUE、重試再開一個分頁），
//     下一輪印 RETRO_RUNNING <handle>，滿 2 小時帶 stuck=；分頁關掉後才再到期。
//     RETRO_RESUME 時第一個 prompt 是 `/retro-collect 接續 <key>（…）`，開成功後刪掉該 key 的 paused 標記，triggers.log 的 event 是 resume、多帶 key。
//     開分頁走 orca-session-split.mjs 的 openCountedSession（#622）：全機帳本（pilot-capacity.mjs）已滿時不開，印 `RETRO_START_FAILED capacity <合計>/<上限> [<repo>=<n>...] +1 → node scripts/pilot-capacity.mjs wait 1`；
//     宣告了 repo-cap、判斷之後名額才被占走時印 `RETRO_START_FAILED capacity repo <合計>/<n>`。
//     開成功時記一筆 `retro` session 列，repo 是 coordinator checkout 的目錄名（同 Probe 的 `--capacity <repo>`），由 Probe 每輪刷新或在收集者結束時清掉。
//     開成功時（CoS item 89：自動觸發沒接上卻沒人發現，要留證據）也在 --collect-in 的 `.scratch/retro/triggers.log`（JSONL）追加一行
//     `{"time","event":"start","trigger":"count"|"age"|"count+age","uncollected","oldestHours","handle","threshold":{"count","ageHours"[,"repoCap"]}}`，
//     並以同目錄的 pilot-decision.mjs 在 coordinator checkout 的 decisions.md 記一列（沒有那支或它失敗時 stderr 說明，照樣印 RETRO_STARTED）。
//   --log-collect <key>：`/retro-collect` 結束時在 `.scratch/retro/triggers.log` 追加 `{"time","event":"collect","key","collected","items":[{"ref","result"}]}`，
//     collected 是 --item 的數量；印 `RETRO_LOGGED <key> <collected>`。
//     --stopped（#907）：落地失敗或沒落完（等 CI、被暫停）時帶上，該行多記 `"stopped": true`，印 `RETRO_LOGGED <key> <collected> stopped`；收集沒結束，不算收完。
//   --pause <key>（--reason 是一行，可含空白）：收集暫停時（pilot-hold pause 時有收集者在跑，或收集者自己停在安全點）寫 `.scratch/retro/<key>/paused`；印 `RETRO_PAUSE_SET <key>`。
//   `<小時>` 取到小數一位。環境變數 RETRO_DUE_NOW（ISO 時刻）給測試固定現在時刻。
//   pilot-probe.mjs 每個 tick 以 evaluate() 印同一行（帶它已抓的 Issue，不再多跑一次 gh），coordinator 不必記得另外跑這一支。
// exit：0 印完；1 RETRO_FAILED；2 用法錯誤；4 RETRO_START_FAILED、STOP retro-collect-in。
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { trackerKind } from './lib/hosts.mjs';
import { orca, SPINNER } from './orca-session-send.mjs';
import { openCountedSession, recordFix } from './orca-session-split.mjs';
import { ledgerPath, repoTotal } from './pilot-capacity.mjs';
import { WORKING, recordedTitle, tabTitleOf } from './tab-state.mjs';

export const DEFAULT_COUNT = 5;
export const DEFAULT_AGE_HOURS = 8;
export const COLLECTOR_FILE = '.scratch/retro/collector';
export const TRIGGERS_LOG = '.scratch/retro/triggers.log';
export const TRACKER_LIMIT = 1000;
export const PLAN_FRESH_HOURS = 4;
/** retroLanded 往前看多久的 commit（天）：落地在計畫檔之後，7 天留給暫停後接續的收集。 */
export const LANDED_WINDOW_DAYS = 7;
export const STUCK_HOURS = 2;
/** 空手收集（每一項都是 left out）後等多久再到期：認領者一小時沒寫 transcript 才能被 --take-stale 接手（#913）。 */
export const EMPTY_WAIT_HOURS = 1;
export const PAUSED_FILE = 'paused';
const RETRO_KEY = /^[0-9A-Za-z][0-9A-Za-z_-]*$/;
const ADAPTER = 'docs/agents/issue-run.md';
const HOUR = 3_600_000;
const USAGE = '用法：node scripts/pilot-retro-due.mjs <coordinator checkout> [--collect-in <checkout>] [--start]｜<checkout> --log-collect <key> [--stopped] [--item <ref>=<result>]...｜<checkout> --pause <key> [--reason <原因>]';

/** #881：`--collect-in`（pilot-probe 的 `--retro-collect-in`）的值不是既有目錄時的 STOP 行，是的時候 null；`path` 照旗標原值印。 */
export function collectInMissing(path) {
  try {
    if (statSync(path).isDirectory()) return null;
  } catch { /* 不存在、路徑中段是檔案：都算 missing */ }
  return `STOP retro-collect-in ${path} missing`;
}

/** adapter 檔：issue-run.md，加上它 Pilot 段連到的同目錄 .md，再加上那些檔連到的同目錄 .md（spay2 的 Retro collect 在第二層）。[{ file, content }] */
export function adapterTexts(root) {
  const read = file => (existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null);
  const top = read(ADAPTER);
  if (top === null) return [];
  const dir = ADAPTER.slice(0, ADAPTER.lastIndexOf('/') + 1);
  const links = text => [...text.matchAll(/\]\((?:\.\/)?([^)/#\s]+\.md)(?:#[^)\s]*)?\)/g)].map(m => `${dir}${m[1]}`);
  const pilot = top.match(/^## Pilot[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '';
  const seen = new Map([[ADAPTER, top]]);
  let frontier = links(pilot);
  for (let depth = 0; depth < 2 && frontier.length; depth++) {
    const next = [];
    for (const file of frontier) {
      if (seen.has(file)) continue;
      const content = read(file);
      if (content === null) continue;
      seen.set(file, content);
      next.push(...links(content));
    }
    frontier = next;
  }
  return [...seen].map(([file, content]) => ({ file, content }));
}

/** 條目 `- **<name>.**` 的本文（含縮排子行），各檔相符的都接起來；沒有時空字串。 */
export function entryText(texts, name) {
  const out = [];
  for (const { content } of texts) {
    let current = null;
    for (const line of content.split('\n')) {
      const head = line.match(/^- \*\*(.+?)\.?\*\*/);
      if (head) { current = head[1] === name ? [line] : null; if (current) out.push(current); continue; }
      if (current && /^\s+\S/.test(line)) current.push(line);
      else current = null;
    }
  }
  return out.map(lines => lines.join('\n')).join('\n');
}

/** 門檻：`Retro trigger: count=<n> age=<h>h[ repo-cap=<n>]`，有寫 repo-cap 才有 `repoCap`；沒宣告時預設；格式錯時 null。 */
export function declaredThreshold(text) {
  const line = (text ?? '').match(/\bRetro trigger:[^\n`]*/)?.[0];
  if (!line) return { count: DEFAULT_COUNT, ageHours: DEFAULT_AGE_HOURS };
  const match = line.match(/^Retro trigger:\s*count=([1-9]\d*)\s+age=([1-9]\d*)h(?:\s+repo-cap=([1-9]\d*))?\s*$/);
  return match ? { count: Number(match[1]), ageHours: Number(match[2]), ...(match[3] ? { repoCap: Number(match[3]) } : {}) } : null;
}

/** Retro collect 條目的 Declared roster：{ command, due: [TOKEN…] | null }；沒有 Roster command 時 null。 */
export function declaredRoster(collectEntry) {
  const command = collectEntry.match(/Roster command:\s*`([^`]+)`/)?.[1];
  if (!command) return null;
  const due = collectEntry.match(/Roster due:\s*`?([A-Z][A-Z0-9_]*(?:\s*,\s*[A-Z][A-Z0-9_]*)*)`?/)?.[1];
  return { command, due: due ? due.split(',').map(token => token.trim()) : null };
}

/** Roster 輸出 → [{ id, createdAt: ms | null }]：第一個字在 due 裡的行。 */
export function rosterItems(output, due, cwd) {
  return output.split('\n').filter(line => due.includes(line.trim().split(/\s+/)[0])).map(line => {
    const words = line.trim().split(/\s+/);
    const iso = words.find(word => /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(word) && !Number.isNaN(Date.parse(word)));
    if (iso) return { id: words[1] ?? line, createdAt: Date.parse(iso) };
    const file = words.slice(1).map(word => (isAbsolute(word) ? word : join(cwd, word))).find(path => {
      try { return statSync(path).isFile(); } catch { return false; }
    });
    return { id: words[1] ?? line, createdAt: file ? statSync(file).mtimeMs : null };
  });
}

/** GraphQL 抓的開著 Issue（labels.nodes[].name，pilot-probe 的 tracker 查詢）裡掛 `retro-candidates` 的。 */
export const labelledRetro = issues => issues.filter(issue => (issue.labels?.nodes ?? issue.labels ?? []).some(label => (label.name ?? label) === 'retro-candidates'));

const isCloud = issue => (issue.labels?.nodes ?? issue.labels ?? []).some(label => (label.name ?? label) === 'cloud');

/** tracker 的 Issue 列表 → 未收集的 [{ id, createdAt }]：內文有 `From: retro-collect` 行的、掛 `cloud` 的（雲端自己收）不算；跳過的 cloud 單號印在 stderr。 */
export function trackerItems(issues) {
  const cloud = issues.filter(isCloud);
  if (cloud.length) console.error(`CLOUD_SKIPPED ${cloud.length} ${cloud.map(issue => `#${issue.number ?? issue.iid}`).join(' ')}`);
  return issues
    .filter(issue => !isCloud(issue))
    .filter(issue => !/^From: retro-collect\s*$/m.test(issue.body ?? issue.description ?? ''))
    .map(issue => ({ id: `#${issue.number ?? issue.iid}`, createdAt: Date.parse(issue.createdAt ?? issue.created_at) }));
}

/** stage 到合入之間的 batch key（`current: staged …`）；沒有時 null。 */
export function stagedBatch(checkout) {
  const dir = join(checkout, '.scratch/pilot');
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir).sort()) {
    const key = name.match(/^batch-(.+)\.md$/)?.[1];
    if (key && /^current:[ \t]*staged\b/m.test(readFileSync(join(dir, name), 'utf8'))) return key;
  }
  return null;
}

/** Retro trigger 條目宣告的安全點指令（`Retro safe point: \`<command>\``）；沒宣告時 null。 */
export function declaredSafePoint(triggerEntry) {
  return (triggerEntry ?? '').match(/Retro safe point:\s*`([^`]+)`/)?.[1] ?? null;
}

/**
 * 安全點：宣告了指令時跑它（輸出第一個字 BUSY → { reason: 'busy', key: 第二個字 }，否則 null；失敗時 throw，訊息是 RETRO_FAILED 的原因），
 * 沒宣告時是 stagedBatch（{ reason: 'staged', key } 或 null）。
 */
export function safePoint(checkout, command) {
  if (!command) {
    const key = stagedBatch(checkout);
    return key ? { reason: 'staged', key } : null;
  }
  const run = spawnSync('sh', ['-c', command], { cwd: checkout, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`safe-point exit ${run.status ?? run.error?.code ?? run.signal}：${(run.stderr || run.stdout || '').trim().split('\n').at(-1) ?? ''}`);
  const [word, key] = (run.stdout ?? '').trim().split(/\s+/);
  return word === 'BUSY' ? { reason: 'busy', key: key || '-' } : null;
}

const hours = ms => (ms === null ? '-' : `${(Math.floor(ms / HOUR * 10) / 10).toFixed(1)}h`);

/**
 * 判斷（純函式，測試邊界用）：items 為 [{ createdAt: ms | null }]。
 * 回 { state: 'IDLE'|'DUE'|'WAIT'|'RUNNING', count, oldest(ms|null) }：count ≥ threshold.count，或至少一則且最舊一則 ≥ ageHours 時到期；
 * 到期時 staged（batch key）優先於 running（handle）。
 */
export function retroDue({ items, threshold, now, staged = null, running = null, waitReason = 'staged' }) {
  const ages = items.map(item => item.createdAt).filter(at => Number.isFinite(at)).map(at => now - at);
  const oldest = ages.length ? Math.max(...ages) : null;
  const due = items.length >= threshold.count || (items.length > 0 && oldest !== null && oldest >= threshold.ageHours * HOUR);
  const state = !due ? 'IDLE' : staged ? 'WAIT' : running ? 'RUNNING' : 'DUE';
  const byCount = items.length >= threshold.count;
  const byAge = items.length > 0 && oldest !== null && oldest >= threshold.ageHours * HOUR;
  const trigger = !due ? null : byCount && byAge ? 'count+age' : byCount ? 'count' : 'age';
  return { state, count: items.length, oldest, staged, running, trigger, waitReason };
}

/** 判斷結果 → 輸出行。 */
export function dueLine(result, threshold, startCommand) {
  const tail = `${result.count} oldest=${hours(result.oldest)}`;
  if (result.state === 'IDLE') return `RETRO_IDLE ${tail} threshold count=${threshold.count} age=${threshold.ageHours}h`;
  if (result.state === 'WAIT') return `RETRO_WAIT ${result.waitReason ?? 'staged'} ${result.staged} ${tail}`;
  if (result.state === 'RUNNING' && result.asking) return `RETRO_ASKING ${result.running} ${result.asking} → 讀該分頁畫面，依規則在該分頁回答`;
  if (result.state === 'RUNNING') return `RETRO_RUNNING ${result.running} ${tail}${result.stuck ? ` stuck=${hours(result.stuck)} → 讀該分頁畫面；停在輸入框或選單就按 Enter（orca-session-send 等不到 tui-idle 會 STOP tui-timeout），在問問題就在該分頁回答` : ''}`;
  if (result.state === 'RESUME') return `RETRO_RESUME ${result.resume} ${tail} → ${startCommand}`;
  return `RETRO_DUE ${tail} → ${startCommand}`;
}

/**
 * 收集者啟動（since，ms）之後已收完：`.scratch/retro/reports/` 有 mtime ≥ since 的檔，或 triggers.log 有 time ≥ since 的 collect 行
 * （retro-collect 的 Close 兩者都寫，落地失敗也寫）。#649：收完的分頁標題可能留在處理中｜、狀態列殘留 shell／agent 計數，不能當成在跑。
 */
export function collectedSince(collectIn, since) {
  if (!Number.isFinite(since)) return false;
  const lines = collectRecords(collectIn).filter(record => Date.parse(record.time) >= since);
  const last = lines.at(-1);
  // 最新一筆是 stopped（落地沒完成，收集者還在等 CI 或被暫停）：報告和那一行都不算收完，除非 retro commit 已落地。
  if (last?.stopped === true) return typeof last.key === 'string' && retroLanded(collectIn, last.key);
  if (last) return true;
  const dir = join(collectIn, '.scratch/retro/reports');
  return existsSync(dir) && readdirSync(dir).some(name => statSync(join(dir, name)).mtimeMs >= since);
}

/** triggers.log 的 collect 行（依檔案順序，壞行略過）。 */
function collectRecords(collectIn) {
  const log = existsSync(join(collectIn, TRIGGERS_LOG)) ? readFileSync(join(collectIn, TRIGGERS_LOG), 'utf8') : '';
  return log.split('\n').flatMap(line => {
    try { const record = JSON.parse(line); return record.event === 'collect' ? [record] : []; } catch { return []; }
  });
}

/** 收集者分頁還在跑：紀錄的 handle 在 terminal list，分頁標題（Orca 的版面資料；沒涵蓋時用 tab-state 的紀錄）以 `處理中｜` 開頭，而且啟動後還沒收完（collectedSince）。 */
export async function runningCollector(collectIn, cli) {
  const record = join(collectIn, COLLECTOR_FILE);
  if (!cli || !existsSync(record)) return null;
  const [at, handle] = readFileSync(record, 'utf8').trim().split(/\s+/);
  if (!handle || collectedSince(collectIn, Date.parse(at))) return null;
  try {
    const list = await orca({ cli, signal: AbortSignal.timeout(15000) }, 'terminal', 'list', '--include-visual-layouts');
    if (!(list.terminals ?? []).some(terminal => terminal.handle === handle)) return null;
    const title = tabTitleOf(list.visualLayouts, handle) ?? recordedTitle(handle) ?? '';
    return title.startsWith(`${WORKING}｜`) ? handle : null;
  } catch {
    return null;
  }
}

/**
 * 收集者分頁閒置在輸入框、輸入框上方最後一句助理文字以 `？`／`?` 結尾時回該句（去 `●`／`⏺` 前綴，截 160 字），否則 null（#983：收集者問「要我重跑 … 嗎？」後閒置約 4 小時）。
 * 工作中（spinner、`esc to interrupt`）、讀畫面失敗、找不到輸入框都回 null，呼叫端照舊印 RETRO_RUNNING。
 */
export async function askingQuestion(handle, cli) {
  if (!cli) return null;
  try {
    const { terminal } = await orca({ cli, signal: AbortSignal.timeout(15000) }, 'terminal', 'read', '--terminal', handle, '--screen');
    const rows = (Array.isArray(terminal?.tail) ? terminal.tail : [terminal?.tail ?? '']).flatMap(line => String(line).split('\n'));
    if (rows.some(row => row.includes('esc to interrupt') || SPINNER.test(row))) return null;
    const border = row => /^[\s─━│┃╭╮╰╯╌╍┄┅┈┉═]*$/u.test(row);
    let i = rows.length - 1;
    while (i >= 0 && (border(rows[i]) || rows[i].trim().startsWith('⏵⏵'))) i--;
    if (i < 0 || !/^❯\s*$/.test(rows[i].trim())) return null;
    i--;
    // 輸入框上方是回合結束的完成行 `✻ Cogitated for 48s · done 6:01 PM`（真實畫面，retro 1219b），略過它才是最後一句助理文字。
    const finished = row => /^\s*[·✢✳✶✻✽*]\s+\S+ for \d/u.test(row);
    while (i >= 0 && (border(rows[i]) || finished(rows[i]))) i--;
    if (i < 0) return null;
    const text = rows[i].trim().replace(/^[●⏺]\s*/, '');
    return /[？?]$/.test(text) ? [...text].slice(0, 160).join('') : null;
  } catch {
    return null;
  }
}

/**
 * 收集者卡住時回啟動至今的 ms，否則 null：啟動滿 STUCK_HOURS、啟動後沒有任何 `plan-*.md` 寫入（連計畫都沒寫；spay2 followups 1157：
 * 分頁停在自動完成選單、/retro-collect 從沒送出，標題仍是處理中｜，RETRO_RUNNING 印了約 14 小時），
 * 或啟動後寫過計畫檔、但最新的一份已 PLAN_FRESH_HOURS 沒動（#784：寫了計畫就死掉，標題停在處理中｜）。
 */
export function stuckSince(collectIn, now) {
  const at = Date.parse(readFileSync(join(collectIn, COLLECTOR_FILE), 'utf8').trim().split(/\s+/)[0]);
  if (!(now - at >= STUCK_HOURS * HOUR)) return null;
  const dir = join(collectIn, '.scratch/retro');
  const plans = readdirSync(dir).filter(name => /^plan-.+\.md$/.test(name)).map(name => statSync(join(dir, name)).mtimeMs).filter(mtime => mtime >= at);
  return !plans.length || now - Math.max(...plans) >= PLAN_FRESH_HOURS * HOUR ? now - at : null;
}

/**
 * key 的 retro commit 已落在非 retro、非 `ci/` 分支上（#874）：本機 refs/heads、refs/remotes 底下短名稱不含 `retro/`、也不是 `ci/<sha>` 的 ref，有 commit message（`--grep` 比對整個 message）
 * 符合 `retro[ /]<key>`（key 後面不是英數字）的 commit，例如 `chore: retro 1208c …`、`Merge pull request #867 from <owner>/retro/1208c`、
 * `Merge branch 'retro/1208c' into 'main'`。`retro/<key>` 與 `origin/retro/<key>` 落地前就有那個 commit，不算。
 * CI 的暫存分支 `ci/<sha>` 與 `origin/ci/<sha>` 指向還沒落地的 retro commit，也不算（#1014）。不 fetch。
 * 只算 committer date 在 `since`（計畫檔的 mtime；拿不到用現在）往前 LANDED_WINDOW_DAYS 天之後的 commit：key 是 `<MMDD><字母>`，
 * 明年同一天的 key 不能撞到今年已在 main 上的 commit，舊 commit 內文提到 `retro <key>` 也不算；落地在計畫檔之後，7 天留給暫停後接續的收集。
 * 不是 git repo、git 失敗、沒有符合的 ref 時當作沒落地。
 */
export function retroLanded(collectIn, key, since = Date.now()) {
  const git = args => spawnSync('git', args, { cwd: collectIn, encoding: 'utf8', timeout: 30000, killSignal: 9, maxBuffer: 16 * 1024 * 1024 });
  const refs = git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  if (refs.error || refs.status !== 0) return false;
  const names = refs.stdout.split('\n').filter(ref => ref && !/^refs\/(heads|remotes)\/(.*\/)?retro\//.test(ref) && !/^refs\/(heads|remotes\/[^/]+)\/ci\//.test(ref) && !/\/HEAD$/.test(ref));
  if (!names.length) return false;
  const pattern = `retro[ /]${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`;
  const found = git(['log', '-E', '-i', '-1', '--format=%H', `--since=${new Date(since - LANDED_WINDOW_DAYS * 24 * HOUR).toISOString()}`, `--grep=${pattern}`, ...names, '--']);
  return !found.error && found.status === 0 && found.stdout.trim() !== '';
}

/** key → 已收完：有 `reports/<日期>-<key>.md`，或 triggers.log 有這個 key 的 collect 行（retro-collect 的 Close 兩者都寫，落地失敗也寫）；但最新的 collect 行是 stopped 時都不算（#907）。planInProgress 與 pausedCollect 共用；「已落地」只有 planInProgress 看（retroLanded）。 */
function finishedKey(collectIn) {
  const dir = join(collectIn, '.scratch/retro');
  const reports = existsSync(join(dir, 'reports')) ? readdirSync(join(dir, 'reports')) : [];
  const latest = new Map(collectRecords(collectIn).map(record => [record.key, record]));
  // 該 key 最新一筆 collect 行是 stopped：報告和那一行都不算收完，除非 retro commit 已落地（retroLanded）。
  return key => latest.get(key)?.stopped === true ? retroLanded(collectIn, key)
    : reports.some(report => report.endsWith(`-${key}.md`)) || latest.has(key);
}

/** 還在收集的計畫檔：最近 PLAN_FRESH_HOURS 內改過、沒有報告、triggers.log 沒有 collect 行、retro commit 也還沒落地（retroLanded，排在前兩者之後才呼叫 git）的 `plan-<key>.md`，回 `plan-<key>`；沒有時 null。 */
export function planInProgress(collectIn, now) {
  const dir = join(collectIn, '.scratch/retro');
  if (!existsSync(dir)) return null;
  const finished = finishedKey(collectIn);
  const plans = readdirSync(dir).map(name => ({ name, key: name.match(/^plan-(.+)\.md$/)?.[1] })).filter(({ key }) => key)
    .map(plan => ({ ...plan, mtime: statSync(join(dir, plan.name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  const live = plans.find(({ key, mtime }) => now - mtime < PLAN_FRESH_HOURS * HOUR && !finished(key) && !retroLanded(collectIn, key, mtime));
  return live ? `plan-${live.key}` : null;
}

/** 最新一筆 collect 行是空手收集（每一項都 `left out`：認領全被別的 session 搶走，#913）而且還沒滿 EMPTY_WAIT_HOURS（`time` 缺或解析不了時算還沒滿）時回 `empty-<key>`，否則 null。
 *  認領者還活著時立刻到期只會一輪開一個空手分頁；滿一小時後認領者若已停，下一個收集者就能 --take-stale 接手。 */
export function emptyCollect(collectIn, now) {
  const last = collectRecords(collectIn).at(-1);
  const items = Array.isArray(last?.items) ? last.items : [];
  if (!items.length || !items.every(({ result }) => /^left out\b/.test(result ?? ''))) return null;
  // time 缺或解析不了（NaN）時當成剛收過、冷卻中：`now - NaN < …` 為 false 會 fail open 立刻到期（#939）。
  const at = Date.parse(last.time);
  return Number.isNaN(at) || now - at < EMPTY_WAIT_HOURS * HOUR ? `empty-${last.key}` : null;
}

/** 暫停中的收集（#725）：`.scratch/retro/<key>/paused` 在、該 key 還沒收完的，標記最早的那個 { key, at: ms }；沒有時 null。 */
export function pausedCollect(collectIn) {
  const dir = join(collectIn, '.scratch/retro');
  if (!existsSync(dir)) return null;
  const finished = finishedKey(collectIn);
  const marks = readdirSync(dir).filter(key => RETRO_KEY.test(key) && existsSync(join(dir, key, PAUSED_FILE)) && !finished(key))
    .map(key => ({ key, at: statSync(join(dir, key, PAUSED_FILE)).mtimeMs })).sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  return marks[0] ?? null;
}

/** coordinator checkout 的 pilot 在暫停（`.scratch/pilot/hold` 是 `kind: "pause"`，同 pilot-probe 的 pauseHold）。 */
export function pilotPaused(checkout) {
  try { return JSON.parse(readFileSync(join(checkout, '.scratch/pilot/hold'), 'utf8'))?.kind === 'pause'; } catch { return false; }
}

/** 暫停的 key 已有接手的收集者：收集者分頁（runningCollector，#649 的判斷），或 plan-<key>.md 在標記之後、PLAN_FRESH_HOURS 內改過。 */
export async function resumeTakeover(collectIn, cli, paused, now) {
  const handle = await runningCollector(collectIn, cli);
  if (handle) return handle;
  const plan = join(collectIn, '.scratch/retro', `plan-${paused.key}.md`);
  if (!existsSync(plan)) return null;
  const mtime = statSync(plan).mtimeMs;
  return mtime > paused.at && now - mtime < PLAN_FRESH_HOURS * HOUR ? `plan-${paused.key}` : null;
}

/** 未收集的 retro：[{ id, createdAt }]；失敗時 throw（訊息是 RETRO_FAILED 的原因）。
 *  issues：呼叫者已從 GitHub 抓好的開著 Issue（pilot-probe 的 GraphQL 結果，全部頁），給了就不再跑 gh；GitLab 與 Declared roster 不用它。 */
export function uncollected(checkout, collectIn, texts, issues) {
  const roster = declaredRoster(entryText(texts, 'Retro collect'));
  if (roster) {
    if (!roster.due) throw new Error('roster-due-missing');
    const run = spawnSync('sh', ['-c', roster.command], { cwd: collectIn, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
    if (run.status !== 0) throw new Error(`roster exit ${run.status ?? run.signal}：${(run.stderr || run.stdout).trim().split('\n').at(-1) ?? ''}`);
    return rosterItems(run.stdout, roster.due, collectIn);
  }
  const doc = existsSync(join(checkout, 'docs/agents/issue-tracker.md')) ? readFileSync(join(checkout, 'docs/agents/issue-tracker.md'), 'utf8') : null;
  const gitlab = trackerKind(doc) === 'gitlab';
  if (issues && !gitlab) return trackerItems(labelledRetro(issues));
  const [bin, args] = gitlab
    ? ['glab', ['issue', 'list', '--label', 'retro-candidates', '--per-page', '100', '-O', 'json']]
    : ['gh', ['issue', 'list', '--state', 'open', '--label', 'retro-candidates', '--limit', String(TRACKER_LIMIT), '--json', 'number,createdAt,body,labels']];
  const run = spawnSync(bin, args, { cwd: checkout, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`${bin} exit ${run.status ?? run.error?.code ?? run.signal}：${(run.stderr ?? '').trim().split('\n').at(-1) ?? ''}`);
  return trackerItems(JSON.parse(run.stdout || '[]'));
}

/**
 * 宣告了 repo-cap（#1032）而再開一個就超過時，把要開分頁的結果（DUE、RESUME）改成 WAIT repo-cap；其他結果原樣。
 * `repoRunning` 是呼叫者剛數的在跑成員數（Probe 在改寫帳本之前呼叫，帳本還是上一輪的值），沒給時取帳本的那一列。
 */
function capped(result, { threshold, checkout, repoRunning }) {
  if (threshold.repoCap === undefined || !['DUE', 'RESUME'].includes(result.state)) return result;
  const total = repoTotal(ledgerPath(), basename(checkout), { running: repoRunning }) + 1;
  return total > threshold.repoCap ? { ...result, state: 'WAIT', waitReason: 'repo-cap', staged: `${total}/${threshold.repoCap}` } : result;
}

/** 整支的判斷：{ line, result? }；`repoRunning` 見 capped。 */
export async function evaluate({ checkout, collectIn, cli, now, startCommand, issues, repoRunning }) {
  const texts = adapterTexts(checkout);
  if (!entryText(texts, 'Retro trigger')) return { line: 'RETRO_OFF no-trigger-entry' };
  const declared = texts.map(({ content }) => content).join('\n');
  const threshold = declaredThreshold(declared);
  if (!threshold) return { line: `RETRO_FAILED bad-declaration（格式：Retro trigger: count=<n> age=<h>h${/\bRetro trigger:[^\n`]*repo-cap/.test(declared) ? ' [repo-cap=<n>]' : ''}）`, failed: true };
  let items;
  try {
    items = uncollected(checkout, collectIn, texts, issues);
  } catch (error) {
    return { line: `RETRO_FAILED ${error.message}`, failed: true };
  }
  // 暫停中的收集不看門檻：它已認領候選，開新收集會撞同一批（#725）。
  const paused = pausedCollect(collectIn);
  if (paused) {
    // pilot 暫停中（pilot-hold pause 的 hold 檔，#724）不接續：恢復後才印 RETRO_RESUME。
    let wait = pilotPaused(checkout) ? { reason: 'paused', key: paused.key } : null;
    try {
      wait ??= safePoint(checkout, declaredSafePoint(entryText(texts, 'Retro trigger')));
    } catch (error) {
      return { line: `RETRO_FAILED ${error.message}`, failed: true };
    }
    const running = wait ? null : await resumeTakeover(collectIn, cli, paused, now);
    const base = retroDue({ items, threshold, now });
    const result = capped({ ...base, state: wait ? 'WAIT' : running ? 'RUNNING' : 'RESUME', staged: wait?.key ?? null, running, waitReason: wait?.reason, trigger: 'resume', resume: paused.key }, { threshold, checkout, repoRunning });
    if (result.state === 'RUNNING' && !running.startsWith('plan-')) {
      result.stuck = stuckSince(collectIn, now);
      result.asking = await askingQuestion(running, cli);
    }
    return { line: dueLine(result, threshold, startCommand), result, threshold };
  }
  // 安全點只在到期時判斷：宣告的指令可能要讀整個 pilot 狀態（spay2 #1227）。
  let wait = null;
  if (retroDue({ items, threshold, now }).state === 'DUE') {
    try {
      wait = safePoint(checkout, declaredSafePoint(entryText(texts, 'Retro trigger')));
    } catch (error) {
      return { line: `RETRO_FAILED ${error.message}`, failed: true };
    }
  }
  const staged = wait?.key ?? null;
  const probe = retroDue({ items, threshold, now, staged, waitReason: wait?.reason });
  const running = probe.state === 'DUE' ? (await runningCollector(collectIn, cli)) ?? planInProgress(collectIn, now) ?? emptyCollect(collectIn, now) : null;
  const result = capped(retroDue({ items, threshold, now, staged, running, waitReason: wait?.reason }), { threshold, checkout, repoRunning });
  if (result.state === 'RUNNING' && !/^(plan|empty)-/.test(running)) {
    result.stuck = stuckSince(collectIn, now);
    result.asking = await askingQuestion(running, cli);
  }
  return { line: dueLine(result, threshold, startCommand), result, threshold };
}

/** `.scratch/retro/triggers.log` 追加一行 JSON。 */
export function appendTrigger(collectIn, record) {
  mkdirSync(join(collectIn, '.scratch/retro'), { recursive: true });
  appendFileSync(join(collectIn, TRIGGERS_LOG), `${JSON.stringify(record)}\n`);
}

/** 開分頁成功後的紀錄：triggers.log 一行、decisions.md 一列（同目錄的 pilot-decision.mjs）。回 decisions 失敗的原因或 null。 */
export function recordStart({ checkout, collectIn, now, result, threshold, handle }) {
  const oldestHours = result.oldest === null ? null : Math.floor(result.oldest / HOUR * 10) / 10;
  const resume = result.state === 'RESUME' ? { key: result.resume } : {};
  appendTrigger(collectIn, { time: new Date(now).toISOString(), event: resume.key ? 'resume' : 'start', ...resume, trigger: result.trigger, uncollected: result.count, oldestHours, handle, threshold });
  const decision = join(dirname(fileURLToPath(import.meta.url)), 'pilot-decision.mjs');
  if (!existsSync(decision)) return 'no-pilot-decision';
  const run = spawnSync(process.execPath, [decision, checkout,
    '--decision', resume.key ? `retro-collect 接續暫停的 ${resume.key}，開分頁 ${handle}` : `retro-collect 自動觸發，開分頁 ${handle}`,
    '--reason', resume.key ? `RETRO_RESUME ${resume.key} ${result.count} oldest=${hours(result.oldest)}` : `RETRO_DUE ${result.trigger} ${result.count} oldest=${hours(result.oldest)}（門檻 count=${threshold.count} age=${threshold.ageHours}h）`,
    '--evidence', `${join(collectIn, TRIGGERS_LOG)}`,
    '--result', `RETRO_STARTED ${handle}`], { encoding: 'utf8' });
  return run.status === 0 ? null : `pilot-decision exit ${run.status}：${(run.stderr || run.stdout).trim().split('\n').at(-1) ?? ''}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const positional = [];
  let collectArg;
  let start = false;
  let logKey;
  let stopped = false;
  let pauseKey;
  let pauseReason;
  const logItems = [];
  let bad = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--start') start = true;
    else if (args[i] === '--log-collect') { logKey = args[++i]; if (!logKey || logKey.startsWith('--')) bad = true; }
    else if (args[i] === '--stopped') stopped = true;
    else if (args[i] === '--pause') { pauseKey = args[++i]; if (!RETRO_KEY.test(pauseKey ?? '')) bad = true; }
    else if (args[i] === '--reason') { pauseReason = args[++i]; if (!pauseReason || pauseReason.startsWith('--') || /[\r\n]/.test(pauseReason)) bad = true; }
    else if (args[i] === '--item') {
      const item = args[++i] ?? '';
      const at = item.indexOf('=');
      if (at < 1 || at === item.length - 1) bad = true;
      else logItems.push({ ref: item.slice(0, at), result: item.slice(at + 1) });
    }
    else if (args[i] === '--collect-in') { collectArg = args[++i]; if (!collectArg || collectArg.startsWith('--')) bad = true; }
    else if (args[i].startsWith('--')) bad = true;
    else positional.push(args[i]);
  }
  // --item 只跟 --log-collect；--log-collect 不和判斷用的 --start、--collect-in 混用。
  const logMisuse = logKey === undefined ? logItems.length > 0 || stopped : start || collectArg !== undefined;
  // --reason 只跟 --pause；--pause 不和其他模式混用。
  const pauseMisuse = pauseKey === undefined ? pauseReason !== undefined : stopped || start || collectArg !== undefined || logKey !== undefined || logItems.length > 0;
  if (bad || positional.length !== 1 || logMisuse || pauseMisuse) {
    console.error(USAGE);
    process.exit(2);
  }
  if (pauseKey !== undefined) {
    const now = process.env.RETRO_DUE_NOW ? Date.parse(process.env.RETRO_DUE_NOW) : Date.now();
    const dir = join(resolve(positional[0]), '.scratch/retro', pauseKey);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PAUSED_FILE), `${new Date(now).toISOString()} ${pauseReason ?? '-'}\n`);
    console.log(`RETRO_PAUSE_SET ${pauseKey}`);
    process.exit(0);
  }
  if (logKey !== undefined) {
    const now = process.env.RETRO_DUE_NOW ? Date.parse(process.env.RETRO_DUE_NOW) : Date.now();
    appendTrigger(resolve(positional[0]), { time: new Date(now).toISOString(), event: 'collect', key: logKey, collected: logItems.length, items: logItems, ...(stopped ? { stopped: true } : {}) });
    console.log(`RETRO_LOGGED ${logKey} ${logItems.length}${stopped ? ' stopped' : ''}`);
    process.exit(0);
  }
  const checkout = resolve(positional[0]);
  const collectIn = resolve(collectArg ?? positional[0]);
  // #881：打錯的 --collect-in 讀不到任何紀錄，結果和「沒有未收集的 retro」一樣；先停，不判斷、不開分頁。
  const missing = collectArg === undefined ? null : collectInMissing(collectArg);
  if (missing) {
    console.log(missing);
    process.exit(4);
  }
  const now = process.env.RETRO_DUE_NOW ? Date.parse(process.env.RETRO_DUE_NOW) : Date.now();
  const cli = process.env.ORCA_CLI_COMMAND;
  const startCommand = `node scripts/pilot-retro-due.mjs ${positional[0]}${collectArg ? ` --collect-in ${collectArg}` : ''} --start`;
  const { line, result, failed, threshold } = await evaluate({ checkout, collectIn, cli, now, startCommand });
  if (!start || !['DUE', 'RESUME'].includes(result?.state)) {
    console.log(line);
    process.exit(failed ? 1 : 0);
  }
  if (!cli) {
    console.log('RETRO_START_FAILED no-orca（沒有 ORCA_CLI_COMMAND；請人在主 checkout 輸入 /retro-collect）');
    process.exit(4);
  }
  const prompt = result.state === 'RESUME'
    ? `/retro-collect 接續 ${result.resume}（暫停的收集：讀 .scratch/retro/plan-${result.resume}.md，從還沒做完的行接著做，不開新的收集）`
    : '/retro-collect';
  const opened = await openCountedSession({ cli }, { title: 'retro-collect', prompt, main: collectIn, newTab: true }, { repo: basename(checkout), kind: 'retro', repoCap: threshold.repoCap });
  if (opened.recordError) console.error(`WARN capacity-record ${opened.recordError} → ${recordFix({ repo: basename(checkout), kind: 'retro', ...opened })}`);
  // 分頁已開才失敗（帶 handle）時也記下收集者：下一輪 runningCollector 看得到它，不再開第二個分頁（#784）。
  // 寫不進去時失敗路徑照樣印 RETRO_START_FAILED、exit 4，原因印在 stderr；成功路徑照舊拋出。
  if (opened.handle) {
    try {
      mkdirSync(join(collectIn, '.scratch/retro'), { recursive: true });
      writeFileSync(join(collectIn, COLLECTOR_FILE), `${new Date(now).toISOString()} ${opened.handle}\n`);
    } catch (error) {
      if (!opened.stop) throw error;
      console.error(`collector 沒記到（${error.message}）；下一輪可能再開一個分頁，先關掉 ${opened.handle}`);
    }
  }
  if (opened.stop) {
    console.log(`RETRO_START_FAILED ${opened.stop}`);
    process.exit(4);
  }
  if (result.state === 'RESUME') rmSync(join(collectIn, '.scratch/retro', result.resume, PAUSED_FILE), { force: true });
  const recordError = recordStart({ checkout, collectIn, now, result, threshold, handle: opened.handle });
  if (recordError) console.error(`decisions.md 沒記到（${recordError}）；triggers.log 已記`);
  console.log(`RETRO_STARTED ${opened.handle}`);
}
