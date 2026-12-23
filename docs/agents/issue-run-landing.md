# issue-run 落地：ron-skills

[issue-run.md](issue-run.md) 的必讀核心（14000 bytes，`scripts/adapter-size-budget.json`）放不下、只在落地時才用到的段落（#344）。用 `node scripts/adapter-line.mjs '<標題>'` 只取需要的一節。

## CI 執行端

只有遠端（GitHub Actions）。`main` 開了 branch protection（#402：required check 只有 `checks`，含 administrators；`checks-macos` 只在每天的檢查跑，PR 上是 skipped，不擋合入），`checks` 沒綠的 PR `gh pr merge` 一律拒絕，所以 `land.mjs --local-checks` 在本 repo 合不進去（本機檢查過了也停在 `STOP merge`）。失敗的 job 全是 runner 未取得（0 個 step，annotation 含 `not acquired by Runner`）時 `land.mjs` 自動 `gh run rerun --failed` 一次（GitHub 容量的 `capacity constraints` 最多兩次，#789；印 `CHECKS_RERUN <pr> runner-not-acquired <run>`，不必動手，接著等）；`land.mjs` 印 `STOP ci-not-started`（帳務、沒有 runner、重跑過仍 `runner-not-acquired`）時停下回報人，由人恢復 CI 並重跑那個 run（`gh run rerun <run>`），再重跑同一條 land 指令；不改用本機、不關保護、不直推 `main` 繞過。

## 單獨跑的落地

單獨跑的 `/issue-run` 在 acceptance 通過、證據貼好之後自己落地，不等人：把 PR body（`/pr` 格式，每張 Issue 一行 `Closes #<n>`）寫進 scratchpad，用 Bash `run_in_background` 跑 `LAND_CHECKS_TIMEOUT_MS=1800000 node scripts/land.mjs <candidate 所在分支> --title '<標題>' --body-file <檔> --check-command 'bin/check --upstream'`，等完成通知（前景 Bash 有 600 秒上限，`land.mjs` 預設 480 秒的 CI 期限是照前景定的；背景跑沒有這個上限，帶長期限才不會 `checks` 還沒跑完（約 7～11 分鐘）就 `STOP checks-timeout`、多重跑一輪，#702）。從主 checkout 執行 `node <worktree>/scripts/land.mjs …`，不要先 `cd` 進要被移除的 worktree（結尾移除它，呼叫端 shell 的 cwd 消失，後續 `pwd`／`tail` 印 `getcwd` 失敗、背景任務 exit 1 被報 failed；在裡面執行時 land.mjs 在 `LANDED` 之前印 `CWD_REMOVED` 行，retro spay2 4f50b4e0#1）。它 push、開 PR、等 CI、以 merge commit 合併，再移除該分支的 worktree、刪本機與 `origin` 分支、讓主 checkout 的 `main` 跟上；多張 ticket 時，各 ticket 的 worktree 在 `LANDED` 之後另外移除（Orca 建的用 `"$ORCA_CLI_COMMAND" worktree rm --worktree path:<path>`，會一起刪掉分支；其餘用 `git worktree remove` 加 `git branch -d`）。讀最後一行，每種結果行怎麼處理在 [issue-run-landing.md](issue-run-landing.md) 的 `## land.mjs 結果行`，用 `node scripts/adapter-line.mjs 'land.mjs 結果行'` 只取那一節；`LANDED <pr> <merge sha>` 是落地完成，其他 `STOP` 照該節處理或停下回報人，不硬合。

## land.mjs 結果行

`node scripts/land.mjs` 的最後一行：

- `LANDED <pr> <merge sha>`：對每張 Issue 留言 PR 與 merge SHA，還開著的再關閉。
- `PR_UPDATED <pr>`（進度行）：PR 已開著，帶的 `--title`、`--body-file` 已更新上去；接手別人開的 PR 時也一樣（#300）。`STOP pr-edit <pr> <原因>`：更新失敗，沒有合併；停下回報人。
- `RESTAMPED <pr> <sha>`（進度行，不是最後一行）：PR 和 `main` 衝突、衝突檔只有戳記檔（`scripts/restamp.mjs` 的 `STAMP_FILES`：`scripts/workflow-doc-sync.json`、`docs/agents/workflow-templates.json`），它已把 `origin/main` 合入分支、取目標分支版本重產站台並 restamp、commit、在新 tip 跑過 `--check-command` 並重新 push，接著照常等 CI、合併（衝突在等 CI 之前判斷，只等一輪；等 CI 期間 `main` 又前進而 `gh pr merge` 失敗時，它不看 gh 的字樣（gh 2.101.0 的拒絕訊息不含 `Pull Request has merge conflicts`，#899：PR #896 停在 `STOP merge`），fetch 後再以 `git merge-tree` 判斷一次，衝突就同樣合入、再驗一輪，合入沒有衝突時印 `MAIN_MERGED` 而不是 `RESTAMPED`；Bash 逾時被中斷時重跑同一條指令，分支已含 `origin/main` 就不再 restamp）；證據留言的 candidate SHA 補上這個新 tip（#173）。
- `STOP merge <pr> conflict <檔案…>`：還有戳記檔以外的衝突，已 `merge --abort`，分支停在原來的 tip；停下回報人。`STOP restamp-checks-failed <sha> exit <code> <log>`：restamp 後的檢查沒過，合併 commit 只留在本機分支、沒有 push；停下回報人，不要直接重跑（重跑會把這個沒過檢查的 commit 推上去，只剩 CI 把關）。`STOP restamp-checks-timeout <sha> <log>`：檢查跑到 `LAND_LOCAL_CHECKS_TIMEOUT_MS`（預設 420 秒）被中止，結果未知，不是沒過：在該 SHA 的 worktree 跑過 `--check-command`，通過才重跑 land 指令（重跑不會再驗這個 commit，直接 push），沒過就停下回報人（#297）。`STOP local-checks-timeout <sha> <log>`：本 repo 不用 `--local-checks`（見 `## CI 執行端`），停下回報人。`STOP slot-timeout <sha> <秒數>s`：restamp 後的 `--check-command` 經全機共用的重型檢查 slot（`scripts/heavy-slot.mjs`）跑，排了 `LAND_SLOT_TIMEOUT_S`（預設 120 秒）還拿不到，檢查沒跑、沒 push：負載關卡，`node scripts/heavy-slot.mjs status` 看誰拿著，稍後重跑同一行。heavy-slot 給 ron-skills 的名額是 0（CoS item 67）時 restamp 後不在本機檢查：進度行 `RESTAMP_CHECKS_DELEGATED <pr> <新 tip>` 之後直接 push，由 PR 的 required check（`checks`，同一支 `bin/check --upstream`）驗新 tip，land 照常等它綠才合併；這時不會有 `restamp-checks-*` 與 `slot-timeout`。`--local-checks`（CI 不可用時的退路）的檢查一律帶 `--fallback` 在本機排隊，名額 0 也一樣。
- `STOP merge <pr> <gh 的最後一行>`（沒有 `conflict`）：GitHub 拒絕合併，多半是 branch protection 的 required check（`checks`）沒綠，例如帶了 `--local-checks`（#402）；停下回報人，不關保護、不直推 `main`。
- `STOP checks-timeout <pr> → 重跑同一指令接著等[，須用 Bash run_in_background …]（pending：<check…>）：<指令>`（方括號那段只在沒設期限時印）：以 Bash `run_in_background` 原樣重跑那條指令，它已帶 `LAND_CHECKS_TIMEOUT_MS=…`：有設就沿用原值，沒設時是 1800000（#702、#991：漏帶的人照著重跑，同一個 PR 逾時 4 次）（retro spay2 1dce1925#2）。pending 也列只有 skipped、沒有 pass 的必要檢查（#988）：重跑後仍只列它，就用 `gh pr checks <pr>` 看 PR 自己的 run 有沒有啟動，沒有就停下回報人。
- `WARN main-not-synced <原因>` 接 `WARN skills-not-updated <merge sha>`（進度行）：PR 已合入，但主 checkout 沒跟上，也沒跑 `bin/sync-skills`，已安裝的 skill 還是舊版。原因是 `快轉會刪掉被保護的路徑 <檔…>` 或提到 `Protected paths:` 時不要自己快轉：那些檔在 adapter 的 `Protected paths:` 宣告裡（[ADAPTER.md](../../skills/engineering/issue-run/ADAPTER.md) 的 Delivery 段），把檔案和這行交給人（#303）；其他原因時，主 checkout 清乾淨後自己 `git merge --ff-only origin/main` 再跑 `bin/sync-skills`（#297）；本機 `main` 有別的 session 還沒 push 的 commit、和 `origin/main` 分岔時，快轉一定失敗：不要 reset、rebase 主 checkout，回報那幾個 commit（`git log --oneline origin/main..main`），由提交它們的 session rebase 後落地（#306）。
- `STOP worktree-rm`：PR 已經合入，只剩收尾沒做完；照常留言、關單，再回報人處理 worktree。
- 其他 `STOP <原因>`（如 `ci-failed`、`merge`）或 exit 1：停下回報人，不硬合。
