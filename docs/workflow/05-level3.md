# 05 L3 導入

L3 讓一個常駐的 **coordinator** 接手 L2 裡由你下指令的部分：它自己從 tracker 挑 `ready-for-agent` 的單、每張派一個 worker、整批回歸後合進本機整合分支，再把 push 指令交給你；adapter 允許時則自己 push、開 PR／MR、合進主線並結案。你只剩三件事：產品決策、對共用環境執行 artifact 並讀回、`git push` 與合併（除非 adapter 交給 coordinator，ron-skills 就是這樣設定）。

## 進入條件

- L2 的入口都已存在，而且每個都有固定的 exit code 與一行修正指示：coordinator 靠 exit code 判斷下一步，不讀散文。
- 裝了 Orca，且在 Orca 的 terminal 裡 `ORCA_CLI_COMMAND` 有設定：派 worker、監看、交棒都經 Orca。
- 權限規則照 [04 權限規則](04-level2.md#權限規則) 設好，新 session 啟動沒有警告。
- adapter 有 **Pilot** 段（見下方）。沒有這段時 `/issue-pilot` 直接停下並說明。

## `/loop /issue-pilot`

在主 checkout（或 adapter Pilot 段 **Coordinator checkout** 指定的 checkout）執行：

```text
/loop /issue-pilot
```

![/loop /issue-pilot 常駐循環](diagrams/05-pilot-loop.png)

互動版：[diagrams/05-pilot-loop.html](diagrams/05-pilot-loop.html)（來源 [`diagrams/src/05-pilot-loop.workflow.json`](diagrams/src/05-pilot-loop.workflow.json)）

`/loop` 讓它自己排下一次喚醒；每次醒來跑一輪（tick）：

1. **Reconcile 對帳**：讀 `.scratch/pilot/` 的狀態檔、其他 session 轉來的請求、還開著的 gate，用 Watch 指令唯讀查看每個 worker。
2. **Drain 收件**：每個做完的 worker 分成 `DONE`（記下 candidate SHA）、`STOP`（照停因處理）或問題（只依 adapter 或 skill 的規則回答，產品問題變成 gate）。
3. **Project hooks**：跑 adapter 列的專案檢查（見下方 tick hooks）；沒列就略過這些腳本。
4. **Retro trigger**：adapter 有 **Retro trigger** 條目時每輪都做，不論有沒有 tick hooks：照 Probe 印的 `RETRO_` 行（或自己跑 due 指令），到期就開分頁跑 `/retro-collect`（見下方 Retro）。被 watcher、落地或 push gate 的通知叫醒的那一輪，與 Entry、交接後的第一輪，都要跑這一步：先收下已完成任務的結果，再從第 1 步照順序跑完整輪，結果在它所屬的步驟處理（落地、push gate 在第 7 步）；不從通知所屬的步驟開始跑，否則第 7 步的通知會跳過這一步（#660），也不把被通知叫醒的一輪當成只處理那個事件（#646）。
   接著，adapter 有 **Tab sweep** 條目時（選用，沒有就跳過）跑 `tab-sweep.mjs`：主 checkout 裡閒置 10 分鐘以上、畫面也閒置的分頁，`待 Retro｜` 送一次 `/retro`、`待關閉｜` 關掉；自己、現任 coordinator 與其他 worktree 的分頁不動，看不清楚就跳過並記進 `decisions.md`；每輪也記一列 `SUMMARY`（全是 `TAB_SKIP` 也記；`TAB_SWEEP_OFF`、`TAB_SWEEP_FAILED` 那一列也算該輪有跑），`decisions.md` 沒有 Tab sweep 列就表示那一輪沒跑；某一列寫不進去時腳本最後印 `TAB_RECORD_FAILED`，由 coordinator 當輪自己補記那一輪的結果列。
5. **Pick 挑單**：Probe 印 `POOL_TRIAGE` 時，這一輪先派一個子代理細化整批 `needs-triage` 的單，不等 worker 名額，也不管有沒有 `ready` 的單（有 `ready` 單時，滿 5 張或最舊一張滿 24 小時才印；`PAUSED` 或 main 暫停時不做）；prompt 從 adapter 的 Triage brief 條目起頭。同一張 24 小時內只派一次、最多兩次，之後印 `TRIAGE_STUCK` 回報人。接著 worker 數低於上限時，依 adapter 的 Pool 規則挑下一批。
6. **Dispatch 派工**：每張開一個 worktree 與 terminal，執行 `/issue-run <n> --worker <batch checkpoint>`。
7. **Land 落地**：整批成員都 `DONE` 或 `STOP` 後，在批次分支依號碼合入、在 staged SHA 跑回歸、通過才合進整合分支，然後照 Push gate 交出 push 指令；adapter 允許時自己 push、開 PR／MR、合併，接著結案。
8. **Report and sleep**：重產 `status.md`，有需要人做的事才通知；這一輪還有可做的事（可 stage 的批次、可挑的單、待收的 worker 結果）時不用會阻塞的 `AskUserQuestion` 問 gate，交接也一樣：未回覆的 gate 寫在交接訊息第一行（`OPEN_GATES <G…> → <新 coordinator 分頁>`），由下一任通知、在它的 session 回答；adapter 的 Pilot 設了 **Ask** `notify-only` 時不論哪一輪都只通知、不提問；任何提問的答案回來後，先重讀 coordinator 檔（是否已被接手）與 `gates.md`（gate 是否已在別處結案）再套用，已結案的不重複留言或推送；排下一次喚醒（有 worker 在跑時 2400 秒，閒置時 1800 秒；probe 列出的 worker 全都是 `WORKER <n> WAITING until <時間>`（照決策等排程時點），沒有讀不到的 worker（`ORCA_UNAVAILABLE`），又沒有待落地的批次、沒有回歸在跑時也算閒置，但等待時點在 1800 秒內時只排 1800 秒、不起 Idle wait，watcher 照舊在背景、worker 回報仍會喚醒；連續閒置兩次以上時，adapter 有 **Idle wait** 就改在背景跑它、不排 `ScheduleWakeup`，probe、gate 檔或整合分支有變化或到上限時間才結束並喚醒，被它喚醒的那一輪照 `/loop` 一輪處理、需要定時喚醒時以同一個 `/loop` 指令排 `ScheduleWakeup`，它出錯時排 1800 秒；adapter 沒有這一條時排 3600 秒；池子有可派的單就回到 1800 秒，但常設指示（`preferences.md`、開著的 gate）不准派其中任何一張時算閒置（#1014）；交接時一起停掉）。

它的狀態全在磁碟上（`.scratch/pilot/` 與各批次 checkpoint），不靠對話記憶：

| 檔案 | 內容 |
| --- | --- |
| `preferences.md` | standing orders：worker 上限、批次大小、誰合入、誰 push |
| `gates.md` | 等人回覆的問題、選項、已套用的預設、gate 擋住的 batch 成員（`--hold`，解除前 Probe 印 `HELD`、不 stage）；開啟與解除的 session（別的 session 或 bot 代解時 Probe 印 `GATE_RESOLVED`，套用答案、回寫 Issue 後標 `applied`）；已解的 gate 改判用 `resolve --supersede` 追加改判行，Probe 以新答案再印 `GATE_RESOLVED` |
| `decisions.md` | 每個決定的理由、證據、結果 |
| `status.md` | 從 checkpoint 重產的現況，不手寫 |
| `requests.md` | 其他 session 轉來的請求（插單、hold、stop） |
| `sessions.md` | 每個 coordinator session 一行，給 `/retro` 找紀錄；owner 暫停與恢復各附加一行 `pause`／`resume`（`pilot-hold pause`、`resume`），暫停不算退役 |

這張表只說各檔案的用途。每個檔案的路徑、逐行格式與合法值（包括 `coordinator`、`hold` 與批次 checkpoint）只寫在 [`PILOT-STORE.md`](../../skills/engineering/issue-pilot/PILOT-STORE.md)，各專案的 adapter 不再另寫一份。

在其他 session 輸入 `/issue-pilot <n>`、`/issue-pilot hold`、`/issue-pilot stop`，請求會轉給正在跑的 coordinator，不會多開一個。

**交棒**：coordinator 刻意短命。合入幾批（ron-skills 是 2 批；批數讀 Probe 的 `HANDOFF_COUNT`，前任派的不算，印 `HANDOFF_DUE` 才到）、context 到 adapter 的門檻（預設 200000 token；Probe 每輪印 `HANDOFF_CONTEXT`，到了印 `HANDOFF_DUE context=<n>`，量不到時印 WARN，由 coordinator 自己判斷）或遇到 compaction 後，沒有前景工作（還在跑的前景指令、寫到一半的狀態檔、正在 inline 做的 stage、開著等人回答的問題）就在這一輪結束時交接；push gate、regression、land、worker 這些背景工作不算不安全點，不停也不等，把 task id（等啟動結果回來再照抄；`pilot-land` 的 Stage、push 自己脫離 session 跑，改寫 `landing.pid` 與輸出檔，交接時背景任務被殺也照跑完，#844）、指令與預期結果寫進交接那筆 `decisions.md`，由下一任看完結果。有前景工作時最多延後一輪，延後時照常挑單、派工、stage，下一輪仍到期就一定交接（曾有 coordinator 為背景工作一再延後，ready 的單堆著卻沒有 worker）。交接當輪也照常挑單、派工，只停新的 stage；這一輪派出、還沒有 watcher 的 batch 寫進交接那筆 `decisions.md`，由下一任第一輪 Reconcile 起 watcher（#750）。交接時它停掉自己等待用的背景工作（watcher、regression waiter、idle wait）、在新的 session 接手 `/loop /issue-pilot`，舊 session 退役。退役的 session 收到合入請求（例如 retro-collector 送來的）時不合入，回覆現任 coordinator 的名稱（`coordinator` 檔的 `name`）。

## adapter 的 Pilot 段

L3 的專案事實全寫在 adapter 的 `## Pilot` 段，每一條一個項目。範本與每條的 Default 見 [`ADAPTER.md`](../../skills/engineering/issue-run/ADAPTER.md) 的 Pilot 段；可以直接套用的骨架是 [`PILOT-TEMPLATE.md`](../../skills/engineering/issue-run/PILOT-TEMPLATE.md)（`/setup-workflow` 複製它、填入 repo、主分支、檢查入口等值，寫成 `docs/agents/pilot.md`，連同最長幾條步驟條目的 [`PILOT-ROUND-TEMPLATE.md`](../../skills/engineering/issue-run/PILOT-ROUND-TEMPLATE.md) 寫成 `docs/agents/pilot-round.md`）；實例見 ron-skills 的 [`docs/agents/pilot.md`](../agents/pilot.md)：Pilot 段只留一行指向它，條目之間空一行，讓改不同條目的修改落在不同的 hunk。只在某些情況用到的條目（合入之後、衝突與重派、少見的 Probe 行、Retro collect）拆到同目錄的其他檔，Pilot 段一起連到；pilot.md 的同名條目只留一行 pointer，寫明什麼情況才讀，coordinator 每輪只讀 pilot.md。`issue-run.md` 與 `pilot.md` 是必讀核心，各 14000 bytes 以內（`scripts/adapter-size-budget.json`，`bin/check` 以 `check-adapter-size.mjs` 檢查）；每輪步驟的整條（Probe、Dispatch、Stage 等）也拆到 `pilot-round.md`，開頭是「摘要：」的條目到那一步用 `node scripts/adapter-line.mjs '<條目名>'`，預設只印開頭的摘要句（主要指令與常見結果行怎麼做），碰到摘要沒寫的結果行或要改流程才加 `--full` 取整條，不整份讀。整合分支上的 adapter 與 coordinator checkout 的不同時（例如主線好幾個小時沒 push），coordinator 改讀整合分支上的 Pilot 段（以及它指向的檔案），因為下一批就在那個分支上 stage。

| 條目 | 寫什麼 |
| --- | --- |
| Coordinator checkout | coordinator 在哪個 checkout 跑、`.scratch/pilot/` 放哪 |
| Sessions | 怎麼登記 coordinator session（寫 `coordinator`、附加 `sessions.md` 的 start 行） |
| Sources | coordinator 改了就要重讀的規則檔清單 |
| Decisions, requests, hold | 寫 `decisions.md`、標記 `requests.md`、設清 `hold` 的指令；有 setup-workflow 正本時用 `pilot-decision`、`pilot-request`、`pilot-hold` |
| Decisions command | 選用：列出等人決定事項（開著的 gate、未決定的項目）的唯讀指令；`/issue-pilot` 的 Report、Notify 與人問「有什麼等我決定」時都用它 |
| Ask | 選用：`notify-only`，給 gate 多半在 coordinator 之外結案的專案（別的 bot 或 session 在 `gates.md` 或 tracker 回答）：`/issue-pilot` 的 Report 不論哪一輪都不用 `AskUserQuestion`，改在 Notify 規定的時機發通知（列出開著的 gate 與 Decisions command），人經 Decisions command 或在分頁回覆時照 Reconcile 套用；未設或其他值時照現行規則，在無事可做的 tick 提問 |
| Gates | 開、解、列出 `gates.md` gate 的指令；有 setup-workflow 正本時用 `pilot-gate` |
| Defaults | worker 上限、每批張數、誰合入、誰 push 與合併 PR／MR、何時交棒 |
| Integration branch | 本機整合分支的名稱、怎麼開、合進主線後怎麼跟上 |
| Adapter ref | 選用：本機整合分支可能落後時（別台機器會 push），coordinator 改從哪個 ref 讀 adapter（例如 `origin/develop`，先 fetch）；預設是本機整合分支 |
| Pool | 挑單的查詢與排序；被擋住或已在其他批次的單怎麼濾掉 |
| Batch | 批次 checkpoint 由哪個步驟建立；檔名、欄位與狀態值照 [`PILOT-STORE.md`](../../skills/engineering/issue-pilot/PILOT-STORE.md) |
| Brief check | 拒絕缺欄位 brief 的指令（goal、scope、acceptance、verify、timebox、forbidden、report、standing orders 路徑）；有 setup-workflow 正本時用 `brief-check`，`--skeleton` 印可直接填的骨架；`--paths <Issue 本文>` 在標 ready 前列出不存在的 repo 路徑（advisory），本文有啟發式判斷字眼卻沒列支援子集時另印 `BRIEF_SUBSET_MISSING` |
| Triage brief | 選用：交給子代理細化 `needs-triage` 單的 prompt 範本；repo 事實（限時寫法、tracker 寫入指令、踩過的坑）setup 時填好，主 checkout 與 `ADAPTER_AHEAD` 時的 stage worktree 由 coordinator 每輪代入；有 setup-workflow 正本時照 PILOT-ROUND-TEMPLATE 的同名條目 |
| Dispatch | 開 worktree 與 terminal 並送出 `/issue-run <n> --worker …` 的指令 |
| Watch | 唯讀讀取 worker 畫面的指令；最後一行 `DONE`／`STOP` 就是做完 |
| Agent rows | 每個派出的 agent 記在哪 |
| Probe | 每輪對帳的指令或步驟 |
| Hold flag | 哪個合入步驟在合入前檢查 `hold`；暫停與恢復的指令（`pilot-hold pause`、`resume`），以及誰可以 resume 的白名單（`Resume by:`，coordinator 不能 resume 自己） |
| Stage | 開批次分支、依序合入 `DONE` 的成員；哪些衝突 coordinator 可以自己解，哪些改成重派 fresh worker（例如兩邊改了同一條目），重派後又衝突才開 gate；有 setup-workflow 正本時 Stage、Regression、Integrate 是一條 `pilot-land` 指令，它只自己重算副本清單（`workflow-templates.json`），其他衝突解法由專案的 `--resolver` 模組提供，沒有就停下 |
| Regression | 在 staged SHA 跑什麼、怎樣算過；`pilot-land` 跑 `--check-command` 給的指令（預設 `bin/check`），經 `heavy-slot.mjs` 的全機共用 slot 執行，同一台機器上各 repo 的重型檢查合計不超過全機設定的 slot 數（`~/.config/orca-heavy-check/slots`，預設 2）；repo 的名額是 0（`repo-slots`，ron-skills）時改交給 `ci-run.mjs`，在 GitHub Actions 跑同一支檢查，Actions 不可用才回到本機排隊；要合入的內容（tree SHA）與成員剛通過完整 CI 的版本相同時沿用那次結果、不重跑，regression 行記 `CI_REUSED`（時限 `$PILOT_CI_REUSE_MAX_AGE_S`，預設 2 小時，0 關閉）；Stage 指令帶 `--macos-job` 時，改到 `.mjs`、`.sh` 或 `bin/` 的批次另以 `workflow_dispatch` 加跑 macOS job，兩個 job 都過才算過（#857；ron-skills 不帶，macOS 只在每天的檢查跑） |
| Integrate | 合進整合分支的條件與指令；`pilot-land` 在 Regression 通過、沒有 hold、整合分支沒前進時快轉 |
| Push gate | 整合分支 tip 等於最後通過回歸的 SHA 時要跑的 push 指令：交給人，或 adapter 允許時由 coordinator 依序 push、開 PR／MR、合併，再讓整合分支跟上主線（允不允許是 `/setup-workflow` 升 L3 時問的一題，預設交給人；答是才在 `.claude/settings.json` 放行 `land.mjs`、`pilot-close.mjs`，`check-coordinator-permissions.mjs --push` 檢查兩者一致）；PR body 有 setup-workflow 正本時用 `pilot-pr-body` 從 merged 的 batch checkpoint 產生 |
| Close | 進到主線之後的證據留言、關單、關掉成員 terminal、移除 worktree 與分支（遠端沒有該分支時略過）；有 setup-workflow 正本時用 `pilot-close`（`--repo` 給 tracker 專案），每一步做過就略過，可以重跑 |
| Handoff | 交棒的指令 |
| Coordinator model | 選用：`Coordinator model: <model id>`，交接開的後繼 coordinator 跑 `claude --model <model id>`；worker 與其他 session 照全域模型 |
| Unit cascade | 選用（ADR 0005）：`Unit cascade: on`，retro-collect 的群組不論大小都由 `model: sonnet` 子代理先寫，session 用檢查加 review 把關，沒過就自己重做（不讓子代理再試）；每個群組在主 checkout 的 `.scratch/unit-cascade/results.md` 記一行；刪掉這行就還原。issue-run worker 不走（2026-12-14 試行結果：升級 4/5、token 反增） |
| Project tick hooks | 每輪要跑的專案檢查 |
| Retro collect | `/retro-collect` 需要的事實：retro worktree、檢查、合入與 push |
| Retro trigger | 選填：啟用自動收集，宣告門檻 `Retro trigger: count=<n> age=<h>h`（沒宣告是 5 則／8 小時；行尾可加 `repo-cap=<n>` 限制單一 repo 同時跑的 session 數）與到期指令 `pilot-retro-due.mjs`；沒寫時由人輸入 `/retro-collect` |
| Tab sweep | 選填：每輪在 Retro trigger 之後跑 `tab-sweep.mjs <主 checkout>`（宣告 roster 的專案加 `--roster '<狀態指令>'`），接手停在待 Retro／待關閉的分頁；沒寫時由人或看守處理 |

沒有專用腳本也能起步：Probe、Watch 可以先寫成手動指令序列，等真的跑出摩擦再做成腳本。ron-skills 就是這樣：手拼 probe 漏過 terminal 已結束卻沒有結果行的 worker，之後才把 Probe 做成 `scripts/pilot-probe.mjs`，一次印出主 checkout、開著的請求與 gate、各 worker 與 batch 的狀態。它和 Dispatch 的 `scripts/pilot-dispatch.mjs` 後來都搬成 setup-workflow 正本：整合分支不是 `pilot/integration` 時帶 `--integration <分支>`，同目錄有 Bare guard 的正本 `pilot-unbare.sh` 時先跑它（`pilot-land.mjs`、`pilot-close.mjs` 在所有平台都要它；Orca 跑在 WSL 時另帶 hook 版 `claude-hook-unbare.sh`，掛在 `PreToolUse`）。同一台機器上有好幾個 coordinator（不同 repo 的 pilot）時，Probe 帶 `--capacity <repo>`、Dispatch 帶 `--capacity`，經同目錄 `pilot-capacity.mjs` 的全機帳本合計 worker 數，超過上限就不派（#178：8 個 worker 同時跑 `bin/check`，load 拉到 90，Regression 的計時測試失敗）；不是 batch 成員卻一樣跑完整檢查的分頁（tooling fix unit、`/retro-collect` 收集者）由 `orca-session-split.mjs --capacity <repo> --kind fix|retro` 開（`pilot-retro-due.mjs --start` 也走它），開之前查帳本（帶 `--repo-cap <n>` 時連同這個 repo 的 worker 與 session 合計一起查，#1032）、開成功記一筆 session 列，Probe 每輪刷新或在分頁結束時清掉（#622：量測時帳本記 2，實際開著 7 個 agent session）。Push gate 也一樣：先在 adapter 寫成 push、開 PR、等 CI、合併、跟上主線的指令序列，實際跑過之後才收斂成 `scripts/land.mjs`。pilot 帶 `--keep-branch`，保留整合分支並讓它以 `--ff-only` 跟上主線；手動分支（retro、單獨跑的 `/issue-run`）不帶，合入後一併移除 worktree 與分支。兩者共用同一個結果行：`LANDED <pr> <merge sha>` 或 `STOP <原因>`，每一步都能從中斷處重跑。

## tick hooks

專案自己每輪要做、ron-skills 不認識的檢查（例如每日資料採集的派發、API 額度檢查），寫在 Pilot 段的 **Project tick hooks**：每輪在 Drain 之後、Pick 之前，從 coordinator checkout 依序執行。exit 0 繼續；非 0 開一個 gate（附 exit code 與輸出尾段），這一輪跳過 Pick 與 Dispatch，已在跑的 worker 與 Land 照常；下一輪再跑一次，exit 0 就自動解除 gate。沒寫這一行就整步略過。

## Orca

| 用途 | 做法 |
| --- | --- |
| 派工 | 三步：`orca worktree create`（不帶 `--repo`、不帶 `--agent`）→ `orca terminal create --command claude` → 用會確認送達的送出腳本送 `/issue-run <n> --worker <checkpoint>`；worktree 路徑與 terminal handle 記進批次 checkpoint；`worktree create` 之後確認主 checkout 沒有被設成 bare（見 [08 常見坑](08-pitfalls.md)） |
| 監看 | 背景跑 `node scripts/pilot-watch.mjs --batch <key>`（可帶多批）：啟動後才出現的 `DONE <n> <sha>`、`STOP <n> <原因>` 印 `RESULT`（`DONE` 前的 `POSTLAND <n> <指令>` 記進 batch checkpoint，落地後 `pilot-land.mjs` 印 `POSTLAND_PENDING`，coordinator 照跑或開 gate），terminal 已結束但沒有新結果行印 `EXITED`（卡住），印完就結束；上一輪畫面還在工作的 worker 一閒置（印完結果行、結束那一輪）就立刻讀畫面，不等下一個輪詢間隔；看畫面用 `node scripts/pilot-probe.mjs --tail <handle>` |
| 閒置等待 | 背景跑 `node scripts/pilot-idle-wait.mjs <主 checkout>`：每 300 秒讀只讀的 probe、`.scratch/pilot/gates.md` 與整合分支 HEAD，和第一輪比出現新的 probe 行、gate 檔或 HEAD 變了，或有候選卻被全機或本 repo 名額擋住、之後兩邊都空出（#802、#1030），就印 `WAKE …` 結束，到上限沒變印 `IDLE_TIMEOUT` 結束（上限 3600 秒，連續逾時逐次加倍到 14400 秒，#766）；Stage 印 `STOP load <load> <門檻>` 後改帶 `--wait-load` 起，1 分鐘 load 降到門檻（含）以下就印 `WAKE load` 結束，coordinator 立刻重跑 Stage（#912） |
| 結案 | `orca worktree rm` 移除 worktree，Orca 不會留下孤兒紀錄；rm 之後確認主 checkout 沒有被設成 bare（見 [08 常見坑](08-pitfalls.md)） |
| 每個 tick | coordinator 每次被叫醒先確認主 checkout 沒有被設成 bare：Orca 的 worktree 操作可能稍後才改動 `core.bare`（見 [08 常見坑](08-pitfalls.md)） |
| 分頁狀態 | 每個分頁標題以 `處理中｜`、`待 Retro｜` 或 `待關閉｜` 開頭（[分頁狀態](../../GLOSSARY.md#分頁狀態)）：派工與交接開出的分頁先是處理中；單獨跑的 `/issue-run` 合入（`LANDED`；coordinator 以 `--keep-branch` 落地不算）、worker 寫出 `DONE`（早於 coordinator 合入）、coordinator 交接完成（`HANDED_OFF`）時 hook 自動換成待 Retro；`/retro` 結束時自己換成待關閉，分頁由人關。只回答問題（工作區乾淨、沒有 commit）的 session 不經待 Retro，直接用待關閉（#399）。adapter 有 Retro collect 條目時，worker 在寫 `DONE` 前、coordinator 在交接後自己跑 `/retro`，hook 不會把已是待關閉的分頁降回待 Retro（#327）。切換用 `scripts/tab-state.mjs`，在 Orca 聊天裡跑的 session（沒有 terminal handle）改用 `orca chat rename` 改聊天標題，聊天沒有關閉指令、不會被自動關（#335）；格式、改名時機與轉換條件寫在 adapter 的分頁狀態（Tab state）段 |

確切的子命令與旗標以專案 adapter 的 Dispatch、Watch、Close 行為準（ron-skills 一律寫成 `"$ORCA_CLI_COMMAND"`，每台機器把它設成自己的 Orca CLI）。從 WSL 呼叫 Orca 時，`worktree create` 常先回 `runtime_unavailable` 或 `runtime_timeout` 但其實已經建好：只呼叫一次，用 `git worktree list` 確認，不要重試（見 [08 常見坑](08-pitfalls.md)）。

## Codex 跨模型 review

L1／L2 的 review 是 Claude 的 `code-review` skill。L3 在 adapter 的 Review 段加上 Codex 的 runner，只做 code review，用在兩個地方：

- **跨模型挑戰**：兩輪 review 後仍有爭議的 finding，或高風險 Issue 上的 finding，同一個問題分別問 Claude 與 Codex，報告兩邊同意與分歧之處再決定。
- **worker 的最後一輪**：最後一次 review 之後有修正時，在最終 candidate 上用 adapter 的 review 指令（有 Codex runner 時就是它）跑一輪只審不修；最後一次 review 之後沒有修正（第 1 輪就乾淨也算）時，那一次 review 就是最後一輪，不再多跑（#893）；P2 以上只要有一項不是兩輪修正時已經裁定的產品取捨，就先把這些發現逐條寫進 checkpoint 的 `final review-only round` 段，再 `STOP`，原因寫 `findings after two review cycles`，coordinator 重派一個 worker（ron-skills 先以不帶 `--note` 的 `pilot-dispatch.mjs --fresh` 產生整併範圍草稿：prior SHA、共同改過的檔與條目、最後一輪 review-only 原文，coordinator 只補「怎麼整併」）；否則 P3 記進 rulings 後照常 `DONE`，兩輪修正時的產品取捨以 `confirm` 裁定隨結果交回，結案前由你確認。adapter 沒有確認 gate 時，只要兩輪修正時有過產品取捨，就算這一輪沒再列出，也 `STOP`，原因寫 `decision <摘要>`，coordinator 開 gate。每一輪修正只改阻擋的發現，不阻擋的建議轉 follow-up，不在同一輪順手做：順手的改動沒有自己的 review 就進到最後一輪。
- **Issue 沒要求的檢查**：worker 實作時自己加了驗收沒要求的檢查、lint 或靜態掃描，第一輪 review 前先把它認得的寫法（支援子集）寫成 checkpoint 的一條裁定（rulings），每一輪 review 的輸入都會帶上（ron-skills 的 Codex runner 收 rulings.md）；子集外寫法的發現不論 reviewer 給幾級都只算 P3、不擋，最後一輪只審不修也一樣，支援的寫法誤判或當掉照樣擋（#920：#917 的 worker 自加 `detached: true` 的 regex 掃描，每輪 review 都找到新邊角，兩輪後停下，重派劃了界線才一次過）。worker 擴大到驗收沒點名的輸入形式（另一個入口、參數形狀或路徑寫法）時同理：第一輪前把支援的形式寫成裁定，範圍外的發現只算 P3；或那個入口維持 base 行為（#944：#943 給 `pilot-watch.mjs` 加了直接傳 checkpoint 路徑的入口，三輪 review 各找到一種新路徑寫法）。

每一輪都先跑 Codex runner，不依記憶或交接裡的額度描述跳過。撞到額度時 runner 會分清是 5 小時額度、週額度還是 credits，記下重置時間（解析不到就讀 Orca 顯示的額度重置時間，再讀不到才估撞到時間＋5 小時）；重置前的每一輪它自己印 `reason=quota-wait`、不呼叫 Codex，時間一到自動改回 Codex，owner 可用 `--force-codex` 提前試。只有 runner 印出 `REVIEWER=claude reason=<quota|quota-wait|not-installed|not-logged-in|timeout|error:…>` 時，那一輪才改用 `code-review` skill，並在報告寫出 reason；成功時印 `REVIEWER=codex`。每次結論都記在主 checkout 的 `.scratch/review-log.jsonl`，事後查得到。

高風險 Issue 的獨立情境驗證不用 Codex：adapter 列的高風險類別（權限、金流寫入、跨模組路徑之類）在 candidate 產生後，由 adapter 指定、沒寫程式的全新驗證者（通常是全新的 Claude 子代理）在 candidate SHA 用 adapter 的 driver 跑至少一個情境，記下 SHA、指令、觀察結果。這筆紀錄是合入證據，diff review 不能取代。

## `/retro-collect`

adapter 有 **Retro collect** 條目時，任何 session 跑 `/retro`（退役 coordinator、`/issue-run --pool`、手動 `/issue-run` 或一般 session）都以收集模式進行：先依候選提到的名稱查開著的 Issue，再把其餘候選開成一張掛 `retro-candidates` label 的 Issue（一個 session 一張，內文逐條列候選；證據寫完整指令與輸出，或 session id 加 jsonl 行號，不用 `…` 省略（讀 transcript 用 `node scripts/session-log.mjs <session 前綴> [--lines a-b] [--grep <regex>]`，每個 tool call 只印一次、不截斷，連同結果與 hook 的 `blockingError`，不手寫 jsonl 解析器），沒重現過的原因標成推測），不自己實作。開單門檻（`/retro` 的 **Issue bar.**）：只有三類候選可以開單：代碼品質（讓產品程式碼出錯、難維護，或造成測試漏洞）、降低 token（能明顯減少 agent 的 token 用量）、流程穩定（讓 issue-pilot、coordinator、CI、排程卡住、失敗或需要人介入）；措辭、文件小修、一次性狀況、個人偏好、跟現有規則重複的不開單，最多寫進記憶或直接丟掉；屬於三類但影響小又只發生過一次的先寫進記憶，等重複出現（之前的 `retro`／`retro-candidates` Issue（含已關閉）、`.scratch/retro/reports/` 的收集報告或記憶裡已有同類紀錄）再開。`/retro-collect` 另開 `retro` Issue 時也照這個門檻，不到門檻的候選在計畫標 `dropped below issue bar`。候選寫在 tracker，另一台機器也看得到（[ADR 0003](../adr/0003-tracker-shared-state.md)）。之後在任一 session 輸入 `/retro-collect`：先比對整合分支：整合分支（只在本機的用本機分支，否則 fetch 後的 `origin/<整合分支>`；都沒有就不比）自 merge-base 以來改過 `docs/agents/` 的 `.md`（三點 diff：主 checkout 領先整合分支、或只差 stamp 檔時不算，#909）時，條目改用 `git show` 讀整合分支版、腳本在整合分支的 worktree 跑（主 checkout 落後時讀到的是舊條目、舊腳本，#406），再認領所有開著的 `retro-candidates` Issue（別的 session 認領中的略過；同時帶 `cloud` 標籤的由雲端自動流程自己收，也略過；adapter 寫了怎麼判斷認領者已停、怎麼接手時，接手停掉的那張）、彙整成一份計畫（合併重複；repo 有 `scripts/retro-judge.mjs` 時逐張先用它以 `claude-api -p` 判斷 adopted／covered／dropped 與重複，第一行是 `RETRO_JUDGE_FALLBACK` 時才由本 session 自己判，並在報告列出該筆與原因，重現、實作與落地不經 `-p`；回報指令失敗或腳本、hook 行為的候選，先在整合分支版（沒有整合分支時是目標分支）重跑 Issue 引用的原指令（會寫 tracker 或遠端的指令只把同樣的輸入餵給 hook 或腳本，不真的寫），不重現就標 `covered <修好的 commit>` 並註明回報的 session 跑的是舊版；提議讓某支腳本依另一支腳本輸出的某行行事時，先用實際傳的參數跑一次產生端，確認那行會出現；候選是否已在其他 worktree 的未合入改動裡，用 `node scripts/worktree-overlap.mjs --main <目標分支> [<檔案>…]` 一次列出各 worktree 改到的檔與 `- **<名稱>.**` 條目，不再手寫迴圈）、在單一 retro worktree 實作採用項（互不重疊的檔案組各派一個新的 subagent；同時符合四項的由收集者自己改、不派：計畫階段已讀過要改的內容、check／hook／測試類候選已重現、改法已定、預計增加加刪除合計不超過 10 行（不計測試檔，檔案數不限），任一項不符或無法確定就照舊派；行數是動手前的估計，超過也由收集者做完；計畫行加註 `self`，新增檢查的證明、檢查與 `code-review` 不變；`UNIT_CASCADE on` 時不適用，每一組照舊由 sonnet 子代理先寫，#1105；修 check、hook、測試類候選前，先用 transcript 裡的原指令重現（用 `session-log.mjs` 依 Issue 寫的 session 與行號讀出），原因和 Issue 推測的不同時照重現結果修；skill 的來源 checkout 是別的 repo 時，在那個 repo 開 worktree、照它的 adapter 落地，不直接 commit 或 push 它的 `main`；要交到別的 repo tracker 的候選，依改動的檔案組各開一張，開前逐檔查重複），commit 後、合入前跑 `code-review`（基準是和目標分支的 merge-base，Spec 是計畫檔加每張收集的 Issue），阻擋的 finding 修完再落地，合入前在 retro worktree 用 `node scripts/worktree-overlap.mjs --mine` 只拿自己改過的檔重查（本機 `main` 被別的 session 推進時，`git diff --name-only main HEAD` 會混進 main 自己改的檔），照 adapter 的 **Retro collect** 條目合入並 push，最後逐張結案：先重讀留言（已被 `Closes #<n>` 關掉的也讀），超出計畫檔記的留言數的每一則都要有結果（併入某個候選的結果、轉到接手的 `retro` Issue，或列為新候選：這時不再改 code，過了開單門檻就另開 `retro` Issue，否則記 `dropped below issue bar`），再留言結果並關掉（#1002：認領後才補上的證據隨關單遺失）；宣告 `Close command:` 的專案不做這段。太大、要排依賴或要 worker 跑完整流程的候選，以及要改的檔正被別的 worktree 為不同問題改著的候選（`worktree-overlap.mjs` 印 `OVERLAP_WT`），另開一張 `retro` Issue（同時掛 `bug` 或 `enhancement` 分類 label，triage 才列得到）交給 pilot，計畫裡標 `blocked → #<n>`；它要等的單（改到同一批檔案、或要排在後面合入的）開單時就建成 `blocked_by` 關係，不只寫在內文，Pool 只讀關係；pilot 的 Pool 先挑 `retro` 單，`retro-candidates` 不進池子。收集模式的 Issue 開頭記下來源分頁的 `Orca: <handle>`（沒有 Orca handle 的聊天視窗改記 `Chat: <session id>`：`/retro-collect` 不會自動關它，session id 讓人對得出是哪個視窗），關單後 `/retro-collect` 關掉標題還是 `待關閉｜` 的來源分頁（已結案的 `retro-candidates` Issue 也再掃一次，分頁可能在收集之後才變待關閉），其他狀態的留著並列在報告裡；關閉印 `terminal_handle_stale` 表示分頁已經不在，報告列為已不存在並刪掉那份標題記錄。repo 有 `scripts/retro-tab-close.mjs` 時這整段由它一次做完（只讀一次 `terminal list`，每個 handle 印 `TAB_CLOSED`／`TAB_GONE`／`TAB_OPEN <標題>`／`TAB_CLOSE_FAILED`，已不在的一併刪標題記錄；認領的 Issue 的 handle 沒有任何一行時算在 `SUMMARY` 的 `untracked`，報告直接列為已不存在，#869；印了 `TAB_LIST_FAILED` 表示讀不到 `terminal list`，這時沒有行的 handle 列為狀態不明、下次再跑），不再手寫迴圈；`tab-sweep.mjs` 關掉分頁時也刪它的標題記錄（#843：一次 50 個 handle 有 28 個是過期記錄）。adapter 沒寫 **Retro collect** 條目時會停下並說明。pilot 底下不必人到各分頁打：worker 寫 `DONE` 前、coordinator 交接後都以 Skill tool 自己跑 `/retro`；停下（`STOP`）的 worker 不跑，之後 coordinator 以 `pilot-batch close-nochange` 直接結案、不重派時，它在結果行前多印 `STOP_RETRO <n> <session id> → <指令>`，coordinator 在 Retro trigger 步驟跑箭頭後的指令，在主 checkout 開新分頁打 `/retro <session id>` 補跑（已有開著或已關、標題 `retro <session 前 8 碼>` 的 `retro-candidates` Issue 時不補，#824）；adapter 的 Pilot 段有 **Retro trigger** 條目時，coordinator 每輪在 Project hooks 之後的 Retro trigger 步驟（安全點：這一輪還沒 stage、合入或 push；adapter 沒有 tick hooks 也照做：這一步原本寫在 Project hooks 段的後半，「沒有 hook 就略過這一步」讓 coordinator 連它一起跳過，retro 積了 20 張、74 小時沒觸發）判斷要不要收集：setup-workflow 的 `pilot-probe.mjs` 每輪就印 `node scripts/pilot-retro-due.mjs <主 checkout>` 的結果行，沒有這支 Probe 的專案自己跑它：未收集的 retro（開著的 `retro-candidates` Issue；宣告名單的專案是 `Roster due:` 列的名單行）達 `count` 則（預設 5），或至少一則、最舊的已滿 `age`（預設 8 小時）時印 `RETRO_DUE`，coordinator 跑它箭頭後的 `--start`，在 Retro collect 條目指定的 checkout 開新分頁打 `/retro-collect`（不用 Skill tool，coordinator 照常 tick）；有 batch 在 stage 到合入之間時印 `RETRO_WAIT`，暫停中的收集（`.scratch/retro/<key>/paused`）不看門檻印 `RETRO_RESUME <key>`，`--start` 開的分頁打 `/retro-collect 接續 <key>`，不開新收集；上次開的收集分頁標題還是 `處理中｜`，或有手動開的收集（計畫檔 4 小時內改過、沒有報告、它的 retro commit 也還沒落地，#874）時印 `RETRO_RUNNING`，都等下一輪（行尾帶 `stuck=<h>` 時當輪照箭頭後的指示處理）；收集分頁閒置、最後一句是問句時改印 `RETRO_ASKING <handle> <問句>`，不等 stuck 門檻，coordinator 當輪讀畫面，規則答得出就在該分頁回答，產品決策才交給人（#983：收集者問了一句後空等 4 小時）；全機 worker 上限已滿時 `--start` 不開分頁，印 `RETRO_START_FAILED capacity …`。門檻在條目宣告一行 `Retro trigger: count=<n> age=<h>h`，行尾可加 `repo-cap=<n>`：這個 repo 的 worker 與 session 已占滿 n 個名額時改印 `RETRO_WAIT repo-cap <合計>/<n>`、不開分頁，名額空出後恢復（#1032）。`/retro-collect` session 自己的 retro 單帶 `From: retro-collect` 一行，不計入門檻，免得收集一輪接一輪自己觸發（#327）。每次自動開分頁，`pilot-retro-due.mjs --start` 都在 `.scratch/retro/triggers.log` 追加一行 JSON（時間、觸發條件 count 或 age、未收集數、最舊時數、分頁 handle），並在 `decisions.md` 記一列；`/retro-collect` 結束時以 `--log-collect` 在同一個檔追加收集結果（落地失敗或還在等 CI 時帶 `--stopped`，這行就不算收完，暫停後會印 `RETRO_RESUME`；一張都沒認領到、空手結束時也記一行，不帶 `--stopped`，否則 Probe 一直把它算成 `RETRO_RUNNING`；之後一小時內 Probe 印 `RETRO_RUNNING empty-<key>`，等認領者滿 stale 門檻，#913），查自動觸發有沒有接上就讀它。`/retro-collect` 列 `retro-candidates` 時帶 `--limit 1000`（`gh` 預設只回 30 張，一次 42 張只收到 30 張），並核對列到的張數等於開著的張數。關單後它也刪掉記憶裡已由這些 Issue 記錄的條目（候選已 `done`、`covered` 或 `blocked → #<n>`）：已關的 Issue 與收集報告本來就是開單門檻會查的紀錄，條目留著只追加 `FIXED` 讓一份記憶檔長到 29 KB（#865）。收集報告裡給 owner 否決的段落（各候選的結果與開出的 `retro` Issue）另寫到該 checkout 的 `.scratch/retro/reports/<YYYY-MM-DD>-<key>.md`，沒人看的分頁關掉也查得到。收集自己的 land 印 `STOP ci-failed` 時，失敗落在 retro 分支改過的檔或重現得出來，就在分支上修好、重跑檢查與同一條 land 指令；重現不出來、與分支無關或同因第二次失敗才停下回報人（#901）。

候選要留在本機的專案，在條目宣告 `Roster command:`、`Collect command:`、`Close command:` 三行（三行都寫或都不寫，只寫一部分就停下），並寫明名單輸出怎麼讀、候選檔的格式、結案指令的佔位符怎麼填。`/retro` 跑 `Collect command:`，看輸出第一行：`COLLECT <檔案>` 把候選寫進該檔、不實作；`NORMAL` 照常實作。`/retro-collect` 的名單、計畫與結案改用宣告的指令，不開也不收 `retro-candidates` Issue；太大的候選照樣開 `retro` Issue。要讓 Retro trigger 計數時，條目再宣告 `Roster due: <TOKEN>[,<TOKEN>…]`：名單輸出第一個字是這些 token 的行各算一則，年齡取行內第一個 ISO 8601 時刻，沒有時取行內第一個存在的檔案的 mtime。代價是另一台機器看不到候選（[ADR 0003](../adr/0003-tracker-shared-state.md)）。

## 專案自訂的分級

L1／L2 的分級入口一律是 `/triage`。專案的分級規則多到 `/triage` 裝不下時，可以做一個專案層 skill 取代它，並在 adapter 的 Readiness 段指向它。例子是 L3 實例的專案層 issue queue：先列出待補關聯、待釐清、可開工、阻塞中四區總覽，再逐張釐清，並在 ready 前檢查本文的固定區塊。這是專案擴充，不是 L3 的必要條件。ron-skills 另有使用者層的 `/issue-queue`（照 `issue-pool.mjs` 分桶、照 `/triage` 的規則細化，不取代 `/triage`）。專案層 skill 取名 `issue-queue` 是受支援的覆寫：使用者層 `/issue-queue` 的 step 0 偵測到 `.claude/skills/issue-queue/SKILL.md` 就整份轉交，adapter 也能以這個路徑直接引用它。

## L3 實例的其他擴充

L3 實例另外加了 SQL Issue 與共用環境讀回、Docker 測試單一入口、整合分支 lock 與預約、回歸排隊、定期完整驗收、固定 SHA 的 push 腳本與發布導讀站等擴充，細節見 <https://spay2-workflow-docs.pages.dev>；它們都是在本流程之上因為專案需要而加的，不必照搬。
