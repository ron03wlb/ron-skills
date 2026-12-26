#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// setup-workflow 正本（#58）：pilot 的 Reconcile 用這一支對帳。主 checkout、`.scratch/pilot/` 的請求、gate、batch checkpoint、
// 每個 running 成員的 terminal 與 tracker 上的母單，各印一行狀態，不必再手動拼 `orca terminal read` 的 JSON（手拼時漏過 exited 卻沒有結果行的 worker）。
// 存檔格式照 issue-pilot 的 PILOT-STORE.md；專案不同的值由參數傳入。
//
// 用法：node scripts/pilot-probe.mjs <主 checkout> [--integration <分支>] [--main <分支>] [--apply] [--status] [--capacity <repo> [--repo-cap <n> [--repo-cap-sessions <kind>[,<kind>]]]] [--skip-labels <label>,...] [--handoff-after <n>] [--worker-state <路徑>] [--retro-collect-in <checkout>]
//       node scripts/pilot-probe.mjs <主 checkout> --triage-start <n>[,<n>...]｜--triage-clear <n>[,<n>...]
//   --triage-start（#1098）：派細化子代理前先跑，把每張的次數記進 `.scratch/pilot/triage.json`（`{"<n>":{"tries":<次數>,"at":<ISO 時間>}}`），印 TRIAGE_STARTED <n>...：
//            只有這些單交給子代理。24 小時內已開始過，或已試過 2 次的不記，印 TRIAGE_SKIPPED <n>...；暫停中（hold 是 pause，或 main 暫停旗標有效）不記，只印 PAUSED <原因> 或 MAIN_PAUSED <原因> until <日期>。--triage-clear 刪掉記錄（人要它重試時），印 TRIAGE_CLEARED <n>...。
//            兩者都只動這個檔，不跑 probe、不查 tracker。
//   --integration 整合分支，預設 pilot/integration；--main 主分支，預設 main。讀 running 成員要 ORCA_CLI_COMMAND，沒有時其他檢查照跑。
//   --skip-labels：adapter 宣告的「不進分級的 label」（逗號分隔，同 issue-pool.mjs 的 --skip-labels，#326）：掛著的單與 retro-candidates 一樣，
//            不進 POOL_READY／POOL_TRIAGE／COUNTERPART_BARE 的 ready 桶，也不算 DEPS_PROSE「最後做」的新單。沒帶時只有內建的 retro-candidates、parent。
//   --apply：把這一輪讀到的 `WORKER <n> DONE <sha>`、`STOP <cause>` 寫回 batch checkpoint 的成員列（state `done` 與 candidate SHA、
//            state `stop`），只改那一列的這兩欄；也刪掉 triage.json 裡已不是開著的 `needs-triage` 的單（tracker 查得到時）；`merged` 的 batch 印 IN_MAIN 時把 `current: merged` 改成 `pushed`（SHA 與附註不動）。
//            對不到唯一一列 running 的成員列時不寫檔，印 APPLY_MISS <key> <n> rows <列數>；寫回後再讀一次沒對上時印 APPLY_MISS <key> <n|current> verify
//            （檔案已經寫了，不還原）；有 APPLY_MISS 就 exit 1。
//            母單：PARENT_LABEL 補上 `parent` label、移除它掛著的 triage label，PARENT_REOPEN 重開母單；同目錄有 setup-workflow 的 gh-tracker.mjs 副本
//            （`edit <n> --add-label …`、`reopen <n>`，參數同 `gh issue`）時經它寫，沒有就直接跑 `gh issue`，都在主 checkout 跑。
//            寫入失敗印 PARENT_APPLY_FAILED <n> <錯誤>，其他母單照修，exit 1。
//   --status：最後從 checkpoint、gates.md、requests.md、coordinator 與 git 重寫 `.scratch/pilot/status.md`（格式見 PILOT-STORE.md），不印任何行；
//            batch 那行附最後一行 regression 的結果（`，regression <sha 前 7 碼> exit <code 或 none>`，staged 而沒有 regression 行時 `，regression none`）。
//   --capacity <repo>（#178）：把這一輪還在跑的成員數（各 batch 的 running 列，扣掉這一輪讀到 DONE、STOP 與 terminal 已 exited 的，#408）以 <repo> 寫進全機帳本
//            （同目錄 pilot-capacity.mjs 的 report：$PILOT_WORKERS_LEDGER，預設 ~/.local/state/pilot-workers.tsv）；所有 repo 的合計超過
//            $PILOT_MACHINE_WORKER_CAP（預設 4）時最後印 OVER_CAP <合計> <上限>；合計剛好等於上限（再派 1 個就超過）時最後印
//            CAPACITY_FULL <合計>/<上限> [<repo>=<n>...]（#685 第 1 項：計入且 running 大於 0 的列，依帳本順序，同 pilot-dispatch 的 STOP capacity 行、不帶 +<人數>；
//            coordinator 這一輪不 claim、不 dispatch，免得 claim 之後才 STOP capacity、RELEASED）。只回報，不改派工；沒帶時不碰帳本。
//            $PILOT_MACHINE_WORKER_CAP 空白時在這之前印 CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP，照預設 4 算（#396）。
//            寫帳本之前先維護帳本裡 <repo> 的 session 列（#622：orca-session-split.mjs --capacity 記的 fix unit 與 /retro-collect 收集者）：
//            讀各 handle 的 terminal，已 exited 或分頁已不在（terminal_handle_stale）就刪掉，還在跑就刷新時間；Orca 讀不到時不動（2 小時沒刷新的自然不計）；
//            split 還在開分頁的預留列（handle `pending:` 開頭）不讀；
//            retro 列的 handle 等於 collect-in 的 `.scratch/retro/collector` 紀錄、且啟動後已收完（reports 或 triggers.log collect 行）時，分頁還活著也刪（#736）。
//            session 列算進合計，CAPACITY_FULL 把它們列成 `<repo>:<kind>=<n>`。不印額外的行。
//            <repo> 空白或帶 tab、換行，或上限不是正整數時是用法錯誤（exit 2）。
//   --repo-cap <n>（#1025，要和 --capacity 一起帶）：這一輪還在跑的成員數（同上）>= <n> 時，在 OVER_CAP／CAPACITY_FULL 之前印 REPO_CAP_FULL <合計>/<n>：
//            再派別的 Issue 時 pilot-dispatch --repo-cap 會 STOP capacity repo，coordinator 這一輪不 Pick、不 claim、不 dispatch；
//            用同一個 key 重派已占名額的成員（分頁已不在）照跑 pilot-dispatch：它不數那個成員自己的列，其他列仍占滿時才 STOP capacity repo。
//   --repo-cap-sessions <kind>[,<kind>]（要和 --repo-cap 一起帶；kind 是 fix、retro）：合計再加上帳本裡 <repo>、kind 在清單內的 session 列（維護之後才數，
//            數法同 pilot-dispatch 的同名旗標）；沒帶時不數。<n> 不是正整數、kind 未知、重複或空的，或缺一起帶的旗標時是用法錯誤（exit 2）。
//   --handoff-after <n>（#368）：交接門檻，本 coordinator session 合入幾批就交接（adapter 的 Defaults 帶入），預設 2；不是正整數時是用法錯誤（exit 2）。
//   --worker-state <路徑>（#466）：worker checkpoint 的路徑，`<worktree>`、`<n>` 換成成員列的 worktree 與號碼，預設 `<worktree>/.scratch/issue-run-<n>/state.md`；
//            terminal 已結束卻沒有結果行時讀它，見下面的 WORKER … from-state。
//   --retro-collect-in <checkout>（CoS item 89）：Retro trigger 的 --collect-in（`/retro-collect` 在別的 checkout 跑時才帶），預設主 checkout。
//            帶了而它不是既有的目錄時（同目錄有 pilot-retro-due.mjs 才檢查），整支只印 STOP retro-collect-in <path> missing（`<path>` 是旗標原值）、exit 4：
//            什麼都不讀、`--apply`／`--status` 不寫（#881：investing 傳了打錯的路徑，照印 `RETRO_IDLE 0 oldest=-`、exit 0，和路徑正確時分不出來）。
//   --tail <handle> [--lines <n>]（取代主 checkout 引數，只做這件事）：印那個 worker 分頁畫面的最後 n 行（預設 40），給 Watch 用，不必手拼 JSON 或依賴 jq（#295）；
//            沒有 ORCA_CLI_COMMAND 或讀不到時 stderr 說明、exit 1。
//   --apply、--status 都不改其他輸出行，stdout 與不帶旗標時相同（APPLY_MISS、PARENT_APPLY_FAILED 除外）。
//   Bare guard：同目錄有 pilot-unbare.sh（setup-workflow 正本，`<checkout> <時機>`，還原時印 UNBARE）時先跑它（時機 probe），沒有就略過。
// stdout 每行一項，沒事的項目不印（全部正常且沒有 batch 時只印池子那一行）：
//   主 checkout：UNBARE <checkout>（Bare guard 剛還原 core.bare）｜NOT_MAIN <分支>｜HOLD｜DIRTY <git status --short 的一行>
//            ｜PAUSED <原因>（#724：hold 檔是 pilot-hold pause 寫的 `kind: "pause"`，緊接在 HOLD 之後；這一輪整份輸出不印 Pick／Dispatch 行
//            POOL_READY／POOL_TRIAGE／POOL_EMPTY、TRIAGE_STUCK、REPO_CAP_FULL、UNPARK、UNPARK_FRESH、UNBLOCKED，也不印 HANDOFF_DUE；其他行照印）
//            ｜SETTINGS_INVALID <.claude/settings[.local].json> json <錯誤>｜SETTINGS_INVALID <檔案> <allow|ask|deny>[<index>] <規則的 JSON>
//            （#537：格式錯的權限規則讓主 checkout 新開的 Claude 停在 Settings Warning 對話框；規則格式同 check-claude-settings.mjs）
//   adapter：ADAPTER_AHEAD <檔案> [<名稱>[,<名稱>…]] ｜ mkdir -p <主 checkout>/.scratch/pilot/adapter && [git -C <主 checkout> fetch <remote> <分支> && ]
//            git -C <主 checkout> show <adapter ref>:<檔案> > <主 checkout>/.scratch/pilot/adapter/<檔名>（adapter ref 上的 adapter 比主分支新；
//            adapter ref 是主分支那份 adapter 的 Pilot 段與它連到的檔裡 `- **Adapter ref.**` 條目的第一個反引號值，沒有時是 --integration 的本機分支；
//            以已設定的 remote 名稱加 `/` 開頭時是遠端 ref：probe 先 `git fetch <remote> <分支>` 再比 refs/remotes/<ref>，失敗時印 FETCH_FAILED adapter-ref <錯誤>、照上次 fetch 的 ref 比，
//            指令也先 fetch（#333：本機 develop 落後 origin 9 個 commit）；SCRIPT_AHEAD 仍比本機整合分支（run-in 跑 stage worktree 的檔）：
//            docs/agents/issue-run.md 只在 `## Pilot` 段變動時算（#357：Review、Permissions 段的改動不影響 coordinator），不附名稱、只讀那一段；
//            它 `## Pilot` 段連到的同目錄 .md 整份都算，改動都在 `- **<名稱>.**` 條目裡時附改動的條目名稱，依名稱排序、以 `,` 分隔，名稱本身可能有空格
//            （不能有 `,` 或 `｜`）；刪掉或改名的條目也列（取改動前的名稱）；有條目以外的改動或不是 `.md` 時省略名稱欄，表示要讀整份。
//            ` ｜ ` 之後是把那份存進 scratch 檔的指令，跑完用 Read 讀存檔，不讀整份 diff，也不把 `git show` 直接印到輸出：35 KB、67 KB 會被存檔後再進 context 一次）
//            ｜ADAPTER_AHEAD_SEEN <檔案>（#544：上面指令存的 `.scratch/pilot/adapter/<檔名>` 已在、內容等於 adapter ref 那份，coordinator 已讀過，不必再讀；
//            已存副本與 adapter ref 那份不同時照印 ADAPTER_AHEAD，名稱欄改成相對已存副本變動的條目，規則同上）
//   腳本（#358）：SCRIPT_AHEAD run-in <stage worktree> <scripts/路徑>...｜SCRIPT_AHEAD sync-main <scripts/路徑>...（有 ADAPTER_AHEAD 的那一輪，整合分支那份 adapter 的
//            Pilot 段與它連到的檔指名的 `scripts/*`（含 `.py`、`.sh`），主 checkout 工作樹缺檔或內容與整合分支不同，而且整合分支那份不比主分支舊；依去處各一行、路徑依名稱排序
//            （#563：investing main 暫停期間每輪 44 行 SCRIPT_AHEAD）。入口腳本沒變、它 import 的同目錄模組過舊時，列的是入口腳本（#806）。
//            run-in 是分支為整合分支或 pilot/stage-* 的 worktree，在主 checkout 以 `<stage worktree>/scripts/…` 跑；那個 worktree 不存在或也沒有這個檔時是 sync-main）｜
//            HOOK_BEHIND <scripts/路徑>（主分支落後整合分支時，主分支 `.claude/settings.json` 的 hook 指令引用、整合分支內容不同而且不比主分支舊的檔；
//            依指令順序，每個檔一次：hook 跑的是主 checkout 的舊版）
//   範本落後（#845）：TEMPLATES_BEHIND <n> <副本路徑,…>（主分支的 adapter 有 `Template source: <正本 repo 的 checkout 路徑或 git remote>` 行時，主分支副本清單
//            中 `copy-templates.mjs --all --no-tests` 會處理的（照來源的正本走訪相依）有 n 份副本與清單記的 sha256 一致、和來源 main 的正本不同，即 copy-templates.mjs --dry-run 的 UPDATE；依路徑排序，全部一致時不印）｜
//            TEMPLATES_SKIPPED <no-checkout｜fetch-failed｜no-manifest｜missing-source> <細節>（比不了：路徑不存在或不是 git checkout、fetch 失敗或逾時 30 秒、主分支讀不到清單、
//            來源缺 copy-templates 要的正本：`templates/<路徑>[（templates/<引用檔>）]`，依路徑排序的第一個，`--all` 會 exit 2）。
//            fetch 每小時最多一次（stamp `.scratch/pilot/templates-source.json`，格式見 PILOT-STORE.md），一小時內照上次 fetch 的 ref 比、上次失敗就重印同一行；沒有宣告時不印、不連網
//   開著的列：REQUEST <requests.md 原文>｜GATE <id> <Issue> <question 或段落標題>｜GATE_MALFORMED <id> <把 resolved 寫進別的欄位的那一行>｜
//            GATE_DEADLINE <id> <剩餘整分鐘>（#741：開著的段落有 `- deadline：<時間>`，無條件進位、過期為 0；依檔案順序、在 GATE 行之後；舊的 `- done-check：` 欄位只是文字，不執行）｜
//            GATE_RESOLVED <id> by <resolver|?> <how>（#466：`## G<n>` 段落的 `- by：` 是 sessions.md 的 coordinator session，已 resolved，
//            最新答案（最後的 `- resolved` 或 `- superseded` 行，#942 的 resolve --supersede 改判）之後沒有 `- applied`，緊接其後的 `- resolver：` 不在（`?`）
//            或不是 coordinator session：別的 session 或 bot 代為解了或改判，<how> 取最新答案，coordinator 套用答案後跑 pilot-gate.mjs applied；依檔案順序，在 GATE 行之後）
//   Issue 依賴：DEPS_PROSE <n> #<m>（開著的 `ready-for-agent` Issue 內文以「依賴」或先後寫法（「排在 #m 之後」「以 #m 為 blocker」「等 #m 合入」）帶出 #m，#m 還開著，blocked_by 卻沒有它；Pool 只讀 blocked_by）｜
//               DEPS_PROSE <n> last new #<m> [#<k>…]（內文寫「最後做」卻沒號碼，#m… 比 blocked_by 最新一張（空時比自己）還新、開著、不在 blocked_by，
//                 retro-candidates、母單與已在等 #n 的單不算；要等哪些由 coordinator 判斷）｜DEPS_PROSE <n> last ok（同上但沒有這種新單，不必處理）｜
//               DEPS_PROSE_FAILED <錯誤>（在主 checkout 跑 gh 失敗，其他檢查照跑；同一次查詢的 PARENT_* 也不印）
//   池子（#240，每次都印一行）：POOL_READY <n>...（ready 桶的單，照同目錄 issue-pool.mjs 的 pool() 分桶與排序，
//               略過已在開著的 batch checkpoint（current 不是 closed）成員列裡的 Issue）｜POOL_TRIAGE <n>...（沒有 ready 單、但有 needs-triage 桶的單，
//               同樣略過 batch 成員、照 pool() 的順序；#357：coordinator 要先 triage，不是閒置）｜POOL_EMPTY（兩者都沒有要列的）｜
//               有 ready 單時，要細化的單有 5 張以上，或最舊一張開了 24 小時以上，才在 POOL_READY 之後多印一行 POOL_TRIAGE <n>...（#1098）。
//               --triage-start 記過的單 24 小時內不列（子代理還在做，或剛失敗）；試過 2 次、又過了 24 小時仍在 needs-triage 桶的不再列，
//               改在池子行之後印 TRIAGE_STUCK <n>...（回報人）；main 暫停旗標有效時 POOL_TRIAGE、TRIAGE_STUCK 都不印｜
//               POOL_FAILED <錯誤>（同一次查詢 gh 失敗，與 DEPS_PROSE_FAILED 同一個錯誤）
//   裸對應單（#304）：COUNTERPART_BARE <n> <owner>/<repo>#<m>（主分支的 adapter 有 `Counterpart projects:` 行時，ready 桶與開著的 batch 成員裡
//               本文以 github.com 寫法（裸 ref 或 github.com 網址）寫了宣告專案的對應單：那個專案不在 github.com，Close 會 STOP counterpart；
//               判斷同 pilot-counterpart.mjs 的 --adapter，依號碼、同一張單照本文順序；沒有宣告、gh 失敗時不印）
//   等人的單（#327）：HUMAN_NO_GATE <n> <摘要>（`ready-for-human` 的單（pool() 的 human 桶）在 gates.md 沒有 Issue 欄是 #n 的開著的 gate，
//               也沒有 resolved 時間不早於該單最近一次 label 變動（labeled／unlabeled 事件）、本文編輯與開單時間的已 resolved gate（#417：人回覆後維持
//               ready-for-human 的單不再每輪重印；resolve 之後 label 或本文又變動就重新印）：coordinator 開 gate 問人；摘要是本文 `… prerequisite：` 那行冒號之後的文字，沒有這行時是標題；依號碼，gh 失敗時不印）｜
//               HUMAN_LANDED <n> <sha>（#358：同一個桶裡，整合分支已有它的落地 commit（issue-pool 的 landedOn）的單；依號碼，在 HUMAN_NO_GATE 之後；
//               沒有整合分支或 gh 失敗時不印）
//   blocker 範圍（#359）：BLOCKER_OPEN_SCOPE <n> #<m> <label>（blocked 桶的 #n，本 repo 開著的 blocker #m 已落地在整合分支（landedOn）、掛 ready-for-agent、
//               needs-triage 或 ready-for-human，而且 #m 不在 landed 桶（沒指派）或本文最後編輯晚於最後一次指派：#n 不算可派，`(landed …)` 只代表 #m 的舊範圍做完；
//               判斷是 issue-pool 的 blockerOpenScope，與 blocked 行同一份 blocker 資料；依 #n、blocker 順序，在 HUMAN_LANDED 之後；沒有整合分支或 gh 失敗時不印）
//   外部 blocker 已同步（#747）：EXTERNAL_FIX_SYNCED <n> <repo>#<m>（ready 桶與開著的 batch 成員 #n 的外部 blocker #m（原生 blockedBy 已關閉的，或本文 `Blocked by:` 行的
//               `<owner>/<repo>#<m>`，只看主分支副本清單 `docs/agents/workflow-templates.json` 的 source repo）已關閉，修正 commit（timeline 關閉前最後一個 source repo 的
//               referenced commit）動到清單裡某些副本的 template，而每個對得上的副本釘住的 commit 都等於或晚於它（GitHub compare 是 ahead／identical）：
//               修正已隨範本同步，coordinator 以 No-change decision 結案、不派 worker）｜EXTERNAL_FIX_UNKNOWN <n> <repo>#<m> <錯誤>（查 GitHub API 失敗，例如 rate limit）；
//               依 #n、blocker 順序，在 BLOCKER_OPEN_SCOPE 之後；同一個 blocker 只查一次；沒有清單、沒有 referenced commit、對不上副本時不印
//   母單（#164）：PARENT_LABEL <n>（開著、或已關閉卻有開著子單的母單，沒有 `parent` label 或還掛 triage label）｜
//               PARENT_REOPEN <n>（開著的子單的母單 #n 在同一個 repo、已關閉）；各依號碼、每張一次
//   running 成員：WORKER <n> DONE <sha>｜WORKER <n> STOP <cause>｜WORKER <n> RUNNING <分鐘>｜WORKER <n> dispatching（handle 空：--unit 正在派的預留列，不讀 terminal、算在跑，#590）｜
//                 WORKER <n> DONE <sha> from-state（#466：terminal 已結束、畫面沒有結果行，worker checkpoint 最後一行 `State:` 是 `done, candidate <sha>`
//                 而 sha 等於成員 worktree 的 HEAD，worktree 目錄已不在時等於主 checkout 裡成員分支的 tip（#943）；<sha> 是完整的 HEAD 或 tip，--apply 與 DONE 一樣寫回）｜
//                 WORKER <n> STUCK exited|stuck-after <分鐘>|orca <錯誤碼>|no-orca|checkpoint <欄位> <值>
//                 （terminal 已結束卻沒有結果行、超過 stuck-after、讀不到 terminal、沒有 ORCA_CLI_COMMAND、checkpoint 的時間欄位解析不了，
//                 含 worker checkpoint 最後的 `waiting-until` 值不是 none 也不是 ISO 時間：STUCK checkpoint waiting-until <值>）｜
//                 WORKER <n> STUCK stale-handle <新 handle> → node scripts/pilot-batch.mjs <主 checkout> rehandle <key> <n> <新 handle>｜
//                 WORKER <n> STUCK worktree-gone <worktree> → node scripts/pilot-batch.mjs <主 checkout> gone <key> <n>｜
//                 WORKER <n> STUCK orca terminal_handle_stale <no-agent|many-agents|unreadable-tab> [<handle>=<agent|shell|exited|unreadable>...]｜… list <錯誤>｜… worktree unknown <路徑>
//                 （#994：handle 失效，例如重開機後 Orca 全部換掉。依序是 worktree 還在而剛好一個分頁是 agent session、worktree 已不存在、分不出來；
//                 前兩種跑箭頭後的指令，分不出來時只列候選，不猜。--apply 不代做；改列之前仍算容量。已存下的結果優先，不走到這裡）｜
//                 WORKER <n> WAITING until <時間>（#849：超過 stuck-after、worker checkpoint 最後一行 `waiting-until: <ISO 時間>` 還沒到：
//                 worker 照決策等排程時點，不是卡住；算 running、--apply 不寫。已過期、`none`、沒有這行時往下判 SLOT_*／SLOW／STUCK）｜
//                 WORKER <n> CHANGED <現在的 state|missing|result>（#994：這一輪等 Orca 期間該列已被別的指令改掉，或 watch 存下了結果（result），讀到的狀態作廢；下一輪重讀）｜
//                 ORCA_UNAVAILABLE <訊息>（#665 第 3 項：讀 terminal 的錯誤是 Orca 本身不能用，例如自動更新期間的 `Unable to locate Orca.exe next to "…"`：
//                 整輪只印一行（第一個讀到的訊息），這些成員不印 WORKER 行、不算 STUCK、--apply 不寫，照 running 算容量；下一輪重試）｜
//                 WORKER <n> SLOT_WAIT <秒>｜WORKER <n> SLOT_HELD <秒>（#644 第 3 項：超過 stuck-after、但旁邊的 heavy-slot.mjs 有排隊者或持有者的 cwd
//                 是成員 worktree（或它底下）：worker 的 pre-commit、bin/check 在等全機重型檢查 slot 或正在跑，不是卡住；秒數是已等或已持有的秒數，
//                 都有時印 SLOT_HELD，多個時取最久的；算 running、--apply 不寫。heavy-slot.mjs 不在旁邊、沒有 perl 時照舊往下判 SLOW／STUCK）｜
//                 WORKER <n> SLOW <分鐘> <checkpoint|commit|check>（#1001：超過 stuck-after、上面 WAITING／SLOT_* 都不是，但仍在前進：worker checkpoint 或成員分支
//                 最新 commit 在 30 分鐘內（commit 還要晚於 started），或成員 worktree 裡有還活著的 `bin/check`、`scripts/check.sh`；算 running、--apply 不寫。
//                 已跑超過 stuck-after 的 2 倍、都沒有進展或讀不到時照舊印 STUCK stuck-after）｜
//                 WORKER <n> PROMPT <要確認的檔或指令摘要>（#719：畫面底部是 Claude Code 的權限確認框（`Do you want …?`、`1.` 起的選項、`Esc to cancel`），
//                 不等 stuck-after、不印 STUCK；摘要是 sensitive file 那行的動作與路徑、`Bash command` 的指令或問句；算 running、--apply 不寫；
//                 只在畫面上方或累積輸出裡出現過的確認框不算。coordinator 通知人，不代按）
//                 畫面上沒有自己的結果行（捲走、terminal 已結束或讀不到）時，改用 pilot-watch.mjs 記下的 `.scratch/pilot/results/<handle>`
//                 （`<ISO 時間> <結果行>`）：號碼相符、時間晚於成員列的 started 與最後一行 `resumed:` 的時間、不是 resumed 記下的舊結果行才算，
//                 印成同一行 DONE／STOP，--apply 照常寫回（#413 第 1 項：watch 已印 DONE，畫面隨後捲走或 terminal 結束，Probe 只印 RUNNING／STUCK exited）；
//                 也沒有時、畫面不是工作中（沒有 spinner、`esc to interrupt`），往回讀累積輸出（scrollbackMatch）的最後一個結果行，同樣印成 DONE／STOP（#537）
//                 畫面與累積輸出的最後一個結果行就是成員最後一行 `resumed:` 記下的那一行（pilot-batch resume 時畫面或累積輸出的最後一個結果行）時不算；
//                 比對前兩邊都經 resultText 去掉 `│` 之後的 Orca 側欄（#643 第 1 項：同一行在累積輸出裡帶側欄尾巴，被當成新的 STOP 寫回）
//                 cause 整段只是角括號佔位符（`<原因>`，或折行切掉收尾 `>` 的殘片）的 STOP 是 pilot-dispatch --unit 送出的 prompt 範本，
//                 不算結果行（resultMatch，pilot-watch.mjs 共用，#888：worker 還在讀 brief，就印 STOP 並由 --apply 寫回）
//   batch：dispatched 的 batch 沒有 running 成員時（這一輪剛讀到 DONE／STOP 的照結果算；moved（含 `moved batch-<n>`）的成員已移到別的 batch，不算）：
//          每個成員都 done 印 STAGEABLE <key>；有 done 也有 stop、parked 印 MOVE <key> <不是 done 的成員…>（先用 pilot-batch 移走）；
//          pilot-land 的鎖（主 checkout 的 `.scratch/pilot/landing.pid`，Stage 與 push 共用）還活著（landAlive）時，STAGEABLE <key> 改印
//          STAGE_WAIT <key> <command> pid=<pid> out=<輸出檔>（#837：照 STAGEABLE 跑 Stage 只得到 STOP busy，exit 4；等持鎖的 pilot-land 完成再跑），也不印 CONFLICT；
//          STAGEABLE 之後緊接 CONFLICT <key> <n> <m|integration> <檔…>（#376：done 成員的本機分支兩兩、再各自對整合分支（沒有時主分支）的 tip
//          以 lib/merge-tree.mjs 試合併，有衝突的每一對一行，號碼小的在前、檔依路徑排序；是 git 合併真的會衝突的檔，pilot-land 的解法
//          （restamp、--resolver）解不掉的就會 STOP conflict 在這些檔；
//          本機沒有分支的成員、git 低於 2.38 或判斷不了的一對不印）；帶 --apply 時，這個 batch 的 CONFLICT 行和同一個 coordinator 上一輪相同就合成一行
//          CONFLICT_UNCHANGED <key> <行數>（#1059，見 unchangedLines；要看全部就不帶 --apply 再跑一次）；
//          done 的成員被 gates.md 開著的 gate 以 `- hold：#<n>` hold 住（pilot-gate open --hold）時，每個先印 HELD <n> <gate id>（依成員列順序），
//          這時不印 STAGEABLE（pilot-land 會 STOP held）；MOVE 照印、排在 HELD 之後（PARKED 沒有 done 成員，不會有 HELD）；gate resolved 後恢復（#367）；
//          done 的成員有 pilot-batch hold 寫的 `held:` 行時同樣處理，印 HELD <n> <原因>（#1059），staged 的 batch 則以它取代 RESTAGE（Regression 已通過的也印）；pilot-batch unhold、resume、accept 之後恢復；
//          不是 done 的成員裡有 batch key 那張時（pilot-batch move 會 STOP same-batch，#357）改印 MOVE <key> <done 的成員…>；
//          dispatched 的 batch 裡 done 的成員（這一輪剛讀到 DONE 的也算，其他成員還在跑也印）的 issue-run checkpoint（`--worker-state` 的路徑）有 `[confirm]` ruling、
//          gates.md 卻沒有 gate 指向 #n（開著或已 resolved 都算）時印 CONFIRM_OPEN <n> <筆數>，依成員列順序、在這個 batch 的 HELD／STAGEABLE／MOVE 之前
//          （#881：pilot-land 對它會 `STOP operator-questions <n> <筆數>`，判讀是同一份 lib/pilot-store.mjs 的 unaskedConfirms、筆數相同；先照它開 gate 再 Stage，
//          不必等 land 跑起來才擋。只是提示：STAGEABLE 等其他行照印；有 gate 指向、沒有 `[confirm]`、checkpoint 讀不到、請求分支的成員不印）；
//          開著的 batch 裡 stop 的成員（這一輪剛讀到 STOP 的也算）的 Issue 有 blocked_by、而且每張都已關閉時印 UNBLOCKED <key> <n>
//          （#357；gh 失敗、成員的 Issue 已關閉、成員有 pilot-batch hold 記下的 `held:` 行、或 Issue 欄是 #n 的 gate 還開著時不印，#765）；
//          開著、還沒合入（current 不是 merged／pushed，#563：已合入等 main 的舊批次每輪各印一行）的 batch 裡 done 的成員（這一輪剛讀到 DONE 的也算）的
//          Issue 本文最後編輯（lastEditedAt）晚於列的 started 時印 SCOPE_CHANGED <key> <n> <edited at>
//          （#359：worker 交付的可能是開工前的範圍，Stage 前讀改了什麼；時間照 tracker 原樣，依成員列順序，在 UNBLOCKED 之後；gh 失敗、started 解析不了時不印）；
//          沒有 done 印 PARKED <key> <n…>（#163：只剩 stop 的 batch 照跑 pilot-land 只得到 STOP member）；
//          current 是 `staged <sha>` 的 batch，最後一行 regression 不是這個 staged SHA 的 exit 0 時印 RESTAGE <key> regression-failed <code 或 none>
//          （#191：Regression 沒過、batch 停在 staged，probe 卻什麼都不印；none 是沒有 regression 行、SHA 是先前那次 stage 的，或 SHA 後面沒緊接 exit <code>）；
//          其中這個 staged SHA 還沒有 regression 行、checkpoint 的 `regressing: <sha> pid <pid>` 是同一個 SHA、那個 pid 還是 pilot-land（ps 的命令列）時
//          改印 REGRESSING <key> <staged sha>（#361：land 還在跑 Regression，coordinator 等它，不重 stage）；標記的 pid 還在（kill 0）卻認不出是 pilot-land，但這個 staged SHA 還沒有
//          regression 行、`reg-<key>.log` 在 REG_LOG_ACTIVE_MS（10 分鐘）內還有寫入時也印 REGRESSING（#563：investing 670、637、672 回歸中印 RESTAGE … none）；
//          這個 staged SHA 還沒有 regression 行、`regressing:` 標記是同一個 SHA，但那個 pid 已不是 pilot-land、而且已不存在（這時不看 reg log 新不新）或 reg log 沒在寫，同時 reg log 沒有失敗行
//          （行首 `CHECK_FAIL`、`CI_FAIL`；沒有 log 也算）時改印 RESTAGE <key> regression-killed（#844：land 被 session 收尾殺掉，不是 Regression 沒過）；
//          最後一行 regression 是這個 staged SHA 的 exit 75 時是負載關卡，改印 RESTAGE <key> slot-timeout（等檢查名額逾時）或 RESTAGE <key> ci-pending（CI 還沒跑完）：重跑同一行（#1053）；
//          沒關的 batch 裡 `parked after #<m>` 的成員，在 #m 以 done 留在 `closed` 的 batch 之後印 UNPARK <n>（state 是 `parked after #<m> fresh` 時印 UNPARK_FRESH <n>，#482）；
//          current 是 merged／pushed 的 batch 在 git fetch 後比 origin/<主分支>，印 IN_MAIN <key>｜NOT_IN_MAIN <key>（no-sha：checkpoint 沒有 SHA）｜FETCH_FAILED <錯誤>；
//          已在 origin/<主分支>、pilot-close 已做完清理、還有 `keep-open:` 成員的 batch 改印 IN_MAIN_OPEN <key> <n…>（#1053：Issue 等合入後的驗收，不要關；驗收完跑 pilot-batch allow-close 就恢復 IN_MAIN）；
//          還沒進 origin/<主分支> 的 merged batch 改印 RESUME_PUSH <key>（整合分支的 tip 等於最後一次 regression SHA，且那一行是 exit 0），
//          但主 checkout 的 `.scratch/pilot/landing.pid` 是 `command=push`、它的 pid 還是 pilot-land（landAlive）時改印
//          PUSHING <key> pid=<pid> out=<輸出檔>（#693：前任背景跑的 push 還在等 CI；等它用 `pilot-watch.mjs --pid <pid> --out <輸出檔>`；
//          此時 tip 不等於 regression SHA 的 batch 也印這行，不印 NOT_IN_MAIN <key> tip，#1007：已推的 batch 在 sync-main 後 tip 一定不同），
//          不符合時印 NOT_IN_MAIN <key> no-regression（沒有 regression 行或 SHA 解析不到）｜NOT_IN_MAIN <key> regression-failed <code 或 none>
//          （#130：最後一行 regression 的 exit 不是 0，或 SHA 後面沒緊接 exit <code>）｜NOT_IN_MAIN <key> tip <tip 前 7 碼或 none>（沒有活著的 push 鎖時）
//          gates.md 有開著的 gate 的 parked 以 `all-push` 開頭（擋住所有 push）時，上面所有 NOT_IN_MAIN／RESUME_PUSH 合成一行
//          PUSH_PARKED <gate id> <batch 數> batches（多個這種 gate 取第一個：表格列先於 `## G<n>` 段落，各照檔案順序；IN_MAIN、FETCH_FAILED 照印；#136）；
//          沒有這種 gate、而 main 暫停旗標有效（`.scratch/pilot/main-paused`，`pilot-hold.mjs set-main <reason> --until <YYYY-MM-DD>` 寫，until 當天仍有效；
//          判斷是 issue-pool 的 mainPause，過期、讀不懂或沒有時照印各行）時，RESUME_PUSH、NOT_IN_MAIN <key>、NOT_IN_MAIN <key> tip … 合成一行
//          MAIN_PAUSED <reason> until <date> pending <n> batches（只印數量，#563：約 200 個 key 擠在一行；no-sha、no-regression、regression-failed 照印；#379）
//   重疊：OVERLAP <n> <m|integration> <檔案數> files [**<條目>.**…]（開著的 batch 裡 running、done 的成員分支已 commit 的內容，相對於與整合分支的 merge-base：
//          兩個成員改到同一個檔，或整合分支自成員的 merge-base 以來也改了它改的檔；`.md` 檔的改動都在 `- **<名稱>.**` 條目裡時細到條目，
//          相接的行與同一處的插入也算，git 合併時會衝突；同一對只印一行，後面列重疊的條目名稱，#176：條目不帶檔名、不同檔的同名條目只列一次，
//          名稱可能有空格，以 `**`…`.**` 切分；數量固定寫 files，1 也是）；
//          帶 --apply 時，兩行以上的 OVERLAP 和同一個 coordinator 上一輪完全相同就合成一行 OVERLAP_UNCHANGED <行數>（#1059）
//   預算：BUDGET <檔案> <合計> <上限> <成員…>（#398：整合分支（沒有時主分支）上 scripts/adapter-size-budget.json 列的檔，整合分支的大小加上
//          同一批成員已 commit 的增量超過上限時印，列出讓它變大的成員；沒有預算表不印，表不是 { 路徑: 正整數 } 時 exit 1）
//   落後主分支：BEHIND_MAIN <落後數> <origin/主分支 SHA>（整合分支沒有包含 origin/<主分支>，例如 retro 直接合進主分支之後；
//          比的是本機最後一次 fetch 的 origin ref，有 merged／pushed 的 batch 時在這一輪的 fetch 之後比；兩個 ref 有一個不存在時不印。
//          #268：沒有這一行時 coordinator 要自己算 rev-list 才知道要 sync-main，漏掉就在舊 tip 上 stage，到 Push gate 才 STOP behind-main）
//   Memory audit（#347）：MEMORY_AUDIT_DUE <天數|?>d last=<YYYY-MM-DD|none> → node scripts/memory-audit.mjs --run（主分支的 adapter 或它 Pilot 段連到的檔
//          宣告 `Memory audit days: <n>`，而 .scratch/pilot/memory-audit.md 最後一筆距今 n 天以上或沒有紀錄；判斷是同目錄 memory-audit.mjs 的 memoryAuditLine；
//          沒宣告時不印；在 BEHIND_MAIN 之後）
//   Retro trigger（CoS item 89）：RETRO_IDLE｜RETRO_DUE … → <--start 指令>｜RETRO_RESUME <key> … → <--start 指令>｜RETRO_WAIT｜RETRO_RUNNING｜RETRO_ASKING <handle> <問句> → …（#983）｜RETRO_FAILED …（主 checkout 工作樹的 adapter 有
//          `- **Retro trigger.**` 條目、同目錄有 pilot-retro-due.mjs 時，每次印它不帶 --start 的那一行，格式與判斷同那一支；沒有條目或沒有那支時不印。
//          未收集數取這一輪 tracker 查詢已抓的 Issue（不再多跑一次 gh；那次查詢失敗、GitLab 或 Declared roster 時由 pilot-retro-due 自己查）。
//          #552 把 Retro trigger 寫在 issue-pilot 的 Project hooks 步驟後半，adapter 沒有 Project tick hooks 的 coordinator 連同它整步跳過，
//          retro-candidates 積到 20 張、最舊 74 小時都沒觸發；印在 Probe 裡，coordinator 每輪都看得到；在 MEMORY_AUDIT_DUE 之後、HANDOFF_COUNT 之前）
//   交接（#368，每次都印一行）：HANDOFF_COUNT <n>/<門檻>（本 coordinator session 派工、已合入的 batch 數：`coordinator` 檔的 pid 在 sessions.md 最後一筆
//          start 行的時間是 session 開始（早於 coordinator 檔的 since 時取 since）；batch 成員列最早的 started 不早於它，current 是 merged／pushed，或 closed 而有 done 成員（`closed moved` 不算）；
//          沒有 coordinator 檔、sessions.md 或這個 pid 的 start 行時是 0，前任派的 batch 不算），n 達門檻時下一行印 HANDOFF_DUE；在 MEMORY_AUDIT_DUE 之後
//          接著每次印 HANDOFF_CONTEXT <tokens>/<門檻>（CoS item 88：本 coordinator session 的 context，transcript 最後一則主線 assistant 訊息的
//          input＋cache_creation＋cache_read；transcript 是 $PILOT_TRANSCRIPT，沒有時是 ${CLAUDE_CONFIG_DIR:-~/.claude}/projects/*/$CLAUDE_CODE_SESSION_ID.jsonl；
//          門檻取主分支的 adapter 與它 Pilot 段連到的檔裡的 `Handoff context: <n>`，沒宣告時 200000），達門檻時 HANDOFF_DUE 帶 ` context=<tokens>`
//          （批數也到期時合成同一行）；讀不到 transcript 或沒有 usage 時印 HANDOFF_CONTEXT ?/<門檻> WARN <原因>，不觸發
//   名額：CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP、REPO_CAP_FULL <合計>/<n>（帶 --repo-cap 時，見上）、OVER_CAP <合計> <上限>｜CAPACITY_FULL <合計>/<上限> [<repo>=<n>...]（帶 --capacity 時，見上）
// exit：0 印完；2 用法錯誤；4 `STOP retro-collect-in <path> missing`（只印這一行）；3 `--apply` 的 checkpoint 鎖等到逾時（印 `CHECKPOINT_LOCKED <lock> <持鎖內容>`，該 batch 沒寫、其他行照印，#345）；1 其他失敗（Bare guard 或 git status 失敗、APPLY_MISS、PARENT_APPLY_FAILED 等）。
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { changedUnits } from './lib/changed-units.mjs';
import { mergeConflicts } from './lib/merge-tree.mjs';
import { hasRefs, templateRefs } from './lib/template-refs.mjs';
import { batchMembers, CheckpointLocked, checkpointCandidate, gateIssues, gateLines, gateSections, heldIssues, heldLine, heldReason, isResolvedSection, keepOpenLine, KEPT_OPEN, resolvedGateLines, resolvedGates, isOpenRequest, landAlive, landingHolder, now, openGates, parksAllPush, pidAlive, readWorkerCheckpoint, regressingMark, requestBatchKey, tableCells, unaskedConfirms, updateCheckpoint, workerCheckpointPath, WORKER_STATE } from './lib/pilot-store.mjs';
import { SPINNER, orca } from './orca-session-send.mjs';
import { PENDING, check as capacityCheck, closeSession, envMissingLines, ledgerPath, machineCap, readLedger, repoSessions, report, sessionKinds, sessionRows, touchSessions, validRepo } from './pilot-capacity.mjs';
import { POOL_FIELDS, asCloud, blockerOpenScope, controlIssue, landedOn, mainPause, pool, prerequisiteOf } from './issue-pool.mjs';
import { counterparts, declaredProjects } from './pilot-counterpart.mjs';
import { MEMORY_AUDIT_FILE, declaredDays, memoryAuditLine } from './memory-audit.mjs';

// 池子摘要要的欄位取 issue-pool 的 POOL_FIELDS（#240）；同名的 blockedBy 在 GraphQL 裡合併成一份選取。
const TRACKER_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){issues(first:100,after:$cursor,states:OPEN){pageInfo{hasNextPage endCursor} nodes{${POOL_FIELDS} body createdAt lastEditedAt labelEvents: timelineItems(last:1,itemTypes:[LABELED_EVENT,UNLABELED_EVENT]){nodes{... on LabeledEvent{createdAt} ... on UnlabeledEvent{createdAt}}} blockedBy(first:50){nodes{createdAt}} parent{number state repository{nameWithOwner} labels(first:50){nodes{name}}}}}}}`;
// 每次都印的行：池子摘要（POOL_READY｜POOL_TRIAGE｜POOL_EMPTY｜POOL_FAILED，#240）、HANDOFF_COUNT（#368）與 HANDOFF_CONTEXT（CoS item 88）。
// 只看自己那幾行的測試比對整份 stdout 前用它去掉，probe 再加常駐行時改這一處即可（#556）。
/**
 * Orca 本身暫時不能用的錯誤（#665 第 3 項：自動更新期間安裝目錄只剩 `Uninstall Orca.exe`，每個 terminal 指令都失敗）：
 * 不是哪個 worker 卡住，workerState 回 `ORCA_UNAVAILABLE <訊息>`，probe 合成一行、不印該成員的 WORKER 行。
 */
export const ORCA_UNAVAILABLE = /Unable to locate Orca\.exe/i;
export const ALWAYS_LINES = /^(POOL_|HANDOFF_COUNT |HANDOFF_CONTEXT )/;

const USAGE = '用法：node scripts/pilot-probe.mjs <主 checkout> [--integration <分支>] [--main <分支>] [--apply] [--status] [--capacity <repo> [--repo-cap <n> [--repo-cap-sessions <kind>[,<kind>]]]] [--skip-labels <label>,...] [--handoff-after <n>] [--worker-state <路徑>] [--retro-collect-in <checkout>]｜node scripts/pilot-probe.mjs --tail <handle> [--lines <n>]｜node scripts/pilot-probe.mjs <主 checkout> --triage-start <n>[,<n>...]｜node scripts/pilot-probe.mjs <主 checkout> --triage-clear <n>[,<n>...]';
const GUARD = join(dirname(fileURLToPath(import.meta.url)), 'pilot-unbare.sh');
const TRACKER = join(dirname(fileURLToPath(import.meta.url)), 'gh-tracker.mjs');

/**
 * 在主 checkout 跑 git；stdin 一律不給（逐一呼叫外部指令時被吃掉 stdin 會讓後面的步驟讀不到）。
 * 清掉繼承的 GIT_DIR 等，否則從 pre-commit hook 或 worktree 呼叫時會讀到別的 repo（見 pilot-unbare.sh）。
 */
function git(checkout, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE'].includes(key)));
  return spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Bare guard：同目錄有 pilot-unbare.sh（setup-workflow 正本）才跑（Orca 從 WSL 操作 worktree 會把主 checkout 設成 bare），傳回它印的行。 */
function bareGuard(checkout, when) {
  if (!existsSync(GUARD)) return [];
  const unbare = spawnSync(GUARD, [checkout, when], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (unbare.status !== 0) throw new Error(`pilot-unbare.sh ${(unbare.stderr ?? '').trim() ? `exit ${unbare.status}：${unbare.stderr.trim()}` : `exit ${unbare.status ?? unbare.error?.code}`}`);
  return unbare.stdout.split('\n').filter(Boolean);
}

/** hold 檔是 pilot-hold pause 寫的（JSON 的 kind 是 pause，#724）時傳回 { reason }（沒有原因時 `(no reason)`）；沒有 hold、一般 hold、讀不懂時 undefined。 */
export function pauseHold(checkout) {
  let value;
  try { value = JSON.parse(readFileSync(join(checkout, '.scratch/pilot/hold'), 'utf8')); } catch { return undefined; }
  return value?.kind === 'pause' ? { reason: typeof value.reason === 'string' && value.reason ? value.reason : '(no reason)' } : undefined;
}

/** 暫停中（#724）不印的 Pick／Dispatch 行與 HANDOFF_DUE。 */
const PAUSED_OMITS = /^(POOL_(READY|TRIAGE|EMPTY)\b|TRIAGE_STUCK |REPO_CAP_FULL |UNPARK(_FRESH)? |UNBLOCKED |HANDOFF_DUE\b)/;

/** 主 checkout 的狀態行：Bare guard（時機 probe）、不在主分支、hold 檔、`git status --short` 的每一行。 */
export function checkoutState(checkout, main = 'main') {
  const out = bareGuard(checkout, 'probe');
  const current = git(checkout, 'branch', '--show-current');
  if (current.status !== 0) throw new Error(`git branch --show-current exit ${current.status}：${current.stderr.trim()}`);
  const branch = current.stdout.trim();
  if (branch !== main) out.push(`NOT_MAIN ${branch || '(detached)'}`);
  if (existsSync(join(checkout, '.scratch/pilot/hold'))) out.push('HOLD');
  const pause = pauseHold(checkout);
  if (pause) out.push(`PAUSED ${pause.reason}`);
  const status = git(checkout, 'status', '--short');
  if (status.status !== 0) throw new Error(`git status exit ${status.status}：${status.stderr.trim()}`);
  for (const line of status.stdout.split('\n').filter(Boolean)) out.push(`DIRTY ${line}`);
  out.push(...settingsLines(checkout));
  return out;
}

/** 權限規則的格式：同 check-claude-settings.mjs 的 RULE（工具名大寫開頭或 mcp__ 開頭，可帶一組 (...)）。 */
const SETTINGS_RULE = /^(?:[A-Z][A-Za-z0-9]*|mcp__[A-Za-z0-9_-]+)(?:\(.+\))?$/;

/**
 * 主 checkout 的 `.claude/settings.json`、`.claude/settings.local.json`（有才讀）：JSON 解析不了印 `SETTINGS_INVALID <檔案> json <錯誤>`，
 * allow／ask／deny 裡格式不對的規則各印 `SETTINGS_INVALID <檔案> <清單>[<index>] <規則的 JSON>`。
 * 這類設定會讓主 checkout 新開的 Claude 停在 Settings Warning 對話框，交接與派工的 tui-idle 等不到（#537：只印 DIRTY，卡了約 10 小時）。
 */
export function settingsLines(checkout) {
  const out = [];
  for (const name of ['.claude/settings.json', '.claude/settings.local.json']) {
    const file = join(checkout, name);
    if (!existsSync(file)) continue;
    let settings;
    try { settings = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { out.push(`SETTINGS_INVALID ${name} json ${error.message.split('\n')[0]}`); continue; }
    const permissions = settings?.permissions ?? {};
    for (const list of ['allow', 'ask', 'deny']) {
      (Array.isArray(permissions[list]) ? permissions[list] : []).forEach((rule, index) => {
        if (typeof rule !== 'string' || !SETTINGS_RULE.test(rule)) out.push(`SETTINGS_INVALID ${name} ${list}[${index}] ${JSON.stringify(rule)}`);
      });
    }
  }
  return out;
}

/** 下一批在整合分支上 stage，主 checkout 的 adapter 卻是主分支的版本。 */
export const ADAPTER = 'docs/agents/issue-run.md';

/** adapter 的 `## Pilot` 段（標題之後到下一個 `## ` 標題或檔尾）；沒有這一段時是空字串。coordinator 只讀這一段與它連到的檔（#357）。 */
export const pilotSection = text => text.match(/^## Pilot[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '';

/**
 * 腳本在整合分支那份內容裡的同目錄靜態 import（#806）：`.py` 的 `from <module> import`、`import <module>[, …]`（`a.b` 對應 `<目錄>/a/b.py`，相對 import 不算），
 * `.mjs`／`.js`／`.cjs` 的 `import … from './x.mjs'`、`import './x.mjs'`、`export … from './x.mjs'`。只回 `scripts/` 下的路徑；
 * 檔案在不在由呼叫端判斷。動態 `import()`、`require` 與第三方套件不算。
 */
export function scriptImports(path, text) {
  const dir = posix.dirname(path);
  const specs = path.endsWith('.py')
    ? [...text.matchAll(/^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b|import[ \t]+([\w. \t,]+))/gm)]
      .flatMap(([, from, list]) => from ? [from] : list.split(',').map(item => item.trim().split(/\s+/)[0]))
      .filter(name => name && !name.startsWith('.')).map(name => `${name.replace(/\./g, '/')}.py`)
    : /\.(?:mjs|cjs|js)$/.test(path)
      ? [...text.matchAll(/(?:^|[;\s])(?:import|export)\s*(?:[^'"`;()]*?\sfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/gm)].map(([, spec]) => spec)
      : [];
  return [...new Set(specs.map(spec => posix.join(dir, spec)).filter(target => target.startsWith('scripts/')))];
}

/**
 * adapter 的 `## Pilot` 段連到的同目錄 `.md`（Pilot 段指向自己的檔案時，那份也是 adapter，見 issue-pilot SKILL 的 Sources）。
 * 其他目錄的連結（skill、契約）與其他段落的連結都不算。
 */
export function pilotFiles(text) {
  const section = pilotSection(text);
  const dir = ADAPTER.slice(0, ADAPTER.lastIndexOf('/') + 1);
  return [...new Set([...section.matchAll(/\]\((?:\.\/)?([^)/#\s]+\.md)(?:#[^)\s]*)?\)/g)].map(m => `${dir}${m[1]}`))];
}

/** `rev-parse --verify -q`：不存在時回空字串（exit 1、沒有 stderr），其他失敗 throw。 */
function rev(checkout, ref) {
  const result = git(checkout, 'rev-parse', '--verify', '-q', ref);
  if (result.status !== 0 && result.status !== 1) throw new Error(`git rev-parse ${ref} exit ${result.status}：${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** 分支上的檔案內容；沒有這個檔時回空字串。 */
function show(checkout, ref, path) {
  const result = git(checkout, 'show', `${ref}:${path}`);
  return result.status === 0 ? result.stdout : '';
}

/**
 * 整合分支那份 `path` 不比主分支舊：主分支最後一次改它的 commit 已經在整合分支裡（主分支從沒有這個檔也算）。
 * 主分支自己改過、整合分支還沒跟上，或兩邊都改過（歷史分岔、分不出誰新）時是 false。`ahead`、`base` 是完整的 ref。
 */
function integrationNewer(checkout, ahead, base, path) {
  const touched = git(checkout, 'log', '-1', '--format=%H', base, '--', path);
  if (touched.status !== 0) throw new Error(`git log ${base} -- ${path} exit ${touched.status}：${touched.stderr.trim()}`);
  const last = touched.stdout.trim();
  if (!last) return true;
  const ancestor = git(checkout, 'merge-base', '--is-ancestor', last, ahead);
  if (ancestor.status > 1) throw new Error(`git merge-base --is-ancestor exit ${ancestor.status}：${ancestor.stderr.trim()}`);
  return ancestor.status === 0;
}

/**
 * coordinator 讀 adapter 的 ref（#333）：主分支那份 adapter 的 Pilot 段與它連到的檔裡，`- **Adapter ref.**` 條目的第一個反引號值；
 * 沒有這個條目時是整合分支（本機）。以已設定的 remote 名稱加 `/` 開頭時是遠端 ref：`ahead` 是 refs/remotes/<ref>，`fetchArgs` 是 `<remote> <分支>`；
 * 這時先 fetch（別台機器 push 之後追蹤 ref 還是舊的），失敗時 `fetchError` 是錯誤訊息，照上次 fetch 的 ref 比。
 */
export function adapterRef(checkout, base, integration) {
  const adapter = show(checkout, base, ADAPTER);
  const text = [pilotSection(adapter), ...pilotFiles(adapter).map(path => show(checkout, base, path))].join('\n');
  const ref = text.match(/^- \*\*Adapter ref\.\*\*[^`\n]*`([^`\s]+)`/m)?.[1];
  if (!ref) return { ref: integration, ahead: `refs/heads/${integration}` };
  const remotes = git(checkout, 'remote');
  if (remotes.status !== 0) throw new Error(`git remote exit ${remotes.status}：${remotes.stderr.trim()}`);
  const remote = remotes.stdout.split('\n').find(name => name && ref.startsWith(`${name}/`));
  if (!remote) return { ref, ahead: `refs/heads/${ref}` };
  const branch = ref.slice(remote.length + 1);
  const fetched = git(checkout, 'fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${ref}`);
  const fetchError = fetched.status === 0 ? undefined : (fetched.stderr.trim().split('\n').pop() || `exit ${fetched.status}`);
  return { ref, ahead: `refs/remotes/${ref}`, fetchArgs: `${remote} ${branch}`, fetchError };
}

/**
 * 整合分支上比主分支新的 adapter 檔：整合分支有這個檔、內容與主分支不同，而且主分支最後一次改它的 commit
 * 已經在整合分支裡（主分支從沒有這個檔也算）。主分支自己改過、整合分支還沒跟上時，整合分支那份比較舊，不印；
 * 兩邊都改過（歷史分岔）時分不出誰新，也不印。整合分支刪掉的檔讀不到，不印。沒有整合分支或主分支時不比。
 * 比的檔案是 adapter 本身，加上兩邊任一版 adapter 的 Pilot 段連到的檔案（新連上的檔只在整合分支那邊）。
 * 改動都在條目裡時附條目名稱（同 OVERLAP 的 changedUnits，不算相鄰的條目），讓 coordinator 只讀那幾條、不讀整份 diff（#144）。
 * adapter 本身只在 `## Pilot` 段變動時算、不附名稱；每行在 ` ｜ ` 之後附讀整合分支那份的 `git -C <checkout> show` 指令（#357：investing 用整檔 diff 讀，51 KB）。
 * 指令存檔的 `.scratch/pilot/adapter/<檔名>` 已經在、內容等於整合分支那份時，coordinator 已讀過，改印 `ADAPTER_AHEAD_SEEN <檔案>`；
 * 已存副本與整合分支那份不同時照印 ADAPTER_AHEAD，條目名稱改成相對已存副本的變動（#544：main 暫停期間每輪都列 21 個條目，實際只改了一條）。
 */
export function adapterAhead(checkout, { integration = 'pilot/integration', main = 'main', source } = {}) {
  const base = `refs/heads/${main}`;
  const { ref, ahead, fetchArgs } = source ?? adapterRef(checkout, base, integration);
  if (!rev(checkout, ahead) || !rev(checkout, base)) return [];
  const files = [...new Set([ADAPTER, ...[ahead, base].flatMap(ref => pilotFiles(show(checkout, ref, ADAPTER)))])];
  return files.filter(path => {
    const blob = rev(checkout, `${ahead}:${path}`);
    if (!blob || blob === rev(checkout, `${base}:${path}`)) return false;
    // adapter 本身只看 Pilot 段：Review、Permissions 等段落的改動不影響 coordinator（#357）。
    if (path === ADAPTER && pilotSection(show(checkout, ahead, path)) === pilotSection(show(checkout, base, path))) return false;
    return integrationNewer(checkout, ahead, base, path);
  }).map(path => {
    const dir = join(checkout, '.scratch/pilot/adapter');
    const saved = join(dir, basename(path));
    const savedText = existsSync(saved) ? readFileSync(saved, 'utf8') : undefined;
    const aheadText = savedText === undefined ? undefined : show(checkout, ahead, path);
    if (savedText !== undefined && savedText === aheadText) return `ADAPTER_AHEAD_SEEN ${path}`;
    const changed = path === ADAPTER ? undefined
      : savedText === undefined ? changedUnits(checkout, base, ahead, { paths: [path], adjacent: false }).get(path) : entryChanges(savedText, aheadText);
    const names = changed && !changed.whole && changed.entries.size ? ` ${[...changed.entries].sort().join(',')}` : '';
    const pull = fetchArgs ? `git -C ${checkout} fetch ${fetchArgs} && ` : '';
    return `ADAPTER_AHEAD ${path}${names} ｜ mkdir -p ${dir} && ${pull}git -C ${checkout} show ${ref}:${path} > ${join(dir, basename(path))}`;
  });
}

/**
 * 兩份 `.md` 文字之間改了哪些 `- **<名稱>.**` 條目（條目含其後縮排的續行）：{ whole, entries }；條目以外的文字也變了時 whole。
 * 已存的 adapter 副本不在 git 裡，所以不用 changedUnits 的 diff。
 */
export function entryChanges(before, after) {
  const split = text => {
    const units = new Map();
    const rest = [];
    let current = null;
    for (const line of text.split('\n')) {
      const name = line.match(/^- \*\*(.+?)\.\*\*/)?.[1];
      if (name) { current = name; units.set(name, line); continue; }
      if (current && (/^\s+\S/.test(line) || !line.trim())) { units.set(current, `${units.get(current)}\n${line.trimEnd()}`); continue; }
      current = null;
      rest.push(line);
    }
    for (const [name, value] of units) units.set(name, value.trimEnd());
    return { units, rest: rest.join('\n').trim() };
  };
  const [a, b] = [split(before), split(after)];
  const entries = new Set([...a.units.keys(), ...b.units.keys()].filter(name => a.units.get(name) !== b.units.get(name)));
  return { whole: a.rest !== b.rest, entries };
}

// adapter 指名的腳本：`scripts/<路徑>.<副檔名>`，前面不能是路徑字元（`skills/…/scripts/x.mjs` 是正本、`<stage worktree>/scripts/<x>.mjs` 是寫法說明，都不算）。
const SCRIPT_PATH = String.raw`scripts\/[\w./-]+?\.(?:mjs|cjs|js|py|sh)\b`;
const ADAPTER_SCRIPT = new RegExp(String.raw`(?<![\w./<>-])` + SCRIPT_PATH, 'g');
// hook 指令裡的腳本：`$CLAUDE_PROJECT_DIR/scripts/x` 前面是 `/`，所以只排除檔名字元。
const HOOK_SCRIPT = new RegExp(String.raw`(?<![\w.-])` + SCRIPT_PATH, 'g');
const scriptRefs = (text, pattern) => [...new Set([...text.matchAll(pattern)].map(([path]) => path))];

/** stage worktree（分支是整合分支或 `pilot/stage-*` 的 linked worktree，同 lib/pilot-store.mjs 的 runInStageWorktree）的路徑；沒有時 undefined。 */
export function stageWorktree(checkout, integration) {
  const list = git(checkout, 'worktree', 'list', '--porcelain');
  if (list.status !== 0) throw new Error(`git worktree list exit ${list.status}：${list.stderr.trim()}`);
  return list.stdout.split(/\n\n+/).slice(1)
    .map(block => ({ path: block.match(/^worktree (.*)$/m)?.[1], branch: block.match(/^branch refs\/heads\/(.*)$/m)?.[1] }))
    .find(({ path, branch }) => path && existsSync(path) && (branch === integration || branch?.startsWith('pilot/stage-')))?.path;
}

/**
 * `ADAPTER_AHEAD` 那一輪（`adapterLines` 是 adapterAhead 印的行，空時不比），coordinator 照整合分支的 adapter 跑主 checkout 的腳本（#358，#324 第 5 項、#338 第 5 項）：
 * 整合分支那份 adapter 的 Pilot 段與它連到的檔指名的 `scripts/*`（含 `.py`、`.sh`），整合分支有這個檔、主 checkout 工作樹缺檔或內容不同、
 * 而且整合分支那份不比主分支舊（integrationNewer）時，合成 `SCRIPT_AHEAD run-in <stage worktree> <path>...`；stage worktree 不存在或也沒有這個檔的合成
 * `SCRIPT_AHEAD sync-main <path>...`（先跑 pilot-land.mjs sync-main 建好、跟上 stage worktree；#563：依路徑各一行時每輪 44 行）。缺檔會 MODULE_NOT_FOUND，舊版會靜默做錯（`pilot-watch.mjs`）。
 * 入口腳本沒變、但它（直接或傳遞）import 的同目錄模組（scriptImports，讀整合分支那份）同樣過舊時，列的也是入口腳本，不是模組（#806，investing#811）。
 */
export function scriptsAhead(checkout, adapterLines, { integration = 'pilot/integration', main = 'main' } = {}) {
  if (!adapterLines.length) return [];
  // 比本機整合分支，不比 Adapter ref：run-in 跑的是 stage worktree（本機整合分支）的檔，比遠端 ref 會指向 stage 裡的舊版（#333 review）。
  const [tip, base] = [`refs/heads/${integration}`, `refs/heads/${main}`];
  const adapter = show(checkout, tip, ADAPTER);
  const text = [pilotSection(adapter), ...pilotFiles(adapter).map(path => show(checkout, tip, path))].join('\n');
  // 共用模組（lib/*）會被多個入口 import，每個路徑只比一次。
  const checked = new Map();
  const outdated = path => {
    if (checked.has(path)) return checked.get(path);
    const disk = join(checkout, path);
    const result = !(existsSync(disk) && readFileSync(disk, 'utf8') === show(checkout, tip, path)) && integrationNewer(checkout, tip, base, path);
    checked.set(path, result);
    return result;
  };
  // 入口與它的 import 閉包（以已走訪集合防循環），任一份過舊就列入口；整合分支沒有的模組略過。
  const stale = scriptRefs(text, ADAPTER_SCRIPT).sort().filter(path => {
    if (!rev(checkout, `${tip}:${path}`)) return false;
    const seen = new Set([path]);
    for (const current of seen) {
      if (outdated(current)) return true;
      for (const target of scriptImports(current, show(checkout, tip, current))) {
        if (!seen.has(target) && rev(checkout, `${tip}:${target}`)) seen.add(target);
      }
    }
    return false;
  });
  if (!stale.length) return [];
  const stage = stageWorktree(checkout, integration);
  // 依去處各合成一行（#563）：run-in 在前、sync-main 在後，路徑照上面排序。
  const runIn = stale.filter(path => stage && existsSync(join(stage, path)));
  const sync = stale.filter(path => !runIn.includes(path));
  return [...(runIn.length ? [`SCRIPT_AHEAD run-in ${stage} ${runIn.join(' ')}`] : []), ...(sync.length ? [`SCRIPT_AHEAD sync-main ${sync.join(' ')}`] : [])];
}

/**
 * 主分支落後整合分支（整合分支有主分支沒有的 commit）時，主分支 `.claude/settings.json` 的 hook 指令引用的 `scripts/` 檔，
 * 整合分支那份內容不同、而且不比主分支舊時，依指令出現順序印 `HOOK_BEHIND <path>`（#358，#340 第 1 項）：hook 跑的是主 checkout 的舊版，
 * 已在整合分支修好的 hook 問題不要再回報（investing#407、#424）。settings.json 不存在或解析不了時不印。
 */
export function hookBehind(checkout, { integration = 'pilot/integration', main = 'main' } = {}) {
  const [tip, base] = [`refs/heads/${integration}`, `refs/heads/${main}`];
  if (!rev(checkout, tip) || !rev(checkout, base)) return [];
  const count = git(checkout, 'rev-list', '--count', `${base}..${tip}`);
  if (count.status !== 0) throw new Error(`git rev-list exit ${count.status}：${count.stderr.trim()}`);
  if (count.stdout.trim() === '0') return [];
  let settings;
  try { settings = JSON.parse(show(checkout, base, '.claude/settings.json')); } catch { return []; }
  const commands = Object.values(settings?.hooks ?? {}).flat().flatMap(group => group?.hooks ?? []).map(hook => hook?.command).filter(command => typeof command === 'string');
  return scriptRefs(commands.join('\n'), HOOK_SCRIPT).filter(path => {
    const blob = rev(checkout, `${tip}:${path}`);
    return blob && blob !== rev(checkout, `${base}:${path}`) && integrationNewer(checkout, tip, base, path);
  }).map(path => `HOOK_BEHIND ${path}`);
}

/** adapter 的 `Template source:` 行宣告的範本正本來源（正本 repo 的 checkout 路徑或 git remote，可包在 code span 裡）；沒有這一行時 undefined（#845）。 */
export function templateSource(adapter) {
  // 包在 code span 裡時取整段（路徑可以有空白），否則取第一個不含空白的字。
  const match = (adapter ?? '').match(/^(?:[-*]\s+)?Template source:[ \t]*(?:`([^`\n]+)`|([^`\s]+))/m);
  return match ? (match[1] ?? match[2]).trim() || undefined : undefined;
}

/** templatesBehind 的 stamp 檔（`.scratch/pilot/` 下）：上次 fetch 的來源、時間與失敗原因。 */
export const TEMPLATES_STAMP = 'templates-source.json';
const TEMPLATES_TTL_MS = 60 * 60 * 1000;
const TEMPLATES_FETCH_TIMEOUT_MS = 30_000;
/** fetch 鎖（`.scratch/pilot/` 下）：並行的 probe 看到它就不再 fetch；比 fetch 逾時久得多仍在的鎖是被殺的 probe 留下的，收掉重拿。 */
const TEMPLATES_LOCK = 'templates-source.lock';
const TEMPLATES_LOCK_STALE_MS = 4 * TEMPLATES_FETCH_TIMEOUT_MS;

/**
 * 拿 fetch 鎖：{ state: 'claimed', token }（用 releaseFetchLock 放）、{ state: 'busy' }（別的 probe 正在 fetch）或
 * { state: 'unavailable' }（目錄寫不進去：照樣 fetch，只少了並行保護）。鎖檔內容是持有者的 token。
 * 未滿 TEMPLATES_LOCK_STALE_MS 的鎖不回收（#845 review）：看起來過期的鎖先改名搬走，再以搬走那個檔自己的 mtime 判一次；
 * 判定與搬走之間鎖已換成別人剛拿的新鎖時，搬到的是新鎖，放回去、這一輪不 fetch。`onStaleLock` 只給測試：判定過期之後、搬走之前呼叫。
 */
function claimFetchLock(lock, onStaleLock) {
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const fresh = path => Date.now() - statSync(path).mtimeMs < TEMPLATES_LOCK_STALE_MS;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(dirname(lock), { recursive: true });
      writeFileSync(lock, token, { flag: 'wx' });
      return { state: 'claimed', token };
    } catch (error) {
      if (error.code !== 'EEXIST') return { state: 'unavailable' };
      try { if (fresh(lock)) return { state: 'busy' }; } catch { continue; }
      onStaleLock?.();
      const moved = `${lock}.${token}`;
      try { renameSync(lock, moved); } catch { continue; }
      let stale;
      try { stale = !fresh(moved); } catch { stale = false; }
      if (!stale) {
        // 搬到的是別人剛拿的鎖：放回去。已經又有第三個 probe 拿了新鎖時 link 失敗，由那個持有者擋著別人。
        try { linkSync(moved, lock); } catch { /* 見上 */ }
        try { unlinkSync(moved); } catch { /* 已不在 */ }
        return { state: 'busy' };
      }
      try { unlinkSync(moved); } catch { /* 已不在 */ }
    }
  }
  return { state: 'busy' };
}

/** 鎖還是自己的（內容是自己的 token）才刪：過期被回收後別人拿的鎖不動。 */
function releaseFetchLock(lock, token) {
  try { if (readFileSync(lock, 'utf8') === token) unlinkSync(lock); } catch { /* 已不在 */ }
}
// remote 網址形式的來源 fetch 到 consumer 自己的這個 ref（不是 remote-tracking ref，不干擾使用者的 remote）。
const TEMPLATES_REMOTE_REF = 'refs/pilot/template-source';

/** 清掉繼承的 GIT_DIR 等（同 git()）；`extra` 是額外的環境變數。 */
const gitEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE'].includes(key))), ...extra });

/**
 * `git cat-file --batch` 一次讀多個 `<ref>:<path>`：Map spec → Buffer（不存在或不是 blob 時 undefined）。失敗時 throw。
 * `filters`：照 .gitattributes 轉成檢出到工作樹的位元組（eol=crlf 等），同 copy-templates 雜湊工作樹檔的結果（#845 review）。
 * git 2.43 的 `--batch --filters` 丟掉路徑（`fatal: missing path`），所以逐檔跑 `cat-file --filters`。
 */
function blobs(repo, specs, { filters = false } = {}) {
  if (filters) return new Map(specs.map(spec => {
    const result = spawnSync('git', ['-C', repo, 'cat-file', '--filters', spec], { env: gitEnv(), maxBuffer: 1 << 28 });
    return [spec, result.status === 0 ? result.stdout : undefined];
  }));
  const map = new Map();
  if (!specs.length) return map;
  const result = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], { input: `${specs.join('\n')}\n`, env: gitEnv(), maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new Error(`git cat-file exit ${result.status}：${String(result.stderr).trim()}`);
  const out = result.stdout;
  let pos = 0;
  for (const spec of specs) {
    const end = out.indexOf(10, pos);
    const header = out.toString('utf8', pos, end).match(/^\S+ (\w+) (\d+)$/);
    pos = end + 1;
    if (!header) { map.set(spec, undefined); continue; }
    const size = Number(header[2]);
    map.set(spec, header[1] === 'blob' ? out.subarray(pos, pos + size) : undefined);
    pos += size + 1;
  }
  return map;
}

/** setup-workflow 正本在正本 repo 裡的目錄（copy-templates.mjs 的 TEMPLATES）。 */
const TEMPLATE_ROOT = 'skills/engineering/setup-workflow/templates';

/**
 * `copy-templates.mjs --all --no-tests` 會處理的檔（#845 review）：從 `named` 出發照正本走訪相依，正本讀 `repo` 的 `ref`（不是工作樹）。
 * 每個檔引用了什麼由 lib/template-refs.mjs 解析（和 copy-templates.mjs 的 references 同一份，#851）；這裡只負責讀 git tree 與走訪。
 * 回傳 { reached: Map templates/ 下的路徑 → 正本內容, missing: [`templates/<路徑>[（templates/<引用檔>）]`] }；被 `excluded` 的檔不走。
 * missing 是 copy-templates 會失敗的檔：明列或被引用的正本不存在、是目錄，或引用的 fixtures 目錄不存在（它 exit 2 或丟錯，同步不了）。
 */
export function templateClosure(repo, ref, named, excluded) {
  // -z：非 ASCII 路徑不加引號跳脫（#845 review：`"…\347\271\201…"` 對不上清單就漏報）。
  const list = spawnSync('git', ['-C', repo, 'ls-tree', '-r', '-z', '--name-only', ref, '--', `${TEMPLATE_ROOT}/`], { encoding: 'utf8', env: gitEnv(), maxBuffer: 1 << 26 });
  if (list.status !== 0) throw new Error(`git ls-tree exit ${list.status}：${String(list.stderr).trim()}`);
  const all = list.stdout.split('\0').filter(Boolean).map(path => path.slice(TEMPLATE_ROOT.length + 1));
  const known = new Set(all);
  const reached = new Map();
  const missing = new Set();
  const lack = (file, from) => missing.add(`templates/${file}${from ? `（templates/${from}）` : ''}`);
  let layer = named.map(file => [file]);
  while (layer.length) {
    const fresh = new Map();
    for (const [file, from] of layer) {
      if (reached.has(file) || fresh.has(file) || excluded(file)) continue;
      if (known.has(file)) fresh.set(file, from);
      else lack(file, from);
    }
    const texts = blobs(repo, [...fresh.keys()].map(file => `${ref}:${TEMPLATE_ROOT}/${file}`));
    layer = [];
    for (const file of fresh.keys()) {
      const text = texts.get(`${ref}:${TEMPLATE_ROOT}/${file}`);
      if (!text) { lack(file, fresh.get(file)); continue; }
      reached.set(file, text);
      if (!hasRefs(file)) continue;
      const { files, dirs } = templateRefs(file, text.toString('utf8'));
      layer.push(...files.map(({ path }) => [path, file]));
      for (const { path: dir } of dirs) {
        const inside = all.filter(path => path.startsWith(`${dir}/`));
        if (inside.length) layer.push(...inside.map(path => [path, file]));
        else lack(dir, file);
      }
    }
  }
  return { reached, missing: [...missing].sort() };
}

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

/** 正本在 ref 已不存在，而且歷史有刪除它的 commit（和 copy-templates.mjs --all 的 RETIRED 同一條規則）。 */
const isRetired = (repo, ref, file) => {
  const path = `${TEMPLATE_ROOT}/${file}`;
  return git(repo, 'cat-file', '-e', `${ref}:${path}`).status !== 0 && git(repo, 'log', '-1', '--no-renames', '--diff-filter=D', '--format=%H', ref, '--', path).stdout.trim() !== '';
};

/** git fetch 的 stderr 摘成一行：`fatal:`／`error:` 開頭的那行（後面的說明行常只剩半句），沒有就取最後一行。 */
const fetchError = stderr => {
  const lines = String(stderr).trim().split('\n').map(line => line.trim()).filter(Boolean);
  return lines.find(line => /^(fatal|error):/.test(line)) ?? lines.pop();
};

/**
 * consumer 的 setup-workflow 副本落後正本（#845，investing#841：副本落後 5 天、六份，要撞到舊行為才發現）。
 * 主分支的 adapter 沒有 `Template source:` 行（正本 repo 本身也沒有）時回空陣列、不連網。有宣告時：
 * - 不是網址形式（`<scheme>://`、`[user@]host:path`）的值是正本 repo 的 checkout 路徑（相對路徑以 consumer checkout 為基準）：在那裡 `git fetch origin main`，比 refs/remotes/origin/main；
 *   不存在或不是 git checkout 印 `TEMPLATES_SKIPPED no-checkout <路徑>`。其他值當 git remote 網址：fetch 它的 main 到 consumer 的 refs/pilot/template-source/<雜湊>（見下）。
 * - fetch 帶 30 秒逾時、不寫 FETCH_HEAD（不換掉使用者上一次 fetch 的結果）；一小時內（stamp 檔 `.scratch/pilot/templates-source.json` 記的同一個來源）不再 fetch，照上次 fetch 的 ref 在本機比對，
 *   上次失敗就重印同一行 `TEMPLATES_SKIPPED fetch-failed <錯誤>`。fetch 時拿 `.scratch/pilot/templates-source.lock`：別的 probe 正拿著（2 分鐘內）就不 fetch，照上次的 ref 比、還沒有 ref 時不印。
 * - fetch 之後才把主分支定成一個 SHA，宣告、清單與副本都從它讀（宣告在等待中被改掉時不印）。
 * - remote 網址的來源 fetch 到 `refs/pilot/template-source/<宣告值 sha256 前 16 碼>`。來源 ref 只解析一次，整次比對用同一個 SHA。
 * - 只給測試的掛鉤：`beforeFetchLock` 在讀完過期 stamp、拿鎖之前，`onStaleLock` 見 claimFetchLock，`afterSourceRev` 在解析來源 ref 之後呼叫。
 * - 主分支的副本清單（docs/agents/workflow-templates.json）讀不到印 `TEMPLATES_SKIPPED no-manifest <清單路徑>`。
 * - 比對同 `copy-templates.mjs <repo> --all --dry-run --no-tests` 的 UPDATE：從清單的程式副本（.mjs／.sh，測試、fixtures 與 localExceptions 除外）照來源 ref 的正本走訪相依（templateClosure）走到的副本，在主分支的內容與清單記的 sha256 一致（沒手改；照 .gitattributes 轉出的檢出位元組一致也算）、
 *   git 正規化後的 blob 和正本的 blob 不同時算落後（只差行尾不算）；有 n > 0 份時印一行 `TEMPLATES_BEHIND <n> <副本路徑,…>`（依路徑排序），全部一致時不印。
 * - 清單列的程式副本、正本已從來源刪掉（歷史有刪除它的 commit）：`--all` 會把它從清單拿掉，算一份落後。
 * - 其他明列或被引用的正本（含引用的 fixtures 目錄）在來源不存在時 copy-templates 會失敗：改印 `TEMPLATES_SKIPPED missing-source templates/<路徑>[（templates/<引用檔>）]`，不印 TEMPLATES_BEHIND。
 * 每種情況最多一行，probe 照常完成。
 */
export function templatesBehind(checkout, { main = 'main', pilot = join(checkout, '.scratch/pilot'), now = Date.now(), beforeFetchLock, onStaleLock, afterSourceRev } = {}) {
  const base = `refs/heads/${main}`;
  const declared = templateSource(show(checkout, base, ADAPTER));
  if (!declared) return [];
  // 網址形式（`<scheme>://`、scp 形式的 `[user@]host:path`）是 remote，其餘是 checkout 路徑（相對路徑以 consumer checkout 為基準）。
  const local = !/^[a-z][a-z0-9+.-]*:\/\//i.test(declared) && !/^[^/\s:]+:/.test(declared);
  const path = local ? resolve(checkout, declared.replace(/^~(?=\/|$)/, homedir())) : undefined;
  // 要是 checkout 的根：子目錄的 rev-parse 會往上找到父層 repo，fetch 與比對就跑到別的 repo。
  if (local && (!existsSync(path) || git(path, 'rev-parse', '--show-toplevel').stdout.trim() !== realpathSync(path))) return [`TEMPLATES_SKIPPED no-checkout ${path}`];
  // fetch 前先看一次清單：沒有清單就不必連網。fetch 之後再從定下的 SHA 讀一次。
  if (!templateManifest(show(checkout, base, TEMPLATE_MANIFEST))?.copies) return [`TEMPLATES_SKIPPED no-manifest ${TEMPLATE_MANIFEST}`];

  // remote 來源各 fetch 到自己的 ref（以宣告值的雜湊區分）：換了來源時，舊來源 fetch 過的 ref 不會被拿來比。
  const [repo, ref] = local ? [path, 'refs/remotes/origin/main'] : [checkout, `${TEMPLATES_REMOTE_REF}/${sha256(declared).slice(0, 16)}`];
  const stampFile = join(pilot, TEMPLATES_STAMP);
  /** stamp 記的同一個來源、一小時內的上次結果：{ error }；沒有或過期時 undefined。 */
  const recent = () => {
    let stamp;
    try { stamp = JSON.parse(readFileSync(stampFile, 'utf8')); } catch { return undefined; }
    const at = Date.parse(stamp?.at);
    // 上限取實際時間：拿鎖後重讀時，別的 probe 在這個 probe 開始之後寫的 stamp 也算（#845 review）。
    return stamp?.source === declared && at <= Math.max(now, Date.now()) && now - at < TEMPLATES_TTL_MS ? { error: stamp.error } : undefined;
  };
  const lock = join(pilot, TEMPLATES_LOCK);
  let last = recent();
  let error;
  if (last) error = last.error;
  else {
    beforeFetchLock?.();
    const { state: held, token } = claimFetchLock(lock, onStaleLock);
    // 拿到鎖之後再讀一次 stamp：讀過期 stamp 到拿鎖之間，別的 probe 可能剛 fetch 完、放了鎖。
    last = held === 'unavailable' ? undefined : recent();
    if (held === 'busy') {
      // 別的 probe 正在 fetch（節流不被並行繞過）：照上次的結果與這個來源的 ref 比，還沒有 ref 時這一輪不印，下一輪照新 stamp。
      error = last?.error;
      if (!error && !rev(repo, ref)) return [];
    } else if (last) error = last.error;
    else {
      const fetched = spawnSync('git', ['-C', repo, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', local ? 'origin' : declared, `+refs/heads/main:${ref}`],
        { encoding: 'utf8', env: gitEnv({ GIT_TERMINAL_PROMPT: '0' }), stdio: ['ignore', 'pipe', 'pipe'], timeout: TEMPLATES_FETCH_TIMEOUT_MS });
      error = /TIMEDOUT/.test(fetched.error?.code ?? '') ? `timeout ${TEMPLATES_FETCH_TIMEOUT_MS / 1000}s`
        : fetched.status === 0 ? undefined : fetchError(fetched.stderr) || `exit ${fetched.status ?? fetched.signal}`;
      // stamp 寫不進去只少了節流，下一次照樣 fetch；不讓 probe 失敗。
      try {
        mkdirSync(pilot, { recursive: true });
        writeFileSync(stampFile, `${JSON.stringify({ source: declared, at: new Date(now).toISOString(), ...(error ? { error } : {}) })}\n`);
      } catch { /* 見上 */ }
    }
    if (held === 'claimed') releaseFetchLock(lock, token);
  }
  // fetch 可能等了 30 秒（Wait then act）：主分支這時才定成一個 SHA，宣告、清單與副本都從它讀，失敗行也一樣。
  // 宣告換了或拿掉時這一輪不印，下一輪照新宣告。
  const head = rev(checkout, base);
  if (!head || templateSource(show(checkout, head, ADAPTER)) !== declared) return [];
  if (error) return [`TEMPLATES_SKIPPED fetch-failed ${error}`];
  // 來源 ref 在比對途中可能被另一個 probe 的 fetch 更新或刪掉：只解析這一次，走訪與讀內容都用這個 SHA（#845 review）。
  const sourceSha = rev(repo, ref);
  if (!sourceSha) return [`TEMPLATES_SKIPPED fetch-failed ${ref} missing`];
  afterSourceRev?.();
  const manifest = templateManifest(show(checkout, head, TEMPLATE_MANIFEST));
  if (!manifest?.copies || typeof manifest.copies !== 'object') return [`TEMPLATES_SKIPPED no-manifest ${TEMPLATE_MANIFEST}`];

  // localExceptions 的路徑以 templates/ 為根（同 copy-templates.mjs 的 templatePath）。
  const exceptions = (Array.isArray(manifest.localExceptions) ? manifest.localExceptions : []).filter(item => typeof item === 'string' && item)
    .map(item => item.replace(/^(\.\/)?(scripts\/)?/, '').replace(/\/+$/, ''));
  const excluded = file => exceptions.some(item => file === item || file.startsWith(`${item}/`));
  // `--all` 明列的名稱：清單裡的程式副本（.mjs／.sh），測試、fixtures 與 localExceptions 除外；再照正本走訪相依（templateClosure）。
  const named = Object.keys(manifest.copies).map(dest => dest.replace(/^scripts\//, ''))
    .filter(file => /\.(mjs|sh)$/.test(file) && !file.endsWith('.test.mjs') && !/(^|\/)fixtures\//.test(file) && !excluded(file));
  const retired = named.filter(file => isRetired(repo, sourceSha, file));
  const { reached, missing } = templateClosure(repo, sourceSha, named.filter(file => !retired.includes(file)), excluded);
  // copy-templates --all 會 exit 2 的來源：印 TEMPLATES_BEHIND 只會導向一張同步不了的單（#845 review）。
  if (missing.length) return [`TEMPLATES_SKIPPED missing-source ${missing[0]}`];
  const entries = [...reached.keys()].map(file => [`scripts/${file}`, file]).filter(([dest]) => typeof manifest.copies[dest]?.sha256 === 'string');
  const specs = entries.map(([dest]) => `${head}:${dest}`);
  // 沒手改：清單記的是 copy-templates 雜湊的工作樹位元組，對上 blob 本身或照 .gitattributes 轉出的檢出位元組（eol=crlf 等）都算。
  // 落後：照 git 正規化後的 blob 比正本的 blob，只差行尾的副本同步後 git 看不到差異，不算（#845 review）。
  const copies = blobs(checkout, specs);
  const checkedOut = blobs(checkout, specs, { filters: true });
  const behind = entries.filter(([dest, file]) => {
    const spec = `${head}:${dest}`;
    const copy = copies.get(spec);
    if (!copy) return false;
    const recorded = manifest.copies[dest].sha256;
    const untouched = sha256(copy) === recorded || (checkedOut.get(spec) && sha256(checkedOut.get(spec)) === recorded);
    return untouched && !copy.equals(reached.get(file));
  }).map(([dest]) => dest).concat(retired.map(file => `scripts/${file}`)).sort();
  return behind.length ? [`TEMPLATES_BEHIND ${behind.length} ${behind.join(',')}`] : [];
}

/** `.scratch/pilot/` 裡的 batch checkpoint 檔名，依名稱排序。 */
const batchFiles = pilot => (existsSync(pilot) ? readdirSync(pilot) : []).filter(file => /^batch-.+\.md$/.test(file)).sort();

/** `batch-<key>.md` 的 key。 */
const batchKey = file => file.slice('batch-'.length, -'.md'.length);

const readStore = (pilot, name) => (existsSync(join(pilot, name)) ? readFileSync(join(pilot, name), 'utf8') : '');

/** requests.md 還開著的行（原文去掉首尾空白）：最後一個 `source` 欄之後沒標 `applied`／`declined`（請求內文提到這兩個字或 source 都不算）。 */
const openRequests = pilot => readStore(pilot, 'requests.md').split('\n').filter(isOpenRequest).map(line => line.trim());

/**
 * 開著的 `## G<n>` 段落 gate 的截止時間（#741），依檔案順序：`- deadline：<time>` 能解析時印 `GATE_DEADLINE G<n> <剩餘整分鐘>`
 * （無條件進位，到期或過期是 0）。表格列沒有這欄。gates.md 是 .scratch 的文字，probe 不執行裡面的任何指令：舊版的 `- done-check：` 欄位照樣略過。
 */
export function gateWatchLines(text, { at = new Date() } = {}) {
  return gateSections(text).filter(({ body }) => !isResolvedSection(body)).flatMap(({ id, body }) => {
    const deadline = Date.parse(body.match(/^- deadline[：:][ \t]*(.*\S)[ \t]*$/m)?.[1] ?? '');
    return Number.isNaN(deadline) ? [] : [`GATE_DEADLINE ${id} ${Math.max(0, Math.ceil((deadline - at.getTime()) / 60000))}`];
  });
}

/**
 * requests.md 與 gates.md 還開著的列、開著的 gate 的 GATE_DEADLINE（#741，`gateWatchLines`），
 * 與別人代為 resolve、還沒套用的 gate（GATE_RESOLVED，#466）。
 */
export function openRows(pilot, watch = {}) {
  const out = openRequests(pilot).map(line => `REQUEST ${line}`);
  const gates = readStore(pilot, 'gates.md');
  out.push(...gateLines(gates), ...gateWatchLines(gates, watch), ...resolvedGateLines(gates, readStore(pilot, 'sessions.md')));
  return out;
}

const ISSUE_REF = /(?<![\w/.-])#(\d+)\b/g;
/** 文字裡同 repo 的 Issue 號碼，依出現順序（`owner/repo#m` 是別的 repo，不算）。 */
const refs = text => [...text.matchAll(ISSUE_REF)].map(([, m]) => Number(m));

/**
 * 內文以「依賴」或先後寫法帶出的 Issue 號碼，依出現順序、不重複。
 * 「依賴」：從 `依賴` 到句末（`。`、`；`、`;`、`，`、`,` 或換行）之間的每個 `#m`。實際寫法有「依賴：#58、#77」「依賴 #58（註解）、#77」
 * 「依賴 ①（#103）」，所以不要求 #m 緊接在後；「不依賴」「無依賴」是否定，不算。括號裡的逗號不斷句（「依賴 #77（同一支腳本，接在它之後改）」）。
 * 先後寫法見 orderDeps。
 */
export function proseDeps(body) {
  const deps = new Set();
  for (const [clause] of (body ?? '').matchAll(/(?<![不無])依賴(?:（[^）\n]*）|[^。；;，,\n])*/g)) for (const m of refs(clause)) deps.add(m);
  for (const m of orderDeps(body)) deps.add(m);
  return [...deps];
}

// 回指同一句前面號碼的複數代名詞。單數的「它」不回指：#176「正被 #94 改，排在它之後」的驗收是不印（#206），
// 「#81 改 probe，#82 排在它之後」回指整句也會把主詞自己算進去。
const PLURAL = ['它們', '這些', '上述'];
// 號碼清單（「#63、#64（同一條目）和 #65」）或複數代名詞。
const TARGET = String.raw`((?:#\d+\b|（[^）\n]*）|[、和與及\s])+|${PLURAL.join('|')})`;
// 「不必等」「不用排在」「無須以…為 blocker」是否定，同「不依賴」。
const NOT = String.raw`(?<!不必?|不用|無[須需])`;
const ORDER = [
  new RegExp(String.raw`${NOT}[排接]在\s*${TARGET}\s*(?:之後|後面)`, 'g'),
  new RegExp(String.raw`${NOT}以\s*${TARGET}\s*為\s*blocker`, 'gi'),
  new RegExp(String.raw`${NOT}等\s*${TARGET}\s*都?(?:合入|合併|關閉)`, 'g'),
];

/**
 * 內文以先後寫法帶出的 Issue 號碼：「排在 #m 之後」「以 #m、#n 為 blocker」「等 #m 合入」裡的每個 #m；寫成「它們」「這些」「上述」時
 * 指同一句（到 `。`、`；`、`;` 或換行）前面出現的號碼（#166「…#94 修改，拆檔會和它們全部衝突：以它們為 blocker」）。
 */
export function orderDeps(body) {
  const deps = new Set();
  for (const [sentence] of (body ?? '').matchAll(/[^。；;\n]+/g)) {
    for (const pattern of ORDER) {
      for (const match of sentence.matchAll(pattern)) {
        for (const m of refs(PLURAL.includes(match[1]) ? sentence.slice(0, match.index) : match[1])) deps.add(m);
      }
    }
  }
  return [...deps];
}

/** 內文寫「最後做」、那一小句（到 `，`、`,` 或句末）沒有號碼（「不必／不要／不用／無須最後做」不算）：要等哪些單交給 coordinator 判斷。 */
export function proseLast(body) {
  for (const [clause] of (body ?? '').matchAll(/(?:（[^）\n]*）|[^。；;，,\n])+/g)) {
    if (/(?<!不[必要用]?|無[須需])最後做/.test(clause) && !refs(clause).length) return true;
  }
  return false;
}

// 不算「最後做」要考慮的新單的 label：retro 候選與母單本身不會被實作（#228）；adapter 以 --skip-labels 再加（#326）。
const NOT_NEW_LABELS = ['retro-candidates', 'parent', 'cloud'];
const hasLabel = (issue, names) => issue.labels.nodes.some(({ name }) => names.includes(name));

/**
 * 依賴只寫在內文、沒建 blocked_by 的 ready Issue（`issues` 是本 repo 開著的 Issue，GraphQL 節點）：每個還開著、
 * 卻不在 blocked_by（同一個 repo）裡的依賴印一行 `DEPS_PROSE <n> #<m>`。寫「最後做」卻沒號碼時再印一行：比 blocked_by（同一個 repo）
 * 最新（createdAt 最晚）一張還新、開著、不在 blocked_by 的其他單（不含 retro-candidates、母單、交給雲端的（`cloud`）與 blocked_by 已有 #n 的單，後者再加會成環；
 * blocked_by 空時以自己的 createdAt 為基準）
 * 依號碼印 `DEPS_PROSE <n> last new #<m> [#<k>…]`，沒有就印 `DEPS_PROSE <n> last ok`（#228：判斷過之後又開的新單沒人發現）。
 */
export function depsProse(issues, repo, skipLabels = []) {
  const notNew = [...NOT_NEW_LABELS, ...skipLabels];
  const waitsOn = (other, n) => other.blockedBy.nodes.some(({ number, repository }) => number === n && repository.nameWithOwner === repo);
  const open = new Set(issues.map(({ number }) => number));
  const out = [];
  for (const issue of issues) {
    if (!hasLabel(issue, ['ready-for-agent'])) continue;
    const sameRepo = issue.blockedBy.nodes.filter(({ repository }) => repository.nameWithOwner === repo);
    const blocked = new Set(sameRepo.map(({ number }) => number));
    for (const m of proseDeps(issue.body)) if (m !== issue.number && open.has(m) && !blocked.has(m)) out.push(`DEPS_PROSE ${issue.number} #${m}`);
    if (!proseLast(issue.body)) continue;
    const since = Math.max(...(sameRepo.length ? sameRepo : [issue]).map(({ createdAt }) => Date.parse(createdAt)));
    const fresh = issues
      .filter(other => other.number !== issue.number && !blocked.has(other.number) && !hasLabel(other, notNew) && !waitsOn(other, issue.number) && Date.parse(other.createdAt) > since)
      .map(({ number }) => number)
      .sort((a, b) => a - b);
    out.push(`DEPS_PROSE ${issue.number} last ${fresh.length ? `new ${fresh.map(m => `#${m}`).join(' ')}` : 'ok'}`);
  }
  return out;
}

// 與 issue-pool.mjs 的 TRIAGE_STATES 相同（測試比對兩者）：母單不掛這些 label。
export const TRIAGE_STATES = ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix'];

/**
 * 母單的整理（#164）：有 sub-issue 卻沒有 `parent` label 或還掛 triage label 的母單印 `PARENT_LABEL <n>`；
 * 開著的子單指向已關閉的（同一個 repo 的）母單時，對那張母單印 `PARENT_REOPEN <n>`。查詢只列開著的單，已關閉的母單從子單的 `parent`
 * 讀 label，所以它同時缺 label 時一起印 PARENT_LABEL，一次 `--apply` 修完。各依號碼、每張一次。
 * 傳回 `{ lines, fixes }`，`fixes` 是每行對應的 tracker 寫入（給 `--apply`，參數形式同 `gh issue`）。
 */
export function parentFixes(issues, repo) {
  const label = new Map();
  const reopen = new Map();
  const checkLabels = (n, labels) => {
    const names = labels.nodes.map(({ name }) => name);
    const triage = TRIAGE_STATES.filter(name => names.includes(name));
    if (!names.includes('parent') || triage.length) label.set(n, { n, args: ['edit', String(n), '--add-label', 'parent', ...triage.flatMap(name => ['--remove-label', name])] });
  };
  for (const issue of issues) {
    if (issue.subIssuesSummary?.total > 0) checkLabels(issue.number, issue.labels);
    const { parent } = issue;
    if (parent?.state !== 'CLOSED' || parent.repository?.nameWithOwner !== repo) continue;
    reopen.set(parent.number, { n: parent.number, args: ['reopen', String(parent.number)] });
    if (parent.labels) checkLabels(parent.number, parent.labels);
  }
  const sorted = (kind, items) => [...items.values()].sort((a, b) => a.n - b.n).map(item => ({ ...item, line: `${kind} ${item.n}` }));
  const all = [...sorted('PARENT_LABEL', label), ...sorted('PARENT_REOPEN', reopen)];
  return { lines: all.map(({ line }) => line), fixes: all };
}

/** 在主 checkout 跑 gh（repo 由它的 remote 決定）；stdin 一律不給。 */
function gh(checkout, ...args) {
  const result = spawnSync('gh', args, { cwd: checkout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} 失敗：${(result.stderr || result.error?.message || '').trim().split('\n')[0]}`);
  return result.stdout;
}

/**
 * `--apply` 的 tracker 寫入：同目錄有 gh-tracker.mjs（setup-workflow 正本的副本，auto mode 只放行它的 tracker 寫入）就經它，沒有就直接 `gh issue`；
 * 兩者參數形式相同（`edit <n> --add-label …`、`reopen <n>`），都在主 checkout 跑。失敗時傳回錯誤訊息的第一行。
 */
function trackerWrite(checkout, args) {
  const [cmd, cmdArgs] = existsSync(TRACKER) ? ['node', [TRACKER, ...args]] : ['gh', ['issue', ...args]];
  const result = spawnSync(cmd, cmdArgs, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status === 0) return null;
  return `${cmd === 'node' ? 'gh-tracker' : 'gh issue'} ${args[0]} exit ${result.status ?? result.error?.code}：${(result.stderr || '').trim().split('\n')[0]}`;
}

/** `--apply`：照 PARENT_* 修正 tracker，寫入失敗的每張印 `PARENT_APPLY_FAILED <n> <錯誤>`，其他照修。 */
function applyParentFixes(checkout, fixes) {
  return fixes.flatMap(({ n, args }) => {
    const error = trackerWrite(checkout, args);
    return error ? [`PARENT_APPLY_FAILED ${n} ${error}`] : [];
  });
}

/** 有 ready 單時，要細化的單到這個張數，或最舊一張開了這麼久，才多印 POOL_TRIAGE（#1098）。 */
const TRIAGE_MIN = 5;
const TRIAGE_AGE_MS = 24 * 3600_000;
/** 同一張單細化一次後隔這麼久才再列，最多這麼多次：失敗的細化不會每輪重派，也不會無限重試（#1098）。 */
const TRIAGE_RETRY_MS = 24 * 3600_000;
const TRIAGE_TRIES = 2;
const triageFile = checkout => join(checkout, '.scratch/pilot/triage.json');

/** 細化記錄：Map 號碼 → { tries, at（毫秒） }；檔案缺、壞掉或欄位不合的當成沒有記錄。 */
export function triageLog(checkout) {
  let value;
  try { value = JSON.parse(readFileSync(triageFile(checkout), 'utf8')); } catch { return new Map(); }
  return new Map(Object.entries(value ?? {}).map(([n, row]) => [Number(n), { tries: row?.tries, at: Date.parse(row?.at) }])
    .filter(([n, { tries, at }]) => Number.isInteger(n) && Number.isInteger(tries) && Number.isFinite(at)));
}

function saveTriageLog(checkout, log) {
  const file = triageFile(checkout);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(Object.fromEntries([...log].map(([n, { tries, at }]) => [n, { tries, at: new Date(at).toISOString() }])))}\n`);
  renameSync(temp, file);
}

const triageWaiting = (row, now) => row !== undefined && now - row.at < TRIAGE_RETRY_MS;
const triageSpent = row => row !== undefined && row.tries >= TRIAGE_TRIES;

/** `--triage-start`：能細化的記一次並列在 TRIAGE_STARTED，其餘列在 TRIAGE_SKIPPED；暫停中什麼都不記，只印暫停的行。 */
export function triageStart(checkout, numbers, now = Date.now()) {
  const [pause, mainPaused] = [pauseHold(checkout), mainPause(checkout)];
  if (pause) return [`PAUSED ${pause.reason}`];
  if (mainPaused) return [`MAIN_PAUSED ${mainPaused.reason} until ${mainPaused.until}`];
  const log = triageLog(checkout);
  const skipped = numbers.filter(n => triageWaiting(log.get(n), now) || triageSpent(log.get(n)));
  const started = numbers.filter(n => !skipped.includes(n));
  for (const n of started) log.set(n, { tries: (log.get(n)?.tries ?? 0) + 1, at: now });
  if (started.length) saveTriageLog(checkout, log);
  return [...(started.length ? [`TRIAGE_STARTED ${started.join(' ')}`] : []), ...(skipped.length ? [`TRIAGE_SKIPPED ${skipped.join(' ')}`] : [])];
}

/** `--triage-clear`：刪掉這些單的記錄，之後照新單處理。 */
export function triageClear(checkout, numbers) {
  const log = triageLog(checkout);
  for (const n of numbers) log.delete(n);
  saveTriageLog(checkout, log);
  return [`TRIAGE_CLEARED ${numbers.join(' ')}`];
}

/** `--apply`：離開 needs-triage 的單刪掉記錄，之後又回來時重新算次數。 */
function pruneTriageLog(checkout, issues) {
  const log = triageLog(checkout);
  const open = new Set(issues.filter(({ labels }) => labels.nodes.some(({ name }) => name === 'needs-triage')).map(({ number }) => number));
  const kept = new Map([...log].filter(([n]) => open.has(n)));
  if (kept.size < log.size) saveTriageLog(checkout, kept);
}

/**
 * 池子摘要（#240）：ready 桶裡不在 `batched`（開著的 batch checkpoint 的成員）的 Issue，照 issue-pool 的排序印 `POOL_READY <n>...`；
 * 一張都沒有時印 needs-triage 桶的 `POOL_TRIAGE <n>...`（#357），也沒有才 `POOL_EMPTY`。有 ready 單而 needs-triage 達到門檻時兩行都印（#1098：
 * 一直有 ready 單時，27 張 needs-triage 放到過時都沒有提示）。分桶與排序只用 issue-pool.mjs 的 pool()，不另寫一份。
 * `log` 是 triageLog 的結果；`paused`（main 暫停）時不印細化的行。
 */
export function poolSummary(issues, repo, { batched = new Set(), skipLabels = [], log = new Map(), paused = false, now = Date.now() } = {}) {
  const rows = pool(issues, { repo, skipLabels }).filter(({ issue }) => !batched.has(String(issue.number)));
  const bucket = name => rows.filter(row => row.bucket === name).map(({ issue }) => issue);
  const line = (name, list) => (list.length ? [`${name} ${list.map(({ number }) => number).join(' ')}`] : []);
  const ready = bucket('ready');
  const idle = paused ? [] : bucket('needs-triage').filter(({ number }) => !triageWaiting(log.get(number), now));
  const triage = idle.filter(({ number }) => !triageSpent(log.get(number)));
  const stuck = idle.filter(({ number }) => triageSpent(log.get(number)));
  const due = !ready.length || triage.length >= TRIAGE_MIN || triage.some(({ createdAt }) => now - Date.parse(createdAt) >= TRIAGE_AGE_MS);
  const out = [...line('POOL_READY', ready), ...(due ? line('POOL_TRIAGE', triage) : [])];
  return [...(out.length ? out : ['POOL_EMPTY']), ...line('TRIAGE_STUCK', stuck)];
}

/**
 * 派工前的裸對應單（#304）：ready 桶或 `batched`（開著的 batch checkpoint 的成員）裡的 Issue，本文的 github.com 對應單命中 adapter 宣告的
 * 對應專案（`projects`，pilot-counterpart.mjs 的 declaredProjects）時印 `COUNTERPART_BARE <n> <ref>`，依號碼；`projects` 空的時候不印。
 */
export function counterpartLines(issues, repo, batched = new Set(), projects = new Set(), skipLabels = []) {
  if (!projects.size) return [];
  const ready = new Set(pool(issues, { repo, skipLabels }).filter(({ bucket }) => bucket === 'ready').map(({ issue }) => issue.number));
  return issues.filter(issue => ready.has(issue.number) || batched.has(String(issue.number)))
    .sort((a, b) => a.number - b.number)
    .flatMap(issue => counterparts(issue.body, projects).filter(({ bare }) => bare).map(({ ref }) => `COUNTERPART_BARE ${issue.number} ${ref}`));
}

/** Issue 最近一次變動的時間（毫秒）：開單、本文編輯（lastEditedAt）與最近一次 labeled／unlabeled 事件（查詢的 labelEvents 別名）取最晚；留言不算。 */
const lastChanged = issue => Math.max(0, ...[issue.createdAt, issue.lastEditedAt, ...(issue.labelEvents?.nodes ?? []).map(({ createdAt }) => createdAt)]
  .map(time => Date.parse(time ?? '')).filter(Number.isFinite));

/**
 * 等人的單沒人問（#327 第 2 項）：pool() 的 human 桶（`ready-for-human`）裡，`gates`（openGates 的結果）沒有一個開著的 gate 的 Issue 欄是 `#<n>` 的，
 * 依號碼印 `HUMAN_NO_GATE <n> <摘要>`；摘要取本文第一行 `… prerequisite：` 冒號之後的文字（issue-pool 的 prerequisiteOf，與 PREREQ 共用），沒有這行就取標題。
 * `resolved`（resolvedGates 的結果）裡 Issue 欄有 `#<n>`、resolved 時間不早於該單最近一次變動（lastChanged）的 gate 也算問過（#417 第 1 項：
 * 人回覆後決定維持 ready-for-human，舊版每輪重印，coordinator 三度開 gate 問同一組問題）；resolve 之後 label 或本文又變動就重新印。
 */
export function humanNoGateLines(issues, repo, gates = [], resolved = []) {
  const gated = new Set(gates.flatMap(({ issue }) => refs(String(issue))));
  const answered = issue => resolved.some(gate => refs(String(gate.issue)).includes(issue.number) && Date.parse(gate.resolved) >= lastChanged(issue));
  return pool(issues, { repo }).filter(({ bucket, issue }) => bucket === 'human' && !gated.has(issue.number) && !answered(issue))
    .map(({ issue }) => issue).sort((a, b) => a.number - b.number)
    .map(issue => `HUMAN_NO_GATE ${issue.number} ${prerequisiteOf(issue.body) ?? issue.title ?? ''}`.trimEnd());
}

/**
 * 等人的單其實已落地（#358，#338 第 8 項）：pool() 的 human 桶（`ready-for-human`）裡，整合分支已有它的落地 commit（issue-pool 的 landedOn：主旨含 `(#<n>)`，
 * 或 merge commit 合進 `<n>-` 開頭的分支）的，依號碼印 `HUMAN_LANDED <n> <sha>`。`landed` 是 landedOn 的結果，沒給時不印。
 * investing#353：#316 的 Operator 腳本早已在整合分支，下一個 session 又請 Operator 跑一次。
 */
export function humanLandedLines(issues, repo, landed) {
  if (!landed) return [];
  return pool(issues, { repo }).filter(({ bucket, issue }) => bucket === 'human' && landed(issue.number))
    .map(({ issue }) => issue.number).sort((a, b) => a - b)
    .map(n => `HUMAN_LANDED ${n} ${landed(n)}`);
}

/**
 * blocker 已落地、範圍卻還開著（#359，#338 第 2 項）：issue-pool 的 blockerOpenScope 每一筆印 `BLOCKER_OPEN_SCOPE <n> #<m> <label>`，
 * 依號碼、blocker 順序；`landed` 是 landedOn 的結果，沒給時不印。
 */
export function blockerOpenScopeLines(issues, repo, landed, skipLabels = []) {
  return blockerOpenScope(issues, { repo, landed, skipLabels }).map(({ n, m, label }) => `BLOCKER_OPEN_SCOPE ${n} #${m} ${label}`);
}

/** setup-workflow 副本清單（copy-templates.mjs 寫的 `docs/agents/workflow-templates.json`）。 */
export const TEMPLATE_MANIFEST = 'docs/agents/workflow-templates.json';
/** 清單內文解析成物件；空字串（沒有這個檔）或壞掉的 JSON 是 undefined，EXTERNAL_FIX_* 不查。 */
export function templateManifest(text) {
  try { return text ? JSON.parse(text) : undefined; } catch { return undefined; }
}
/** compare `<修正>...<釘住>` 的 status：釘住的 commit 等於或晚於修正。 */
const SYNCED_STATUS = new Set(['ahead', 'identical']);

/** 本文 `Blocked by:` 行寫的 `<owner>/<repo>#<m>`，依出現順序（#747：consumer 常只在本文寫外部 blocker）。 */
const bodyBlockers = body => [...String(body ?? '').matchAll(/Blocked by:([^\n]*)/gi)]
  .flatMap(([, rest]) => [...rest.matchAll(/([\w.-]+\/[\w.-]+)#(\d+)/g)].map(([, nameWithOwner, m]) => ({ nameWithOwner, number: Number(m) })));

/**
 * 外部 blocker 的修正已隨範本同步（#747，investing#515：外部 blocker 早已關閉、修正 `5e75b5a` 早已在副本釘住的 `58551cd` 裡，worker 花約 10 輪才確認無 diff）。
 * 對象是 pool() 的 ready 桶與 `batched`（開著的 batch 成員）；blocker 取原生 blockedBy 已關閉的節點與本文 `Blocked by:` 行的 ref（狀態另查），只看副本清單 `source` 那個 repo 的。
 * 修正 commit 是 blocker timeline 最後一個 `closed` 事件之前最後一個 commit 屬於 source repo 的 `referenced` 事件（`closed` 的 commit_id 常是 null）；沒有就不印。
 * 修正動到的檔對得上清單某些副本的 `template`，而每個對得上的副本釘住的 commit 對修正的 compare 是 ahead／identical 才印 `EXTERNAL_FIX_SYNCED <n> <repo>#<m>`；
 * 對不上任何副本也不印。gh 失敗印 `EXTERNAL_FIX_UNKNOWN <n> <repo>#<m> <錯誤>`。同一個 blocker 一次呼叫內只查一次。`gh(...args)` 傳回 stdout、失敗時 throw。
 */
export function externalFixLines(issues, repo, { batched = new Set(), skipLabels = [], manifest, gh } = {}) {
  const source = manifest?.source;
  const copies = Object.values(manifest?.copies ?? {});
  if (!source || source === repo || !copies.length) return [];
  const name = source.split('/').pop();
  const ready = new Set(pool(issues, { repo, skipLabels }).filter(({ bucket }) => bucket === 'ready').map(({ issue }) => issue.number));
  const api = (path, jq, ...rest) => gh('api', path, ...rest, '--jq', jq);
  const ownCommit = url => String(url ?? '').toLowerCase().includes(`/repos/${source.toLowerCase()}/commits/`);
  const synced = (m, knownClosed) => {
    if (!knownClosed && api(`repos/${source}/issues/${m}`, '.state').trim() !== 'closed') return false;
    const events = api(`repos/${source}/issues/${m}/timeline`, '.[] | {event, commit_id, commit_url}', '--paginate')
      .split('\n').filter(Boolean).map(line => JSON.parse(line));
    const closed = events.map(({ event }) => event).lastIndexOf('closed');
    const fix = events.slice(0, closed + 1).filter(({ event, commit_id, commit_url }) => event === 'referenced' && commit_id && ownCommit(commit_url)).at(-1)?.commit_id;
    if (closed < 0 || !fix) return false;
    const files = new Set(JSON.parse(api(`repos/${source}/commits/${fix}`, '[.files[].filename]')));
    const pinned = [...new Set(copies.filter(({ template }) => files.has(template)).map(({ commit }) => commit))];
    return pinned.length > 0 && pinned.every(pin => SYNCED_STATUS.has(api(`repos/${source}/compare/${fix}...${pin}`, '.status').trim()));
  };
  const results = new Map();
  const result = (m, knownClosed) => {
    if (!results.has(m)) {
      try { results.set(m, synced(m, knownClosed) ? 'synced' : null); }
      catch (error) { results.set(m, { error: String(error.message).split('\n')[0] }); }
    }
    return results.get(m);
  };
  return issues.filter(issue => ready.has(issue.number) || batched.has(String(issue.number)))
    .sort((a, b) => a.number - b.number)
    .flatMap(issue => {
      const native = (issue.blockedBy?.nodes ?? []).filter(node => node.repository?.nameWithOwner === source);
      const blockers = new Map(native.map(({ number, state }) => [number, state]));
      for (const { nameWithOwner, number } of bodyBlockers(issue.body)) if (nameWithOwner === source && !blockers.has(number)) blockers.set(number, undefined);
      return [...blockers].filter(([, state]) => state !== 'OPEN').flatMap(([m, state]) => {
        const found = result(m, state === 'CLOSED');
        if (found === 'synced') return [`EXTERNAL_FIX_SYNCED ${issue.number} ${name}#${m}`];
        return found?.error ? [`EXTERNAL_FIX_UNKNOWN ${issue.number} ${name}#${m} ${found.error}`] : [];
      });
    });
}

/** 整合分支的 commit（新的先，每個是 [sha, 主旨]），給 landedOn；分支不存在時 undefined。 */
function integrationLanded(checkout, integration) {
  if (!rev(checkout, `refs/heads/${integration}`)) return undefined;
  return landedOn(integration, ref => {
    const result = git(checkout, 'log', '--format=%H%x09%s', `refs/heads/${ref}`, '--');
    if (result.status !== 0) throw new Error(`git log ${ref} exit ${result.status}：${result.stderr.trim()}`);
    return result.stdout.split('\n').filter(Boolean).map(line => line.split('\t'));
  });
}

/**
 * 主 checkout 所在 repo 開著的 Issue 的 DEPS_PROSE、COUNTERPART_BARE、HUMAN_NO_GATE、HUMAN_LANDED、BLOCKER_OPEN_SCOPE、EXTERNAL_FIX_*、PARENT_* 與池子摘要行（同一次查詢），以及 PARENT_* 對應的 tracker 寫入（不在這裡寫）；
 * `manifest` 是主分支的副本清單（templateManifest，EXTERNAL_FIX_* 用，#747），`gates` 是 gates.md 開著的 gate（openGates），`resolved` 是已 resolved 的 gate（resolvedGates，HUMAN_NO_GATE 用），`landed` 是整合分支的 landedOn（沒有時不印 HUMAN_LANDED）。gh 失敗時只有 DEPS_PROSE_FAILED 與 POOL_FAILED 兩行，不中斷其他檢查。
 */
export function trackerLines(checkout, batched = new Set(), projects = new Set(), gates = [], landed, skipLabels = [], resolved = [], manifest) {
  try {
    const repo = gh(checkout, 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner').trim();
    const [owner, name] = repo.split('/');
    const nodes = [];
    for (let cursor = null, more = true; more;) {
      const page = JSON.parse(gh(checkout, 'api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, ...(cursor ? ['-f', `cursor=${cursor}`] : []), '-f', `query=${TRACKER_QUERY}`)).data.repository.issues;
      nodes.push(...page.nodes);
      ({ hasNextPage: more, endCursor: cursor } = page.pageInfo);
    }
    const issues = asCloud(nodes, controlIssue(checkout));
    const { lines, fixes } = parentFixes(issues, repo);
    return { lines: [...depsProse(issues, repo, skipLabels), ...counterpartLines(issues, repo, batched, projects, skipLabels), ...humanNoGateLines(issues, repo, gates, resolved), ...humanLandedLines(issues, repo, landed), ...blockerOpenScopeLines(issues, repo, landed, skipLabels), ...externalFixLines(issues, repo, { batched, skipLabels, manifest, gh: (...args) => gh(checkout, ...args) }), ...lines, ...poolSummary(issues, repo, { batched, skipLabels, log: triageLog(checkout), paused: mainPause(checkout) !== undefined })], fixes, issues };
  } catch (error) {
    return { lines: [`DEPS_PROSE_FAILED ${error.message}`, `POOL_FAILED ${error.message}`], fixes: [], issues: [] };
  }
}

/**
 * 解析 batch checkpoint：`current:`、成員表格、最後一行 `regression: <sha> exit <code>` 的 SHA 與 exit（SHA 後面不是 `exit <code>` 時 undefined），
 * 與合入的 SHA（`current: merged|pushed <sha>`，沒有就取 regression 的 SHA），以及 pilot-land 的存活標記 `regressing`（`{ sha, pid }`，#361）。
 */
export function parseBatch(text) {
  const current = text.match(/^current:\s*(.*)$/m)?.[1].trim() ?? '';
  // exit 要緊接在 SHA 之後（PILOT-STORE.md 的格式，pilot-pr-body.mjs 也這樣認），寫在別處的 `exit N` 不算。
  const lastRegression = [...text.matchAll(/^regression: ([0-9a-f]{7,40})\b(?: exit (\d+)\b)?/gm)].at(-1);
  const regression = lastRegression?.[1];
  const regressionExit = lastRegression?.[2];
  const sha = current.match(/^(?:merged|pushed) ([0-9a-f]{7,40})\b/)?.[1] ?? regression;
  // 成員列與 pilot-land 共用 lib/pilot-store.mjs 的解析，n 是字串（#453 第 1 項）；請求 batch 的 `-` 列以 key `req-<n>` 當號碼（#590）。
  const members = batchMembers(text, { requestKey: requestBatchKey(text) });
  // pilot-batch resume 記下的那一行（#356）：每個成員取最後一行 `resumed: #<n> <time> <結果行|->`；時間給 watch 的記錄比對（#413）。
  for (const [, n, time, line] of text.matchAll(/^resumed: #((?:req-)?\d+) (\S+) (.*)$/gm)) {
    for (const member of members) {
      if (member.n !== n) continue;
      member.resumed = line === '-' ? undefined : resultText(line);
      member.resumedAt = time;
    }
  }
  // pilot-batch hold 記下的停住原因（#765）：有這一行的 stop 成員不印 UNBLOCKED。
  // done 成員的 heldReason（#1059）與 keepOpen（#1053）同樣取自表格下方的行；keptOpen 是 pilot-close 已做完保留成員的其他步驟。
  for (const member of members) {
    if (heldLine(member.n).test(text)) Object.assign(member, { held: true, heldReason: heldReason(text, member.n) });
    if (keepOpenLine(member.n).test(text)) member.keepOpen = true;
  }
  const loadStop = regressionExit === '75' ? (/^regression: \S+ exit 75 CI_PENDING\b/.test([...text.matchAll(/^regression: .*$/gm)].at(-1)[0]) ? 'ci-pending' : 'slot-timeout') : undefined;
  return { current, members, regression, regressionExit, sha, regressing: regressingMark(text), loadStop, keptOpen: KEPT_OPEN.test(text) };
}

/** Claude Code 輸入框下方的提示列（`✻ …`、`❯ …`、`⏵⏵ …`）：使用者打字或提示文字可能長得像結果行，不算。 */
const PROMPT_CHROME = /^[\s│]*(?:✻|❯|⏵⏵)/;

/** Orca 的 tail → 一行一個字串：tail 可能是單一字串，元素裡也可能帶換行（investing 的 parseTerminal）；缺省時是空陣列。 */
export const screenLines = tail => (tail === undefined || tail === null ? [] : Array.isArray(tail) ? tail : [tail]).flatMap(line => String(line).split('\n'));

/**
 * 畫面上一行 → 比對結果行用的文字：行內的控制字元換成空白；TUI 畫框線時行首、行尾會帶 `│` 與空白，行首也可能是縮排或 Claude Code 的 bullet
 * （`●`、`⏺`、`⎿`），先去掉；行首框線之後再出現的 `│` 起是 Orca 分頁的側欄（`│…s/pilot-after-merge.md[ ask ]`），連同前面的空白一起去掉。
 * 同一個結果行在 `--screen` 與累積輸出（scrollbackMatch）裡側欄尾巴不同，不去掉時 resume 記下的舊結果行比對不到（#643 第 1 項）。
 * pilot-batch 記 `resumed:` 行與讀它時也經這裡，舊檔裡帶側欄尾巴的 resumed 行照樣認得。
 */
export const resultText = raw => String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/^[\s│●⏺⎿]+/, '').replace(/\s*│.*$/, '').trimEnd();

/**
 * STOP 的 cause 整段只是一個角括號佔位符（`<原因>`，後面可接 `。` 或 `.`）：這是 pilot-dispatch --unit 送進分頁的 prompt 裡的範本
 * （`…停下時最後一行印 STOP req-7 <原因>。`，TUI 折行後單獨成一行），不是 worker 印的結果（#888）。
 * 以 `<` 開頭卻沒有收尾的 `>` 也是：折行把佔位符切成兩行（`<原`，下一行 `因>。`）。
 * cause 另有文字（`claimed <coordinator>`、`需要人決定 <選項>`）時照常是結果。
 */
const PLACEHOLDER_CAUSE = /^<(?:[^<>]*>[。.]?|[^>]*)$/;

/**
 * terminal 畫面裡最後一個結果行 `DONE <n> <sha>` 或 `STOP <n> <cause>`（Probe 的 WORKER 與 pilot-watch.mjs 共用這一份，#355）。
 * `n` 缺省時任何號碼都算。畫面行先經 resultText 去掉框線、bullet 與側欄；提示列略過，tail 先經 screenLines 攤平。
 * cause 是佔位符（PLACEHOLDER_CAUSE）的 STOP 不算，繼續往上找前一個結果行。
 * 傳回 { line（resultText 後的整行）, kind（DONE｜STOP）, n, value（sha 或 cause） }，沒有時 null。
 */
export function resultMatch(tail, n) {
  // 缺省時也認請求 unit 的 `req-<n>`（#590，pilot-dispatch --unit）。
  const number = n === undefined ? '(\\d+|req-\\d+)' : `(${n})`;
  const done = new RegExp(`^DONE ${number} ([0-9a-f]{7,40})$`);
  const stop = new RegExp(`^STOP ${number} (.+)$`);
  for (const raw of screenLines(tail).reverse()) {
    if (PROMPT_CHROME.test(raw)) continue;
    const line = resultText(raw);
    const match = line.match(done) ?? line.match(stop);
    if (!match) continue;
    const kind = line.startsWith('DONE') ? 'DONE' : 'STOP';
    if (kind === 'STOP' && PLACEHOLDER_CAUSE.test(match[2])) continue;
    return { line, kind, n: match[1], value: match[2] };
  }
  return null;
}

/**
 * worker 在 DONE 之前印的 `POSTLAND <n> <command>`（#502：候選落地後要立刻跑一次的指令），框線、bullet、提示列同 resultMatch 處理。
 * 從畫面底部往上讀：最底下的結果行是 DONE 時跳過它繼續讀，碰到下一個結果行（resume 前的舊結果）就停；最底下的是 STOP 時傳回空陣列。
 * 畫面上沒有 DONE（from-state）時讀到第一個結果行為止。依畫面順序傳回指令，去重。
 */
export function postlandCommands(tail, n) {
  const commands = [];
  let done = false;
  for (const raw of screenLines(tail).reverse()) {
    if (PROMPT_CHROME.test(raw)) continue;
    const result = resultMatch([raw], n);
    if (result) {
      if (result.kind === 'DONE' && !done) { done = true; continue; }
      break;
    }
    const line = resultText(raw);
    const command = line.match(new RegExp(`^POSTLAND ${n} (.*\\S)$`))?.[1].trim();
    if (command && !commands.includes(command)) commands.unshift(command);
  }
  return commands;
}

/** 這個 worker 的結果行，去掉號碼：`DONE <sha>`、`STOP <cause>`，沒有時、或最後一個結果行（去框線後的整行）就是 `ignore` 時 null。 */
export function resultLine(tail, n, ignore) {
  const match = resultMatch(tail, n);
  return match && match.line !== ignore ? `${match.kind} ${match.value}` : null;
}

/** 畫面上 worker 還在工作（spinner 或 `esc to interrupt`）。 */
export const workingScreen = tail => screenLines(tail).some(line => line.includes('esc to interrupt') || SPINNER.test(line));

/** 只有框線（`╭─╮`、`╌╌╌`）或空白的行。 */
const BORDER_ONLY = /^[\s─━│┃╭╮╰╯╌╍┄┅┈┉═]*$/u;

/**
 * 畫面底部是 Claude Code 的權限確認框時傳回要確認的摘要，否則 null（#719：#637 worker 停在編輯記憶檔的確認框，Probe 只在 stuck-after 後印 STUCK）。
 * 確認框要在畫面最底：由下往上略過框線與空白行，第一行是 `Esc to cancel…`，往上（最多 12 行，容得下換行的選項）有 `1.` 起的選項行，
 * 再往上是 `Do you want …?`；中間有 spinner 或 `esc to interrupt` 就不算。只在上方或捲動歷史裡出現過的 `Do you want` 不算。
 * 摘要：問句往上到前一個提示列或 spinner 之間有 `Claude requested permissions to <動作> <路徑> which is a sensitive file` 時是 `<動作> <路徑>`，
 * 有 `Bash command` 標題時是它下一個非空行（指令），都沒有時是問句去掉 `Do you want to` 與問號；超過 160 字截斷。
 */
export function permissionPrompt(tail) {
  const rows = screenLines(tail).map(resultText);
  let i = rows.length - 1;
  while (i >= 0 && (BORDER_ONLY.test(rows[i]) || rows[i].startsWith('⏵⏵'))) i--;
  if (i < 0 || !/^Esc to cancel\b/i.test(rows[i])) return null;
  const working = row => row.includes('esc to interrupt') || SPINNER.test(row);
  let option = false;
  let question = -1;
  for (let j = i - 1; j >= Math.max(0, i - 12); j--) {
    if (working(rows[j])) return null;
    if (/^Do you want\b.*\?$/.test(rows[j])) { question = j; break; }
    if (/^(?:❯\s*)?\d+\.\s+\S/.test(rows[j])) option = true;
  }
  if (question < 0 || !option) return null;
  let summary = rows[question].replace(/^Do you want (?:to )?/, '').replace(/\?$/, '').trim();
  for (let j = question - 1; j >= 0; j--) {
    const row = rows[j];
    if (working(row) || /^(?:✻|⏵⏵)/.test(row) || row === '❯') break;
    const sensitive = row.match(/^Claude requested permissions to (\S+) (.+?) which is a sensitive file\b/);
    if (sensitive) { summary = `${sensitive[1]} ${sensitive[2]}`; break; }
    if (/^Bash command$/.test(row)) {
      const command = rows.slice(j + 1, question).find(next => next.trim() && !BORDER_ONLY.test(next));
      if (command) summary = command.trim();
      break;
    }
  }
  return summary.length > 160 ? `${summary.slice(0, 159)}…` : summary;
}

/** scrollbackMatch 往回讀的累積輸出行數。 */
const SCROLLBACK_LINES = 2000;

/**
 * 畫面上沒有結果行、畫面也不是工作中時，往回讀累積輸出（`terminal read` 不帶 `--screen`，含捲出畫面的行）找最後一個結果行，同 resultMatch（#537：
 * watcher 啟動前 `DONE <n> <sha>` 已捲出 40 行的畫面，Probe 與 watch 都報 RUNNING，分頁標題卻已是 `待關閉｜`）。
 * 工作中不讀：每輪多一次讀取沒有用，worker 還沒寫結果行。找到時多帶 tail（讀到的累積輸出），pilot-watch.mjs 從同一份讀 DONE 之前的 POSTLAND（#502）。
 */
export async function scrollbackMatch(ctx, handle, n) {
  const { terminal } = await orca(ctx, 'terminal', 'read', '--terminal', handle, '--limit', String(SCROLLBACK_LINES));
  const tail = screenLines(terminal?.tail);
  const match = resultMatch(tail, n);
  return match && { ...match, tail };
}

/** pilot-watch.mjs 記結果行的目錄（`.scratch/pilot/` 底下）與檔案：一個 handle 一個檔，內容 `<ISO 時間> <結果行>`（#413）。 */
export const RESULTS_DIR = 'results';
export const resultFile = (pilot, handle) => join(pilot, RESULTS_DIR, handle.replace(/[^\w.-]/g, '_'));

/** watch 讀到 batch 成員的結果行時記下（覆寫同一個 handle 先前的記錄）。 */
export function recordResult(pilot, handle, line, at = new Date()) {
  mkdirSync(join(pilot, RESULTS_DIR), { recursive: true });
  writeFileSync(resultFile(pilot, handle), `${at.toISOString()} ${line}\n`);
}

/**
 * watch 記下的這個成員的結果，去掉號碼（同 resultLine）；沒有記錄、號碼不符、是 resumed 記下的舊結果行，
 * 或時間不晚於成員列的 started 與最後一次 resumed（記的是前一次派工或 resume 前的結果）時 null。
 */
export function savedResult(pilot, member) {
  // handle 空是 --unit 正在派的預留列（#590）：resultFile 會解析成 results 目錄本身。
  if (!member.handle) return null;
  const file = resultFile(pilot, member.handle);
  if (!existsSync(file)) return null;
  const [, time, line] = readFileSync(file, 'utf8').trim().match(/^(\S+) (.+)$/) ?? [];
  const at = Date.parse(time);
  if (Number.isNaN(at)) return null;
  const since = [member.started, member.resumedAt].map(value => Date.parse(value)).filter(value => !Number.isNaN(value));
  if (!since.length || since.some(value => at <= value)) return null;
  return resultLine([line], member.n, member.resumed);
}

// worker checkpoint 的預設路徑在 lib/pilot-store.mjs（pilot-land 也讀），這裡轉出給 pilot-watch 等既有的 import。
export { WORKER_STATE };

/**
 * 分頁已結束卻沒有結果行時，從 worker 的 checkpoint 讀結果（#466 第 2 項，investing#445）：checkpoint 記的 candidate（lib/pilot-store.mjs 的
 * checkpointCandidate：最後的 `State: done, candidate <sha>` 行，或第一格是成員號碼、`candidate`／`done` 格後面是 SHA 的表格列，#743）
 * 等於成員 worktree 的 HEAD（前綴相符）時傳回完整的 HEAD。worktree 目錄已不在時（#943，investing#970：worktree 被刪、分支還在）
 * 改比主 checkout `checkout` 裡成員分支（成員列的 branch 欄）的 tip，相符時傳回完整的 tip；checkpoint 要在 worktree 外（`--worker-state`）才讀得到。
 * 其他情況（檔案不在、worktree 與分支都不在或沒給 checkout、最後的 State 不是 done、worker 之後又 commit 了）傳回 undefined。
 */
export function stateResult(member, pattern = WORKER_STATE, checkout) {
  if (!member.worktree) return undefined;
  const present = existsSync(member.worktree);
  const branch = member.branch ?? '';
  if (!present && (!checkout || !branch)) return undefined;
  const text = readWorkerCheckpoint(member, pattern);
  const sha = text === undefined ? undefined : checkpointCandidate(text, member.n);
  if (!sha) return undefined;
  const tip = present ? git(member.worktree, 'rev-parse', '--verify', '-q', 'HEAD') : git(checkout, 'rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`);
  const full = tip.status === 0 ? tip.stdout.trim() : '';
  return full && full.startsWith(sha) ? full : undefined;
}

/** workerState 的狀態行 → { kind（DONE｜STOP）, sha（DONE 的 SHA，不含後面的 `from-state`）, cause }；不是結果時 {}。 */
export function workerResult(state) {
  const [, kind, value] = state.match(/^(DONE|STOP) (.+)$/) ?? [];
  if (!kind) return {};
  return kind === 'DONE' ? { kind, sha: value.split(' ')[0] } : { kind, cause: value };
}

/**
 * 一個 running 成員的狀態行（不含 `WORKER <n> ` 前綴）。`ctx.cli` 缺省時（沒有 ORCA_CLI_COMMAND）讀不到 terminal。
 * `saved` 是 savedResult 的結果：畫面上沒有結果行（讀不到、terminal 已結束、還在跑）時以它為準（#413）。
 * terminal 已結束、畫面與 saved 都沒有結果行時再讀 worker checkpoint（stateResult，路徑 `ctx.workerState`），讀到時是 `DONE <sha> from-state`（#466）；
 * worktree 已不在時比 `ctx.checkout`（主 checkout）裡成員分支的 tip（#943）。
 */
export async function workerState(ctx, member, now = Date.now(), saved = null) {
  // handle 空的 running 列是 --unit 正在派的預留列（#590）：還沒有分頁可讀，當作工作中。
  if (!member.handle) return 'dispatching';
  if (!ctx.cli) return saved ?? 'STUCK no-orca';
  let terminal;
  try {
    terminal = (await orca(ctx, 'terminal', 'read', '--terminal', member.handle, '--screen')).terminal ?? {};
  } catch (error) {
    return saved ?? (ORCA_UNAVAILABLE.test(error.message) ? `ORCA_UNAVAILABLE ${error.message.trim()}` : `STUCK orca ${error.message}`);
  }
  // resume 當下畫面最後一個結果行（成員的 resumed，#356）還是最後一個時不算：那是 resume 前的舊結果。
  const result = resultLine(terminal.tail ?? [], member.n, member.resumed);
  if (result) return result;
  if (saved) return saved;
  // 停在權限確認框（#719）：不等 stuck-after、不讀累積輸出；照 running 算容量、--apply 不寫。
  const prompt = terminal.status === 'exited' ? null : permissionPrompt(terminal.tail);
  if (prompt) return `PROMPT ${prompt}`;
  if (!workingScreen(terminal.tail)) {
    try {
      const match = await scrollbackMatch(ctx, member.handle, member.n);
      if (match && match.line !== member.resumed) return `${match.kind} ${match.value}`;
    } catch { /* 讀不到累積輸出時照畫面判斷 */ }
  }
  if (terminal.status === 'exited') {
    const sha = stateResult(member, ctx.workerState, ctx.checkout);
    return sha ? `DONE ${sha} from-state` : 'STUCK exited';
  }
  const started = Date.parse(member.started);
  if (Number.isNaN(started)) return `STUCK checkpoint started ${member.started}`;
  const limit = member.stuckAfter.match(/^(\d+)m$/)?.[1];
  if (!limit) return `STUCK checkpoint stuck-after ${member.stuckAfter}`;
  const minutes = Math.floor((now - started) / 60000);
  if (minutes <= Number(limit)) return `RUNNING ${minutes}`;
  // 超過 stuck-after 時先看 worker 自己記的排程等待（#849）：未過期就不是卡住，過期或沒寫照舊往下判。
  const waiting = waitingUntil(readWorkerCheckpoint(member, ctx.workerState), now);
  if (waiting) return waiting;
  // 再看全機重型檢查 slot（#644 第 3 項）：worker 的 pre-commit、bin/check 在排隊或正在跑時不是卡住。
  const slot = await heavySlotState(member.worktree, now);
  if (slot) return slot;
  // 仍在前進（#1001）只是慢；進展不能無限期延後 STUCK，超過上限就不再看。
  const source = minutes <= Number(limit) * SLOW_LIMIT_FACTOR ? progressSource(ctx, member, started, now) : undefined;
  return source ? `SLOW ${minutes} ${source}` : `STUCK stuck-after ${minutes}`;
}

/** checkpoint 或 commit 在這段時間內更新過才算進展（#1001）。 */
const PROGRESS_WINDOW_MS = 30 * 60_000;
/** 已跑時間超過 stuck-after 的這個倍數後，有進展也印 STUCK（#1001）。 */
const SLOW_LIMIT_FACTOR = 2;

/** 超過 stuck-after 的成員最近的進展來源：`checkpoint`、`commit`、`check`，依序取第一個；讀不到的來源當沒有進展，都沒有時 undefined（#1001）。 */
function progressSource(ctx, member, started, now) {
  const recent = time => now - time <= PROGRESS_WINDOW_MS;
  if (recent(checkpointTime(member, ctx.workerState))) return 'checkpoint';
  // 剛從新的 base 開出、還沒有自己的 commit 時，tip 早於 started，不算。
  const committed = commitTime(ctx.checkout ?? member.worktree, member.branch);
  if (committed > started && recent(committed)) return 'commit';
  return checkRunning(member.worktree) ? 'check' : undefined;
}

/** worker checkpoint 的修改時間（毫秒）；讀不到時 NaN。 */
function checkpointTime(member, pattern) {
  try {
    return statSync(workerCheckpointPath(member, pattern)).mtimeMs;
  } catch {
    return NaN;
  }
}

/** 本機分支最新 commit 的時間（毫秒，committer date）；讀不到時 NaN。 */
function commitTime(repo, branch) {
  if (!repo || !branch) return NaN;
  const result = git(repo, 'log', '-1', '--format=%ct', `refs/heads/${branch}`, '--');
  return result.status === 0 && result.stdout.trim() ? Number(result.stdout) * 1000 : NaN;
}

/**
 * ps 的命令列是不是專案的完整檢查：直接執行、或由 shell 執行 `bin/check`、`scripts/check.sh`（前面可有路徑，後面可有參數）。
 * 檢查指令要在執行檔或 shell 腳本的位置：agent、language server 的參數與 `bash -c '…bin/check…'` 只是提到它，不算，否則停住的 worker 永遠有進展。
 */
const CHECK_COMMAND = /^(?:(?:\S*\/)?(?:ba|z|da|k)?sh\s+(?:-(?!\S*c)\S+\s+)*)?(?:\S*\/)?(?:bin\/check|scripts\/check\.sh)(?:\s|$)/;
const PROCESS_READ = { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] };

/** 成員 worktree（或它底下）有還活著的完整檢查；行程清單或 cwd 讀不到時 false。 */
function checkRunning(worktree) {
  if (!worktree || !isAbsolute(worktree)) return false;
  let root;
  try {
    // 行程的 cwd 是解開 symlink 的路徑（macOS 的 /tmp、/var）。
    root = realpathSync(worktree);
  } catch {
    return false;
  }
  const ps = spawnSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='], PROCESS_READ);
  if (ps.status !== 0) return false;
  const pids = ps.stdout.split('\n').map(line => line.match(/^\s*(\d+)\s+(.*)$/)).filter(match => match && CHECK_COMMAND.test(match[2])).map(match => match[1]);
  return processCwds(pids).some(cwd => cwd === root || cwd.startsWith(`${root}${sep}`));
}

/** 這些行程的 cwd：有 /proc 時讀它，讀不到的（macOS 沒有 /proc）改用 lsof；都讀不到的略過。 */
function processCwds(pids) {
  const cwds = [];
  const rest = [];
  for (const pid of pids) {
    try {
      cwds.push(readlinkSync(`/proc/${pid}/cwd`)); // portability-ok: 沒有 /proc（macOS）時改用 lsof
    } catch {
      rest.push(pid);
    }
  }
  if (!rest.length) return cwds;
  // 其中一個 pid 已結束時 lsof 也 exit 1，但其餘的照印：只看輸出。
  const lsof = spawnSync('lsof', ['-a', '-d', 'cwd', '-p', rest.join(','), '-Fpn'], PROCESS_READ);
  return [...cwds, ...(lsof.stdout ?? '').split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1))];
}

/**
 * Claude Code 正在分頁前景的畫面（#590）：最後一個非空行是輸入框下方的 `⏵⏵` 模式列或 `? for shortcuts`，或工作中的 `esc to interrupt`。
 * 只看最後一行：shell 提示上方可能殘留舊的 banner 或含版本字串的錯誤訊息；`❯` 也是常見 shell 主題的提示符，不算。
 * G22 的分頁只有 bash，tui-idle 照樣成立，brief 送進 shell 變成 command not found。
 */
const CLAUDE_FOOTER = /^[\s│]*(?:⏵⏵|\? for shortcuts)|esc to interrupt/;
export const claudeOnScreen = tail => CLAUDE_FOOTER.test(screenLines(tail).filter(line => line.trim()).at(-1) ?? '');

/** Orca 回的 worktree 路徑是不是 `path`：WSL 上是 `\\wsl.localhost\<distro>\…` 的 UNC，反斜線換成斜線後比尾段。 */
export function sameWorktreePath(orcaPath, path) {
  const posix = String(orcaPath ?? '').replace(/\\/g, '/');
  return posix === path || (posix.startsWith('//') && path.startsWith('/') && posix.endsWith(path));
}

/** 成員的 worktree 目錄：`present`、`gone`（確定不存在）或 `unknown`（不是絕對路徑，或讀取失敗的原因不是不存在，例如沒有權限）。 */
export function worktreePresence(worktree) {
  if (!isAbsolute(worktree ?? '')) return 'unknown';
  try {
    statSync(worktree);
    return 'present';
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'gone' : 'unknown';
  }
}

/** `terminal read --screen` 的 terminal 是不是 agent session：還沒結束，而且畫面是 Claude Code（claudeOnScreen）或它的權限確認框。 */
export const agentScreen = ({ status, tail } = {}) => status !== 'exited' && (claudeOnScreen(tail) || permissionPrompt(tail) !== null);

/** handle 已失效（分頁不在，或重開機後換了 handle）的 Orca 錯誤。 */
export const HANDLE_STALE = 'terminal_handle_stale';

/**
 * worktree 裡唯一的 agent 分頁（#994：重開機後 Orca 把 handle 全部換掉）：`terminal list` 裡路徑相符的分頁逐一讀畫面，剛好一個是 agent 時傳回 `{ handle }`。
 * 分不出來時傳回 `{ reason }`，不猜：`no-agent`、`many-agents`、`unreadable-tab`（有分頁讀不到，不能確定只有一個），
 * 後面各接 ` <handle>=<agent|shell|exited|unreadable>`；清單讀不到是 `list <錯誤>`，清單不完整是 `list truncated`。
 */
export async function locateAgent(ctx, worktree) {
  let list;
  try {
    list = await orca(ctx, 'terminal', 'list', '--worktree', `path:${worktree}`);
  } catch (error) {
    return { reason: `list ${error.message}` };
  }
  if (list.truncated) return { reason: 'list truncated' };
  const tabs = [];
  for (const { handle, worktreePath } of list.terminals ?? []) {
    if (!sameWorktreePath(worktreePath, worktree)) continue;
    try {
      const { terminal = {} } = await orca(ctx, 'terminal', 'read', '--terminal', handle, '--screen');
      tabs.push({ handle, kind: terminal.status === 'exited' ? 'exited' : agentScreen(terminal) ? 'agent' : 'shell' });
    } catch (error) {
      // 清單還列著、讀取時已不在的分頁不是候選。
      if (error.message !== HANDLE_STALE) tabs.push({ handle, kind: 'unreadable' });
    }
  }
  const agents = tabs.filter(({ kind }) => kind === 'agent');
  const reason = agents.length > 1 ? 'many-agents' : tabs.some(({ kind }) => kind === 'unreadable') ? 'unreadable-tab' : agents.length ? '' : 'no-agent';
  return reason ? { reason: [reason, ...tabs.map(({ handle, kind }) => `${handle}=${kind}`)].join(' ') } : { handle: agents[0].handle };
}

/** 指令引數：含 shell 會解讀的字元時加單引號（路徑可能有空格）。 */
const shellArg = value => (/^[\w./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);

/** handle 失效的 running 成員的狀態行（#994，不含 `WORKER <n> ` 前綴）：前兩種帶下一步指令，分不出來時只印原因與候選。 */
async function staleState(ctx, checkout, key, member) {
  const command = (...args) => `→ node scripts/pilot-batch.mjs ${[checkout, ...args].map(shellArg).join(' ')}`;
  const presence = worktreePresence(member.worktree);
  if (presence === 'gone') return `STUCK worktree-gone ${member.worktree} ${command('gone', key, member.n)}`;
  const { handle, reason } = presence === 'present' ? await locateAgent(ctx, member.worktree) : { reason: `worktree unknown ${member.worktree}` };
  return handle ? `STUCK stale-handle ${handle} ${command('rehandle', key, member.n, handle)}` : `STUCK orca ${HANDLE_STALE} ${reason}`;
}

/** 這個 workerState 的成員算不算在跑（佔容量）：讀到 DONE／STOP、terminal 已結束（STUCK exited，#408）的不算，其他都算。 */
const occupies = state => !workerResult(state).kind && state !== 'STUCK exited';

/** 開著的 batch 裡 state 是 running 的成員，各帶所在 batch 的 `key`（每次呼叫都重讀 checkpoint）。 */
const runningRows = pilot => batchFiles(pilot).flatMap(file => {
  const { current, members } = parseBatch(readFileSync(join(pilot, file), 'utf8'));
  return /^closed\b/.test(current) ? [] : members.filter(m => m.state === 'running').map(m => ({ ...m, key: batchKey(file) }));
});
/** 成員的這一輪工作：started 與 resumedAt 也算，等待期間被 resume 的成員沿用同一個 handle，前一輪的判斷不能套到新的一輪。 */
const turnId = m => [m.n, m.handle, m.started, m.resumedAt].join(' ');

/** 等完 Orca 之後重讀一次才數的在跑成員：running 列扣掉這一輪讀到不佔機器的（`idle`，turnId 的 Set）與等待期間 watch 已存下結果的。 */
const occupyingRows = (pilot, idle) => runningRows(pilot).filter(m => !idle.has(turnId(m)) && !savedResult(pilot, m));

/**
 * 這個 repo 實際在跑的成員數，判準同 Probe 的 --capacity（pilot-batch 的 rehandle、gone 改列後更新帳本，#994）。
 * `ctx.signal` 中止後讀不回來的成員照讀不到算在跑。讀 terminal 要等，讀完再重讀一次 checkpoint 才數：等待期間派出或收掉的列照最新的算，還沒讀過的 running 列算在跑。
 */
export async function countRunning(ctx, checkout) {
  const pilot = join(checkout, '.scratch/pilot');
  const idle = new Set();
  for (const member of runningRows(pilot)) if (!occupies(await workerState({ ...ctx, checkout }, member, Date.now(), savedResult(pilot, member)))) idle.add(turnId(member));
  return occupyingRows(pilot, idle).length;
}

// `waiting-until` 的值：ISO 8601 的日期加時間（時區可省，省略時照 Date.parse 當本地時間）。
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

/**
 * worker checkpoint 最後一行 `waiting-until: <ISO 時間>`（冒號可省，行首可有 `- `／`* `，#849）：worker 照決策等排程時點時寫，恢復工作時寫 `none` 清掉。
 * 時間還沒到時傳回 `WAITING until <原值>`；值解析不了（不是 `none` 也不是 ISO 時間）時傳回 `STUCK checkpoint waiting-until <值>`；
 * 已過期、`none`、沒有這一行或讀不到檔時 undefined，照舊判斷。
 */
export function waitingUntil(text, now = Date.now()) {
  const values = [...(text ?? '').matchAll(/^[ \t]*(?:[-*][ \t]+)?waiting-until:?[ \t]+(\S.*?)[ \t]*\r?$/gm)];
  const value = values.at(-1)?.[1];
  if (value === undefined || value === 'none') return undefined;
  const until = ISO_TIME.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(until)) return `STUCK checkpoint waiting-until ${value}`;
  return until > now ? `WAITING until ${value}` : undefined;
}

/**
 * 成員 worktree 在 heavy-slot.mjs 的持有者或排隊者裡時（cwd 是 worktree 或它底下的目錄）傳回 `SLOT_HELD <已持有秒數>` 或 `SLOT_WAIT <已等秒數>`，
 * 都有時以持有者為準，多個時取最久的；沒有時 undefined。heavy-slot.mjs 不在旁邊（它跟 pilot-land.mjs、land.mjs 一起複製，probe 不帶它）、
 * 沒有 perl、讀不到時也是 undefined，照舊判 STUCK。slot 目錄與 slot 數照 heavy-slot.mjs 的規則（$HEAVY_CHECK_DIR、$HEAVY_CHECK_SLOTS）。
 */
export async function heavySlotState(worktree, now = Date.now()) {
  if (!worktree || !isAbsolute(worktree)) return undefined;
  const slotScript = new URL('./heavy-slot.mjs', import.meta.url);
  if (!existsSync(slotScript)) return undefined;
  let slots;
  try {
    const { readSlots, slotCount, slotDir } = await import(slotScript.href);
    slots = readSlots({ dir: slotDir(), slots: slotCount() ?? 2 });
  } catch {
    return undefined;
  }
  const root = resolve(worktree);
  const inside = cwd => typeof cwd === 'string' && (resolve(cwd) === root || resolve(cwd).startsWith(`${root}${sep}`));
  const seconds = entries => Math.max(...entries.map(entry => Math.max(0, Math.floor((now - Date.parse(entry.since)) / 1000)) || 0));
  const holders = slots.holders.filter(holder => inside(holder.cwd));
  if (holders.length) return `SLOT_HELD ${seconds(holders)}`;
  const waiters = slots.waiters.filter(waiter => inside(waiter.cwd));
  return waiters.length ? `SLOT_WAIT ${seconds(waiters)}` : undefined;
}

/**
 * 還沒進 origin/<主分支> 的 `merged` batch：Push gate 的前提是整合分支的 tip 等於最後一次 Regression SHA。
 * 符合時 coordinator 從 Push gate 第 1 步接著做；Integrate 之後又有 commit、沒有 regression 行，
 * 或最後一行 regression 的 exit 不是 0、沒寫 exit 時（#130：exit 1 被誤判為通過、ff 進了整合分支），直接推會送出沒驗過的內容。
 * `pushing` 是還活著的 push 鎖（landingHolder）時，符合的 batch 印 PUSHING 而不是 RESUME_PUSH（#693：push 還在跑，不必從第 1 步重做）；
 * tip 不符的也印 PUSHING（#1007：已推的 batch 在 sync-main 後保留舊 regression 行，push 期間印 NOT_IN_MAIN 會被當成要回報人）。
 * no-regression、regression-failed 不受 push 鎖影響。
 */
function mergedNotInMain(checkout, integration, key, regression, regressionExit, pushing) {
  const regressionSha = regression && rev(checkout, `${regression}^{commit}`);
  if (!regressionSha) return `NOT_IN_MAIN ${key} no-regression`;
  if (regressionExit !== '0') return `NOT_IN_MAIN ${key} regression-failed ${regressionExit ?? 'none'}`;
  const tip = rev(checkout, `refs/heads/${integration}`);
  if (pushing) return `PUSHING ${key} pid=${pushing.pid} out=${pushing.out}`;
  if (tip !== regressionSha) return `NOT_IN_MAIN ${key} tip ${tip.slice(0, 7) || 'none'}`;
  return `RESUME_PUSH ${key}`;
}

/**
 * `--apply`：把這一輪讀到的結果寫回成員列。重讀檔案，只認號碼相同、state 還是 running、結果帶 handle 時 handle 也相同的那一列（#590），
 * 以 `|` 切開後只換 state 與 candidate 兩格（其他格與其他行的 byte 都不動）；DONE 寫 `done` 與 SHA，STOP 寫 `stop`、candidate 不動。
 * 寫完再讀一次比對，傳回沒寫進去的 APPLY_MISS 行（手寫 sed 對不到列時沒有輸出也沒報錯，coordinator 的 retro）。
 * 讀改寫在 checkpoint 鎖內（#345）；等到逾時傳回 `CHECKPOINT_LOCKED …` 一行，不寫檔。
 */
export function applyResults(file, key, results) {
  const misses = [];
  const written = [];
  const locked = lockedLine(() => updateCheckpoint(file, text => {
    const lines = text.split('\n');
    // 請求 batch 的成員號碼是標題的 `req-<n>`，列上的 Issue 欄是 `-`（#590）；鎖內重讀的標題才算，別的 req key 不寫。
    const requestKey = requestBatchKey(text);
    for (const { n, state, sha, handle } of results) {
      // 帶 handle 時列的 handle 要相同（#590：舊分頁的結果不寫進 --unit 重派的預留列或新分頁的列）。
      const rows = lines.flatMap((line, i) => {
        const cells = tableCells(line);
        return cells.length >= 8 && (cells[0] === n || (cells[0] === '-' && requestKey !== undefined && n === requestKey)) && cells[6] === 'running'
          && (handle === undefined || cells[3] === handle) ? [i] : [];
      });
      if (rows.length !== 1) { misses.push(`APPLY_MISS ${key} ${n} rows ${rows.length}`); continue; }
      // `split('|')` 的第 0 段是行首 `|` 之前的空字串，所以 tableCells 的第 6、7 格（state、candidate）在這裡是第 7、8 段。
      const parts = lines[rows[0]].split('|');
      parts[7] = ` ${state} `;
      if (sha) parts[8] = ` ${sha} `;
      lines[rows[0]] = parts.join('|');
      written.push({ n, state, sha });
    }
    return written.length ? lines.join('\n') : undefined;
  }));
  if (locked) return locked;
  if (!written.length) return misses;
  const { members } = parseBatch(readFileSync(file, 'utf8'));
  for (const { n, state, sha } of written) {
    if (!members.some(m => m.n === n && m.state === state && (!sha || m.candidate === sha))) misses.push(`APPLY_MISS ${key} ${n} verify`);
  }
  return misses;
}

/** 成員這一輪的 state：還記成 running 的列以這一輪剛讀到的 DONE／STOP（`results`）為準。 */
const stateNow = (m, results) => (m.state === 'running' && results.find(r => r.n === m.n)?.state) || m.state;

/**
 * dispatched batch 的 stage 判斷（#163）。`active` 是沒有 moved 的成員，`results` 是這一輪剛讀到的 DONE／STOP（還記成 running 的列以它為準）。
 * 還有 running 時不印；每個成員都 done 印 STAGEABLE；有 done 也有其他狀態（stop、parked）印 MOVE <key> <其他成員…>，先移走它們才 stage；
 * 其他成員裡有 batch key 那張時改列 done 的成員（pilot-batch 不能把 key 移出自己的 batch，#357）；
 * 沒有 done 印 PARKED <key> <n…>（pilot-land 對它只會 STOP member）。
 * `held`（heldIssues 的結果，#367）裡的 done 成員各先印 `HELD <n> <gate id>`，有 `held:` 行的（pilot-batch hold，#1059）印 `HELD <n> <原因>`，有 HELD 時不印 STAGEABLE；MOVE 照印（PARKED 沒有 done 成員，不會有 HELD）。
 */
export function stageLines(key, active, results, held = new Map()) {
  const states = active.map(m => ({ n: m.n, state: stateNow(m, results), why: held.get(m.n) ?? m.heldReason }));
  if (!states.length || states.some(m => m.state === 'running')) return [];
  const heldLines = states.filter(m => m.state === 'done' && m.why).map(m => `HELD ${m.n} ${m.why}`);
  const others = states.filter(m => m.state !== 'done').map(m => m.n);
  if (!others.length) return heldLines.length ? heldLines : [`STAGEABLE ${key}`];
  if (others.length === states.length) return [`PARKED ${key} ${others.join(' ')}`];
  // pilot-batch.mjs 不能把 batch key 那張移出自己的 batch（same-batch，#357）：它沒 done 時改列可以移走的 done 成員。
  const movable = others.includes(key) ? states.filter(m => m.state === 'done').map(m => m.n) : others;
  return [...heldLines, `MOVE ${key} ${movable.join(' ')}`];
}

/**
 * `CONFIRM_OPEN <n> <筆數>`（#881）：done 的成員（`results` 裡這一輪剛讀到 DONE 的也算）的 issue-run checkpoint 有 `[confirm]` ruling、
 * `gated`（gateIssues 的結果）卻沒有 gate 指向它時各一行，依成員列順序；判讀是 lib/pilot-store.mjs 的 unaskedConfirms，
 * 和 pilot-land 的 `STOP operator-questions <n> <筆數>` 同一份、同一個筆數。只提示，不改 STAGEABLE 等其他行。
 */
export function confirmOpenLines(active, results, gated, pattern = WORKER_STATE) {
  return unaskedConfirms(active.filter(m => stateNow(m, results) === 'done'), gated, pattern).map(({ n, count }) => `CONFIRM_OPEN ${n} ${count}`);
}

/**
 * stop 成員的 blocker 全關了（#357）：開著的 batch 裡 stop 的成員（這一輪剛讀到 STOP 的也算），它的 Issue 有 blocked_by、而且每張（不分 repo）都已關閉時
 * 印 `UNBLOCKED <key> <n>`，依成員列的順序；停的原因另有其他的不印（#765）：成員有 `held:` 行（parseBatch 的 held），或 `gates`（openGates 的結果）
 * 有開著的 gate 的 Issue 欄是 `#<n>`（與 humanNoGateLines 同一個 refs 解析）。`issues` 是 tracker 上開著的 Issue（GraphQL 節點）；gh 失敗時是空的，不印。
 */
export function unblockedLines(key, active, results, issues, gates = []) {
  const gated = new Set(gates.flatMap(({ issue }) => refs(String(issue))));
  const byNumber = new Map(issues.map(issue => [String(issue.number), issue]));
  return active.filter(m => stateNow(m, results) === 'stop' && !m.held && !gated.has(Number(m.n)))
    .filter(m => {
      const blockers = byNumber.get(m.n)?.blockedBy?.nodes ?? [];
      return blockers.length && blockers.every(({ state }) => state === 'CLOSED');
    })
    .map(m => `UNBLOCKED ${key} ${m.n}`);
}

/**
 * 開工後改了範圍（#359，#338 第 3 項）：開著的 batch 裡 done 的成員（這一輪剛讀到 DONE 的也算），它的 Issue 本文最後編輯時間（GitHub 的 lastEditedAt）
 * 晚於成員列的 started 時印 `SCOPE_CHANGED <key> <n> <edited at>`（時間照 tracker 原樣），依成員列的順序：worker 交付的可能是舊範圍，Stage 前要讀改了什麼。
 * started 解析不了、沒編輯過、gh 失敗（`issues` 空）時不印。
 */
export function scopeChangedLines(key, active, results, issues) {
  const byNumber = new Map(issues.map(issue => [String(issue.number), issue]));
  return active.filter(m => stateNow(m, results) === 'done')
    .map(m => ({ n: m.n, started: Date.parse(m.started), edited: byNumber.get(m.n)?.lastEditedAt }))
    .filter(({ started, edited }) => edited && !Number.isNaN(started) && Date.parse(edited) > started)
    .map(({ n, edited }) => `SCOPE_CHANGED ${key} ${n} ${edited}`);
}

/** reg-<key>.log 在這段時間內有寫入，視為 Regression 還在跑（#563）。 */
export const REG_LOG_ACTIVE_MS = 10 * 60_000;

/** `<pilot>/reg-<key>.log` 在 REG_LOG_ACTIVE_MS 內有寫入（pilot-land 的 Regression 邊跑邊寫）；沒有這個檔時 false。 */
export function regLogActive(pilot, key, now = Date.now()) {
  try {
    return now - statSync(join(pilot, `reg-${key}.log`)).mtimeMs < REG_LOG_ACTIVE_MS;
  } catch {
    return false;
  }
}

/**
 * staged batch 的 Regression 判斷（#191）：最後一行 regression 是這個 staged SHA 的 exit 0 才算過（pilot-land 接著做 Integrate，或 hold 擋著），
 * 其他情況（exit 不是 0、沒寫 exit、SHA 是先前那次 stage 的、沒有 regression 行）印 RESTAGE，coordinator 讀 reg-<key>.log 後重跑 pilot-land。
 * SHA 兩邊都可能是縮寫，以前綴比對。
 * `liveLandSha` 是還活著的 pilot-land 留的 `regressing:` 標記 SHA（#361）：這個 staged SHA 還沒有 regression 行、標記是同一個 SHA 時
 * Regression 還在跑，改印 `REGRESSING <key> <staged sha>`（coordinator 等，不重 stage）。
 * `killedLandSha` 是已不在的 pilot-land 留的標記 SHA、reg log 又沒有失敗行（#844）：同樣沒有 regression 行、標記是同一個 SHA 時
 * land 是被中斷（session 收尾殺掉）而不是 Regression 沒過，改印 `RESTAGE <key> regression-killed`。
 * `loadStop`（parseBatch）是負載關卡：exit 75 是 Regression 還沒跑，不是沒過，改印 `RESTAGE <key> slot-timeout`（等檢查名額逾時）或
 * `RESTAGE <key> ci-pending`（CI 在時限內沒跑完）：重跑同一行就好（#1053：印 regression-failed 75 時 coordinator 每次都去查哪裡沒過）。
 */
export function restageLines(key, current, regression, regressionExit, liveLandSha, killedLandSha, loadStop) {
  const staged = current.match(/^staged ([0-9a-f]{7,40})\b/)?.[1];
  if (!staged) return [];
  const sameAsStaged = sha => sha && (sha.startsWith(staged) || staged.startsWith(sha));
  const same = sameAsStaged(regression);
  if (same && regressionExit === '0') return [];
  if (!same && sameAsStaged(liveLandSha)) return [`REGRESSING ${key} ${staged}`];
  if (!same && sameAsStaged(killedLandSha)) return [`RESTAGE ${key} regression-killed`];
  if (same && loadStop) return [`RESTAGE ${key} ${loadStop}`];
  return [`RESTAGE ${key} regression-failed ${(same && regressionExit) || 'none'}`];
}

/** reg log 的失敗行：bin/check 的 `CHECK_FAIL …`、ci-run 的 `CI_FAIL …`（行首）。 */
const REG_LOG_FAILURE = /^(CHECK_FAIL|CI_FAIL)\b/m;

/** `<pilot>/reg-<key>.log` 有失敗行；沒有這個檔時 false，讀不了（權限等）時當成有（#844 review：讀不到不能斷定沒失敗，不印 regression-killed）。 */
export function regLogFailed(pilot, key) {
  const log = join(pilot, `reg-${key}.log`);
  try {
    return REG_LOG_FAILURE.test(readFileSync(log, 'utf8'));
  } catch {
    return existsSync(log);
  }
}

/**
 * 沒關的 batch 裡 `parked after #<m>` 的成員：#m 以 done 留在已經 `closed`（合入並收尾；只差 keep-open 成員沒關單的也算，#1053）的 batch 時印 UNPARK <n>（#163）。
 * #m 被移走的舊 batch（`closed moved`）裡那一列是 moved、batch 關了卻沒合入的那一列是 stop，都不算。
 * `pilot-batch.mjs park --fresh` 記成 `parked after #<m> fresh` 的成員改印 UNPARK_FRESH <n>：它要 fresh 重派，unpark 再 stage 會撞同一個整合衝突（#482）。
 */
export function unparkLines(batches) {
  const closedMembers = new Set(batches.filter(b => /^closed\b/.test(b.current) || b.keptOpen)
    .flatMap(b => b.members.filter(m => m.state === 'done').map(m => m.n)));
  return batches.filter(b => !/^closed\b/.test(b.current)).flatMap(b => b.members)
    .filter(m => closedMembers.has(m.state.match(/^parked after #(\d+)\b/)?.[1]))
    .map(m => `${/^parked after #\d+ fresh$/.test(m.state) ? 'UNPARK_FRESH' : 'UNPARK'} ${m.n}`);
}

/** 跑 fn；checkpoint 鎖等到逾時時傳回 `[CHECKPOINT_LOCKED …]`，其他錯誤照丟（#345：其他 probe 行照印，exit 3）。 */
function lockedLine(fn) {
  try {
    fn();
  } catch (error) {
    if (error instanceof CheckpointLocked) return [error.message];
    throw error;
  }
}

/** `--apply`：已進 origin/<主分支> 的 `merged` batch 改成 `pushed`，SHA 與附註照留（Push gate 印 LANDED 之後沒人寫，coordinator 的 retro）。 */
function applyPushed(file, key) {
  const locked = lockedLine(() => updateCheckpoint(file, text => text.replace(/^(current:[ \t]*)merged\b/m, '$1pushed')));
  if (locked) return locked;
  return /^pushed\b/.test(parseBatch(readFileSync(file, 'utf8')).current) ? [] : [`APPLY_MISS ${key} current verify`];
}

export { changedUnits };

/** 兩組改動重疊的地方：`[{ path, entries }]`；同一個檔有一邊改了整個檔時 entries 是空的，否則是兩邊都改的條目（沒有就不算重疊）。 */
function overlapUnits(a, b) {
  const out = [];
  for (const [path, unit] of a) {
    const other = b.get(path);
    if (!other) continue;
    const entries = unit.whole || other.whole ? [] : [...unit.entries].filter(name => other.entries.has(name));
    if (unit.whole || other.whole || entries.length) out.push({ path, entries });
  }
  return out;
}

/** 重疊的地方一處一筆：同一個檔有一邊改了整個檔時是檔名，否則是兩邊都改的每個條目 `<檔案>:<條目>`（pilot-dispatch 的 STOP overlap 用）。 */
const overlaps = (a, b) => overlapUnits(a, b).flatMap(({ path, entries }) => entries.length ? entries.map(name => `${path}:${name}`) : [path]);

/** 一對的 OVERLAP 行（#176）：`OVERLAP <n> <m|integration> <檔案數> files [**<條目>.**…]`，沒有重疊時 undefined。 */
function overlapLine(n, m, a, b) {
  const found = overlapUnits(a, b);
  if (!found.length) return undefined;
  const entries = [...new Set(found.flatMap(({ entries }) => entries))].map(name => `**${name}.**`);
  return ['OVERLAP', n, m, found.length, 'files', ...entries].join(' ');
}

/** 重疊比對的 base：整合分支，沒有時主分支；兩個都沒有傳回 undefined。 */
const overlapOnto = (checkout, { integration = 'pilot/integration', main = 'main' } = {}) =>
  [`refs/heads/${integration}`, `refs/heads/${main}`].find(ref => rev(checkout, ref));

/** 本機分支的 tip 與它和 `onto` 的 merge-base：`{ tip, base }`；本機沒有這個分支或沒有共同祖先時傳回 undefined，git 失敗時 throw。 */
function branchBase(checkout, onto, branch) {
  const tip = branch && rev(checkout, `refs/heads/${branch}`);
  if (!tip) return undefined;
  const base = git(checkout, 'merge-base', tip, onto);
  if (base.status > 1) throw new Error(`git merge-base ${branch} exit ${base.status}：${base.stderr.trim()}`);
  return base.status ? undefined : { tip, base: base.stdout.trim() };
}

/** 分支已 commit 的內容相對於與 `onto` 的 merge-base 改了哪些檔或條目：`{ base, units }`；本機沒有這個分支或沒有共同祖先時傳回 undefined。 */
function branchUnits(checkout, onto, branch) {
  const found = branchBase(checkout, onto, branch);
  return found && { base: found.base, units: changedUnits(checkout, found.base, found.tip) };
}

/** 開著的 batch（current 不是 closed）裡 running 或 done 的成員列，同一個 Issue 只取第一列。 */
function activeMembers(batches) {
  const seen = new Map();
  for (const { current, members: rows } of batches) {
    if (/^closed\b/.test(current)) continue;
    for (const m of rows) if (['running', 'done'].includes(m.state) && !seen.has(m.n)) seen.set(m.n, m);
  }
  return [...seen.values()].sort((a, b) => Number(a.n) - Number(b.n));
}

/**
 * 開著的 batch（current 不是 closed）裡 running 或 done 的成員分支（只看已 commit 的內容），各自相對於與整合分支的 merge-base 改了哪些檔或條目：
 * 兩個成員改到同一處印 `OVERLAP <n> <m> <檔案數> files [**<條目>.**…]`（號碼小的在前），成員改的地方整合分支自那個 merge-base 以來也改過印
 * `OVERLAP <n> integration <檔案數> files [**<條目>.**…]`。同一對只印一行（#176）：檔案數算兩邊都改的檔，後面列重疊細到條目的那些條目名稱
 * （去重、依出現順序）；本機沒有那個分支的成員略過；沒有整合分支時改用主分支當 base，兩個都沒有就不比。
 */
export function overlapLines(checkout, batches, options = {}) {
  const onto = overlapOnto(checkout, options);
  if (!onto) return [];
  const sorted = activeMembers(batches).map(m => [m.n, branchUnits(checkout, onto, m.branch)]).filter(([, units]) => units);
  const out = [];
  sorted.forEach(([n, a], i) => {
    for (const [m, b] of sorted.slice(i + 1)) out.push(overlapLine(n, m, a.units, b.units));
  });
  const integrationUnits = new Map();
  for (const [n, { base, units }] of sorted) {
    if (!integrationUnits.has(base)) integrationUnits.set(base, changedUnits(checkout, base, onto));
    out.push(overlapLine(n, 'integration', units, integrationUnits.get(base)));
  }
  return out.filter(Boolean);
}

/**
 * 派工前的重疊（pilot-dispatch.mjs，#174）：成員 `n` 的分支 `branch` 和 `<checkout>/.scratch/pilot/` 開著的 batch 裡其他 running、done 成員，
 * 照 overlapLines 的同一套比法兩兩比對。傳回 `[{ m, where: [<檔案>[:<條目>]…] }]`，依號碼排序；本機沒有 `branch`（還沒派過）時是空的。
 */
export function memberOverlaps(checkout, n, branch, options = {}) {
  const onto = overlapOnto(checkout, options);
  const mine = onto && branchUnits(checkout, onto, branch);
  if (!mine) return [];
  const pilot = join(checkout, '.scratch/pilot');
  const batches = batchFiles(pilot).map(file => parseBatch(readFileSync(join(pilot, file), 'utf8')));
  const out = [];
  for (const m of activeMembers(batches)) {
    if (m.n === String(n)) continue;
    const other = branchUnits(checkout, onto, m.branch);
    const where = other ? overlaps(mine.units, other.units) : [];
    if (where.length) out.push({ m: m.n, where });
  }
  return out;
}

const BUDGET_FILE = 'scripts/adapter-size-budget.json';

/** `ref` 上 `path` 的 bytes；沒有這個檔時 0。 */
function blobSize(checkout, ref, path) {
  const result = git(checkout, 'cat-file', '-s', `${ref}:${path}`);
  return result.status === 0 ? Number(result.stdout.trim()) : 0;
}

/**
 * 同時進行的成員共用的檔案大小預算（#398）：預算表是整合分支（沒有時主分支）上的 `scripts/adapter-size-budget.json`
 * （`{ 路徑: bytes }`，check-adapter-size 讀的同一份）。表上每個檔，整合分支的大小加上開著的 batch 裡 running、done 成員各自相對於
 * 與整合分支的 merge-base 的增量（只看已 commit 的內容，縮小的成員也算進去），超過上限時印 `BUDGET <檔案> <合計> <上限> <成員…>`，
 * 成員是讓檔案變大的那些（依號碼排序）。沒有成員改這個檔、沒有預算表、本機沒有成員分支時不印；預算表不是物件或上限不是正整數時 throw。
 */
export function budgetLines(checkout, batches, options = {}) {
  const onto = overlapOnto(checkout, options);
  const text = onto && show(checkout, onto, BUDGET_FILE);
  if (!text) return [];
  const table = JSON.parse(text);
  if (!table || typeof table !== 'object' || Array.isArray(table) || !Object.values(table).every(limit => Number.isInteger(limit) && limit > 0)) {
    throw new Error(`${BUDGET_FILE} 不是 { 路徑: bytes } 物件（上限要是正整數）`);
  }
  const members = activeMembers(batches).map(m => ({ n: m.n, ...branchBase(checkout, onto, m.branch) })).filter(m => m.tip);
  const out = [];
  for (const [path, limit] of Object.entries(table)) {
    let total = blobSize(checkout, onto, path);
    const grew = [];
    let touched = false;
    for (const { n, tip, base } of members) {
      const delta = blobSize(checkout, tip, path) - blobSize(checkout, base, path);
      if (!delta) continue;
      touched = true;
      total += delta;
      if (delta > 0) grew.push(n);
    }
    if (touched && total > limit) out.push(['BUDGET', path, total, limit, ...grew].join(' '));
  }
  return out;
}

/**
 * STAGEABLE batch 的試合併（#376，#338 第 4 項）：done 成員（`active` 的順序，依號碼）的本機分支 tip 兩兩以 lib/merge-tree.mjs 試合併，
 * 有衝突印 `CONFLICT <key> <n> <m> <檔…>`（號碼小的在前）；再拿每個成員試合併整合分支（沒有時主分支）的 tip，有衝突印
 * `CONFLICT <key> <n> integration <檔…>`。檔依路徑排序。本機沒有分支的成員、git 判斷不了（低於 2.38、沒有共同祖先）的那一對略過。
 * 只在印了 STAGEABLE 時呼叫，所以成員都是 done、tip 都已 commit。
 */
export function conflictLines(checkout, key, active, options = {}) {
  const onto = overlapOnto(checkout, options);
  const members = [...active].sort((a, b) => Number(a.n) - Number(b.n))
    .map(m => ({ n: m.n, tip: m.branch && rev(checkout, `refs/heads/${m.branch}`) })).filter(m => m.tip);
  const line = (n, m, files) => (files?.length ? [['CONFLICT', key, n, m, ...files].join(' ')] : []);
  const out = [];
  members.forEach((a, i) => {
    for (const b of members.slice(i + 1)) out.push(...line(a.n, b.n, mergeConflicts(checkout, a.tip, b.tip)));
  });
  if (onto) for (const m of members) out.push(...line(m.n, 'integration', mergeConflicts(checkout, m.tip, onto)));
  return out;
}

/**
 * OVERLAP、CONFLICT 行和同一個 coordinator 上一次 `--apply` 的 Probe 相同時合成一行（#1059：一次 9.4 KB 的輸出裡 92% 是這兩種、每輪都沒變）：
 * `OVERLAP_UNCHANGED <行數>`、`CONFLICT_UNCHANGED <key> <行數>`。上次的內容（sha256）記在 `.scratch/pilot/probe-seen.json`，
 * 以 coordinator 檔的內文認 session：換了 coordinator 就全印。沒有 `--apply` 或沒有登記 coordinator 時一律全印（要看全部就不帶 `--apply` 再跑一次）。
 */
function unchangedLines(pilot, apply) {
  const session = apply ? readStore(pilot, 'coordinator').trim() : '';
  if (!/^pid \d+/.test(session)) return { overlaps: lines => lines, conflicts: (key, lines) => lines, save() {} };
  const file = join(pilot, 'probe-seen.json');
  let last = {};
  try { last = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { /* 沒有或壞掉：全印 */ }
  const before = last.session === session ? last : {};
  const next = { session, conflicts: {} };
  const digest = lines => createHash('sha256').update(lines.join('\n')).digest('hex');
  return {
    overlaps(lines) {
      next.overlaps = digest(lines);
      return lines.length > 1 && before.overlaps === next.overlaps ? [`OVERLAP_UNCHANGED ${lines.length}`] : lines;
    },
    // 候選換了、衝突的檔沒變也要重印：解法可能已經不同
    conflicts(key, lines, candidates) {
      next.conflicts[key] = digest([...lines, ...candidates]);
      return lines.length && before.conflicts?.[key] === next.conflicts[key] ? [`CONFLICT_UNCHANGED ${key} ${lines.length}`] : lines;
    },
    save() { writeFileSync(file, `${JSON.stringify(next)}\n`); },
  };
}

/** 經過的時間：`<h>h<m>m` 或 `<m>m`；時間解析不了時 `?`。 */
function age(time, at) {
  const minutes = Math.floor((at - Date.parse(time)) / 60000);
  if (Number.isNaN(minutes)) return '?';
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60}m` : `${minutes}m`;
}

/** 整合分支沒有包含 origin/<主分支> 時的 `BEHIND_MAIN <落後數> <SHA>`（#268）；任一個 ref 不存在或沒有落後時回空陣列。 */
export function behindMain(checkout, { integration = 'pilot/integration', main = 'main' } = {}) {
  const [tip, upstream] = [rev(checkout, `refs/heads/${integration}`), rev(checkout, `refs/remotes/origin/${main}`)];
  if (!tip || !upstream || git(checkout, 'merge-base', '--is-ancestor', upstream, tip).status === 0) return [];
  const count = git(checkout, 'rev-list', '--count', `${tip}..${upstream}`);
  if (count.status !== 0) throw new Error(`git rev-list exit ${count.status}：${count.stderr.trim()}`);
  return [`BEHIND_MAIN ${count.stdout.trim()} ${upstream}`];
}

/**
 * `--status`：status.md 的內容（PILOT-STORE.md）。沒關的 batch 與成員、開著的 gate（id、Issue、開了多久）、開著的 request、
 * origin/<主分支>、<主分支>、<整合分支> 的 SHA（本機的 ref，origin 是最後一次 fetch 的結果）。
 */
export function statusReport(checkout, { integration = 'pilot/integration', main = 'main' } = {}, at = new Date()) {
  const pilot = join(checkout, '.scratch/pilot');
  const coordinator = readStore(pilot, 'coordinator').match(/^pid \d+\b.*\bname (.+)$/m)?.[1].trim() ?? '(none)';
  const out = [`# pilot status（${now(at)}，coordinator ${coordinator}）`, ''];
  let open = 0;
  for (const file of batchFiles(pilot)) {
    const { current, members, regression, regressionExit } = parseBatch(readFileSync(join(pilot, file), 'utf8'));
    if (/^closed\b/.test(current)) continue;
    open++;
    // #191：只寫 `staged <sha>` 看不出 Regression 沒過。
    const result = regression ? `，regression ${regression.slice(0, 7)} exit ${regressionExit ?? 'none'}` : /^staged\b/.test(current) ? '，regression none' : '';
    out.push(`- batch ${file.slice('batch-'.length, -'.md'.length)}：${current || '(沒有 current:)'}${result}`);
    for (const m of members) out.push(`  - #${m.n} ${m.state}${m.candidate ? ` ${/^[0-9a-f]{7,40}$/.test(m.candidate) ? m.candidate.slice(0, 7) : m.candidate}` : ''}`);
  }
  if (!open) out.push('- 沒有開著的 batch');
  const gates = openGates(readStore(pilot, 'gates.md'));
  for (const gate of gates) {
    const title = gate.issue && !gate.title.startsWith(gate.issue) ? `${gate.issue} ${gate.title}` : gate.title;
    out.push(`- gate ${gate.id} ${title}（開了 ${age(gate.opened, at)}）`);
  }
  if (!gates.length) out.push('- 沒有開著的 gate');
  const requests = openRequests(pilot);
  for (const line of requests) out.push(`- request ${line}`);
  if (!requests.length) out.push('- 沒有開著的 request');
  for (const [name, ref] of [[`origin/${main}`, `refs/remotes/origin/${main}`], [main, `refs/heads/${main}`], [integration, `refs/heads/${integration}`]]) {
    out.push(`- ${name} ${rev(checkout, ref).slice(0, 7) || 'none'}`);
  }
  return `${out.join('\n')}\n`;
}

/**
 * 本 coordinator session 開始的時間（#368）：`coordinator` 檔 `pid <pid>` 行的 pid 在 sessions.md 最後一筆 start 行（PILOT-STORE.md 的格式）的時間；
 * 舊格式的 start 行沒有 pid，不算。找不到時是 undefined。pid 可能被重用：start 行早於 `coordinator` 檔的 `since`（成為 coordinator 的時間）時取 `since`，
 * 只會少算、不會把前任派的 batch 算進來。
 */
export function sessionStart(coordinator, sessions) {
  const pid = coordinator.match(/^pid (\d+)\b/m)?.[1];
  if (!pid) return undefined;
  const start = sessions.split('\n').map(line => line.split(/ {3}/)).filter(([, session, owner]) => /^session \S+$/.test(session ?? '') && owner === `pid ${pid}`).at(-1);
  const time = start && Date.parse(start[0]);
  if (!time) return undefined;
  const since = Date.parse(coordinator.match(/^pid \d+\b.*\bsince (\S+)/m)?.[1]);
  return Number.isNaN(since) ? time : Math.max(time, since);
}

/** 已合入整合分支的 batch：current 是 merged／pushed，或 closed 而有 done 成員（`closed moved` 什麼都沒合入）。 */
const landedBatch = ({ current, members }) => /^(merged|pushed)\b/.test(current) || (/^closed\b/.test(current) && !/^closed moved\b/.test(current) && members.some(m => m.state === 'done'));

export const CONTEXT_THRESHOLD = 200000;
/** adapter 宣告的 context 交接門檻 `Handoff context: <n>`（CoS item 88）；沒宣告或不是正整數時 200000。 */
export function declaredContext(adapter) {
  const tokens = Number((adapter ?? '').match(/\bHandoff context:\s*(\d+)\b/)?.[1]);
  return Number.isInteger(tokens) && tokens > 0 ? tokens : CONTEXT_THRESHOLD;
}

// transcript 只讀尾端：coordinator 的 transcript 可能幾十 MB，最後一則 assistant 訊息一定在最後幾 MB 內。
const TRANSCRIPT_TAIL = 4 * 1024 * 1024;

/**
 * 本 coordinator session 目前的 context（CoS item 88）：transcript 最後一則主線（非 sidechain）assistant 訊息的
 * input＋cache_creation＋cache_read。回 { tokens } 或 { warn: <原因> }；找不到 transcript 時說明找過哪裡，不安靜地當成 0。
 */
export function sessionContext(env = process.env) {
  let path = env.PILOT_TRANSCRIPT;
  if (!path) {
    const id = env.CLAUDE_CODE_SESSION_ID;
    if (!id) return { warn: 'no CLAUDE_CODE_SESSION_ID or PILOT_TRANSCRIPT' };
    const projects = join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'projects');
    const found = (existsSync(projects) ? readdirSync(projects) : []).map(dir => join(projects, dir, `${id}.jsonl`)).filter(existsSync);
    if (found.length !== 1) return { warn: `${found.length ? 'ambiguous' : 'no'} transcript ${id}.jsonl under ${projects}` };
    [path] = found;
  }
  let text;
  try {
    const size = statSync(path).size;
    const length = Math.min(size, TRANSCRIPT_TAIL);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
    text = buffer.toString('utf8');
  } catch (error) {
    return { warn: `unreadable transcript ${path}: ${error.code ?? error.message}` };
  }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const usage = record.message?.usage;
    if (record.type !== 'assistant' || record.isSidechain || !usage) continue;
    return { tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) };
  }
  return { warn: `no assistant usage in ${path}` };
}

/**
 * `HANDOFF_COUNT <n>/<門檻>`、`HANDOFF_CONTEXT <tokens|?>/<門檻>[ WARN <原因>]`，任一達門檻時再加一行 `HANDOFF_DUE[ context=<tokens>]`
 * （#368：只數成員列最早的 started 不早於本 session 開始的已合入 batch；CoS item 88：context 到門檻也交接）。
 */
export function handoffLines(batches, start, threshold = 2, context = { warn: 'not measured' }, contextThreshold = CONTEXT_THRESHOLD) {
  const count = start === undefined ? 0 : batches.filter(batch => {
    const times = batch.members.map(m => Date.parse(m.started)).filter(time => !Number.isNaN(time));
    return landedBatch(batch) && times.length && Math.min(...times) >= start;
  }).length;
  const full = context.tokens !== undefined && context.tokens >= contextThreshold;
  return [
    `HANDOFF_COUNT ${count}/${threshold}`,
    context.tokens === undefined ? `HANDOFF_CONTEXT ?/${contextThreshold} WARN ${context.warn}` : `HANDOFF_CONTEXT ${context.tokens}/${contextThreshold}`,
    ...(count >= threshold || full ? [`HANDOFF_DUE${full ? ` context=${context.tokens}` : ''}`] : []),
  ];
}

/** `--tail`：worker 分頁畫面的最後 `lines` 行。 */
export async function workerTail(ctx, handle, lines = 40) {
  const { terminal } = await orca(ctx, 'terminal', 'read', '--terminal', handle, '--screen');
  return (terminal?.tail ?? []).slice(-lines);
}

/** Retro trigger 那一行（同目錄的 pilot-retro-due.mjs 的 evaluate，不帶 --start）；沒有那支或 adapter 沒有條目時 []；`repoRunning` 是這一輪剛數的在跑成員數（帳本這時還沒改寫，#1032）。 */
export async function retroLines(ctx, checkout, { collectIn, issues, repoRunning } = {}) {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'pilot-retro-due.mjs');
  if (!existsSync(script)) return [];
  const { evaluate } = await import(pathToFileURL(script).href);
  const at = process.env.RETRO_DUE_NOW ? Date.parse(process.env.RETRO_DUE_NOW) : Date.now();
  const startCommand = `node scripts/pilot-retro-due.mjs ${checkout}${collectIn ? ` --collect-in ${collectIn}` : ''} --start`;
  // 沒有 Retro trigger 條目時 evaluate 只回那一行（沒有 result、不是 failed），Probe 不印。
  const { line, result, failed } = await evaluate({ checkout, collectIn: collectIn ?? checkout, cli: ctx.cli, now: at, startCommand, issues, repoRunning });
  return result || failed ? [line] : [];
}

/**
 * #881：`--retro-collect-in` 的值不是既有目錄時的 `STOP retro-collect-in <path> missing`（同目錄 pilot-retro-due.mjs 的 collectInMissing，兩支印同一行）；
 * 沒帶旗標、目錄在、或沒有那支（旗標沒有作用）時 null。
 */
export async function retroCollectInMissing(path) {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'pilot-retro-due.mjs');
  if (path === undefined || !existsSync(script)) return null;
  const { collectInMissing } = await import(pathToFileURL(script).href);
  return collectInMissing?.(path) ?? null;
}

/** #736：同目錄 pilot-retro-due.mjs 的收集者紀錄判斷 `handle => 已收完`；沒有那支或沒有紀錄時 undefined。 */
async function collectedRetro(collectIn) {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'pilot-retro-due.mjs');
  if (!existsSync(script)) return undefined;
  const { COLLECTOR_FILE, collectedSince } = await import(pathToFileURL(script).href);
  const record = join(collectIn, COLLECTOR_FILE);
  if (!existsSync(record)) return undefined;
  const [at, recorded] = readFileSync(record, 'utf8').trim().split(/\s+/);
  return handle => handle === recorded && collectedSince(collectIn, Date.parse(at));
}

/**
 * 帳本裡 repo 的 session 列（#622）：terminal 已 exited 或分頁已不在的刪掉，還在跑的刷新時間；讀不到 Orca（沒有 cli、其他錯誤）的不動。
 * 先刷新再刪：改寫帳本時會清掉超過 2 小時的 session 列，還在跑的要先刷新才不會被一起清掉。傳回 `{ live, gone }`（handle 陣列）。
 */
export async function maintainSessions(ctx, repo, file = ledgerPath(), now = new Date(), { collectIn } = {}) {
  const live = [];
  const gone = [];
  // #736：retro 列的收集者已收完（collector 紀錄的 handle 相同，啟動後 reports／triggers.log 有收完紀錄），分頁還活著也不佔容量；不需要 Orca。
  const collected = collectIn ? await collectedRetro(collectIn) : undefined;
  // 預留列（`pending:`，split 還在開分頁）沒有 terminal 可讀，不碰；格式壞的 session 列（running 是 NaN）不計、也不讀。
  for (const { handle, kind } of sessionRows(readLedger(file)).filter(row => row.repo === repo && row.running === 1 && !row.handle.startsWith(PENDING))) {
    if (kind === 'retro' && collected?.(handle)) { gone.push(handle); continue; }
    if (!ctx.cli) continue;
    try {
      const terminal = (await orca(ctx, 'terminal', 'read', '--terminal', handle, '--screen')).terminal ?? {};
      (terminal.status === 'exited' ? gone : live).push(handle);
    } catch (error) {
      if (/terminal_handle_stale/.test(error.message)) gone.push(handle);
    }
  }
  if (live.length) touchSessions(file, live, { now });
  for (const handle of gone) closeSession(file, handle, { now });
  return { live, gone };
}

export async function probe(ctx, checkout, { integration = 'pilot/integration', main = 'main', apply = false, status = false, capacity, repoCap, repoCapSessions = [], skipLabels = [], handoffAfter = 2, retroCollectIn } = {}) {
  const pilot = join(checkout, '.scratch/pilot');
  // 範本比對可能等 fetch 到 30 秒：最先做，之後才讀 batch、gate、hold 與 tracker，這一輪的判斷才不會用等待前的狀態（Wait then act）。
  const templates = templatesBehind(checkout, { main, pilot });
  // 開著的 batch checkpoint 的成員：Pool 不再挑它們，池子摘要也略過。
  const batched = new Set(batchFiles(pilot).map(file => parseBatch(readFileSync(join(pilot, file), 'utf8')))
    .filter(({ current }) => !/^closed\b/.test(current)).flatMap(({ members }) => members.map(({ n }) => n)));
  // 對應專案的宣告取主分支的 adapter（主 checkout 平常就在主分支；整合分支上較新的版本由 ADAPTER_AHEAD 提醒）。
  const projects = declaredProjects(show(checkout, `refs/heads/${main}`, ADAPTER));
  const gates = openGates(readStore(pilot, 'gates.md'));
  const held = heldIssues(gates);
  // 副本清單同樣取主分支的（#747）：主分支有的副本才算外部 blocker 的修正已同步。
  const manifest = templateManifest(show(checkout, `refs/heads/${main}`, TEMPLATE_MANIFEST));
  const tracker = trackerLines(checkout, batched, projects, gates, integrationLanded(checkout, integration), skipLabels, resolvedGates(readStore(pilot, 'gates.md')), manifest);
  const source = adapterRef(checkout, `refs/heads/${main}`, integration);
  const ahead = adapterAhead(checkout, { integration, main, source });
  const out = [...checkoutState(checkout, main), ...(source.fetchError ? [`FETCH_FAILED adapter-ref ${source.fetchError}`] : []), ...ahead, ...scriptsAhead(checkout, ahead, { integration, main }), ...hookBehind(checkout, { integration, main }), ...templates, ...openRows(pilot), ...tracker.lines];
  if (apply) out.push(...applyParentFixes(checkout, tracker.fixes));
  if (apply && !tracker.lines.some(line => line.startsWith('POOL_FAILED '))) pruneTriageLog(checkout, tracker.issues);
  // session 列（#622）在數成員之前維護：它要等 Orca，放在數完與寫帳本之間會拉長兩者的間隔（Wait then act）。
  if (capacity) await maintainSessions(ctx, capacity, undefined, undefined, { collectIn: retroCollectIn ?? checkout });
  const landing = [];
  const unchanged = unchangedLines(pilot, apply);
  const batches = [];
  // 這一輪讀到不佔機器的成員（turnId），與印出的非結果 WORKER 行：最後重讀一次列才數、才定稿（#994）。
  const idle = new Set();
  const workers = [];
  // Orca 暫時不能用（#665 第 3 項）：整輪只印一行（第一個成員讀到的訊息），在第一個讀不到的成員的位置。
  let orcaDown = false;
  for (const file of batchFiles(pilot)) {
    const key = batchKey(file);
    const { current, members, regression, regressionExit, sha, regressing, loadStop, keptOpen } = parseBatch(readFileSync(join(pilot, file), 'utf8'));
    batches.push({ key, current, members, keptOpen });
    const active = members.filter(m => !/^moved\b/.test(m.state));
    const results = [];
    // 已 closed 的 batch 沒有在跑的 worker：殘留的 running 列不讀 terminal、不算容量（#295：batch-53-55 的兩列印 STUCK orca terminal_handle_stale，帳本記 2）。
    for (const member of /^closed\b/.test(current) ? [] : members.filter(m => m.state === 'running')) {
      let state = await workerState({ ...ctx, checkout }, member, Date.now(), savedResult(pilot, member));
      if (state === `STUCK orca ${HANDLE_STALE}`) {
        // 列分頁、讀畫面期間 watch 可能存下結果：重讀，結果優先於 stale 判斷。
        const stale = await staleState(ctx, checkout, key, member);
        state = savedResult(pilot, member) ?? stale;
      }
      const { kind, sha } = workerResult(state);
      if (kind) results.push({ n: member.n, state: kind === 'DONE' ? 'done' : 'stop', sha, handle: member.handle });
      // terminal 已結束（STUCK exited）的成員不佔機器，不算容量（#408：investing 的 437 exited 仍被算進帳本，派工印 STOP capacity 4/3）。
      if (!occupies(state)) idle.add(turnId(member));
      // 讀不到不代表 worker 停了：照 running 算容量、不 apply，下一輪重讀。
      if (state.startsWith('ORCA_UNAVAILABLE ')) {
        if (!orcaDown) out.push(state);
        orcaDown = true;
        continue;
      }
      if (!kind) workers.push({ at: out.length, key, member });
      out.push(`WORKER ${member.n} ${state}`);
    }
    if (apply && results.length) out.push(...applyResults(join(pilot, file), key, results));
    if (/^dispatched\b/.test(current)) {
      // #881：done 成員（這一輪剛讀到 DONE 的也算）的 `[confirm]` ruling 還沒有 gate 指向時先提示，排在 STAGEABLE 之前：pilot-land 會 STOP operator-questions。
      // gates.md 在這裡重讀：上面讀 terminal 可能等了一陣子（Wait then act）。
      out.push(...confirmOpenLines(active, results, gateIssues(readStore(pilot, 'gates.md')), ctx.workerState));
      const stage = stageLines(key, active, results, held);
      // #837：Stage 與 push 共用 landing.pid；pilot-land 還活著持鎖時，印 STAGEABLE 會讓 coordinator 跑 Stage 撞 STOP busy，改印 STAGE_WAIT、不試合併。
      const stageable = stage.includes(`STAGEABLE ${key}`);
      const busy = stageable ? landingHolder(checkout) : undefined;
      if (busy && landAlive(busy.pid)) out.push(...stage.filter(line => line !== `STAGEABLE ${key}`), `STAGE_WAIT ${key} ${busy.command} pid=${busy.pid} out=${busy.out}`);
      else {
        out.push(...stage);
        if (stageable) out.push(...unchanged.conflicts(key, conflictLines(checkout, key, active, { integration, main }), active.map(m => m.candidate)));
      }
    }
    if (!/^closed\b/.test(current)) out.push(...unblockedLines(key, active, results, tracker.issues, gates));
    // 已合入（merged／pushed）的 batch 不再 Stage，範圍改了也不印（#563）。
    if (!/^(closed|merged|pushed)\b/.test(current)) out.push(...scopeChangedLines(key, active, results, tracker.issues));
    // 只有 staged 而且留了標記的 batch 才查行程（ps），其他 batch 不多花一次 spawn；判斷不出來時看 reg-<key>.log 是否還在寫（#563）。
    // 標記的 pid 確定不在（kill 0 失敗）時不看 log：land 已被中斷，剛寫過的 log 不代表還在跑（#844 review）。
    const markDead = regressing && !pidAlive(regressing.pid);
    const liveLandSha = /^staged\b/.test(current)
      ? (regressing && landAlive(regressing.pid) ? regressing.sha : !markDead && regLogActive(pilot, key) ? current.split(' ')[1] : undefined)
      : undefined;
    // #844：標記的 land 已不在（pid 已不存在，或 reg log 也不再寫），reg log 又沒有失敗行：land 被中斷（session 收尾殺掉），不是 Regression 沒過。
    const killedLandSha = /^staged\b/.test(current) && regressing && !liveLandSha && !regLogFailed(pilot, key) ? regressing.sha : undefined;
    const restage = restageLines(key, current, regression, regressionExit, liveLandSha, killedLandSha, loadStop);
    // #1059：stage 之後才擱置的 done 成員：重跑 pilot-land 只會 STOP held，改印 HELD（Regression 已通過、本來不印行的也印）；還在跑的 REGRESSING 照印。
    const shelved = /^staged\b/.test(current) && !restage.some(line => line.startsWith('REGRESSING ')) ? active.filter(m => m.state === 'done' && m.heldReason) : [];
    out.push(...(shelved.length ? shelved.map(m => `HELD ${m.n} ${m.heldReason}`) : restage));
    if (/^(merged|pushed)\b/.test(current)) landing.push({ key, sha, regression, regressionExit, merged: /^merged\b/.test(current), open: keptOpen ? active.filter(m => m.keepOpen).map(m => m.n) : [] });
  }
  out.push(...unparkLines(batches));
  out.push(...unchanged.overlaps(overlapLines(checkout, batches, { integration, main })));
  out.push(...budgetLines(checkout, batches, { integration, main }));
  if (landing.length) {
    const fetch = git(checkout, 'fetch', '-q', 'origin');
    if (fetch.status !== 0) out.push(`FETCH_FAILED ${fetch.stderr.trim().split('\n').find(line => line.startsWith('fatal:')) ?? fetch.stderr.trim().split('\n')[0]}`);
    else {
      // 開著的 gate 擋住所有 push 時，每個沒進主分支的 batch 都在等它，NOT_IN_MAIN／RESUME_PUSH 合成一行（#136）；
      // 沒有這種 gate、而 main 依決定暫停推送（pilot-hold set-main 的旗標有效）時，暫停期間預期的待推行（RESUME_PUSH、NOT_IN_MAIN <key>、
      // NOT_IN_MAIN <key> tip …）合成 MAIN_PAUSED 一行（#379）；no-sha、no-regression、regression-failed 是要人處理的異常，main 暫停不會有人來看，照印。
      const parking = openGates(readStore(pilot, 'gates.md')).find(parksAllPush);
      const pause = !parking && mainPause(checkout);
      const pending = [];
      // #693：還活著的 push 鎖（只在有待推 batch 時查一次 ps）。
      const holder = landingHolder(checkout);
      const pushing = holder?.command === 'push' && landAlive(holder.pid) ? holder : undefined;
      const expected = line => /^(RESUME_PUSH \S+|NOT_IN_MAIN \S+( tip \S+)?)$/.test(line);
      const unpushed = (key, line) => (parking || (pause && expected(line)) ? pending.push(key) : out.push(line));
      for (const { key, sha, regression, regressionExit, merged, open } of landing) {
        if (!sha) unpushed(key, `NOT_IN_MAIN ${key} no-sha`);
        else if (git(checkout, 'merge-base', '--is-ancestor', sha, `origin/${main}`).status === 0) {
          out.push(open.length ? `IN_MAIN_OPEN ${key} ${open.join(' ')}` : `IN_MAIN ${key}`);
          if (apply && merged) out.push(...applyPushed(join(pilot, `batch-${key}.md`), key));
        } else unpushed(key, merged ? mergedNotInMain(checkout, integration, key, regression, regressionExit, pushing) : `NOT_IN_MAIN ${key}`);
      }
      if (pending.length) out.push(parking ? `PUSH_PARKED ${parking.id} ${pending.length} batches` : `MAIN_PAUSED ${pause.reason} until ${pause.until} pending ${pending.length} batches`);
    }
  }
  out.push(...behindMain(checkout, { integration, main }));
  // Memory audit（#347）：間隔取主分支的 adapter 與它 Pilot 段連到的檔裡的 `Memory audit days: <n>`，沒宣告不印
  const adapter = show(checkout, `refs/heads/${main}`, ADAPTER);
  const declared = [adapter, ...pilotFiles(adapter).map(path => show(checkout, `refs/heads/${main}`, path))].join('\n');
  const days = declaredDays(declared);
  const record = join(checkout, MEMORY_AUDIT_FILE);
  const memoryAudit = memoryAuditLine(existsSync(record) ? readFileSync(record, 'utf8') : null, days);
  if (memoryAudit) out.push(memoryAudit);
  // tracker 查詢失敗（POOL_FAILED）時不給 issues，pilot-retro-due 自己查一次。
  const trackerOk = !tracker.lines.some(line => line.startsWith('POOL_FAILED '));
  // repo-cap 的判斷用這一輪數到的成員（同下面寫進帳本的算法）：帳本的舊值會讓 worker 剛結束的這一輪仍印 RETRO_WAIT，接著又派出下一個 worker（#1032）。
  const repoRunning = capacity ? occupyingRows(pilot, idle).length : undefined;
  out.push(...await retroLines(ctx, checkout, { collectIn: retroCollectIn, issues: trackerOk ? tracker.issues : undefined, repoRunning }));
  out.push(...handoffLines(batches, sessionStart(readStore(pilot, 'coordinator'), readStore(pilot, 'sessions.md')), handoffAfter, sessionContext(), declaredContext(declared)));
  if (capacity) out.push(...envMissingLines());
  // 讀分頁與畫面要等（Wait then act，#994）：期間別的指令（gone、rehandle、resume、accept）可能已改了列並更新帳本，重讀後才數，不把舊值寫回去；
  // 已不是同一輪 running 的成員，舊的狀態與下一步指令作廢，改印 CHANGED。
  // 列沒變、但期間 watch 存下了結果的印 CHANGED result：下一輪照常印結果並寫回。
  const running = occupyingRows(pilot, idle).length;
  for (const { at, key, member } of workers) {
    const row = parseBatch(readStore(pilot, `batch-${key}.md`)).members.find(({ n }) => n === member.n);
    const same = row?.state === 'running' && turnId(row) === turnId(member);
    if (!same || savedResult(pilot, row)) out[at] = `WORKER ${member.n} CHANGED ${same ? 'result' : row?.state ?? 'missing'}`;
  }
  if (capacity) {
    const { total, cap } = report(ledgerPath(), capacity, running);
    // 單一 repo 名額（#1025）：session 列的算法和 pilot-dispatch 共用；成員數用這一輪讀到的，已 exited 或已有結果的不算，
    // 而 pilot-dispatch 只讀 checkpoint、數所有 running 列，所以沒印這一行時它仍可能 STOP capacity repo。session 列在上面 maintainSessions 刷新、清掉之後才數。
    const repoTotal = running + repoSessions(ledgerPath(), capacity, repoCapSessions);
    if (repoTotal >= repoCap) out.push(`REPO_CAP_FULL ${repoTotal}/${repoCap}`);
    if (total > cap) out.push(`OVER_CAP ${total} ${cap}`);
    // 剛好滿（#685 第 1 項）：再派 1 個就會 STOP capacity，Pool 這一輪不 claim；列出計入的列，格式同 pilot-capacity 的 STOP capacity 行（不含 +<人數>）。
    else if (total === cap) out.push(['CAPACITY_FULL', `${total}/${cap}`, ...capacityCheck(ledgerPath(), 0, { cap }).rows.map(row => `${row.repo}=${row.running}`)].join(' '));
  }
  if (status) {
    mkdirSync(pilot, { recursive: true });
    writeFileSync(join(pilot, 'status.md'), statusReport(checkout, { integration, main }));
  }
  // 最後才存：中途丟錯時這一輪什麼都沒印，不能記成看過了。
  unchanged.save();
  // 暫停中（#724）：Pick、Dispatch 不做、Handoff 不觸發，那些行整輪不印；checkoutState 已印 PAUSED。
  return pauseHold(checkout) ? out.filter(line => !PAUSED_OMITS.test(line)) : out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const cli = process.env.ORCA_CLI_COMMAND;
  if (args[0] === '--tail') {
    const lines = args[2] === '--lines' ? Number(args[3]) : 40;
    if (!args[1] || args[1].startsWith('--') || args.length !== (args[2] === '--lines' ? 4 : 2) || !Number.isInteger(lines) || lines < 1) {
      console.error(USAGE);
      process.exit(2);
    }
    if (!cli) {
      console.error('沒有 ORCA_CLI_COMMAND，讀不到 terminal');
      process.exit(1);
    }
    try {
      for (const line of await workerTail({ cli }, args[1], lines)) console.log(line);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    process.exit(0);
  }
  if (args[1] === '--triage-start' || args[1] === '--triage-clear') {
    if (args.length !== 3 || !/^[1-9]\d*(,[1-9]\d*)*$/.test(args[2]) || !existsSync(args[0])) {
      console.error(USAGE);
      process.exit(2);
    }
    const numbers = [...new Set(args[2].split(',').map(Number))];
    for (const line of (args[1] === '--triage-start' ? triageStart : triageClear)(args[0], numbers)) console.log(line);
    process.exit(0);
  }
  const positional = [];
  const options = {};
  let bad = false;
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) { positional.push(args[i]); continue; }
    const flag = new Map(Object.entries({ '--apply': 'apply', '--status': 'status' })).get(args[i]);
    if (flag) {
      if (flag in options) bad = true;
      options[flag] = true;
      continue;
    }
    const name = new Map(Object.entries({ '--integration': 'integration', '--main': 'main', '--capacity': 'capacity', '--repo-cap': 'repoCap', '--repo-cap-sessions': 'repoCapSessions', '--skip-labels': 'skipLabels', '--handoff-after': 'handoffAfter', '--worker-state': 'workerState', '--retro-collect-in': 'retroCollectIn' })).get(args[i]);
    const value = args[++i];
    if (!name || !value || value.startsWith('--') || name in options) bad = true;
    else options[name] = value;
  }
  const [checkout] = positional;
  if ('skipLabels' in options) options.skipLabels = options.skipLabels.split(',').filter(Boolean);
  if ('handoffAfter' in options) {
    if (!/^[1-9]\d*$/.test(options.handoffAfter)) bad = true;
    options.handoffAfter = Number(options.handoffAfter);
  }
  if ('repoCap' in options) {
    if (!/^[1-9]\d*$/.test(options.repoCap) || !('capacity' in options)) bad = true;
    options.repoCap = Number(options.repoCap);
  }
  if ('repoCapSessions' in options) {
    options.repoCapSessions = sessionKinds(options.repoCapSessions);
    if (!options.repoCapSessions || !('repoCap' in options)) bad = true;
  }
  if (bad || positional.length !== 1 || ('capacity' in options && (!validRepo(options.capacity) || machineCap() === undefined))) {
    console.error(USAGE);
    process.exit(2);
  }
  // #881：打錯的 --retro-collect-in 讀不到收集紀錄，RETRO 行會和「沒有未收集的 retro」一樣；讀任何狀態、寫任何檔之前就停。
  const collectInStop = await retroCollectInMissing(options.retroCollectIn);
  if (collectInStop) {
    console.log(collectInStop);
    process.exit(4);
  }
  try {
    const out = await probe({ cli, workerState: options.workerState }, checkout, options);
    for (const line of out) console.log(line);
    if (out.some(line => line.startsWith('CHECKPOINT_LOCKED '))) process.exit(3);
    if (out.some(line => /^(APPLY_MISS|PARENT_APPLY_FAILED) /.test(line))) process.exit(1);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
