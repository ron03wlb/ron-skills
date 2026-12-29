#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 把一條分支從 push 一路做到合入 main 並收尾（#40）：手動分支（retro、單獨跑的 /issue-run）與 pilot 的 Push gate 共用。
// setup-workflow 正本（#139），L2 起由 adapter 的交付段指向 scripts/land.mjs；第一版只支援 GitHub（gh）。
// 步驟：push → 找或開 PR → 等 CI → 以 merge commit 合併 → 收尾（移除 worktree、還原 core.bare、刪本機與 origin 分支）
//   → 主 checkout 的 main 以 --ff-only 跟上 origin/main → bin/sync-skills（repo 有這支時）。
// 每一步都能從中斷處重跑：還開著的 PR 沿用；head 等於分支 tip 的 PR 已合入就直接收尾，不重開、不重合。
// 本機分支已經不在（Orca rm 會一起刪掉，#49）時不 push，只從已合入的 PR 接著收尾。
// push 前先擋：`cloud/` 開頭的分支（cloud-branch：雲端流程的分支，什麼都不做，不管檢查是不是綠的）；沒有 origin/main 以外的 commit（no-commits）；`--keep-branch` 時分支沒包含 origin/main（behind-main）。
// `--keep-branch`（pilot/integration）：不刪分支、不移除 worktree，改把分支 --ff-only 跟上 origin/main 再 push；
// 不用 `git branch -f`，它會把 upstream 改成 origin/main（#27）。
// `--local-checks <sha>`（CI 執行端改用本機：只在 GitHub Actions 沒啟動時用，#137）：不等 CI；push 前確認分支 tip 是 <sha>，
// 在 <sha> 的暫時 detached worktree（工作樹必定乾淨）以 sh 跑 `--check-command` 的單一檢查入口（預設 `bin/check`；
// ron-skills 是 `bin/check --upstream`），exit 0 才繼續，合併前在 PR 留言附 SHA 與結果行（CHECK_PASS 行，沒有時是最後一行）。
// 直接重跑而不驗證 pilot 的 regression 記錄：land 也給非 pilot 的分支用，不綁 checkpoint 格式。
// CI 失敗而失敗的 job 全都 0 個 step（帳務或 spending limit 擋下、沒有啟動，#132）時印 ci-not-started，帶 check-run annotation
// 的第一句與 repo 可見性：log 讀不到，重跑也沒用；原因是帳務時 Push gate 才改用 `--local-checks`，有 step 的失敗照舊是 ci-failed。
// 失敗的 job 全都是 runner 未取得（0 個 step，failure annotation 含 `not acquired by Runner`；conclusion 可能是 cancelled）時，
// 等那個 run 結束後以 `gh run rerun <run> --failed` 自動重跑一次（以 API 的 run_attempt 判斷，接續執行也不重複）、印 `CHECKS_RERUN <pr> runner-not-acquired <run>` 後接著等（重跑的 run 還沒結束、或它最新 attempt 的 job 還沒全部出現在 rollup 時不判 CHECKS_PASSED，#973）；再發生或重跑失敗印
// `STOP ci-not-started <pr> runner-not-acquired（…）`。annotation 另含 `capacity constraints`（GitHub 容量不足，PR #761、#781）時上限提高到共 3 次 attempt（RERUN_MAX_ATTEMPTS_CAPACITY，重跑兩次、各印一行 CHECKS_RERUN），
// 超過才 STOP，原因寫 `GitHub 容量不足 capacity constraints，已自動重跑 2 次`。手動取消照舊是 ci-failed（spay2 retro 33b7296d#1，PR #738、#761）。
// ci-failed 時，STOP 行之前先印各個失敗 job 的 log 裡的失敗行（#859），呼叫端不必自己找是哪個測試：以 `gh api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/<job id>/logs` 讀
// （job id 取自 job 網址。同一個 run 還有 job 在跑時 `gh run view <run> --log-failed` 不給 log，這支 API 在該 job 結束後就拿得到；回應含色碼，不帶這個旗標 gh 不輸出）。
// 讀得到、而且有失敗行的 job 各印一行 `CI_FAILED_JOB <pr> <job 網址>`，接著照 log 的順序印去掉時間戳與色碼後、行首是下面三種的行（只認這三種；同一個 job 內容相同的只印一次）：
//   `✖ <測試名>`：去掉結尾的耗時 ` (123.45ms)`，完整一輪與單獨重跑印的同一個測試合成一行；`✖ failing tests:` 是 node:test 的小節標題，不印；
//     縮排的 ✖ 不算（巢狀測試在 failing tests 小節會從行首再印一次，其餘縮排的是 assertion 的內容）。
//   `NODE_TEST_RERUN <檔> FAIL pr-diff=yes|no|unknown`：原行加上那個檔在不在 `gh pr diff <pr> --name-only` 裡（unknown：查不到 diff）。
//   `CHECK_FAIL …`。
// 每個 job 每種行首最多 20 行，超過的在該 job 最後印 `CI_FAILED_OMITTED <行首> <沒印的行數>`；每行最多 300 字，超過的行尾改成 `…（另有 <n> 字未印）`
// （bin/check 的 CHECK_FAIL 把所有失敗的測試名接成一行）。log 讀不到（job 沒啟動、已過期、gh 失敗、超過 64 MiB）或沒有這三種行的 job 什麼都不印；
// STOP 行仍是最後一行、exit 不變。ci-not-started 與 runner 未取得不讀 log。
// Orca 從 WSL 移除 worktree 會把主 checkout 設成 bare，所以移除後一律還原：有 scripts/pilot-unbare.sh 就交給它，沒有就自己還原並印 UNBARE。
// PR 和 main 衝突時（#173；等 CI 之前以 git merge-tree 判斷；等 CI 期間 main 又前進而 `gh pr merge` 失敗時，不看 gh 的字樣，fetch 後再以同一個 merge-tree 判斷，#899：gh 2.101.0 的拒絕訊息已不含 `Pull Request has merge conflicts`；merge-tree 不可用的舊 git 才退回比對舊訊息）：fetch、把 origin/main 合入分支（在分支的 worktree，沒有就開暫時 worktree）。repo 有
// scripts/restamp.mjs、衝突檔全在它 export 的 STAMP_FILES 裡時，呼叫它的 restamp(tree, files)（在合併中途：取目標分支版本、重算並 git add，
// 回傳 false 表示解不了），commit，在新 tip 以 sh 跑 `--check-command`（預設 bin/check），通過才 push、印 RESTAMPED，再等 CI、合併（`--local-checks` 時留言改附這次檢查的結果行）。
// repo 的 heavy-slot 名額是 0（CoS item 67：完整檢查改走 GitHub Actions）而且沒帶 `--local-checks` 時，新 tip 不在本機檢查：印
// `RESTAMP_CHECKS_DELEGATED <pr> <新 tip>`，push 後照常等 PR 的 checks（同一支 bin/check --upstream，改在 runner 跑）。`--local-checks` 是 CI 不可用時的退路，
// 它的檢查（push 前與 restamp 後）一律帶 `--fallback` 在本機排隊，名額 0 也一樣。名額大於 0 或沒設名額的 repo 行為不變。
// 其他衝突（或 repo 沒有 restamp.mjs）照舊 merge --abort，STOP merge <pr> conflict <檔案…>，分支停在原來的 tip。
//
// 用法：node scripts/land.mjs <branch> [--keep-branch] [--local-checks <sha>] [--check-command <command>] [--body-file <file>] [--title <title>] [--main <branch>]
// 主分支（下文的 main）：`--main <branch>`；沒帶時讀 origin/HEAD（clone 時設定，`git remote set-head origin --auto` 可重設），都沒有才用 main（#281）。
// push 遇到伺服器端暫時失敗（commit_refs、`[remote rejected] … (failure)`）時間隔 2 分鐘（LAND_PUSH_RETRY_MS）重試 2 次，每次印 PUSH_RETRY <n>/2 <原因>；STOP push 帶出 `remote:` 行的內容。
// PR 已開著又帶 `--title`、`--body-file` 時以 `gh pr edit` 更新，印 PR_UPDATED <pr>；更新失敗 STOP pr-edit <pr> <原因>，不合併（#300）。
// stdout：每步一行進度（PUSHED、PR、CHECKS_RERUN <pr> runner-not-acquired <run>、CHECKS_PASSED、ci-failed 之前的 CI_FAILED_JOB <pr> <job 網址> 與它底下的 ✖／NODE_TEST_RERUN … FAIL pr-diff=…／CHECK_FAIL／CI_FAILED_OMITTED 行（#859，見上）、RESTAMPED <pr> <新 tip>（合入 main 沒有衝突時是 MAIN_MERGED；名額 0 時之前一行 RESTAMP_CHECKS_DELEGATED <pr> <新 tip>），`--local-checks` 時是 LOCAL_CHECKS <pr> <sha> <結果行>，收尾的 UNBARE、
//   WORKTREE_RM_FALLBACK selector_not_found <路徑>（Orca 不認得的乾淨 worktree 改用 git worktree remove）、WORKTREE_REMOVED、
//   CWD_REMOVED <路徑> → …（呼叫端 cwd 在被移除的 worktree 之內，realpath 比對；not actionable：LANDED 已完成，只是提醒該 shell 之後的 pwd／tail 會 getcwd 失敗、背景任務可能被報 failed；下次改從主 checkout 執行 node <worktree>/scripts/land.mjs …，retro spay2 4f50b4e0#1）、BRANCH_DELETED，最後 MAIN、SKILL_CHANGED <名稱>（sync-skills 換掉內容的全域 skill，每個一行）、SYNC_SKILLS）；最後一行 LANDED <pr> <merge sha>，或 STOP <原因>
//   （checked-out-in-main、dirty-worktree、no-branch、no-commits、behind-main、push、no-body、pr-create、pr-edit、ci-failed、ci-not-started、checks-timeout、local-checks-sha、local-checks-failed、local-checks-timeout、restamp-checks-failed、restamp-checks-timeout、slot-timeout、merge、not-merged、worktree-rm）。
//   LANDED 行由 claude-hook-tab-state.mjs（旁邊的正本）的 DEFAULT_TRIGGERS.landed 以 regex 逐行比對，把分頁切成待 Retro；改這行的格式時一起改那裡的 regex 與 claude-hook-tab-state.test.mjs（#440）。
// local-checks-timeout、restamp-checks-timeout 是檢查跑到 LAND_LOCAL_CHECKS_TIMEOUT_MS 被中止，不是檢查沒過：結果未知，在該 SHA 跑過檢查才重跑（#297）。
// `--check-command` 經同目錄 heavy-slot.mjs 的全機共用 slot 執行（label `<主 checkout 目錄名>:land-checks`），最多排 LAND_SLOT_TIMEOUT_S 秒（預設 120，算在上面的時限裡）；
// 等不到印 `STOP slot-timeout <sha> <已等秒數>s`：負載關卡，還沒 push、沒跑檢查，稍後重跑同一行。
// 合入之後的收尾問題（main 沒跟上、sync-skills 失敗）印 WARN，不影響 LANDED；main 沒跟上時不跑 sync-skills，印 WARN skills-not-updated <merge sha>（已安裝的 skill 還是舊版，#297）。
// 主 checkout 的 adapter（docs/agents/issue-run.md）以 `Protected paths:` 行宣告保護路徑時，快轉會讓它們底下的追蹤檔消失（刪除、改名、換類型）就不快轉，
//   印 WARN main-not-synced 快轉會刪掉被保護的路徑 <檔…>，交給人處理（PR 已合入，照樣 LANDED）；判斷與 pilot-close.mjs 共用 lib/protected-paths.mjs（#303）。
// 等 CI 逾時的 STOP 行是 `STOP checks-timeout <pr> → 重跑同一指令接著等（pending：<check 名…>）：<原指令>`（actionable：照箭頭重跑同一條指令，PR 沿用、接著等），
//   <原指令> 前面帶 `LAND_CHECKS_TIMEOUT_MS=<呼叫端設的值> `，沒設時帶 `LAND_CHECKS_TIMEOUT_MS=1800000 `，並在 `（pending：` 前註明須用 Bash `run_in_background`
//   在背景跑（#991 第 1 項：指令沒帶期限時，照著重跑會一直停在 480 秒）。LAND_RERUN_COMMAND 指定的指令兩者都不加。
//   pending 取最後一次讀到、還沒結束的 checks（PR head 還不是 push 的 SHA 或 checks 還沒登記時寫 `尚無 checks`）；<原指令> 是 `node <本檔相對 cwd 的路徑> <原參數>`（shell 引號），
//   呼叫端以環境變數 LAND_RERUN_COMMAND 指定要重跑的指令時改印它（原樣；pilot-land.mjs push 帶自己的指令）。等 CI 的期限是 LAND_CHECKS_TIMEOUT_MS
//   （預設 480000：手動在 Bash 前景跑的 600 秒上限內），每次等 CI 各自起算；以背景執行的呼叫端帶更長的值（pilot-land.mjs push 帶 $PILOT_CI_TIMEOUT_S，#665 第 4 項）。retro spay2 1dce1925#2：checks pass、只剩 checks-macos pending 時
//   原本只印 `STOP checks-timeout 682`，要另查 `gh pr checks` 才知道在等什麼、該重跑哪一行。
// 只有 skipping、沒有任何一筆 pass 的必要檢查不算通過（#988：同一個 SHA 的舊 `ci/<sha>` push run 會留下 skipped 的 checks-macos）：照 pending 等到期限，也列在上面的 pending。
//   有只被略過的檢查、而必要檢查還沒登記時也一樣（合入前不跑 macOS 的 repo，PR 的 run 一定帶一筆 skipped 的 checks-macos，不能只憑它判通過）；略過的檢查不是必要檢查時不擋。
//   這時也不能只憑同一個 SHA 上 push（`ci/<sha>`、`pilot/stage-*`）留下的 run 判通過：workflow 有不帶條件的 pull_request 觸發時，等 PR 自己的 run 也登記了必要檢查（它驗的是和目標分支合併後的結果），
//   期限到時 pending 列成 `<check>（PR 自己的 run）`。
//   必要檢查是 PR 目標分支 branch protection 的 required status check contexts（不含 repository rulesets）；讀不到時把每個只有 skipping 的檢查都當成必要。
// 必要檢查有 `cloud-check`（雲端工作跑的完整檢查寫成的 commit 狀態）而 PR 最新的 commit 還沒有它（或是 pending）、主 checkout 又有 scripts/cloud/request-check.mjs 時，
//   由那支申請一次雲端檢查，之後每 LAND_CLOUD_REQUEST_MS（預設 180000）再問一次；它的結果行變了就印 `CLOUD_CHECK <pr> <結果行>`。
//   它說申請不了（exit 3：整條停下、到每日上限、落後主線、上一次派工結束卻沒有結果……）時印 `STOP cloud-check <pr> <結果行>`，不合併；處理好原因再重跑同一行。這種 repo 一開始就讀必要檢查清單。
//   一次申請最多跑 LAND_CLOUD_REQUEST_TIMEOUT_MS（預設 120000）；超過就中止、印 WARN，下次再問。
//   離等 CI 的期限不到這麼久時不再開始申請，印一行 WARN：做到一半被中止會留下沒人啟動的派工，占住名額。
//   只認 commit 狀態型的 `cloud-check`：同名的 check run 不能頂替，列成 `cloud-check（check run）`。
//   設定檔（目標分支上的 .github/cloud-flow.json）把總管設在雲端時，讀不到必要檢查清單就一直等，不判定通過：不知道缺不缺 `cloud-check`。
// exit：0 已合入；4 STOP；2 用法錯誤；1 其他失敗。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { slotCommand, slotDelegatedLine, slotTimeoutLine } from './heavy-slot.mjs';
import { orca } from './orca-session-send.mjs';
import { protectedReason, readDeclaredPaths, vanishingFiles } from './lib/protected-paths.mjs';

const USAGE = '用法：node scripts/land.mjs <branch> [--keep-branch] [--local-checks <sha>] [--check-command <command>] [--body-file <file>] [--title <title>] [--main <branch>]';

/** CI 輪詢：剛 push 時 PR 的 head 可能還沒更新、checks 可能還沒登記（空陣列），都照 pending 處理到逾時。 */
const CHECKS_POLL_MS = Number(process.env.LAND_CHECKS_POLL_MS || 10000);
/**
 * 手動在前景跑時 Bash 工具最多等 600 秒，所以預設 480 秒；逾時 STOP checks-timeout（帶 pending 的 checks 與重跑指令），重跑會沿用同一個 PR 接著等。
 * 印出的重跑指令帶期限（checksTimeoutReason）：呼叫端有設就沿用，沒設就印背景用的 BACKGROUND_CHECKS_TIMEOUT_MS。
 * 每次等 CI 各自從頭計（合入 main 之後的新 tip 也是）。背景執行的呼叫端以環境變數放寬：pilot-land.mjs push 傳 $PILOT_CI_TIMEOUT_S × 1000（#665 第 4 項）。
 */
const CHECKS_TIMEOUT_MS = Number(process.env.LAND_CHECKS_TIMEOUT_MS || 480000);
/** 雲端完整檢查的必要檢查名稱與申請它的程式（只有用雲端流程的 repo 有）；同一個 PR 隔多久再申請一次。 */
const CLOUD_CHECK = 'cloud-check';
const CLOUD_REQUEST = 'scripts/cloud/request-check.mjs';
const CLOUD_REQUEST_MS = Number(process.env.LAND_CLOUD_REQUEST_MS || 180000);
const CLOUD_REQUEST_TIMEOUT_MS = Number(process.env.LAND_CLOUD_REQUEST_TIMEOUT_MS || 120000);
const CLOUD_CONFIG = '.github/cloud-flow.json';
/** 呼叫端沒設期限時，STOP checks-timeout 的重跑指令帶的值（30 分鐘，超過 Bash 前景上限，只能背景跑）。 */
const BACKGROUND_CHECKS_TIMEOUT_MS = 1800000;
/** `--local-checks` 的檢查：ron-skills 的 bin/check --upstream 實測 166 秒（#137，macOS）；420 秒之後還留 180 秒給 Bash 600 秒內的 push、合併與收尾。 */
const LOCAL_CHECKS_TIMEOUT_MS = Number(process.env.LAND_LOCAL_CHECKS_TIMEOUT_MS || 420000);
/** 檢查經全機 heavy-slot 執行，排隊算在上面的 420 秒裡：最多等 120 秒，其餘留給檢查本身；等不到 STOP slot-timeout（負載關卡，稍後重跑）。 */
const LOCAL_CHECKS_SLOT_TIMEOUT_S = Number(process.env.LAND_SLOT_TIMEOUT_S || 120);

/**
 * 在 tree 以 sh 跑 command，經同目錄 heavy-slot.mjs 的全機 slot（label `<主 checkout 目錄名>:land-checks`）；等 slot 逾時時 Stop slot-timeout。
 * fallback 是 true 時帶 --fallback（`--local-checks`：CI 不可用時的退路，名額 0 也在本機排隊）；不帶時名額 0 的 repo 不執行，傳回 `delegated: true`，
 * 由呼叫端交給 PR 的 checks（CoS item 67）。
 */
function runCheckCommand(main, tree, command, sha, { fallback = false } = {}) {
  const [cmd, args] = slotCommand(`${basename(main)}:land-checks`, ['sh', '-c', command], { timeoutSec: LOCAL_CHECKS_SLOT_TIMEOUT_S, fallback });
  const result = spawnSync(cmd, args, { cwd: tree, encoding: 'utf8', env: childEnv, timeout: LOCAL_CHECKS_TIMEOUT_MS });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const slotTimeout = slotTimeoutLine(result.status, output);
  if (slotTimeout) throw new Stop(`slot-timeout ${sha} ${slotTimeout.split(' ')[2]}`);
  return { result, output, delegated: Boolean(slotDelegatedLine(result.status, output)) };
}
/** 伺服器端暫時失敗才重試（retro spay2 86eda4c4#4：GitHub 回 commit_refs，手寫重試迴圈第 3 次成功）；規則拒絕（`pre-receive hook declined`、non-fast-forward）重試無用。 */
const PUSH_TRANSIENT = /fatal error in commit_refs|\[remote rejected\][^\n]*\(failure\)/;
const PUSH_RETRIES = 2;
// runner 未取得時自動重跑的 attempt 上限（含第一次）：一般 2（重跑一次）；annotation 含 `capacity constraints`（GitHub 容量不足）3（重跑兩次）。
const RERUN_MAX_ATTEMPTS = 2;
const RERUN_MAX_ATTEMPTS_CAPACITY = 3;
const PUSH_RETRY_MS = Number(process.env.LAND_PUSH_RETRY_MS || 120000);

class Stop extends Error {}

/** 給 shell 的單一參數：只有安全字元時原樣，否則以單引號包起來。 */
const shellQuote = arg => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

/** 重跑同一條 land 指令的寫法：LAND_RERUN_COMMAND（呼叫端指定）優先，否則 `node <本檔相對 cwd 的路徑> <原參數>`。 */
export function rerunCommand(argv = process.argv, cwd = process.cwd(), override = process.env.LAND_RERUN_COMMAND) {
  if (override) return override;
  const script = relative(cwd, argv[1]);
  return ['node', script.startsWith('..') ? argv[1] : script, ...argv.slice(2)].map(shellQuote).join(' ');
}

/**
 * 等 CI 逾時的 STOP 原因（不含 `STOP `）：帶還在等的 checks（含只被略過、還沒登記的必要檢查，required 同 checksVerdict）與接續指令（retro spay2 1dce1925#2）。
 * env 有 LAND_RERUN_COMMAND 時 command 就是呼叫端的指令，原樣印；否則前面加上期限（#991 第 1 項）。
 */
export function checksTimeoutReason(number, checks, command, required = [], env = process.env) {
  const running = checks.filter(check => check.bucket === 'pending').map(check => check.name);
  // 必要檢查清單是空的、又沒有一筆通過：在等的就是那些只被略過的。
  const none = required?.length === 0 && !checks.some(check => check.bucket === 'pass') ? skippedRequired(checks, null) : [];
  const pending = [...new Set([...running, ...none, ...skippedRequired(checks, required).filter(name => !running.includes(name)), ...missingRequired(checks, required)])];
  let note = '';
  let rerun = command;
  if (!env.LAND_RERUN_COMMAND) {
    // 只沿用是數字的值：這樣貼回 shell 不必加引號；空白或不是數字的當沒設。
    const given = env.LAND_CHECKS_TIMEOUT_MS?.trim();
    const kept = given && Number.isFinite(Number(given)) ? given : null;
    if (!kept) note = '，須用 Bash run_in_background 在背景跑（前景呼叫 600 秒就被中斷）';
    rerun = `LAND_CHECKS_TIMEOUT_MS=${kept ?? BACKGROUND_CHECKS_TIMEOUT_MS} ${command}`;
  }
  return `checks-timeout ${number} → 重跑同一指令接著等${note}（pending：${pending.length ? pending.join(' ') : '尚無 checks'}）：${rerun}`;
}

function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

/** push 的 STOP 原因：本機 pre-push hook 印的 `PUSH_…BLOCKED` 行（retro spay2 7a7eb272#1：末行只有 git 的 failed to push）；沒有時 stderr 末行，再帶 `remote:` 行的內容（真正的原因通常在那裡）。 */
function pushFailure(stderr) {
  const lines = stderr.trim().split('\n');
  const blocked = lines.find(line => /^PUSH_\w*BLOCKED /.test(line));
  if (blocked) return blocked;
  const remote = lines.flatMap(line => /^remote:\s*(.*\S)\s*$/.exec(line)?.[1] ?? []);
  return `${lines.pop()}${remote.length ? ` remote: ${remote.join(' ｜ ')}` : ''}`;
}

/** git push；伺服器端暫時失敗時間隔重試（印 PUSH_RETRY），仍失敗或其他失敗時 Stop。 */
async function pushOrStop(main, ...args) {
  for (let retried = 0; ; retried++) {
    const push = run('git', ['push', ...args], main);
    if (push.status === 0) return;
    const reason = pushFailure(push.stderr);
    if (retried >= PUSH_RETRIES || !PUSH_TRANSIENT.test(push.stderr)) throw new Stop(`push ${reason}`);
    console.log(`PUSH_RETRY ${retried + 1}/${PUSH_RETRIES} ${reason}`);
    await sleep(PUSH_RETRY_MS);
  }
}

function must(cmd, args, cwd) {
  const result = run(cmd, args, cwd);
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失敗：${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

const git = (cwd, ...args) => must('git', args, cwd);
const gh = (cwd, ...args) => must('gh', args, cwd);

/** `git worktree list` 的各列；第一列是主 checkout。 */
function worktrees(cwd) {
  return git(cwd, 'worktree', 'list', '--porcelain').split('\n\n').filter(Boolean).map(block => ({
    path: block.match(/^worktree (.+)$/m)[1],
    branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1],
  }));
}

/** head 為 branch 的 PR：還開著的優先；其次是 head 等於 tip 的已合入 PR（中斷後重跑）；都沒有回 null。 */
export function pickPr(prs, tip) {
  return prs.find(pr => pr.state === 'OPEN') ?? pickMergedPr(prs, tip);
}

/**
 * head 等於 tip 的已合入 PR，沒有回 null。本機分支已不在時只用它、tip 取 origin 上的分支：
 * 不比對 tip 就取最新一個，分支名稱重用時會把舊 PR 誤報成 LANDED。
 */
export function pickMergedPr(prs, tip) {
  return (tip && prs.find(pr => pr.state === 'MERGED' && pr.headRefOid === tip)) || null;
}

/** 必要檢查清單裡、rollup 還沒有任何一筆的名稱；清單讀不到（null）時不知道缺什麼，回空陣列。 */
const missingRequired = (checks, required) => (required ?? []).filter(name => !checks.some(check => check.name === name));

/** 有 skipping、沒有任何一筆 pass 的必要檢查名稱（#988）。required 是必要檢查的名稱；null 是讀不到清單，每個名稱都當成必要。 */
function skippedRequired(checks, required) {
  const passed = new Set(checks.filter(check => check.bucket === 'pass').map(check => check.name));
  const skipped = new Set(checks.filter(check => check.bucket === 'skipping').map(check => check.name));
  return [...skipped].filter(name => !passed.has(name) && (required === null || required.includes(name)));
}

/** checks 的總結：fail（有失敗或取消）、pass（至少一筆真的通過、其餘通過或略過，必要檢查不能只有略過或還沒登記）、pending（其他，含還沒登記）。required 同 skippedRequired。 */
export function checksVerdict(checks, required = []) {
  if (checks.some(check => check.bucket === 'fail' || check.bucket === 'cancel')) return 'fail';
  if (skippedRequired(checks, required).length > 0 || missingRequired(checks, required).length > 0) return 'pending';
  // 必要檢查清單是空的（沒有主線保護的 repo）時，上面兩條都不擋：只有略過等於沒驗過，不能算通過。
  if (checks.some(check => check.bucket === 'pass') && checks.every(check => check.bucket === 'pass' || check.bucket === 'skipping')) return 'pass';
  return 'pending';
}

/** statusCheckRollup 的一項（CheckRun 或 StatusContext）換成 `gh pr checks` 的 bucket，分類照 gh 的 aggregate.go。 */
export function rollupBucket(item) {
  const state = item.state || (item.status === 'COMPLETED' ? item.conclusion : item.status);
  if (state === 'SUCCESS') return 'pass';
  if (state === 'SKIPPED' || state === 'NEUTRAL') return 'skipping';
  if (['ERROR', 'FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(state)) return 'fail';
  if (state === 'CANCELLED') return 'cancel';
  return 'pending';
}

/**
 * `gh pr view --json headRefOid,statusCheckRollup` 的結果換成 head 這個 SHA 上的 checks（`{ name, link, bucket }`）。
 * PR 的 head 還不是 push 的 SHA（參數 head）時回空陣列（照 pending）：`gh pr checks` 不帶 SHA，push 後 PR 的 head 還沒更新時
 * 會讀到前一個 head 的失敗 run（#128，PR #125）。headRefOid 與 rollup 取自同一次查詢，所以 rollup 屬於那個 head。
 * 重跑會留下同一個 run 的舊結果：同 `gh pr checks` 只留最新開始的一筆。gh 以 name、workflow、event 去重，
 * `pr view` 沒有 event，改用 Actions 網址裡的 run id 區分 push 與 pull_request 兩個 run（重跑沿用 run id）。
 * 同一個 SHA、同一種 event 有兩個 run 時（PR 重開、兩次 workflow_dispatch）gh 只留新的、這裡兩個都留：只會多報 ci-failed，不會誤合。
 * `cloud-check` 只認 commit 狀態（StatusContext）：同名的 check run 換個名稱列出來，過了也不算那個必要檢查。
 */
export function rollupChecks(view, head) {
  if (view.headRefOid !== head) return [];
  const latest = new Map();
  for (const item of [...(view.statusCheckRollup ?? [])].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))) {
    const link = item.detailsUrl || item.targetUrl;
    const key = item.context ?? `${item.name}/${item.workflowName}/${link?.match(/\/actions\/runs\/(\d+)\//)?.[1] ?? ''}`;
    if (!latest.has(key)) latest.set(key, { name: item.name === CLOUD_CHECK ? `${CLOUD_CHECK}（check run）` : item.name || item.context, link, bucket: rollupBucket(item) });
  }
  return [...latest.values()];
}

/** 文字的第一句（到後面接空白或結尾的 . ! ?），空白壓成一格；沒有句尾就整段，空的回 null。 */
export function firstSentence(text) {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.match(/^.*?[.!?](?= |$)/)?.[0] ?? flat;
}

/** Actions job 的網址（`/actions/runs/<run>/job/<job>`）裡的 job id，它也是 check run id；不是 Actions 的 check 回 null。 */
const jobId = link => link?.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1] ?? null;

/** `gh` 的 JSON 回應；失敗或不是 JSON 時回 null（只用在讀不到也有退路的查詢）。 */
function ghJson(cwd, ...args) {
  const result = run('gh', args, cwd);
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

/** job 確定沒有啟動（讀得到、0 個 step）才回 true；讀不到不能確認，照一般失敗。 */
const notStarted = job => job?.steps?.length === 0;
const jobInfo = (cwd, id) => ghJson(cwd, 'api', `repos/{owner}/{repo}/actions/jobs/${id}`);
const annotationsOf = (cwd, id) => ghJson(cwd, 'api', `repos/{owner}/{repo}/check-runs/${id}/annotations`) ?? [];

/** 讀 job log 與 PR diff 的輸出上限：spawnSync 預設 1 MiB，超過會 ENOBUFS（真實的 job log 158 KB，測試多的 repo 會超過）。 */
const GH_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
/** `gh` 的 stdout；exit 不是 0、起不來或輸出超過上限時回 null、不丟錯（只用在讀不到就不印的查詢：失敗 job 的 log、PR 的 diff）。 */
function ghOutput(cwd, ...args) {
  const result = spawnSync('gh', args, { cwd, encoding: 'utf8', maxBuffer: GH_OUTPUT_MAX_BYTES });
  return result.error || result.status !== 0 ? null : result.stdout;
}

/** `gh api …/actions/jobs/<id>/logs` 每行的前綴：ISO 時間戳（檔頭那行前面另有 BOM）。`gh run view --log-failed` 的前綴多了 job 與 step 兩欄，見 ci-run.mjs。 */
const JOB_LOG_PREFIX = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /;
/** 失敗 job 的 log 只認這三種行首（#859）：[印在 CI_FAILED_OMITTED 的名稱, 比對]。NODE_TEST_RERUN 的第 1 組是測試檔。 */
const FAILED_LOG_KINDS = [
  ['✖', /^✖ (?!failing tests:$)/],
  ['NODE_TEST_RERUN', /^NODE_TEST_RERUN (.+) FAIL$/],
  ['CHECK_FAIL', /^CHECK_FAIL(?: |$)/],
];
/** 每個 job 每種行首最多印幾行、每行最多幾個字：幾百個測試失敗的 log 不能灌滿呼叫端。 */
const FAILED_LOG_MAX_LINES = 20;
const FAILED_LOG_MAX_CHARS = 300;

/**
 * 一個失敗 job 的 log 全文 → 要印的行（#859；格式見檔頭）。prDiff(檔) 回 yes、no 或 unknown，只在有 NODE_TEST_RERUN … FAIL 行要印時才被呼叫。
 * 沒有三種行首的行（或 text 是 null）回空陣列。
 */
export function failedLogLines(text, prDiff = () => 'unknown') {
  const seen = new Set();
  const counts = new Map();
  const lines = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const stripped = raw.replace(JOB_LOG_PREFIX, '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
    const [kind, pattern] = FAILED_LOG_KINDS.find(([, candidate]) => candidate.test(stripped)) ?? [];
    if (!kind) continue;
    const line = kind === '✖' ? stripped.replace(/ \(\d+(?:\.\d+)?ms\)$/, '') : stripped;
    if (seen.has(line)) continue;
    seen.add(line);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (counts.get(kind) > FAILED_LOG_MAX_LINES) continue;
    const chars = [...line];
    const shown = chars.length > FAILED_LOG_MAX_CHARS ? `${chars.slice(0, FAILED_LOG_MAX_CHARS).join('')}…（另有 ${chars.length - FAILED_LOG_MAX_CHARS} 字未印）` : line;
    lines.push(kind === 'NODE_TEST_RERUN' ? `${shown} pr-diff=${prDiff(pattern.exec(line)[1])}` : shown);
  }
  for (const [kind, count] of counts) if (count > FAILED_LOG_MAX_LINES) lines.push(`CI_FAILED_OMITTED ${kind} ${count - FAILED_LOG_MAX_LINES}`);
  return lines;
}

/** ci-failed 的 STOP 行之前要印的行：每個讀得到 log、而且有失敗行的 job 一行 `CI_FAILED_JOB <pr> <job 網址>` 與它的失敗行。PR 的 diff 最多查一次。 */
function failedJobLines(cwd, number, failed) {
  let diff;
  const prDiff = file => {
    // undefined：還沒查；null：查不到。
    if (diff === undefined) diff = ghOutput(cwd, 'pr', 'diff', String(number), '--name-only')?.split('\n') ?? null;
    if (!diff) return 'unknown';
    return diff.includes(file) ? 'yes' : 'no';
  };
  return failed.flatMap(check => {
    const id = jobId(check.link);
    const lines = id ? failedLogLines(ghOutput(cwd, 'api', '--allow-escape-sequences', `repos/{owner}/{repo}/actions/jobs/${id}/logs`), prDiff) : [];
    return lines.length ? [`CI_FAILED_JOB ${number} ${check.link}`, ...lines] : [];
  });
}

/**
 * 所有失敗的 check（fail 或 cancel）都是 0 個 step、failure annotation 寫 `not acquired by Runner` 的 Actions job 時，
 * 回傳 run id → { attempt: 這些 job 的最大 attempt, capacity: annotation 是否提到 capacity constraints }，否則 null。attempt 取自 API，所以 land 逾時後接續也知道已經重跑過。
 */
function unacquiredRuns(cwd, failed) {
  const runs = new Map();
  for (const check of failed) {
    const id = jobId(check.link);
    const job = id && jobInfo(cwd, id);
    if (!notStarted(job)) return null;
    const annotations = annotationsOf(cwd, id);
    if (!annotations.some(item => item.annotation_level === 'failure' && /not acquired by Runner/.test(item.message ?? ''))) return null;
    const runId = check.link.match(/\/actions\/runs\/(\d+)\//)[1];
    const previous = runs.get(runId);
    runs.set(runId, {
      attempt: Math.max(previous?.attempt ?? 1, job.run_attempt),
      capacity: (previous?.capacity ?? false) || annotations.some(item => /capacity constraints/i.test(item.message ?? '')),
    });
  }
  return runs;
}

/** 還沒重跑過、已結束的 run 各以 `gh run rerun --failed` 重跑（一般共 2 次 attempt，容量不足共 3 次）；達上限又沒拿到 runner 就 Stop。還在跑的 run（含剛重跑、job 還沒登記）留到下一輪；rerunDone 以 run:attempt 記，同一個 run 的下一個 attempt 還能再重跑。 */
function rerunUnacquired(cwd, number, unacquired, links, rerunDone) {
  for (const [runId, { attempt, capacity }] of unacquired) {
    const max = capacity ? RERUN_MAX_ATTEMPTS_CAPACITY : RERUN_MAX_ATTEMPTS;
    if (attempt >= max) throw new Stop(`ci-not-started ${number} runner-not-acquired（${capacity ? `GitHub 容量不足 capacity constraints，已自動重跑 ${max - 1} 次` : '已自動重跑一次'}） ${links}`);
    const info = ghJson(cwd, 'api', `repos/{owner}/{repo}/actions/runs/${runId}`);
    if (rerunDone.has(`${runId}:${attempt}`) || info?.status !== 'completed' || info.run_attempt > attempt) continue;
    const rerun = run('gh', ['run', 'rerun', runId, '--failed'], cwd);
    if (rerun.status !== 0) throw new Stop(`ci-not-started ${number} runner-not-acquired（自動重跑失敗：${(rerun.stderr ?? '').trim().split('\n')[0]}） ${links}`);
    rerunDone.add(`${runId}:${attempt}`);
    console.log(`CHECKS_RERUN ${number} runner-not-acquired ${runId}`);
  }
}

/**
 * 失敗的 check 全都是沒啟動的 Actions job 時，回傳 ci-not-started 的原因（annotation 第一句與 repo 可見性），否則 null。
 * 取消（cancel）的不算：沒啟動就取消的 job 也是 0 個 step，但它不是帳務問題，不能放寬成 `--local-checks`。
 * 0 個 step 也可能是帳務以外的原因（runner 沒接單、policy），所以原因照實印出，要不要改用本機結果由 Push gate 看原因決定。
 */
function notStartedReason(cwd, failed) {
  const ids = failed.map(check => check.bucket === 'fail' && jobId(check.link));
  if (!ids.every(id => id && notStarted(jobInfo(cwd, id)))) return null;
  let reason = null;
  for (const id of ids) {
    const annotations = annotationsOf(cwd, id);
    reason = firstSentence((annotations.find(item => item.annotation_level === 'failure') ?? annotations[0])?.message);
    if (reason) break;
  }
  const visibility = ghJson(cwd, 'repo', 'view', '--json', 'visibility')?.visibility?.toLowerCase() ?? 'unknown';
  // 根因（#132 留言）：GitHub Free 的 Actions 分鐘數由帳號所有 private repo 共用，billing API 回 404 查不到。
  const hint = visibility === 'private' ? '（帳號下所有 private repo 共用 Actions 額度，到 Billing & plans → Usage 查看）' : '';
  return `${reason ?? 'unknown'} repo ${visibility}${hint}`;
}

/**
 * 本次重跑過的 run 還沒結束，或它最新 attempt 的 job（`actions/runs/<id>/jobs`，預設只列最新 attempt，沿用的已通過 job 也換了新 id）
 * 有一個還沒以 job id 出現在 rollup 時回 true（#973，PR #968）：重跑後 rollup 會暫時少了那個 job，剩下的 pass 與別的 run 的 skipping
 * 讓 checksVerdict 誤判 pass，接著 merge 才被 branch protection 擋下。只比 run id 不夠：同一個 run 的 `checks` 先通過時 rollup 早有它的連結（#973 review）。
 * rerunDone 的 key 是 `run:attempt`；只看本次呼叫重跑過的 run，其他路徑不變；讀不到時當成還沒好、照常等到期限。
 */
function rerunPending(cwd, checks, rerunDone) {
  const seen = new Set(checks.map(check => jobId(check.link)).filter(Boolean));
  for (const runId of new Set([...rerunDone].map(key => key.split(':')[0]))) {
    if (ghJson(cwd, 'api', `repos/{owner}/{repo}/actions/runs/${runId}`)?.status !== 'completed') return true;
    const jobs = ghJson(cwd, 'api', `repos/{owner}/{repo}/actions/runs/${runId}/jobs`)?.jobs;
    if (!jobs?.length || jobs.some(job => !seen.has(String(job.id)))) return true;
  }
  return false;
}

/** 每次讀必要檢查的時限，和等 CI 剩下的時間無關（正常約 1 秒）：卡住的查詢不能占滿等待時間。 */
const REQUIRED_QUERY_TIMEOUT_MS = 5000;
/**
 * branch 的 branch protection 要求的 status check 名稱（#988）；沒有保護或沒有必要檢查時是空陣列（GitHub 回 `contexts: []`），
 * API 失敗、超過時限沒回應或回應沒有這份清單時回 null。`branches/<branch>` 有讀取權限就能查，`branches/<branch>/protection` 要管理權限。
 */
function requiredChecks(cwd, branch) {
  const result = spawnSync('gh', ['api', `repos/{owner}/{repo}/branches/${encodeURIComponent(branch)}`], { cwd, encoding: 'utf8', timeout: REQUIRED_QUERY_TIMEOUT_MS });
  if (result.error || result.status !== 0) return null;
  try {
    const contexts = JSON.parse(result.stdout).protection?.required_status_checks?.contexts;
    return Array.isArray(contexts) ? contexts : null;
  } catch {
    return null;
  }
}

/** workflow 檔有沒有不帶任何條件（branches、paths、types…）的 pull_request 觸發：有條件時 PR 可能本來就沒有 run，不能等它。 */
export function runsOnEveryPr(workflow) {
  const lines = String(workflow ?? '').split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#'));
  const at = lines.findIndex(line => /^ {2}pull_request:\s*(?:#.*)?$/.test(line));
  return at >= 0 && !/^ {3,}/.test(lines[at + 1] ?? '');
}

/**
 * 必要檢查裡，還只有 PR 以外的 run（同一個 SHA 的 `ci/<sha>`、`pilot/stage-*` push）登記、PR 自己的 run 還沒登記的名稱。
 * 只在有只被略過的檢查時看：以前 macOS 是必要檢查，push run 裡 skipped 的那筆會讓 land 等到 PR 的 run；只剩 checks 必要時由這裡等。
 * 不是 Actions 的 check、head 上讀不到 workflow 檔、或它的 pull_request 觸發有條件時不等；run 讀不到時當成還沒好，下一輪再查。
 * events 記 run id → { event, path }，一個 run 只查一次。
 */
function awaitingPrRun(cwd, head, checks, required, events) {
  if (!required?.length || !skippedRequired(checks, null).length) return [];
  const runInfo = check => {
    const id = check.link?.match(/\/actions\/runs\/(\d+)\//)?.[1];
    if (!id) return null;
    if (!events.has(id)) {
      const info = ghJson(cwd, 'api', `repos/{owner}/{repo}/actions/runs/${id}`);
      if (!info) return {};
      events.set(id, { event: info.event, path: info.path });
    }
    return events.get(id);
  };
  return required.filter(name => {
    const infos = checks.filter(check => check.name === name).map(runInfo);
    if (infos.some(info => info === null || info.event?.startsWith('pull_request'))) return false;
    return infos.some(({ event, path }) => !event || (path && runsOnEveryPr(run('git', ['show', `${head}:${path}`], cwd).stdout)));
  });
}

/** 申請一次雲端檢查，回傳它的結果行；說申請不了就 Stop，讀寫失敗只回報、下次再試。 */
function requestCloudCheck(cwd, number) {
  const timeout = CLOUD_REQUEST_TIMEOUT_MS;
  const result = spawnSync('node', [join(cwd, CLOUD_REQUEST), String(number)], { cwd, encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  if (result.error && result.error.code !== 'ETIMEDOUT') throw result.error;
  const line = result.error ? `WARN 申請超過 ${Math.round(timeout / 1000)} 秒沒有結束，已中止` : (result.stdout ?? '').trim().split('\n').pop() || `WARN ${(result.stderr ?? '').trim().split('\n').pop() || `exit ${result.status}`}`;
  if (result.status === 3) throw new Stop(`cloud-check ${number} ${line}`);
  return line;
}

/** 這個 repo 的完整檢查是不是在雲端跑：目標分支上的設定檔打開了、總管在雲端。沒有設定檔就不是；讀不到或看不懂時當成是。 */
function usesCloudChecks(cwd, branch) {
  const shown = run('git', ['show', `origin/${branch}:${CLOUD_CONFIG}`], cwd);
  // 沒有設定檔才算不是；連目標分支都讀不到時不知道，當成是。
  if (shown.status !== 0) return run('git', ['rev-parse', '--verify', '--quiet', `origin/${branch}`], cwd).status !== 0;
  try {
    const config = JSON.parse(shown.stdout);
    return config.enabled === true && config.coordinator === 'cloud';
  } catch {
    return true;
  }
}

async function waitChecks(cwd, number, head) {
  const deadline = Date.now() + CHECKS_TIMEOUT_MS;
  const rerunDone = new Set();
  const events = new Map();
  let list = null;
  let listOf = null;
  const cloud = existsSync(join(cwd, CLOUD_REQUEST));
  let asked = null;
  let askedAt = -Infinity;
  const read = () => {
    const view = JSON.parse(gh(cwd, 'pr', 'view', String(number), '--json', 'headRefOid,statusCheckRollup,baseRefName'));
    // 等待期間 PR 可能改了目標分支：清單只對讀它時的分支有效，不同就當成不知道（null）。
    return { current: view.headRefOid === head, base: view.baseRefName, checks: rollupChecks(view, head), required: view.baseRefName === listOf ? list : null };
  };
  for (;;) {
    let { current, base, checks, required } = read();
    const queriedFor = base;
    // 用雲端檢查的 repo 一律要；其他 repo 沒有失敗、又有只被略過的檢查時才需要必要檢查清單；讀到就沿用，讀不到下一輪再試。查詢期間 checks 與目標分支都可能變，
    // 所以查完重讀，判定通過與期限都只看重讀的那一份（#988）。
    if (required === null && checksVerdict(checks) !== 'fail' && (cloud || skippedRequired(checks, null).length > 0)) {
      [list, listOf] = [requiredChecks(cwd, base), base];
      ({ current, base, checks, required } = read());
      // 查詢期間改了目標分支：這份清單不適用，這一輪不判定，馬上從頭再讀（每次重來都要目標分支又改一次，不會無限重來）。
      if (base !== queriedFor) continue;
    }
    const judged = checksVerdict(checks, required);
    const verdict = judged === 'pass' && required === null && cloud && usesCloudChecks(cwd, base) ? 'pending' : judged;
    if (verdict === 'fail') {
      const failed = checks.filter(check => check.bucket === 'fail' || check.bucket === 'cancel');
      const links = failed.map(check => check.link || check.name).join(' ');
      const unacquired = unacquiredRuns(cwd, failed);
      if (!unacquired) {
        const reason = notStartedReason(cwd, failed);
        if (reason) throw new Stop(`ci-not-started ${number} ${reason} ${links}`);
        for (const line of failedJobLines(cwd, number, failed)) console.log(line);
        throw new Stop(`ci-failed ${number} ${links}`);
      }
      rerunUnacquired(cwd, number, unacquired, links, rerunDone);
    }
    const awaiting = verdict === 'pass' ? awaitingPrRun(cwd, head, checks, required, events) : [];
    if (verdict === 'pass' && !awaiting.length && !rerunPending(cwd, checks, rerunDone)) return checks.length;
    // PR 的 head 還是舊的時不申請：會派到舊的 commit。
    const lacking = required?.includes(CLOUD_CHECK) && !checks.some(check => check.name === CLOUD_CHECK && check.bucket !== 'pending');
    if (cloud && current && lacking && Date.now() - askedAt >= CLOUD_REQUEST_MS) {
      const line = deadline - Date.now() >= CLOUD_REQUEST_TIMEOUT_MS ? requestCloudCheck(cwd, number) : `WARN 離期限不到 ${CLOUD_REQUEST_TIMEOUT_MS / 1000} 秒，不再申請`;
      if (line !== asked) console.log(`CLOUD_CHECK ${number} ${line}`);
      asked = line;
      askedAt = Date.now();
    }
    if (Date.now() >= deadline) {
      const waiting = awaiting.map(name => ({ name: `${name}（PR 自己的 run）`, bucket: 'pending' }));
      if (verdict !== judged) waiting.push({ name: '讀不到必要檢查清單', bucket: 'pending' });
      throw new Stop(checksTimeoutReason(number, [...checks, ...waiting], rerunCommand(), required));
    }
    await sleep(CHECKS_POLL_MS);
  }
}

/** 檢查入口要在暫時 worktree 裡跑，不能被呼叫端（hook、別的 worktree）的 GIT_* 帶到別的 repo。 */
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE'].includes(key)));

/** 檢查輸出裡的結果行：`CHECK_PASS`（後面可以沒有內容，#1061）自成一行的那行，沒有時是最後一行（沒有輸出時空字串）。 */
export const checkResultLine = output => output.match(/^CHECK_PASS(?: .*)?$/m)?.[0] ?? output.trim().split('\n').pop();

/**
 * 在 tip 的暫時 detached worktree 以 sh 跑 command，回傳結果行（CHECK_PASS 行，沒有時是輸出的最後一行）；完整輸出留在主 checkout 的 `.scratch/`。
 * expected 不是 SHA（ref 一定等於 tip，比對就沒作用）、tip 不是 expected、檢查失敗或沒有任何輸出時 Stop，這時還沒 push。
 */
function runLocalChecks(main, branch, tip, expected, command) {
  if (!/^[0-9a-f]{7,40}$/i.test(expected)) throw new Stop(`local-checks-sha ${expected} 不是 SHA：帶 Regression 通過的那個 SHA`);
  const sha = run('git', ['rev-parse', '--verify', '--quiet', `${expected}^{commit}`], main).stdout.trim();
  if (sha !== tip) throw new Stop(`local-checks-sha ${branch} 的 tip ${tip} 不是 ${expected}`);
  const temp = mkdtempSync(join(tmpdir(), 'land-check-'));
  const tree = join(temp, 'tree');
  try {
    const added = spawnSync('git', ['worktree', 'add', '--detach', '-q', tree, tip], { cwd: main, encoding: 'utf8', env: childEnv });
    if (added.status !== 0) throw new Error(`git worktree add 失敗：${added.stderr.trim()}`);
    const { result, output } = runCheckCommand(main, tree, command, tip, { fallback: true });
    mkdirSync(join(main, '.scratch'), { recursive: true });
    const log = join(main, '.scratch', `land-local-checks-${tip}.log`);
    writeFileSync(log, output);
    const pass = checkResultLine(output);
    if (result.error?.code === 'ETIMEDOUT') throw new Stop(`local-checks-timeout ${tip} ${log}`);
    if (result.status !== 0 || !pass) throw new Stop(`local-checks-failed ${tip} exit ${result.error?.code ?? result.status}${pass ? '' : ' 沒有輸出'} ${log}`);
    return pass;
  } finally {
    run('git', ['worktree', 'remove', '--force', tree], main);
    rmSync(temp, { recursive: true, force: true });
    // remove 失敗時目錄已被 rmSync 刪掉，prune 清掉留在 .git/worktrees/ 的登記。
    run('git', ['worktree', 'prune'], main);
  }
}

/** 衝突檔全是 repo 宣告的戳記檔時交給 `<tree>/scripts/restamp.mjs` 重算，回傳是否解完；repo 沒有這支時回 false。 */
async function restampConflicts(tree, files) {
  const script = join(tree, 'scripts/restamp.mjs');
  if (!files.length || !existsSync(script)) return false;
  const { STAMP_FILES = [], restamp } = await import(pathToFileURL(script).href);
  if (!files.every(file => STAMP_FILES.includes(file))) return false;
  return (await restamp(tree, files)) !== false;
}

/** 主分支名稱（#281）：land() 開頭由 --main 或 defaultBranch() 決定。 */
let BASE = 'main';
/**
 * 遠端的預設分支：先看本機的 origin/HEAD；clone 時遠端還是空的就沒有這個 ref，改問遠端（ls-remote --symref）；都問不到才是 main。
 */
export function defaultBranch(cwd) {
  const ref = run('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], cwd).stdout.trim();
  if (ref.startsWith('origin/')) return ref.slice('origin/'.length);
  const remote = run('git', ['ls-remote', '--symref', 'origin', 'HEAD'], cwd).stdout.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m);
  return remote?.[1] ?? 'main';
}

/**
 * tip 和 origin/main 合不起來時回 true：等 CI 之前先判斷，restamp 後只等一輪 CI（Bash 600 秒放不下兩輪加一次檢查）。
 * `git merge-tree --write-tree` 要 git 2.38 以上；更舊的 git（exit 不是 0 或 1）當作合得起來，交給合併被拒時的後備。
 */
const conflictsWithMain = (main, tip) => run('git', ['merge-tree', '--write-tree', `origin/${BASE}`, tip], main).status === 1;

/**
 * GitHub 因 PR 和 base 衝突拒絕合併時 gh 的舊訊息（retro 1031b、PR #168 實際印出的 `GraphQL: Pull Request has merge conflicts`）。
 * gh 2.101.0 改了字樣（最後一行是 `gh pr checkout … && git merge origin/main`，#899：PR #896），所以這只是後備：
 * 合併失敗時先 fetch 再以 conflictsWithMain 判斷，只有 git 太舊（merge-tree --write-tree 不可用、conflictsWithMain 回 false）才靠這個比對。
 */
const MERGE_CONFLICT = /Pull Request has merge conflicts/;

/** 在合入 main 用的 worktree 裡跑 git：同 runLocalChecks，不讓呼叫端的 GIT_* 帶到別的 repo。 */
const gitIn = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8', env: childEnv });

/**
 * PR 和 main 衝突：把 origin/main 合入分支，只有戳記檔衝突時 restamp、commit、在新 tip 跑檢查入口、push，回傳新 tip。
 * 其他衝突（或 restamp、commit 途中失敗）merge --abort 後 Stop，分支不留合併中途狀態；檢查失敗時合併 commit 留在本機分支、不 push。
 */
async function mergeMainAndRestamp(main, branch, tree, number, command, { local = false } = {}) {
  git(main, 'fetch', 'origin', BASE);
  const temp = tree ? null : mkdtempSync(join(tmpdir(), 'land-restamp-'));
  const path = tree?.path ?? join(temp, 'tree');
  try {
    if (temp) {
      const added = spawnSync('git', ['worktree', 'add', '-q', path, branch], { cwd: main, encoding: 'utf8', env: childEnv });
      if (added.status !== 0) throw new Error(`git worktree add 失敗：${added.stderr.trim()}`);
    }
    const merge = gitIn(path, 'merge', '--no-edit', `origin/${BASE}`);
    let restamped = [];
    if (merge.status !== 0) {
      const conflicted = gitIn(path, 'diff', '--name-only', '--diff-filter=U').stdout.split('\n').filter(Boolean);
      try {
        if (!(await restampConflicts(path, conflicted))) throw new Stop(`merge ${number} conflict ${conflicted.join(' ') || merge.stderr.trim().split('\n').pop()}`);
        restamped = conflicted;
        const commit = gitIn(path, 'commit', '--no-edit');
        if (commit.status !== 0) throw new Error(`git commit 失敗：${(commit.stderr || commit.stdout).trim()}`);
      } catch (error) {
        if (gitIn(path, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').status === 0) gitIn(path, 'merge', '--abort');
        throw error;
      }
    }
    const sha = gitIn(path, 'rev-parse', 'HEAD').stdout.trim();
    const { result, output, delegated } = runCheckCommand(main, path, command, sha, { fallback: local });
    if (delegated) {
      // repo 名額 0（CoS item 67）：不在本機檢查，push 之後由 PR 的 checks（呼叫端接著 waitChecks）驗這個 tip。
      console.log(`RESTAMP_CHECKS_DELEGATED ${number} ${sha}`);
      await pushOrStop(main, 'origin', branch);
      console.log(`${restamped.length ? 'RESTAMPED' : 'MAIN_MERGED'} ${number} ${sha}`);
      return { sha };
    }
    mkdirSync(join(main, '.scratch'), { recursive: true });
    const log = join(main, '.scratch', `land-restamp-checks-${sha}.log`);
    writeFileSync(log, output);
    if (result.error?.code === 'ETIMEDOUT') throw new Stop(`restamp-checks-timeout ${sha} ${log}`);
    if (result.status !== 0) throw new Stop(`restamp-checks-failed ${sha} exit ${result.error?.code ?? result.status} ${log}`);
    await pushOrStop(main, 'origin', branch);
    // 合併沒有衝突（main 前進的部分合得起來）時沒有 restamp，印 MAIN_MERGED，不印 RESTAMPED。
    console.log(`${restamped.length ? 'RESTAMPED' : 'MAIN_MERGED'} ${number} ${sha}`);
    return { sha, pass: checkResultLine(output) || 'exit 0' };
  } finally {
    if (temp) {
      run('git', ['worktree', 'remove', '--force', path], main);
      rmSync(temp, { recursive: true, force: true });
      run('git', ['worktree', 'prune'], main);
    }
  }
}

/** 主 checkout 在 main、乾淨、快轉不會刪掉 adapter 宣告的保護路徑才 --ff-only；否則回傳原因（WARN，不擋）。 */
function syncMain(main) {
  const current = run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], main).stdout.trim();
  if (current !== BASE) return `主 checkout 在 ${current || 'detached HEAD'}`;
  if (git(main, 'status', '--porcelain')) return '主 checkout 有未提交的改動';
  try {
    const reason = protectedReason(vanishingFiles(main, BASE, `origin/${BASE}`, readDeclaredPaths(main)));
    if (reason) return reason;
  } catch (error) {
    return error.message;
  }
  const result = run('git', ['merge', '--ff-only', `origin/${BASE}`], main);
  return result.status === 0 ? null : `ff 失敗：${result.stderr.trim()}`;
}

/** 分支以 --ff-only 跟上 origin/main 並 push；有 worktree 就在那裡 merge，否則用 fetch 更新 ref（同樣拒絕非 ff，upstream 不變）。 */
async function fastForwardBranch(main, branch, tree) {
  if (tree) git(tree.path, 'merge', '--ff-only', `origin/${BASE}`);
  else git(main, 'fetch', '.', `refs/remotes/origin/${BASE}:refs/heads/${branch}`);
  await pushOrStop(main, 'origin', branch);
}

/** 呼叫端的 cwd 在要被移除的 worktree 之內（含子目錄）：移除後那個 shell 的 cwd 消失（retro spay2 4f50b4e0#1）。 */
function cwdInside(path) {
  try {
    const root = realpathSync(path);
    const cwd = realpathSync(process.cwd());
    return cwd === root || cwd.startsWith(root + sep);
  } catch {
    return false;
  }
}

async function cleanup(main, branch, tree) {
  if (tree) {
    const cwdRemoved = cwdInside(tree.path);
    const cli = process.env.ORCA_CLI_COMMAND;
    try {
      // `orca-ide worktree create --branch` 開的 worktree 用 branch: 選擇器找不到（selector_not_found），path: 才找得到（#49）。
      if (cli) await orca({ cli }, 'worktree', 'rm', '--worktree', `path:${tree.path}`).catch(error => {
        // `git worktree add` 開的 worktree Orca 不認得，path: 也是 selector_not_found（retro spay2 1bb1d94c#4：PR 已合併才 STOP）。
        // 仍是本 repo 的 worktree 且乾淨時改用 git worktree remove；有改動照舊 STOP，不丟掉內容。
        if (error.message !== 'selector_not_found' || !worktrees(main).some(item => item.path === tree.path) || git(tree.path, 'status', '--porcelain')) throw error;
        git(main, 'worktree', 'remove', tree.path);
        console.log(`WORKTREE_RM_FALLBACK selector_not_found ${tree.path}`);
      });
      else git(main, 'worktree', 'remove', tree.path);
    } catch (error) {
      throw new Stop(`worktree-rm ${error.message}`);
    } finally {
      // rm 失敗也可能已把主 checkout 設成 bare；pilot-unbare.sh 自己會印 UNBARE。
      // 從被移除的 worktree 執行時（land 合入自己的分支），本檔旁的 pilot-unbare.sh 已跟著刪掉，所以先找主 checkout 的。
      const unbarePath = [join(main, 'scripts/pilot-unbare.sh'), join(import.meta.dirname, 'pilot-unbare.sh')].find(existsSync);
      if (unbarePath) {
        const unbare = run(unbarePath, [main, `land ${branch}`], main);
        if (unbare.stdout) process.stdout.write(unbare.stdout);
      } else if (run('git', ['rev-parse', '--is-bare-repository'], main).stdout.trim() === 'true') {
        git(main, 'config', 'core.bare', 'false');
        console.log(`UNBARE ${main}`);
      }
    }
    console.log(`WORKTREE_REMOVED ${tree.path}`);
    if (cwdRemoved) console.log(`CWD_REMOVED ${tree.path} → 呼叫端 shell 的後續指令會 getcwd 失敗；從主 checkout 執行 node <worktree>/scripts/land.mjs …`);
  }
  if (run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], main).status === 0) {
    git(main, 'branch', '-D', branch);
    console.log(`BRANCH_DELETED local ${branch}`);
  }
  if (run('git', ['ls-remote', '--exit-code', '--heads', 'origin', branch], main).status === 0) {
    git(main, 'push', 'origin', '--delete', branch);
    console.log(`BRANCH_DELETED origin ${branch}`);
  }
}

export async function land({ branch, keepBranch = false, localChecksSha, checkCommand = 'bin/check', bodyFile, title, base, cwd = process.cwd() }) {
  // 雲端流程的分支由雲端的總管或擁有者合併：本機收尾會繞過它的獨立審查，不論檢查是不是綠的都不碰。
  if (branch.startsWith('cloud/')) throw new Stop(`cloud-branch ${branch} 由雲端流程處理，不在本機 push 或合併`);
  const main = worktrees(cwd)[0].path;
  BASE = base ?? defaultBranch(main);
  // 主 checkout 也算：--keep-branch 時在那裡 ff；收尾時無法刪掉主 checkout 正在用的分支，開頭就停。
  const tree = worktrees(main).find(item => item.branch === branch);
  if (tree?.path === main && !keepBranch) throw new Stop(`checked-out-in-main ${branch}`);
  if (tree && git(tree.path, 'status', '--porcelain')) throw new Stop(`dirty-worktree ${tree.path}`);
  let tip = run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], main).stdout.trim();
  if (!tip && keepBranch) throw new Stop(`no-branch ${branch} --keep-branch 要本機分支`);

  const prs = JSON.parse(gh(main, 'pr', 'list', '--head', branch, '--state', 'all', '--limit', '100', '--json', 'number,state,url,headRefOid,mergeCommit'));
  let pr;
  let checkPass;
  if (tip) {
    pr = pickPr(prs, tip);
    if (pr?.state !== 'MERGED') {
      git(main, 'fetch', 'origin', BASE);
      const contains = (ancestor, descendant) => run('git', ['merge-base', '--is-ancestor', ancestor, descendant], main).status === 0;
      // 分支在送出前被別的 session 切走，commit 落到別條分支，推出去的是沒有新 commit 的空分支（retro 2026-10-30 ron-skills-0d）。
      if (!pr && contains(tip, `origin/${BASE}`)) throw new Stop(`no-commits ${branch} 沒有 origin/${BASE} 以外的 commit`);
      // push 事件的 CI 跑分支自己那份 workflow：沒合入 origin/main 的 CI 修正（#48 的 Node 版本）就會紅燈（PR #50）。
      if (keepBranch && !contains(`origin/${BASE}`, tip)) throw new Stop(`behind-main ${branch} 沒有包含 origin/${BASE}：先合入 origin/${BASE} 並重跑 Regression`);
      if (localChecksSha) checkPass = runLocalChecks(main, branch, tip, localChecksSha, checkCommand);
    }
    await pushOrStop(main, '-u', 'origin', branch);
    console.log(`PUSHED ${branch} ${tip}`);
  } else {
    const remote = git(main, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split('\n').find(line => line.endsWith(`\trefs/heads/${branch}`));
    pr = pickMergedPr(prs, remote?.split('\t')[0]);
    if (!pr) throw new Stop(`no-branch ${branch} 本機沒有這條分支，也沒有 head 等於 origin 分支 tip 的已合入 PR`);
  }
  if (!pr) {
    if (!bodyFile) throw new Stop('no-body 新開 PR 要 --body-file');
    const subject = title ?? git(main, 'log', '-1', '--format=%s', tip);
    const created = run('gh', ['pr', 'create', '--base', BASE, '--head', branch, '--title', subject, '--body-file', bodyFile], main);
    if (created.status !== 0) throw new Stop(`pr-create ${created.stderr.trim().split('\n').pop()}`);
    pr = JSON.parse(gh(main, 'pr', 'view', created.stdout.trim().split('\n').pop(), '--json', 'number,state,url,headRefOid,mergeCommit'));
    console.log(`PR_CREATED ${pr.number} ${pr.url}`);
  } else {
    console.log(`PR ${pr.number} ${pr.state} ${pr.url}`);
    // 接手別人開的 PR 時，帶來的標題與描述才是這次的證據；只在新開時用，舊描述就會無聲合入（#300：PR #288）。
    if (pr.state === 'OPEN' && (title || bodyFile)) {
      const edit = run('gh', ['pr', 'edit', String(pr.number), ...(title ? ['--title', title] : []), ...(bodyFile ? ['--body-file', bodyFile] : [])], main);
      if (edit.status !== 0) throw new Stop(`pr-edit ${pr.number} ${edit.stderr.trim().split('\n').pop()}`);
      console.log(`PR_UPDATED ${pr.number}`);
    }
  }

  if (pr.state === 'OPEN') {
    /** 合入 origin/main（只有戳記檔衝突時 restamp）後 tip 換成新的；`--local-checks` 時改用這次在新 tip 跑的檢查結果行。 */
    const absorbMain = async () => {
      const restamped = await mergeMainAndRestamp(main, branch, tree, pr.number, checkCommand, { local: Boolean(checkPass) });
      tip = restamped.sha;
      if (checkPass) checkPass = restamped.pass;
    };
    const verify = async () => {
      if (checkPass) {
        // PR 開著時重跑（例如上次 STOP merge）會再檢查一次、再留一則：每則留言各對應一次實際跑過的 bin/check。
        const note = `CI 沒有啟動，以本機 \`${checkCommand}\` 取代 GitHub checks（\`land.mjs --local-checks\`）：SHA ${tip}，exit 0，\`${checkPass}\`。`;
        gh(main, 'pr', 'comment', String(pr.number), '--body', note);
        console.log(`LOCAL_CHECKS ${pr.number} ${tip} ${checkPass}`);
      } else {
        console.log(`CHECKS_PASSED ${pr.number} ${await waitChecks(main, pr.number, tip)}`);
      }
    };
    if (tip && conflictsWithMain(main, tip)) await absorbMain();
    await verify();
    let merged = run('gh', ['pr', 'merge', String(pr.number), '--merge'], main);
    // 等 CI 的期間 main 又前進而衝突：同樣合入、restamp，再驗一次（CI 或本機檢查）。
    // 不靠 gh 的字樣判斷（#899）：先 fetch（等 CI 可能很久，等 CI 之前那次 fetch 的 origin/main 已經舊了），再問 git 這條分支和 origin/main 合不合得起來；
    // 分支保護、必要檢查沒過等非衝突的拒絕不會被 conflictsWithMain 抓到，照舊 STOP merge。舊 git（merge-tree 不可用）退回比對 gh 的舊訊息。
    // fetch 失敗不丟例外：origin/main 還是舊的，conflictsWithMain 看不到衝突，同樣落到下面的 STOP merge，印得出 gh 拒絕的那一行。
    if (merged.status !== 0) {
      run('git', ['fetch', 'origin', BASE], main);
      if ((tip && conflictsWithMain(main, tip)) || MERGE_CONFLICT.test(merged.stderr)) {
        await absorbMain();
        await verify();
        merged = run('gh', ['pr', 'merge', String(pr.number), '--merge'], main);
      }
    }
    if (merged.status !== 0) throw new Stop(`merge ${pr.number} ${merged.stderr.trim().split('\n').pop()}`);
    pr = JSON.parse(gh(main, 'pr', 'view', String(pr.number), '--json', 'number,state,url,headRefOid,mergeCommit'));
    if (pr.state !== 'MERGED') throw new Stop(`not-merged ${pr.number} ${pr.state}`);
  }
  const sha = pr.mergeCommit.oid;
  console.log(`MERGED ${pr.number} ${sha}`);

  git(main, 'fetch', 'origin');
  if (keepBranch) await fastForwardBranch(main, branch, tree);
  else await cleanup(main, branch, tree);

  const notSynced = syncMain(main);
  console.log(notSynced ? `WARN main-not-synced ${notSynced}` : `MAIN ${git(main, 'rev-parse', 'HEAD')}`);
  const sync = join(main, 'bin/sync-skills');
  // 主 checkout 還是舊內容，這時同步只會把舊版裝回去，再印 SYNC_SKILLS ok 就誤導了（#297：裝上的 retro 還是舊版）。
  if (existsSync(sync) && notSynced) console.log(`WARN skills-not-updated ${sha}`);
  else if (existsSync(sync)) {
    const result = run(sync, [], main);
    for (const line of result.stdout.split('\n')) if (line.startsWith('SKILL_CHANGED ')) console.log(line);
    console.log(result.status === 0 ? 'SYNC_SKILLS ok' : `WARN sync-skills exit ${result.status}`);
  }
  return { number: pr.number, sha };
}

/** 帶值的旗標與它在 land() 選項裡的名稱。 */
const VALUE_FLAGS = { '--body-file': 'bodyFile', '--title': 'title', '--local-checks': 'localChecksSha', '--check-command': 'checkCommand', '--main': 'base' };

function parseArgs(argv) {
  const options = { keepBranch: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--keep-branch') options.keepBranch = true;
    else if (Object.hasOwn(VALUE_FLAGS, arg)) {
      if (argv[i + 1] === undefined) return null;
      options[VALUE_FLAGS[arg]] = argv[++i];
    } else if (!arg.startsWith('-') && !options.branch) options.branch = arg;
    else return null;
  }
  return options.branch ? options : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.error(USAGE);
    process.exit(2);
  }
  try {
    const { number, sha } = await land(options);
    console.log(`LANDED ${number} ${sha}`);
  } catch (error) {
    if (!(error instanceof Stop)) {
      console.error(error.message);
      process.exit(1);
    }
    console.log(`STOP ${error.message}`);
    process.exit(4);
  }
}
