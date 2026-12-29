# ron-skills

個人 skill 層：嵌套在 Matt Pocock skills 與 pstack 之上，不修改上游原始檔。

**判斷標準**：改動要讓 Matt、pstack 更新後仍相容，且原有工作流不變，以 `bin/check --upstream` 驗收。「統一 skill 來源」本身不是目標。

**未採用的合併（2026-11-01，不要再提）**：不採用 `chore/unify-skill-sources` 的 `d2c1d5e`。`confirm-understanding`、`edit-article`、`obsidian-vault`、`resolving-merge-conflicts` 繼續連到 `~/Documents/Workspace/skills`，四個 `misc/` skill 繼續連到 1.3.1 安裝包，`loop-me`、`writing-fragments`、`writing-shape` 不加 `effort: high`。這些 repo 外的來源由 `bin/sync-skills --check` 的 `EXTERNAL`、`DANGLING` 行列出。

## 三層分工

| 層 | 位置 | 內容 | 誰改 |
| --- | --- | --- | --- |
| Matt 原版 | `~/code/skills`（`main`，只追上游） | 工程方法：`tdd`、`code-review`、`implement-spec`… | 只 `git pull` |
| pstack 原版 | `~/code/pstack`（`backnotprop/pstack` mirror，`main`） | 編排與原則：`poteto-mode` 的 Autopilot playbook、`principle-*`、`show-me-your-work`、`ketchup` | 只 `git pull` |
| 個人層 | 本 repo | `issue-run`／`issue-pilot` 編排、`explain`、`overlays/` 補丁 | 自己 |
| 專案 adapter | 各 repo 的 `docs/agents/issue-run.md` | tracker、gate、驗證、交付指令 | 各專案 |

## 安裝與升級

```bash
bin/sync-skills --check   # 只檢查 overlay 能否套用在目前的 Matt 版本，並提示上游新增的 skill
bin/sync-skills           # 重建 ~/.claude/skills 與 ~/.agents/skills 的連結，並把 hooks/ 連到 ~/.claude/hooks；在 WSL 裡另建 windows-skills.txt 的 Windows 連結
bin/sync-skills --list    # 列出所有可用 skill：user/model、名稱、來源（在專案目錄執行會含專案 skill）
```

**註冊全域 hook `orca-tab-title.sh`**：`bin/sync-skills` 只把 `hooks/orca-tab-title.sh` 連到 `~/.claude/hooks/`，不會註冊；換機或新裝時要自己在使用者層 `~/.claude/settings.json` 的 `hooks` 加三個事件：`UserPromptSubmit`、`Stop`、`PostToolUse`（matcher `Bash`），三個用同一條指令（沒有 `ORCA_TERMINAL_HANDLE` 或連結不存在時不動作，一律 exit 0）：

```json
"hooks": {
  "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "[ -n \"${ORCA_TERMINAL_HANDLE-}\" ] && [ -x \"$HOME/.claude/hooks/orca-tab-title.sh\" ] && \"$HOME/.claude/hooks/orca-tab-title.sh\"; exit 0" }] }],
  "Stop":             [{ "hooks": [{ "type": "command", "command": "[ -n \"${ORCA_TERMINAL_HANDLE-}\" ] && [ -x \"$HOME/.claude/hooks/orca-tab-title.sh\" ] && \"$HOME/.claude/hooks/orca-tab-title.sh\"; exit 0" }] }],
  "PostToolUse":      [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "[ -n \"${ORCA_TERMINAL_HANDLE-}\" ] && [ -x \"$HOME/.claude/hooks/orca-tab-title.sh\" ] && \"$HOME/.claude/hooks/orca-tab-title.sh\"; exit 0" }] }]
}
```

已有其他 hook 的事件，把這一組加進該事件的陣列，不要整段覆蓋。

Windows（WSL）與 macOS 共用這份寫法（macOS 2026-12-06 依此註冊，`sh hooks/orca-tab-title.test.sh` 全數 PASS；WSL 端既有註冊若寫法不同，以實際寫法為準並補在這裡）。hook 找 Orca CLI 用 `ORCA_CLI_COMMAND`，沒設時用 WSL 的 `orca-ide`，找不到就靜默結束，所以 macOS 要先在 `~/.zshrc` 設好 `ORCA_CLI_COMMAND`（[01-tooling](docs/workflow/01-tooling.md)）。用途：Orca 分頁標題只寫「#單號＋描述」（單號取自 issue worktree 的分支）；標題已帶 `scripts/tab-state.mjs` 的狀態前綴（`處理中｜`、`待 Retro｜`、`待關閉｜`）時完全不動標題。它和 tab-state 不互相取代：tab-state 管有狀態前綴的工作流標題，這支只補沒走 tab-state 的分頁。

`--check` 也對 `~/.claude/skills`、`~/.agents/skills` 裡連結來源所在的 repo 比 `HEAD..@{upstream}`：只用上次 fetch 的結果、不連網，落後時在 stderr 印 `SKILLS_BEHIND <repo> <落後 commit 數>`（只提示，不影響 exit；沒有 upstream 或不落後的 repo 不印）。看到就到那個 repo `git pull --ff-only` 再跑 `bin/sync-skills`。本 repo 不預設在 session 開頭提示；想要的人自行在 `~/.claude/settings.json` 掛 `SessionStart` hook 跑 `bin/sync-skills --check`（#380）。

升級 Matt：`git -C ~/code/skills pull --ff-only https://github.com/mattpocock/skills main`；`--check` 通過並試跑後，更新 `matt-skills.txt` 的 `# pin:`，再跑 `bin/sync-skills`。升級 pstack：`git -C ~/code/pstack pull`，`--check` 通過並試跑後，更新 `pstack-skills.txt` 的 `# pin:`。出現 `OVERLAY_FAILED` 代表上游改到補丁位置，連結保持舊版，重做該補丁後再同步。本機 `~/code/skills`／`~/code/pstack` 的 HEAD 不是 pin、又沒設 `MATT_SKILLS`／`PSTACK_SKILLS` 時，`bin/sync-skills` 自動改用主 checkout 的 `.scratch/upstream-pin/<matt|pstack>-<pin12>` pin 版快取（印 `UPSTREAM_PIN_CACHE`），worker 的 `bin/check`、pre-commit 與合入後的同步不必先手動同步上游；抓不到 pin 時印 `UPSTREAM_PIN_UNAVAILABLE` 與 fetch 修法，這時的 `OVERLAY_FAILED` 是上游沒跟上，不是補丁壞了（#785）。

- `matt-skills.txt`：要連結的 Matt skill 清單（相對 `skills/`）；`-<path>` 表示刻意不連結。`--check` 列出的 `NEW` 行，二選一加入清單。
- `pstack-skills.txt`：pstack 白名單，同樣格式；`# pin:` 記錄驗證過的上游 SHA，HEAD 不同時只警告。不連結的理由只有三種：與 Matt 或本 repo 的流程重疊（`tdd`、`teach`、`reflect`／`recall`／`correct` 已併入 `retro` 與 `issue-run`、`swarm` 由專案的分區掃描涵蓋）、與 repo 規範衝突（`no-comments` 的刪註解策略、`technical-writing` 的英文句式規則），或 Cursor 專屬。pstack 的方法沒有一個需要兩家以上模型，Claude 即可，Codex 只做 code review；`arena` 以 overlay 接本機 worktree 與 Claude judge，`poteto-mode` 的 Eval playbook 經由它執行。`create-formal-verification-skill`／`maintain-formal-verification-skill` 用於金流與並發屬性的形式驗證（TLA+ 等），`statechart` 是前者讀 TLA+ 結果的依賴，一併連結。
- `windows-skills.txt`：要連到 **Windows** `~/.claude/skills`（`C:\Users\<you>\.claude\skills`）的本 repo skill（相對 `skills/`，兩層 `<類別>/<名稱>`；`overlay/<名稱>` 是套了 `overlays/<名稱>.patch` 的上游 skill，連到 overlay build `~/.local/share/ron-skills/overlay/<名稱>`），給 Windows 上的 Claude Code，例如 Orca bot；依賴 WSL 主 checkout 的 `issue-run`、`issue-pilot`、`issue-queue`、`retro-collect` 不列（#400）；討論類的 `grilling`、`grill-with-docs`、`domain-modeling`、`to-spec`（取代 Windows 舊分支 `C:\Workspace\open_source\skills` 的同名版本）與新增的 `spec-review` 也在清單上（owner 2026-12-23 R1-Q1）。Windows 端其他 skill 仍是舊分支，有兩處銜接不上：新 `to-spec` 不產生舊 `/to-tickets`、`/run-issue-workflow` 要讀的 handoff，拆票與實作改在 WSL 跑；新 `domain-modeling` 寫 `GLOSSARY.md`，舊 `triage`、`tdd`、`improve-codebase-architecture` 等讀寫 `CONTEXT.md`，還在用 `CONTEXT.md` 的 repo 先不改名，在它的 `CLAUDE.md` 註明詞彙表是 `CONTEXT.md`，免得變成兩份。Windows 上的 Claude Code 只讀 Windows 的 `~/.claude/skills`，看不到 WSL 那份。在 WSL 裡執行時，sync-skills 透過 interop 以 `cmd.exe /c mklink /D` 建 Windows 原生 symlink，指向**主 checkout** 的 `\\wsl.localhost\<distro>\…`（從 worktree 執行也一樣；WSL 沒開時 Windows 端讀不到）。從 `/mnt/c` 用 `ln -s` 建的是 WSL 專用 symlink，Windows 打不開；junction 不能指向 UNC 路徑。建 symlink 要開啟 Windows 開發人員模式（設定 → 系統 → 開發人員專用），或在系統管理員權限下執行，否則印 `WIN_LINK_FAILED` 並 exit 1（WSL 目標照常同步）。只新增或更新清單上的項目，Windows 端其他連結與實體目錄（`learned/` 等）一律不碰，從清單拿掉的項目也不會自動刪除，`--check` 會對目標在本 repo 或 overlay build 底下、但已不在清單上的 Windows 連結印 `WIN_ORPHAN <連結> -> <目標>`（指向其他來源的連結不報，#389）。`--check` 以 `WIN_MISSING`／`WIN_WRONG`／`WIN_NOT_LINK`／`WIN_ORPHAN` 回報狀態（只提示，不影響 exit）；不在 WSL、沒有 `/mnt/c`，或設了 `SKILL_DIRS` 而沒設 `WIN_SKILL_DIR` 時印一行 `WIN_SKIP` 略過。`WIN_SKILL_DIR` 可改 Windows 目標的 WSL 路徑，設成空字串就不碰 Windows。
- `bin/check`：唯一的檢查入口，依序跑 `bin/sync-skills --check`、連結檢查、流程站三道守門、`tests/` 與 setup-workflow 正本的測試，diff 碰到的測試正本再各自單獨帶進空 repo 跑一次（`scripts/check-template-standalone.mjs`）；`bin/check --upstream` 改對 Matt 與 pstack 上游最新 main 檢查（與 CI 相同）；`bin/check --changed [<base>]` 只跑和 merge-base 之後變更路徑有關的步驟與測試（對應表 `scripts/check-subset.json`，挑法見 `scripts/check-subset.mjs` 檔頭；拿不準時退回完整套件），只有 pre-commit 用它。
- 流程站（`docs/workflow/`，產出在 `site/`）：`bin/check` 跑三道守門。`node scripts/build-workflow-site.mjs --check` 擋手改 HTML 或忘了重產；`node scripts/check-workflow-strings.mjs` 擋 spay2 專屬字串（專案名、`192.168.`、`feature/ron/#`，只放行 spay2 公開站網址）；`node scripts/check-workflow-sync.mjs` 在 `issue-run`／`issue-pilot`／`retro-collect`／`setup-workflow` 的 `SKILL.md` 或 `ADAPTER.md` 變動時失敗，對照 `docs/workflow/` 後執行 `--restamp`。
- setup-workflow 的 script 正本（`skills/engineering/setup-workflow/templates/`）：其他專案導入用的通用 script 與測試，來自 spay2、已去除專案字樣。本 repo 從正本複製的副本列在 `docs/agents/workflow-templates.json`（正本路徑、ron-skills commit、sha256），`tests/template-copies.test.mjs` 檢查每個副本與正本逐位元組相同、hash 與清單一致：要改就改正本，`git add` 正本後用 `node skills/engineering/setup-workflow/scripts/copy-templates.mjs . --no-tests --yes --staged <名稱>` 複製過來，副本、清單與正本同一個 commit。本 repo 不複製正本的測試，正本測試已由 `bin/check` 直接跑。
- 語言 hook（`.claude/settings.json` 掛 `scripts/claude-hook-language.mjs`）：在 `Stop`、`PostToolUse`、`PostToolUseFailure` 檢查使用者可見文字，以英文為主時 exit 2，要求 agent 改用繁體中文重新說明；規則見 `CLAUDE.md`。
- bare 防護 hook（`.claude/settings.json` 的 `PreToolUse`（Bash）掛 `scripts/claude-hook-unbare.sh`）：Orca 從 WSL 操作 worktree 時，可能在任何 session 進行中把主 checkout 的 `core.bare` 設成 true；hook 從 git common dir 找到主 checkout，呼叫 `scripts/pilot-unbare.sh` 還原並記入 `.scratch/pilot/decisions.md`。兩支都是 setup-workflow 正本的副本（#246）。
- zsh 陷阱 hook（`.claude/settings.json` 的 `PreToolUse`（Bash）掛 `scripts/claude-hook-zsh-equals.mjs`）：擋沒加引號、含 `*`／`?` 的 `--<opt>=<pattern>`（`--include=*.md`），zsh NOMATCH 找不到相符檔案會印 `no matches found` 並中止整串指令，要求把 pattern 加引號（#209；$SHELL 是 zsh 時，一般參數的 glob 此刻沒有相符檔案也擋，有相符的、或同一串指令前面會寫出相符檔案的放行，#287、#1060）；以 `issue/`、`pilot/`、`retro/`、`origin/` 開頭的分支 pattern（`issue/193-*`）也一樣擋，提示加引號或改用 `git branch --list '<pattern>'`（#218）；沒加大括號的 `$name:` 後接 zsh 修飾字字母（`git show $c:engine/x` 的 `$c:e` 取副檔名）也擋，提示改寫 `${c}:`（#408）。分隔字沒加引號的 heredoc 本文含反引號（#498）不在這支 hook 擋：範本由 `claude-hook-git-bypass.mjs` 擋，本 repo 由 `claude-hook-bash-pitfalls.mjs` 擋（#444）。以 `=` 開頭的字（`echo ===`）不再擋：Claude Code 的 shell 已帶 `NO_EQUALS`（#203、#1088）。
- 前導空白 `!` hook（`.claude/settings.json` 的 `UserPromptSubmit` 掛 `scripts/claude-hook-bang-space.mjs`）：Claude Code 只在訊息以 `!` 開頭時當 shell 指令執行，照抄交人指令時多帶的前導空白（` ! ls`）會讓指令被當一般訊息送出、沒有執行；hook 以 additionalContext `BANG_LEADING_SPACE` 要模型提醒使用者去掉空白重送，不擋訊息、不代跑（#346）。
- 主 checkout 防護 hook（`.claude/settings.json` 的 `PreToolUse`（Edit|Write|Bash）掛 `scripts/claude-hook-main-checkout.mjs`）：退回會讓主 checkout 的 `git status` 不乾淨的寫入（Bash 辨識 `sed -i`、`perl -i`、`>`／`>>` 與 `tee` 的目標），包括追蹤檔與未被 gitignore 的新檔，只管本專案的 repo（`$CLAUDE_PROJECT_DIR`）；Bash 目標裡的 `$變數` 用同一條指令的賦值或環境變數代換，解析不了的不算目標；pilot 的 Probe 看到主 checkout 有改動就停止合併。`.scratch/` 等 gitignored 檔照常寫。
- 本機 pre-commit（`.githooks/pre-commit`，`bin/sync-skills` 會連到 `.git/hooks/pre-commit`）：author 或 committer 的信箱不是 GitHub noreply 就拒絕，印 `COMMIT_IDENTITY_BLOCKED`；接著跑 `bin/check --changed`（子集；要完整套件時 `CHECK_FULL=1 git commit …`），完整套件留在 `/issue-run` 的 acceptance、pilot 每批的 Regression 與 CI；這棵樹剛通過完整的 `bin/check` 就跳過（`scripts/check-stamp.mjs`，子集通過不記）；成功時 stderr 印 `CHECK_SUBSET …` 與 `CHECK_PASS_SUBSET …`（退回完整套件時是 `CHECK_PASS …`），或 `CHECK_STAMP_FRESH <tree>`；要 commit 的樹和 HEAD 相同（只改訊息的 `--amend`、`--allow-empty`）時不跑，印 `CHECK_TREE_UNCHANGED <tree>`（#621）。流程站的兩道守門（`build-workflow-site.mjs --check`、`check-workflow-sync.mjs`）比對要 commit 的 index tree（pre-commit 以 `CHECK_INDEX_TREE` 傳給 `bin/check`），工作區沒 stage 的 `docs/workflow/` 或 `SKILL.md` 修改不會擋下無關的 commit，不要用 `git stash push -- <檔>` 繞（會連帶收走已 stage 的檔，#329）；CI 與手動 `bin/check` 照舊讀工作區。
- 本機 pre-push（`.githooks/pre-push`，`bin/sync-skills` 會連到 `.git/hooks/pre-push`）：拒絕更新或刪除遠端 `refs/heads/main`，印 `PUSH_MAIN_BLOCKED`；要推的提交（或 annotated tag）遠端還沒有、信箱又不是 GitHub noreply 時也拒絕，印 `PUSH_IDENTITY_BLOCKED` 與重建做法（只列短 SHA，不印信箱；規則與 pre-commit 共用 `.githooks/noreply-identity.sh`）。別的 project 的 session `cd` 進來 push 時 Claude hook 擋不到，git hook 誰 push 都會跑（#306，spay2 的 `2a17ad5`）。落地一律開分支，用 `LAND_CHECKS_TIMEOUT_MS=1800000 node scripts/land.mjs <分支> --title … --body-file …`（背景跑）；已有 clone 要重跑一次 `bin/sync-skills` 才會連上。
- CI（`.github/workflows/checks.yml`）：ubuntu 在 push 到 `main`／`ci/**`／`pilot/stage-*`、每天（台北 03:00，取代本機夜間檢查）與手動觸發都跑 `bin/check --upstream`；PR 不在 GitHub 跑，合入前的完整檢查由雲端工作跑，結果是 commit 狀態 `cloud-check`（[docs/cloud-flow.md](docs/cloud-flow.md)）；macOS 只在每天的排程與對 `main` 手動觸發時跑同一條（runner 常排不到，#87），不擋合入：PR 的必要檢查是 `cloud-check` 和 `privacy / check`，macOS 專屬的失敗要到每天的檢查才看得到；上游改到補丁位置時會先在完整檢查變紅。
- `overlays/<name>.patch`：對 Matt 或 pstack skill 的最小改動，同步時套在 `~/.local/share/ron-skills/overlay/<name>` 的副本上，上游 checkout 本身不變。改補丁用 `node scripts/overlay-edit.mjs <name>`：把上游 skill 複製到 `.scratch/overlay-edit/<name>` 並套上現有補丁，改完 `--write` 重產 `overlays/<name>.patch`（寫入前驗證新補丁套用後和編輯目錄相同），不手寫 `diff -u | sed`（#462）。上游升 pin 後補丁套不上時，它以補丁當時的舊 pin 三方合併：乾淨時印 `OVERLAY_REBASED <name>`；有衝突時印 `OVERLAY_CONFLICT <name> <file>`（exit 1，編輯目錄留衝突標記，手改後 `--write`）；舊 pin 的上游物件不在才印 `OVERLAY_FAILED`（#780）。在 worktree 裡驗收 overlay 用 `bin/sync-skills --dest <scratch 目錄>`：overlay、skill 連結與 hook 都放在那個目錄底下，不會把全域連結指到 worktree，驗收讀 `<dir>/skills/<skill>/SKILL.md`。
- 雲端自動流程（[docs/cloud-flow.md](docs/cloud-flow.md)、[ADR 0006](docs/adr/0006-cloud-flow.md)）：Issue 加 `cloud` 標籤後由總管（`scripts/cloud/`）啟動雲端工作完成。設定在 `.github/cloud-flow.json`：有沒有開看 `enabled`，總管在 GitHub Actions 還是 Claude 雲端跑看 `coordinator`（目前是雲端，完整檢查也由雲端工作跑）。雲端讀的 `.claude/skills/` 由 `node scripts/cloud-sync.mjs .` 產生，不手改；升級 pin 或改了 `overlays/` 裡它用到的補丁後要重跑，否則 `tests/cloud-sync.test.mjs` 會失敗。
- 只處理指向 Matt、本 repo 或 overlay 副本的 symlink；實體目錄與其他來源的連結不動。

## overlays 清單

| 補丁 | 內容 |
| --- | --- |
| `grilling`、`grill-me`、`grill-with-docs` | `effort: high`；`grilling` 在已同意的範圍內，把可逆、低成本、有證據支持的小決定交給 AI 自決，編號 `R<n>-D<m>` 列在每輪問題下方（決定、依據、怎麼還原）；架構、介面、授權、DDL、遷移成本、超出範圍、不可逆等仍要問使用者（完整清單在 overlay 的 Who decides 段），結束時給一份總結、不再要求二次確認，也不自動開工（owner 2026-12-23 R1-Q1）；另把「派子代理查事實」改為自己用工具查、範圍大才派，並在第一輪前列出與主題相關、還開著的 Issue；建議換掉使用者講的操作時要在題目點明，結束前列出每個決定後使用者實際看到的結果；建議答案點名 class、bean、設定 key 或 SQL 宣告形式時先查證存在並引用結果，建議兩項工作互不阻擋或 Blocked by 前先跑 repo 的開單前重疊檢查；`grilling` 在 `to-spec` 以外自己寫出 spec 時，給使用者看定稿前先跑 `spec-review` |
| `to-spec` | 發布前先跑 `spec-review`，使用者看到的是審查修正後的 spec |
| `domain-modeling` | repo 自訂的 ADR 版面與索引編號優先；主 checkout 不能寫時，詞條與 ADR 原文寫進負責實作的 Issue，由它在 worktree 提交 |
| `retro` | 候選開成 Issue 前，依它提到的名稱查開著的 Issue：同一件事就留言補證據不另開，只是同檔不同事就讓新單依賴它；寫入前檢查其他 session 的並行修改；adapter 有 **Retro collect** 條目時一律改為收集模式：不實作，把候選開成一張 `retro-candidates` label 的 Issue（一個 session 一張），等 `/retro-collect`；條目宣告 `Collect command:` 時改照該指令走，不開 Issue |
| `poteto-mode` | 本機 harness：先讀上游 `docs/harness/claude-code.md` 做名稱對照；repo 規則與語言優先、無 GitHub PR（對應 candidate／整合分支）、無 cloud（Orca terminal）、Codex 只做 code review、未連結 skill 改用 Matt 對應 |
| `code-review` | Standards 子代理固定 `model: sonnet`；Spec 子代理只在呼叫端參數帶 `low-risk` 時用 sonnet，否則沿用 session 模型（spay2 grill 2026-11-16 R1-Q6） |
| `diagnosing-bugs` | 用 tmux 起互動 `claude` 做實驗時，等待程序每次輪詢也看 `tmux capture-pane`，停在對話框（資料夾 trust、Enter to confirm）就立即回報，不只等結果檔 |
| `wizard` | 第 3 步：精靈需要使用者 shell 的變數時不開互動式 shell（`zsh -i`、`bash -i`，會被 SIGTTIN 暫停），先用繼承的環境變數，沒有時非秘密值只取 `~/.zshrc` `export` 行的字面值（不 `source`／`eval`）、秘密讀平台的秘密存放處（macOS Keychain、Linux／WSL 的 `secret-tool`），都拿不到時用 `ask`／`ask_secret` 問使用者；以 `VAR=value cmd` 前綴帶給其他程式、不當參數 |
| `arena` | 只用在昂貴、難逆轉且多解的設計決策；兩席都是 Claude worktree 子代理，judge 是沒寫候選的全新 Claude 子代理；Eval 只用於 worker／review／stop-policy 的 skill 變更 |

## spec-review

spec 討論完（`to-spec`、`grilling` 這類使用者在場的流程）、交給 AI 實作之前跑一輪「新人審查」：派一個沒看過討論的 `sonnet` 子代理，只給 spec 與 spec 直接引用的檔案（不遞迴，最多 8 個檔、約 150 KB，整輪目標約 8 萬 token），挑出看不懂（`unclear`）、互相矛盾（`contradiction`）、還沒決定（`undecided`）的地方，每條附 spec 行號與段落、建議修法或要問的問題；主 agent 依結果修 spec，需要使用者決定的照 `grilling` 的問法一次問完，最後才給使用者看定稿。`to-spec` 的 overlay 在發布前呼叫它，也可以手動 `/spec-review <spec>`；`issue-run`、`issue-pilot` 等無人值守流程不跑。

專案在 adapter（`docs/agents/` 底下的檔，通常是 `issue-run.md`）以固定段落宣告哪些類別不算缺失，審查不報：

```markdown
## Spec review

Not defects:
- Missing test plan, file boundaries, or phasing: child Issues and the adapter's acceptance section carry them.
```

沒有這段就只用內建的排除項（一般工程術語、對沒提供的檔案的推測）。新人讀者角色與「先轉述」檢查改寫自 Google Elephant-Goldfish Model 的 `agents/comprehension.md`（Apache 2.0），出處寫在 SKILL.md。

## issue-run

`/issue-run <ref> [<ref>...]`：把已 ready 的 Issue 不中斷地跑到本機 candidate commit。方法照 Matt 的 `implement` / `implement-spec`，專案事實全部讀 repo 的 adapter；沒有 adapter 時用 Matt setup 文件與 [ADAPTER.md](skills/engineering/issue-run/ADAPTER.md) 的預設值。push、合併到共用分支、產品決策仍由人負責。

`/loop /issue-run --pool [<N>]`：不開 coordinator，在同一個 session 照 `scripts/issue-pool.mjs` 的 `ready` 順序先認領再開工，一次跑一張到 candidate（不開 Orca 分頁、不並行，不需要 Pilot 段，只要 repo 有 `scripts/issue-pool.mjs`）；`<N>` 是最多跑幾張，預設跑完。每次醒來先接續自己認領、還沒做完的單，一張停下時留言寫明停點、跳過依賴它的單，池子空了或還有停下的單在等人時拉長間隔但不結束 loop。被 `/loop` 驅動，所以 `issue-run` 不設 `disable-model-invocation`，description 限定只在人輸入 `/issue-run`、`/loop /issue-run --pool` 或 coordinator 派工時觸發。

新專案導入：照 [ron-skills 交付流程](https://ron-skills-workflow.pages.dev/site/) 分 L1 基本、L2 守門、L3 常駐三級導入（來源 [docs/workflow/](docs/workflow/README.md)）；入口是在該 repo 輸入 `/setup-workflow`（[SKILL.md](skills/engineering/setup-workflow/SKILL.md)）：偵測等級與擴充、下一級的進入條件都符合才建議往上一級（否則維持），經人確認後寫 tracker、label、domain docs 與 adapter（以 `ADAPTER.md` 為骨架），並複製 script 正本、在 `docs/agents/workflow-templates.json` 記錄每個副本的 ron-skills commit 與 sha256；已導入的專案用 `/setup-workflow health` 體檢等級標示錯誤、分歧、隱性跨 repo 依賴、adapter 缺段落與 macOS 平台的可攜性違規，只回報不寫檔。pilot 要在其他 worktree 跑 git 時，照 ADAPTER.md 的 **Permissions** 段複製 [templates/pilot_git.py](skills/engineering/issue-run/templates/pilot_git.py)，allow 只放行該腳本，不寫 `git -C *`（中間的 `*` 能夾帶 git 選項，Claude Code 每次啟動都會警告）。

流程站由 [workflow-site.yml](.github/workflows/workflow-site.yml) 在合入 `main` 的內容動到 `docs/workflow/` 時與每天（台北 04:00，補上失敗的部署）重跑 `bin/check --upstream`（含機密與私有網址掃描）、以 wrangler 部署 `docs/workflow/` 到 Cloudflare Pages，再逐檔比對公開網址；PR 只跑檢查。第一次設定由 Operator 執行 [scripts/setup-workflow-site.sh](scripts/setup-workflow-site.sh)，建立 Pages 專案、只有 Pages 編輯權限的 token 與 GitHub secret。

新增或改動 skill 的入口時，在新 session 實際觸發一次才算完成。被 `/loop` 驅動的 skill 必須可由 Skill tool 呼叫（不設 `disable-model-invocation`），`bin/sync-skills --check` 以 `scripts/check-loop-invocable.mjs` 檢查。skill 引用的每一行 adapter Pilot 設定，都必須是 ADAPTER.md Pilot 段的條目，`--check` 以 `scripts/check-pilot-lines.mjs` 檢查。

## issue-pilot

`/loop /issue-pilot`：在專案主 checkout（或 adapter Pilot 段 **Coordinator checkout** 指定的 checkout）常駐的 coordinator，採 pstack Autopilot-stack 語意。它自己從 tracker 池子挑 Issue、每張派一個 `/issue-run <iid> --worker <checkpoint>` 的 Orca terminal、整批 regression 後合入本機整合分支，再通知人 push。人只做產品決策、共用環境 SQL 執行與讀回、`git push`。專案事實讀 adapter 的 **Pilot** 段落。專案自己的每 tick 檢查（例如 investing 的每日採集派發與額度檢查）寫在 Pilot 段的 **Project tick hooks**：每個 tick 在 Drain 之後、Pick 之前執行，exit 0 繼續，非 0 開 gate 並跳過該 tick 的 Pick 與 Dispatch；沒寫就略過。

pilot 已達標，2026-10-21 起是唯一編排：`deliver-batch`、`deliver-spec`、`project-batch` 已下架。`/issue-run` 單獨使用是手動入口，不是備援。

## land

`node scripts/land.mjs <branch> --body-file <file> [--title <title>]`：把做完的分支一次合入 `main`，依序是 push、開 PR（已經開著就沿用）、等 CI、以 merge commit 合併，接著移除 worktree（透過 Orca）、還原 `core.bare`、刪除本機和 `origin` 的分支，主 checkout 用 `--ff-only` 跟上，最後執行 `bin/sync-skills`。最後一行是 `LANDED <pr> <sha>`，或 `STOP <原因>`（exit 4）；中斷後用同一條指令重跑，會從斷掉的地方接著做，不重開 PR、不重複合併。CI 超過 480 秒還沒跑完時印 `STOP checks-timeout`，在背景重跑它印出的那條指令（已帶較長的期限）會接著等。push 遇到 GitHub 端暫時失敗（`commit_refs`）時間隔 2 分鐘重試 2 次，印 `PUSH_RETRY`；`STOP push` 帶出 `remote:` 行的內容。`--keep-branch` 保留分支，只用 `--ff-only` 讓它跟上 `origin/main` 再 push，給 `pilot/integration` 用（adapter 的 Push gate 等 #27 合入後改用這支）。`--local-checks <sha>` 只在 GitHub Actions 沒啟動（帳務停擺，job 0 個 step）時用：不等 CI，改確認分支 tip 是 `<sha>`、在它的暫時 worktree 跑 `--check-command` 的檢查（本 repo 帶 `'bin/check --upstream'`，預設 `bin/check`）通過，合併前在 PR 留言附 SHA 與 `CHECK_PASS` 行；CI 跑了但失敗不能改用它。這支是 setup-workflow 正本 `templates/land.mjs` 的副本（#139），要改就改正本。

## issue-queue

`/issue-queue`（手動，或 `/loop /issue-queue` 定時跑）：人看池子的入口。第一行是「進行中 N／上限 M」（M 是 adapter Pilot 段的 worker cap，沒寫顯示「不限」），接著照 `scripts/issue-pool.mjs` 分桶列出開著的單；`stale` 桶附認領者與最後一次留言，釋放或保留由人決定，agent 不搶回。`needs-triage`、`needs-info`、沒標的單逐張照 `/triage` 的規則提出狀態與 brief：細化完成、「## 驗收」每一項都對得到可執行的檢查（指令與輸出、測試、檔案或 tracker 狀態）、沒有「應該」「適當」「視情況」這類要判斷的字眼、也不涉及業務規則、範圍取捨或產品決定（費用、使用者可見的行為取捨、資料保留或刪除、對外承諾、權限）的單，由 agent 直接標 `ready-for-agent`，並在 Issue 留言寫判斷依據，報告列出這次直接標的單號（A2 事後通知，owner 2026-11-24 拍板）；其餘建議（含 `ready-for-human`）照舊等人確認才寫入，拿不準的一律交給人；pilot 自己的細化不變。最後對每張母單印提示（子單全關母單還開著、母單掛 triage label、子單內文寫依賴卻沒設 `blocked_by`（沿用 `pilot-probe` 的 `proseDeps`）、子單沒有「## 驗收」、母單的決策編號沒出現在任何子單），只提示不擋流程，adapter 的 Issue queue 段寫 `Parent hints: off` 可關閉，再逐張母單請人判斷細節與邊界有沒有漏。沒有 `scripts/issue-pool.mjs` 的 repo 先跑 `/setup-workflow`。

## retro-collect

`/retro-collect [<n>...]`：認領所有開著的 `retro-candidates` Issue（`/retro` 收集模式開的，不限 session 與機器），彙整成一份計畫並合併重複，在單一 retro worktree 實作採用項，太大的候選另開 `retro` Issue 交給 pilot，合入後在每張 Issue 留言結果並關掉。專案事實（在哪個 checkout 跑、認領指令、worktree 與目標分支、檢查、合入）讀 adapter Pilot 段的 **Retro collect** 條目，條目宣告 `Roster command:`、`Close command:` 時，名單與結案改用宣告的指令；Tracker 段給 tracker 指令。

## learning

`/senior-interview-loop`：一次練一題資深後端面試題。先閉卷作答，再照同資料夾 `COACHING.md` 的方法追問、給提示並評分；收尾經人確認後，原始作答寫成 Growth 的一份 private 練習筆記（Practice Attempt Note），另在「生活總控」寫一筆 `kind: "practice"` 總覽記錄，掌握度只寫入 Growth 的 validation ledger；不寫 Heptabase。路徑、ID 和門檻都讀 Growth repo 的 `docs/agents/senior-interview-loop.md`；在 Growth checkout 內執行，或設定 `GROWTH_ROOT`。

## daily-summary

`/daily-summary [YYYY-MM-DD]`：把 Personal Life vault 某天的 Daily 整理進「🌙 晚間回顧」。推進與可解決的問題從晨間意圖、工作目標、工作紀錄、當天 agent session（`scripts/day-sessions.mjs` 摘要）與 vault commit 起草；情緒、肯定自己、感恩、擔憂這類只有本人知道的欄位一次問完。確認後只改晚間回顧段，可選擇把未完成的工作目標，連同使用者要求的待辦（例如 `ready-for-human` Issue 的驗收步驟），寫進下一個工作日（週五→週一）的工作目標；使用者要求時只 commit 這些筆記與其引用的圖片，vault 的 pre-commit 擋帳密。段落結構以 `.obsidian/daily-notes.json` 指向的 template 為準；在 vault 內執行，或設定 `PERSONAL_LIFE_ROOT`。

## session-handoff

Orca bot 專用：owner 開新 Home chat 前（或對話變長、一段工作告一段落時，bot 可自行觸發），把對話中仍在進行的狀態落地到 bot 自己的 `MEMORY.md` 與 items，並在 `memory/session-handoff.md` 寫一份固定位置的快照，新 chat 從那裡接續；`orca bot new-chat` 一律由 owner 執行。bot 讀所在機器的 `~/.claude/skills`（bot 工作目錄 `~/.orca/bots/<bot>/` 沒有自己的 skill 目錄），一處安裝即全部 bot 都有：Mac（以及 bot 與 repo 在同一個環境的機器）由一般的 `bin/sync-skills` 連到 `~/.claude/skills` 即可；`windows-skills.txt` 只為 Windows 上的 bot，把它連到 Windows 的 `~/.claude/skills`。設計與散佈紀錄見同目錄的 `PROPOSAL.md`。
