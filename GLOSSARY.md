# ron-skills

個人 skill 層：把 Issue 交給 agent 交付的流程，以及各專案如何選擇並導入這套流程。

## 工作流程選擇

**導入等級**:
一個專案採用交付流程的深度，分 L0 不導入、L1 基本、L2 守門、L3 常駐四級；每一級都是完整可用的流程。
_Avoid_: 方案、模式、tier

**擴充**:
與導入等級正交、可分別勾選的專案特性，例如卡關單、外部測試環境、自訂分級入口；等級相同的兩個專案靠擴充區分。tracker host 與程式碼 host 不是擴充，由 `/setup-workflow` 的 Host 站確認。
_Avoid_: 外掛、preset、專案原型

**tracker host**:
Issue 所在的平台，`github`、`gitlab` 或 `local`（repo 裡的 Markdown Issue），由 `docs/agents/issue-tracker.md` 判斷；可以和程式碼 host 不同。
_Avoid_: tracker 種類

**程式碼 host**:
`origin` 所在的平台，`github`、`gitlab`（含 http、IP 的自架 GitLab）或 `local`（沒有 remote，沒有 PR／MR 與遠端 CI）；adapter 的 Delivery 段依它寫指令。
_Avoid_: remote 種類、git host

**CI 執行端**:
合併前跑單一檢查入口、把結果當作 CI 證據的地方，分遠端（GitHub Actions、GitLab pipeline）與本機（交付端在要合入的 SHA 上自己跑）；預設遠端，遠端沒啟動時才改用本機。
_Avoid_: 方案、模式

**adapter**:
專案寫給 agent 讀的一份設定，記錄自己的 tracker、檢查、交付指令，以及 L3 的 Pilot 段。
_Avoid_: 設定檔、profile

## 共用 script

**正本**:
放在 ron-skills、供各專案複製使用的通用 script 與它的測試；專案裡的是副本，不是另一份來源。
_Avoid_: upstream、master copy、原版

**分歧**:
專案副本與正本不一致的狀態，分成正本較新、專案本地改過、兩邊都改了三類。
_Avoid_: drift、不同步

**體檢**:
對已導入的專案比對 adapter、文件與實際使用，找出等級標示錯誤、分歧、隱性跨 repo 依賴、adapter 缺段落（`## Platforms`；程式碼 host 不是 local 時還有 `## Delivery`），以及 Platforms 列了 macOS 時 scripts/、bin/、git hook 的可攜性違規。
_Avoid_: audit、健檢、檢查

**pilot 存檔**:
coordinator 跨 session 保存進度的一組狀態檔，例如批次 checkpoint、決策紀錄、hold、session 紀錄；格式由契約固定，正本 script 只依這份契約讀寫。
_Avoid_: Program store、scratch、狀態檔

## Issue 組織

**母單**:
範圍已定、子單已拆好的分組 issue；本身不派工、不驗收，開關跟著子單走。
_Avoid_: epic、map、總單

**對應單**:
另一個 repo 裡處理同一件事的 issue，在本文寫成「對應單：<owner>/<repo>#<m>」（github.com），GitLab 或 GitHub Enterprise 上的寫成 issue 網址（「對應單：http://192.168.200.202/spay/spay2/-/issues/692」），host 決定用 `gh` 還是 `glab` 留言；這張 issue 合入後，pilot 到對應單留言交接。整句寫在「」、code span 或 code block 裡的是引用，不算。
_Avoid_: 關聯單、mirror issue

**池子**:
開著、可以直接派工的 Issue：標 `ready-for-agent`，而且不是母單、沒被 block、沒被認領、沒有開著的 PR 指向它。`orca-session-send.mjs --queue` 的 queue 是 Claude Code 排到下一輪的訊息，與池子無關。
_Avoid_: queue、backlog、待辦

**認領**:
session 開始處理一張 Issue 前，在 tracker 上把它指派給自己，讓其他機器或 session 不會撿到同一張；同一個帳號分不出 session，所以先留一則「認領：<機器>／<session>」留言再指派，<機器> 是這台的隨機機器代號（`node scripts/issue-pool.mjs machine` 印出），不是主機名稱。
_Avoid_: lock、claim、佔單

**看板**:
GitHub Project「ron-skills 進度」，把每張開著的 Issue 依池子的分桶放進七欄之一；分桶才是準，看板只是鏡像，卡片不手動拖。
_Avoid_: board、kanban、進度表

**Retro 候選**:
`/retro` 在收集模式開的候選單，等 `/retro-collect` 一起實作；不進池子，在看板上獨立一欄。
_Avoid_: retro 單、retro backlog

## 雲端流程

**雲端流程**:
帶 `cloud` 標籤的單由 GitHub Actions 啟動雲端工作完成的流程，和本機的 pilot 互不依賴（ADR 0006）。
_Avoid_: 雲端 pilot、自動化

**總管**:
雲端流程裡決定下一步的固定程式（`scripts/cloud/coordinator.mjs`），不是 Claude session。
_Avoid_: 雲端 coordinator、調度 agent

**派工**:
總管啟動一次雲端工作的紀錄，有自己的代號；從派工留言開始，到「已結束」留言為止。
_Avoid_: 任務、job

**總開關 Issue**:
掛 `cloud-stop` 就停下整條雲端流程的那張單，號碼寫在設定檔的 `control_issue`。
_Avoid_: 控制單

**保護檔案**:
雲端 PR 碰到時，審查要逐檔寫有沒有放寬規則的檔案。分兩級：設定檔 `protected_paths` 列的是第一級，雲端工作不能改，合併一律由擁有者決定；`review_paths` 列的是第二級，雲端工作可以改，有放寬或不確定才由擁有者決定。
_Avoid_: 敏感檔案

## 分頁狀態

**分頁狀態**:
Orca 分頁標題最前面的前綴，表示這個 session 走到生命週期的哪一步，分成處理中、待 Retro、待關閉三種。
_Avoid_: tab status、標籤

**處理中**:
session 還在處理這件事，包含停下來等使用者回答或核准。
_Avoid_: 進行中、WIP

**待 Retro**:
session 的工作已經做完，等使用者在這個分頁跑 `/retro`。adapter 有 Retro collect 條目時，pilot 的 worker 與交接後的 coordinator 自己跑，通常直接到待關閉。
_Avoid_: 完成、done

**待關閉**:
session 的 `/retro` 已經結束，或 session 只回答問題（工作區乾淨、沒有 commit，不經待 Retro），分頁可以關。
_Avoid_: 可關閉、closed
