#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// issue-run adapter 的 Review：以固定模型／effort 執行 Codex code-review，並以確定性規則判定結果。
// 用法：node scripts/run-codex-review.mjs [--force-codex] <baseline|state:<path>> <spec> <worktree> <out-dir> [rulings]
// baseline 寫成 `state:<path>` 時讀該檔（相對路徑以 runner cwd 解析）的 `baseline:` 行（40 位 SHA）當 fixed point，讓 sync 與 review 串在同一個命令時
// review 拿到 sync 剛寫回的值（spay2 retro 5e2b0c21#2：寫死的舊 baseline 回 BASELINE_STALE，多跑一輪）。檔案讀不到或沒有 40 位 SHA 的 `baseline:` 行時
// 判 BASELINE_STATE_UNREADABLE（actionable，JSON 帶 state 與 reason：檢查路徑，或先跑 sync 寫入 baseline:），不呼叫 Codex。
//       node scripts/run-codex-review.mjs --quota（唯讀：不呼叫 Codex，讀 $CODEX_HOME（預設 ~/.codex）/sessions 最新 rollout 的 rate_limits）
// --quota 印一行 `CODEX_QUOTA used_percent=<n|?> window_minutes=<n|?> resets_at=<ISO|?> reached=<rate_limit_reached_type|none>`（not actionable，只供參考：
// 是上一次 Codex 呼叫留下的舊紀錄，不能拿來決定跳過 runner），找不到任何 rollout 時印 `CODEX_QUOTA_UNKNOWN`；皆 exit 0。
// 欄位都取自最新一份帶 rate_limits 的 rollout：reached 取該檔最新一筆，used_percent／window_minutes／resets_at 取同一檔最新一筆帶 secondary（週額度）的；
// 同一檔沒有 secondary（額度用完時為 null）就印 ?，不拿更舊 rollout 的 resets_at 拼湊（CoS item 124）。resets_at 不用來擋人，也不寫進 hint。
// 不讀 rollout 做額度預檢（CoS item 124）：舊的預檢只讀本機 rollout，判定用完就不呼叫，於是不會產生新 rollout，
// 11-21 20:51 一筆 workspace_member_credits_depleted 之後擋了 spay2 約三天、25 次 review，期間 credits 早已恢復。額度不足改由執行後的 log 判定。
// 額度種類與重置時間（CoS item 67）：NO_CREDITS 時從這次呼叫的 rollout（codex.log 開頭 `session id:` 對應的 rollout-*-<id>.jsonl，不拿別份拼湊）
// 與錯誤訊息判定 quotaKind：5h（primary 用完，resetAt 取 primary）、weekly（secondary 用完，取 secondary）、credits（credits 用完或 reached_type 含 credit）、
// unknown（判斷不出）。resetAt 從這兩處取得到時 resetAtSource=parsed；取不到時改讀 Orca 顯示的額度（spay2 retro 26cb1da2#2：估計值比 Orca 晚約兩小時）：
// `$ORCA_CLI_COMMAND account list --json` 的 result.rateLimits.codex，session（5 小時）與 weekly 之中 usedPercent 滿 100、resetsAt（epoch 毫秒）在未來
// 且不超過該視窗等待上限的，兩者都符合取較晚的，記 resetAtSource=orca。取自 weekly 時 quotaKind 記 weekly（等待上限才是 7 天），取自 session 時保留原本判定的種類，unknown 才記 5h。
// 沒設 ORCA_CLI_COMMAND、讀不到、逾時（15 秒）、格式不符或沒有符合的視窗時，以撞到時間＋5 小時保守估計（resetAtSource=estimated）。Orca 的輸出含帳號資料，不印也不記。
// 等待規則：呼叫前讀 review-log.jsonl 最近一筆 quota 紀錄（之後若有 Codex 成功則不算），它的 resetAt 還沒到、且距現在不超過上限
// （weekly 7 天，其餘 5 小時）時，直接印 `REVIEWER=claude reason=quota-wait quotaKind=<…> resetAt=<ISO>` 不呼叫 Codex；時間一到就照常先試 Codex，
// 上限讓一筆錯誤的 resetAt 不會無限期鎖死。`--force-codex` 或 CODEX_REVIEW_FORCE=1 略過等待規則（owner 確認額度已恢復時用）。
// 自動串接 claude runner（retro 54bf11fb#2，取代 retro 7c8a46cb#1 的只印 hint）：reason 為 quota 或 quota-wait，且 runner cwd 或 worktree（依此順序）有
// scripts/run-claude-review.mjs 時，照常印 REVIEWER= 首行、寫紀錄、在 stderr 印 JSON（多帶 chained：實際執行的命令），接著以 stdio inherit、cwd 為找到它的目錄
// 執行 `node scripts/run-claude-review.mjs <本次位置參數>`，exit code 跟隨它（被 signal 終止時 exit 1）。所以 stdout 第二行起是 claude runner 的輸出，
// 本輪結論以它的 `REVIEWER=claude-api …`／`REVIEWER=claude reason=…` 行為準。cwd 與 runner cwd 相同時位置參數原樣傳；只在 worktree 找到時，
// spec／worktree／out-dir／rulings 與 `state:<path>` 改成以 runner cwd 解析的絕對路徑，不讓相對路徑換了 cwd 後指錯。
// 只串接 quota／quota-wait：claude runner 是額度用完時的替代 reviewer；not-installed、not-logged-in、timeout、error:* 是環境或 review 本身的問題
// （例如 REVIEW_WROTE_REPO、MODEL_MISMATCH 要人看），不自動換 reviewer，維持印 REVIEWER= 後 exit 1。沒有 run-claude-review.mjs 時維持「改用 code-review skill」hint 與 exit 1。
// 每次結束在 stdout 印一行 reviewer 結論（actionable）：`REVIEWER=codex model=<model>`（成功，JSON 在下一行），
// 或 `REVIEWER=claude reason=<quota|not-installed|not-logged-in|timeout|error:<CODE>>`（Codex 不可用，本輪改用 code-review skill，JSON 在 stderr）；
// reason 為 quota 或 quota-wait 時同一行另帶 ` quotaKind=<5h|weekly|credits|unknown> resetAt=<ISO>`，reviewer.json 與 review-log 另記 resetAtSource；
// 參數或 baseline 錯誤（USAGE、SPEC_MISSING、SPEC_NOT_REVIEWED、RULINGS_*、BASELINE_*、SNAPSHOT_FAILED）不印 REVIEWER：修正後重跑 runner，不是退回 Claude 的理由。
// 印 REVIEWER 時另寫 <out-dir>/reviewer.json，並在主 checkout（git common dir 的上層）的 .scratch/review-log.jsonl 附加一筆，worktree 刪掉後仍查得到。
// 呼叫前先跑 `codex login status`（20 秒上限）：找不到執行檔判 not-installed，exit 非 0 判 not-logged-in，逾時判 error:login-status。
// Codex 本身以 CODEX_REVIEW_TIMEOUT_MS（預設 40 分鐘）為上限，逾時判 timeout。
// rulings：已裁決項目（接受為已知限制或不修，各附理由）；重新審查時帶入，避免重提已裁決的 finding。
// spec 與 rulings 以 runner 自己的 cwd 解析成絕對路徑再放進 prompt：Codex 的 cwd 是 worktree，相對路徑會對 worktree 解析而找不到
// （retro fc336d0c#1：主 checkout 傳 `.scratch/retro/plan-1106a.md`，Spec 段整段沒審卻回 OK）。spec 不存在或為空時判 SPEC_MISSING；rulings 不存在判 RULINGS_MISSING，存在但為空判 RULINGS_EMPTY（actionable，JSON 帶 next：寫入裁定或刪檔後不帶 rulings 重跑），皆不呼叫 Codex
// （retro spay2 followups #797：空的 rulings.md 回 RULINGS_MISSING 讀起來像檔案不存在，多跑一輪）。
// review.md 寫出未完成需求（Spec）審查（如「未完成需求符合性審查」「Spec：缺少來源」）時判 SPEC_NOT_REVIEWED；反引號、「」、半形 "…" 與全形 “…” 內的引用不算。
// review.md 來自 `-o`（--output-last-message），只留 Codex 最後一則訊息；完整報告後面若又跟一則短補充，P2 只剩在 codex.log（#965、#969）。
// 成功後 review.md 缺 `## …Standards` 或 `## …Spec` 標題、而 codex.log 內有同時含兩者的 agent message（log 以單獨一行 `codex` 起頭，
// 到下一個 `exec`／`codex`／`user`／`thinking`／`tokens used` 行止；取最後一則）時，把 review.md 改寫成「該完整報告 + 空行 + 原最後訊息」，
// stdout 在 REVIEWER 行之後、JSON 之前多印一行 `REVIEW_PARTIAL <報告在 codex.log 的起始行號>`（1 起算）。SPEC_NOT_REVIEWED 評估改寫後的內容。
// 產出 <out-dir>/review.md 與 <out-dir>/codex.log；成功 exit 0，任何失敗 exit 1 並於 stderr 輸出一行 JSON（串接 claude runner 時 JSON 照印，exit code 改跟隨它，見上）。
// out-dir 已有 review.md 時，開跑前先改名為 review-r<n>.md（n 為 out-dir 內下一個未用的號，從 1 起），不刪：失敗輪後上一輪結論仍在（spay2 retro dfaa806f#2）。
// baseline 先在 worktree 解析為完整 commit SHA 再交給 Codex：解析不到時 Codex 只會寫「無法開始 review」的報告，不能算 OK。
// out-dir（或其上層）有 checkpoint `state.md`（含 `integration:` 行）時，baseline 還必須等於 HEAD 與其 `integration:` 的 merge-base：
// drift check 剛合併過整合分支而 baseline 沒跟上時判 BASELINE_STALE，不讓 review 把上游變更當成任務 diff。
// 疊在 blocker 候選上（checkpoint `baseline:` 是 HEAD 的祖先但不在整合分支上）時，
// 預期值改為 checkpoint `baseline:` 本身，因為 stacked 卡的 merge-base 必然不等於 blocker 候選。
// 沙箱為 workspace-write（codex 一定讓 cwd 可寫，無法只開暫存目錄），故 review 前後比對 worktree 快照，有變動即判定 REVIEW_WROTE_REPO；
// runner 自己寫的 review.md／codex.log 不計入（out-dir 可能位於 worktree 內且未被忽略）；上一輪 review.md 改名成 review-r<n>.md 在第一份快照之前，
// 所以歷史報告照常納入比對，Codex 改寫或新增 review-r<n>.md 也判 REVIEW_WROTE_REPO（spay2 retro 1126b Codex review P2）。
// 模型降級：主模型回報容量不足（log 行首 `ERROR: Selected model is at capacity`）時，把該次 log 改名為 codex.<model>.log，
// 改用 FALLBACK_MODEL 重跑一次，MODEL_MISMATCH 改以實際使用的模型比對；stdout JSON 降級時另帶 fallbackFrom。
// 主模型被帳號拒絕（log 行首 `ERROR:` 且含 model_not_found／model_not_in_accessible_catalog，如 ChatGPT 帳號不支援）時走同一條降級路徑。
// 環境變數 CODEX_REVIEW_MODEL／CODEX_REVIEW_FALLBACK_MODEL 可覆寫主模型與 fallback 模型（預設 gpt-6.2-sol／gpt-6.2-astra）。
// 沙箱開放網路（sandbox_workspace_write.network_access=true）：網路關閉時 seccomp 擋下 Node 建 stdio pipe，reviewer 的 spawnSync 回 EPERM、無法跑 fixture 測試。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const MODEL = process.env.CODEX_REVIEW_MODEL || 'gpt-6.2-sol';
const FALLBACK_MODEL = process.env.CODEX_REVIEW_FALLBACK_MODEL || 'gpt-6.2-astra';
const AT_CAPACITY = /^ERROR: Selected model is at capacity/m;
// ChatGPT 帳號登入的 Codex 不支援某些模型時回 400 model_not_found／model_not_in_accessible_catalog，同樣改用 FALLBACK_MODEL。
const MODEL_UNAVAILABLE = /^ERROR: .*(model_not_found|model_not_in_accessible_catalog)/m;
// 帳務問題，重跑無用（retro spay2 86eda4c4#2：只回 CODEX_EXIT 時要讀 log 才知道）。比對行首，diff 引用這句時不算。
// workspace credits 會由 workspace owner 補充或重置（CoS item 124），不是永久用完：hint 只說本輪退回，下一輪照樣先試 Codex。
// Codex CLI 0.166.0 的用量上限另印 `You've hit your usage limit`，撇號可能是彎撇號 ’（spay2 CoS item 124 review）。
const NO_CREDITS = /^ERROR: (?:Your workspace is out of credits|You['’]ve hit your usage limit)/m;
const NO_CREDITS_HINT = 'Codex 額度不足：本輪改用 code-review skill 審查；下一輪照樣先跑本 runner，由它依 resetAt 決定等待或改回 Codex，不要沿用這次的結論';
const WAIT_HINT = 'Codex 額度重置前：本輪改用 code-review skill 審查；resetAt 之後本 runner 會自動改回 Codex，確認額度已恢復可加 --force-codex';
// retro 54bf11fb#2：目標 repo（runner cwd 或 worktree）有 scripts/run-claude-review.mjs 時，quota／quota-wait 直接串接它（見檔頭），不再只印 hint。
const CLAUDE_RUNNER = join('scripts', 'run-claude-review.mjs');
const CHAIN_REASONS = new Set(['quota', 'quota-wait']);
const shellArg = arg => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
/** claude runner 的 cwd 與位置參數；runner cwd 與 worktree 都沒有 scripts/run-claude-review.mjs 時回 null。 */
function claudeRunner() {
  const dir = [process.cwd(), worktree].map(d => d && resolve(d)).find(d => d && existsSync(join(d, CLAUDE_RUNNER)));
  if (!dir) return null;
  const positional = [baseline, specArg, worktree, outDir, ...(rulingsArg ? [rulingsArg] : [])];
  if (dir === process.cwd()) return { dir, positional };
  const absolute = arg => arg.startsWith('state:') ? `state:${resolve(arg.slice('state:'.length))}` : arg;
  return { dir, positional: [absolute(baseline), ...positional.slice(1).map(arg => resolve(arg))] };
}
/** 以 inherit stdio 執行 claude runner，exit code 跟隨它；被 signal 終止或起不來時 exit 1。 */
function chainClaude({ dir, positional }) {
  const child = spawnSync(process.execPath, [CLAUDE_RUNNER, ...positional], { cwd: dir, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const claudeCommand = ({ positional }) => `node scripts/run-claude-review.mjs ${positional.map(shellArg).join(' ')}`;
const HOUR = 3600 * 1000;
const WAIT_CAP = { weekly: 7 * 24 * HOUR }; const DEFAULT_CAP = 5 * HOUR; const ESTIMATE = 5 * HOUR;
const LOGIN_TIMEOUT_MS = 20000;
// `account list --json` 實測 3–5 秒；環境變數只給測試縮短用，不是 1–15000 的整數時用預設值。
const orcaTimeout = Number(process.env.CODEX_REVIEW_ORCA_TIMEOUT_MS);
const ORCA_TIMEOUT_MS = Number.isInteger(orcaTimeout) && orcaTimeout >= 1 && orcaTimeout <= 15000 ? orcaTimeout : 15000;
const TIMEOUT_MS = Number(process.env.CODEX_REVIEW_TIMEOUT_MS) || 40 * 60 * 1000;
const EFFORT = 'medium';
// 只認帶時間戳的 log 行；review diff 或 Codex 讀取的檔案引用這句時不會以時間戳開頭。
const SPAWN_FAILED = /^[0-9TZ:.-]+ ERROR codex_core::tools::router: error=collab spawn failed/m;

/** $CODEX_HOME/sessions 下所有 rollout 檔，[mtimeMs, path]。 */
function rolloutFiles() {
  const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'); const files = [];
  const walk = dir => { let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) { const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path); else if (/^rollout-.*\.jsonl$/.test(entry.name)) files.push([statSync(path).mtimeMs, path]); } };
  walk(root);
  return files;
}
/** 依修改時間新到舊列出 rollout 檔，最多 limit 個。 */
const rollouts = (limit = 20) => rolloutFiles().sort((a, b) => b[0] - a[0]).slice(0, limit).map(([, path]) => path);
const isoOf = seconds => Number.isFinite(Number(seconds)) && Number(seconds) > 0 ? new Date(Number(seconds) * 1000).toISOString() : null;
/** 單筆 rate_limits 判定撞到的額度種類；判斷不出回 null。 */
function classifyLimits(limits) {
  const full = window => window && Number(window.used_percent) >= 100;
  const reached = String(limits.rate_limit_reached_type ?? '');
  if (full(limits.primary)) return { quotaKind: '5h', resetAt: isoOf(limits.primary.resets_at) };
  if (full(limits.secondary)) return { quotaKind: 'weekly', resetAt: isoOf(limits.secondary.resets_at) };
  if (/credit/i.test(reached) || (limits.credits?.has_credits === false && !limits.primary && !limits.secondary)) return { quotaKind: 'credits', resetAt: null };
  if (/primary|five_?hour|5h/i.test(reached)) return { quotaKind: '5h', resetAt: isoOf(limits.primary?.resets_at) };
  if (/secondary|week/i.test(reached)) return { quotaKind: 'weekly', resetAt: isoOf(limits.secondary?.resets_at) };
  return null;
}
/** 這次呼叫自己的 rollout（檔名結尾 -<session id>.jsonl）由新到舊第一筆判定得出的種類；找不到該檔或判斷不出回 null。只讀這一份，不跨 rollout 拼湊。 */
function sessionQuota(sessionId) {
  if (!sessionId || !/^[\w-]+$/.test(sessionId)) return null;
  const file = rolloutFiles().map(([, path]) => path).find(path => basename(path).endsWith(`-${sessionId}.jsonl`));
  if (!file) return null;
  for (const line of readFileSync(file, 'utf8').split('\n').reverse()) {
    if (!line.includes('"rate_limits"')) continue;
    let limits; try { limits = findLimits(JSON.parse(line)); } catch { continue; }
    const hit = limits && classifyLimits(limits); if (hit) return hit;
  }
  return null;
}
/** `try again at <時間>` 的時間：先試 Date.parse（去掉 26th 這類序數），只有時:分 AM/PM 時取 now 當天、已過則隔天。 */
function parseClock(text, now) {
  const clean = text.replace(/(\d)(?:st|nd|rd|th)\b/g, '$1').trim();
  const direct = Date.parse(clean); if (Number.isFinite(direct)) return direct;
  const clock = /^(\d{1,2}):(\d{2})\s*([AP]M)?$/i.exec(clean); if (!clock) return null;
  let hour = Number(clock[1]) % (clock[3] ? 12 : 24); if (/PM/i.test(clock[3] ?? '')) hour += 12;
  const at = new Date(now); at.setHours(hour, Number(clock[2]), 0, 0);
  return at.getTime() <= now ? at.getTime() + 24 * HOUR : at.getTime();
}
/** 從 NO_CREDITS 錯誤行（行首 ERROR:）解析種類與重置時間：weekly／5-hour／credits 字樣，`try again at <時間>` 或 `try again in N days/hours/minutes`。 */
function messageQuota(log, now) {
  const text = log.split('\n').filter(line => line.startsWith('ERROR:')).join('\n');
  const quotaKind = /weekly|\bper week\b|7[- ]day/i.test(text) ? 'weekly' : /5[- ]?hour|five[- ]hour|\b5h\b/i.test(text) ? '5h' : /credits?\b/i.test(text) ? 'credits' : null;
  let reset = null;
  const at = /try again at ([^\n]+?)\.?(?:\s*$|\.\s)/im.exec(text);
  if (at) reset = parseClock(at[1], now);
  const inMatch = !reset && /try again in ((?:\s*\d+\s*(?:days?|hours?|hrs?|minutes?|mins?)[,\s]*(?:and\s*)?)+)/i.exec(text);
  if (inMatch) {
    const units = { d: 24 * HOUR, h: HOUR, m: 60 * 1000 }; let total = 0;
    for (const [, n, unit] of inMatch[1].matchAll(/(\d+)\s*(d|h|m)/gi)) total += Number(n) * units[unit.toLowerCase()];
    if (total) reset = now + total;
  }
  return { quotaKind, resetAt: reset ? new Date(reset).toISOString() : null };
}
/** Orca 顯示的 Codex 額度中已用完的視窗 → { weekly, reset }（reset 是 epoch 毫秒，取較晚的）；讀不到或沒有符合的視窗回 null（見檔頭）。 */
function orcaQuota(now) {
  const cli = process.env.ORCA_CLI_COMMAND;
  if (!cli) return null;
  const result = spawnSync(cli, ['account', 'list', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: ORCA_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (result.error || result.status !== 0) return null;
  let body; try { body = JSON.parse(result.stdout); } catch { return null; }
  const limits = body?.ok === true ? body.result?.rateLimits?.codex : null;
  const hits = [[limits?.session, false, DEFAULT_CAP], [limits?.weekly, true, WAIT_CAP.weekly]]
    .filter(([window, , cap]) => Number.isFinite(window?.usedPercent) && window.usedPercent >= 100 && Number.isFinite(window.resetsAt) && window.resetsAt > now && window.resetsAt - now <= cap)
    .map(([window, weekly]) => ({ weekly, reset: window.resetsAt }));
  return hits.sort((a, b) => b.reset - a.reset)[0] ?? null;
}
/** NO_CREDITS 的種類與重置時間：同一次呼叫的 rollout 優先，錯誤訊息補充；都取不到 resetAt 時讀 Orca，再不行以 now＋5 小時估計。 */
function quotaOf(log, now) {
  const fromRollout = sessionQuota(header(log)['session id']) ?? {}; const fromMessage = messageQuota(log, now);
  const quotaKind = fromRollout.quotaKind ?? fromMessage.quotaKind ?? 'unknown';
  const parsed = fromRollout.resetAt ?? fromMessage.resetAt;
  if (parsed) return { quotaKind, resetAt: parsed, resetAtSource: 'parsed' };
  const orca = orcaQuota(now);
  if (!orca) return { quotaKind, resetAt: new Date(now + ESTIMATE).toISOString(), resetAtSource: 'estimated' };
  return { quotaKind: orca.weekly ? 'weekly' : quotaKind === 'unknown' ? '5h' : quotaKind, resetAt: new Date(orca.reset).toISOString(), resetAtSource: 'orca' };
}
/** 等待規則：review-log 由新到舊，遇到 Codex 成功就不等；第一筆 quota 紀錄的 resetAt 在 (now, now＋上限] 內時回該紀錄。 */
function pendingQuota(logFile, now) {
  let lines; try { lines = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).reverse(); } catch { return null; }
  for (const line of lines) {
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    if (entry.reviewer === 'codex') return null;
    if (entry.reason !== 'quota') continue;
    const reset = Date.parse(entry.resetAt);
    if (!Number.isFinite(reset) || reset <= now || reset - now > (WAIT_CAP[entry.quotaKind] ?? DEFAULT_CAP)) return null;
    return entry;
  }
  return null;
}
/** 讀最新一份帶 rate_limits 的 rollout：reached 取該檔最新一筆，週額度（secondary）只取同一檔最新一筆非 null；沒有 rollout 時回 null。
 *  不往更舊的 rollout 找週額度：新 rollout 的 reached 配舊 rollout 的 resets_at 會拼出一個不存在的重置時間（CoS item 124：印出「12/1 重置」，
 *  其實是 11-21 depleted 紀錄配上更早一份的週額度 resets_at，和 GitHub 帳單的重置日也對不上）。同一檔找不到週額度時 used_percent／window_minutes／resets_at 印 ?（未知）。 */
function codexQuota() {
  const files = rollouts(); if (!files.length) return null;
  for (const file of files) {
    let reached; let weekly;
    for (const line of readFileSync(file, 'utf8').split('\n').reverse()) {
      if (!line.includes('"rate_limits"')) continue;
      let limits; try { limits = findLimits(JSON.parse(line)); } catch { continue; }
      if (!limits) continue;
      if (reached === undefined) reached = limits.rate_limit_reached_type ?? 'none';
      if (limits.secondary) { weekly = limits.secondary; break; }
    }
    if (reached === undefined) continue;
    const iso = weekly?.resets_at ? new Date(weekly.resets_at * 1000).toISOString() : '?';
    return { used_percent: weekly?.used_percent ?? '?', window_minutes: weekly?.window_minutes ?? '?', resets_at: iso, reached };
  }
  return { used_percent: '?', window_minutes: '?', resets_at: '?', reached: 'none' };
}
function findLimits(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.rate_limits && typeof node.rate_limits === 'object') return node.rate_limits;
  for (const value of Object.values(node)) { const hit = findLimits(value); if (hit) return hit; }
  return null;
}
const quotaLine = quota => quota ? `CODEX_QUOTA used_percent=${quota.used_percent} window_minutes=${quota.window_minutes} resets_at=${quota.resets_at} reached=${quota.reached}` : 'CODEX_QUOTA_UNKNOWN';

function fail(error, detail = {}) {
  process.stderr.write(JSON.stringify({ error, ...detail }) + '\n');
  process.exit(1);
}
/** 主 checkout 的 .scratch/review-log.jsonl：git common dir 是 `<main>/.git` 時取其上層，否則（或不是 git repo）用 runner 的 cwd。 */
function reviewLogPath(wt) {
  const common = spawnSync('git', ['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const dir = common.status === 0 && basename(common.stdout.trim()) === '.git' ? dirname(common.stdout.trim()) : process.cwd();
  return join(dir, '.scratch', 'review-log.jsonl');
}
/** 印 REVIEWER 行並寫紀錄；紀錄寫不進去只在 stderr 提醒，不改變結論。 */
function announce(record) {
  const quota = record.quotaKind ? ` quotaKind=${record.quotaKind} resetAt=${record.resetAt}` : '';
  process.stdout.write(record.reviewer === 'codex' ? `REVIEWER=codex model=${record.model}\n` : `REVIEWER=claude reason=${record.reason}${quota}\n`);
  const entry = { ts: new Date().toISOString(), ...record, worktree: resolve(worktree), outDir: resolve(outDir), baseline: fixedPoint,
    branch: spawnSync('git', ['-C', worktree, 'branch', '--show-current'], { encoding: 'utf8' }).stdout?.trim() || null };
  try {
    mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'reviewer.json'), JSON.stringify(entry, null, 2) + '\n');
    const logFile = reviewLogPath(worktree); mkdirSync(dirname(logFile), { recursive: true }); appendFileSync(logFile, JSON.stringify(entry) + '\n');
  } catch (error) { process.stderr.write(`REVIEWER_LOG_FAILED ${error.message}\n`); }
}
/** Codex 不可用：印 `REVIEWER=claude reason=<reason>`、寫紀錄；quota／quota-wait 且有 claude runner 時串接它（exit 跟隨），否則以 error 結束。 */
function fallback(reason, error, detail = {}, quota = {}) {
  announce({ reviewer: 'claude', reason, error, ...quota });
  const runner = CHAIN_REASONS.has(reason) ? claudeRunner() : null;
  if (!runner) fail(error, { reviewer: 'claude', reason, ...quota, ...detail });
  const command = claudeCommand(runner);
  process.stderr.write(JSON.stringify({ error, reviewer: 'claude', reason, ...quota, ...detail, hint: `已自動串接 \`${command}\`，本輪結論以其 REVIEWER= 行為準`, chained: command }) + '\n');
  chainClaude(runner);
}
// Codex log 開頭兩條 `--------` 之間是 session 設定；只讀這段，避免後續 diff 內容冒充。
function header(log) {
  const lines = log.split('\n'); const start = lines.indexOf('--------');
  const end = start < 0 ? -1 : lines.indexOf('--------', start + 1);
  const fields = {};
  for (const line of end < 0 ? [] : lines.slice(start + 1, end)) {
    const match = /^([a-z ]+): (.*)$/.exec(line); if (match) fields[match[1]] = match[2].trim();
  }
  return fields;
}
// worktree 快照：porcelain 狀態碼加上每個已修改、intent-to-add 或未追蹤檔的內容 hash；被忽略的檔案（如 .scratch out dir）與 own（runner 自身輸出）不納入。
function snapshot(dir, own) {
  const status = spawnSync('git', ['--no-optional-locks', '-C', dir, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'],
    { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (status.error || status.status !== 0) fail('SNAPSHOT_FAILED', { worktree: dir, message: status.error?.message ?? status.stderr.trim() });
  return new Map(status.stdout.split('\0').filter(Boolean).filter(entry => !isOwn(own, resolve(dir, entry.slice(3))))
    .map(entry => [entry.slice(3), `${entry.slice(0, 2)} ${digest(join(dir, entry.slice(3)))}`]));
}
/** runner 自己的檔：own 集合（review.md、codex.log、reviewer.json、降級 log）；歷輪 review-r<n>.md 不在內，改名早於第一份快照。 */
const isOwn = (own, path) => own.has(path);
function digest(file) {
  try {
    const content = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : readFileSync(file);
    return createHash('sha256').update(content).digest('hex');
  } catch (error) { return error.code; }
}
function changedPaths(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)).sort();
}

const isAncestor = (wt, ancestor, descendant) => spawnSync('git', ['-C', wt, 'merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
/** out-dir 或其上層目錄的 checkpoint（state.md 含 integration:）所推得的預期 baseline：stacked 時為 checkpoint baseline:，否則為 merge-base；找不到 checkpoint 時回 null（不檢查）。 */
function expectedBaseline(dir, wt) {
  for (const candidate of [resolve(dir), resolve(dir, '..')]) {
    const file = join(candidate, 'state.md');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const integration = /^integration:\s*(\S+)/m.exec(text)?.[1];
    if (!integration) return null;
    const recorded = /^baseline:[ \t]*([0-9a-f]{40})\b/m.exec(text)?.[1];
    if (recorded && !isAncestor(wt, recorded, integration) && isAncestor(wt, recorded, 'HEAD')) return recorded;
    const base = spawnSync('git', ['-C', wt, 'merge-base', 'HEAD', integration], { encoding: 'utf8' });
    return base.status === 0 ? base.stdout.trim() : null;
  }
  return null;
}

if (process.argv[2] === '--quota') { process.stdout.write(quotaLine(codexQuota()) + '\n'); process.exit(0); }
const force = process.argv.includes('--force-codex') || /^(1|true|yes)$/i.test(process.env.CODEX_REVIEW_FORCE ?? '');
const [baseline, specArg, worktree, outDir, rulingsArg] = process.argv.slice(2).filter(arg => arg !== '--force-codex');
if (!baseline || !specArg || !worktree || !outDir) fail('USAGE', { usage: 'run-codex-review.mjs [--force-codex] <baseline|state:<path>> <spec> <worktree> <out-dir> [rulings]' });
/** `state:<path>` → 該檔 `baseline:` 行的 40 位 SHA；其他值原樣傳回。 */
function baselineFrom(arg) {
  if (!arg.startsWith('state:')) return arg;
  const state = resolve(arg.slice('state:'.length));
  let text;
  try { text = readFileSync(state, 'utf8'); } catch (error) { fail('BASELINE_STATE_UNREADABLE', { state, reason: error.code ?? error.message }); }
  const recorded = /^baseline:[ \t]*([0-9a-f]{40})\b/m.exec(text)?.[1];
  if (!recorded) fail('BASELINE_STATE_UNREADABLE', { state, reason: '沒有 40 位 SHA 的 baseline: 行' });
  return recorded;
}
const fixedArg = baselineFrom(baseline);
const spec = resolve(specArg); const rulings = rulingsArg && resolve(rulingsArg);
const missing = file => !existsSync(file) || statSync(file).size === 0;
if (missing(spec)) fail('SPEC_MISSING', { spec });
if (rulings && !existsSync(rulings)) fail('RULINGS_MISSING', { rulings });
if (rulings && statSync(rulings).size === 0) fail('RULINGS_EMPTY', { rulings, next: '寫入已裁決項目後重跑，或刪除此檔並不帶 rulings 參數重跑' });
// 報告表示 Spec 段沒審：先去掉反引號、「」、半形 "…" 與全形 “…” 內的引用，避免 diff 或 finding 引用這些字句時誤判（review 1106b：`- P3 regex 對 "未完成需求符合性審查" 判定過寬`）。
const SPEC_NOT_REVIEWED = /未完成(?:需求|Spec)(?:符合性)?審查|(?:無法|不能|未能)(?:進行|完成)(?:需求|Spec)(?:符合性)?審查|Spec[:：]\s*缺少來源/i;
const specNotReviewed = text => text.split('\n').some(line => SPEC_NOT_REVIEWED.test(line.replace(/`[^`]*`|「[^」]*」|"[^"]*"|“[^”]*”/g, '')));
mkdirSync(outDir, { recursive: true });
const report = join(outDir, 'review.md'); const logPath = join(outDir, 'codex.log');
const own = new Set([resolve(report), resolve(logPath), resolve(outDir, 'reviewer.json')]);
// 上一輪的 review.md 改名為 review-r<n>.md（n 取 out-dir 內下一個未用的號，從 1 起）再開跑，不刪：
// 失敗輪（例如 CODEX_NO_CREDITS）不產出新報告時，前一輪結論仍查得到（spay2 retro dfaa806f#2）。
const PRIOR = /^review-r(\d+)\.md$/;
if (existsSync(report)) {
  const used = new Set(readdirSync(outDir).map(name => PRIOR.exec(name)?.[1]).filter(Boolean).map(Number));
  let n = 1; while (used.has(n)) n += 1;
  renameSync(report, join(outDir, `review-r${n}.md`));
}
rmSync(join(outDir, 'reviewer.json'), { force: true });

// 不加 --ephemeral：reviewer 以 fork_turns 載入父 rollout，ephemeral session 沒有 rollout。
const args = model => ['exec', '-s', 'workspace-write', '--ignore-user-config', '-m', model, '-c', `model_reasoning_effort=${EFFORT}`,
  '-c', 'sandbox_workspace_write.network_access=true', '-C', worktree, '-o', report, '-'];
const before = snapshot(worktree, own);
const resolved = spawnSync('git', ['-C', worktree, 'rev-parse', '--verify', '--quiet', `${fixedArg}^{commit}`], { encoding: 'utf8' });
if (resolved.status !== 0) fail('BASELINE_INVALID', { baseline: fixedArg, worktree });
const fixedPoint = resolved.stdout.trim();
const expected = expectedBaseline(outDir, worktree);
if (expected && expected !== fixedPoint) fail('BASELINE_STALE', { baseline: fixedPoint, mergeBase: expected, hint: '先把 state.md 的 baseline: 更新為 HEAD 與整合分支的 merge-base，再以它重跑' });
const ruled = rulings ? ` Rulings: ${rulings}. These findings were already arbitrated; re-raise a ruled finding only when this diff changes the premise of its ruling, and say which change.` : '';
const prompt = `Use the code-review skill. Fixed point: ${fixedPoint}. Spec: ${spec}.${ruled} Diff against the fixed point including uncommitted worktree changes (git diff <fixed-point>). You may run fixture tests that create temporary files, but write nothing to the repository. The controller has already run the verification suites; run only the focused tests that confirm or refute a suspected finding. Report in Traditional Chinese.\n`;
const waiting = !force && pendingQuota(reviewLogPath(worktree), Date.now());
if (waiting) fallback('quota-wait', 'CODEX_QUOTA_WAIT', { hint: WAIT_HINT, since: waiting.ts },
  { quotaKind: waiting.quotaKind, resetAt: waiting.resetAt, resetAtSource: waiting.resetAtSource });
const bin = process.env.CODEX_BIN || 'codex';
const login = spawnSync(bin, ['login', 'status'], { encoding: 'utf8', timeout: LOGIN_TIMEOUT_MS });
if (login.error?.code === 'ENOENT') fallback('not-installed', 'CODEX_NOT_INSTALLED', { bin });
if (login.error) fallback('error:login-status', 'CODEX_LOGIN_STATUS_FAILED', { message: login.error.message });
if (login.status !== 0) fallback('not-logged-in', 'CODEX_NOT_LOGGED_IN', { status: login.status });
const exec = model => {
  const logFd = openSync(logPath, 'w');
  const run = spawnSync(bin, args(model), { input: prompt, stdio: ['pipe', logFd, logFd], timeout: TIMEOUT_MS });
  closeSync(logFd);
  return run;
};
let expectedModel = MODEL; let result = exec(expectedModel); let fallbackFrom;
if (!result.error && result.status !== 0 && (t => AT_CAPACITY.test(t) || MODEL_UNAVAILABLE.test(t))(readFileSync(logPath, 'utf8'))) {
  renameSync(logPath, join(outDir, `codex.${MODEL}.log`)); own.add(resolve(outDir, `codex.${MODEL}.log`));
  fallbackFrom = MODEL; expectedModel = FALLBACK_MODEL; result = exec(expectedModel);
}
// 先於其他判定：即使 Codex 失敗，寫入 repo 也必須回報，避免改動混入交付。
const wrote = changedPaths(before, snapshot(worktree, own));
if (wrote.length) fallback('error:REVIEW_WROTE_REPO', 'REVIEW_WROTE_REPO', { paths: wrote, log: logPath });

if (result.error?.code === 'ETIMEDOUT') fallback('timeout', 'CODEX_TIMEOUT', { timeoutMs: TIMEOUT_MS, log: logPath });
if (result.error?.code === 'ENOENT') fallback('not-installed', 'CODEX_NOT_INSTALLED', { bin });
if (result.error) fallback('error:CODEX_START_FAILED', 'CODEX_START_FAILED', { message: result.error.message, log: logPath });
if (result.status !== 0 && NO_CREDITS.test(readFileSync(logPath, 'utf8')))
  fallback('quota', 'CODEX_NO_CREDITS', { status: result.status, log: logPath, hint: NO_CREDITS_HINT }, quotaOf(readFileSync(logPath, 'utf8'), Date.now()));
if (result.status !== 0) fallback('error:CODEX_EXIT', 'CODEX_EXIT', { status: result.status, signal: result.signal, log: logPath });
const log = readFileSync(logPath, 'utf8');
const { model, 'reasoning effort': effort } = header(log);
if (model !== expectedModel || effort !== EFFORT) fallback('error:MODEL_MISMATCH', 'MODEL_MISMATCH', { expected: { model: expectedModel, effort: EFFORT }, actual: { model, effort }, log: logPath });
if (SPAWN_FAILED.test(log)) fallback('error:SPAWN_FAILED', 'SPAWN_FAILED', { log: logPath });
if (missing(report)) fallback('error:NO_REPORT', 'NO_REPORT', { log: logPath });
// #969：`-o` 只留最後一則訊息；完整報告在較早的 agent message 時，補回 review.md 並回報起始行號。
const REPORT_END = /^(?:exec|codex|user|thinking|tokens used)$/;
const hasSections = text => /^##\s.*Standards/m.test(text) && /^##\s.*Spec/m.test(text);
function fullReportFromLog(text) {
  const lines = text.split('\n'); let found = null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== 'codex') continue;
    let end = i + 1; while (end < lines.length && !REPORT_END.test(lines[end])) end++;
    const body = lines.slice(i + 1, end).join('\n').replace(/\s+$/, '');
    if (hasSections(body)) found = { line: i + 2, body };
  }
  return found;
}
const lastMessage = readFileSync(report, 'utf8'); let partialLine = null;
if (!hasSections(lastMessage)) {
  const full = fullReportFromLog(log);
  if (full) { writeFileSync(report, `${full.body}\n\n${lastMessage}`); partialLine = full.line; }
}
if (specNotReviewed(readFileSync(report, 'utf8'))) fail('SPEC_NOT_REVIEWED', { spec, report, hint: '確認 spec 路徑在 worktree 可讀後重跑' });
announce({ reviewer: 'codex', model, ...(fallbackFrom && { fallbackFrom }) });
if (partialLine) process.stdout.write(`REVIEW_PARTIAL ${partialLine}\n`);
process.stdout.write(JSON.stringify({ status: 'OK', reviewer: 'codex', model, ...(fallbackFrom && { fallbackFrom }), effort, report, log: logPath }) + '\n');
