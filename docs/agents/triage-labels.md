# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.

## 分類 label

每張 triage 過的 issue 掛一個分類 label 加一個上表的狀態 label（`/triage` 的規則）。本 repo 的分類 label 與 mattpocock/skills 相同：

| Label in mattpocock/skills | Label in our tracker | Meaning                       |
| -------------------------- | -------------------- | ----------------------------- |
| `bug`                      | `bug`                | Something is broken           |
| `enhancement`              | `enhancement`        | New feature or improvement    |

`scripts/issue-pool.mjs` 對有狀態 label 卻沒有這兩個分類的開著的單印一行 `NO_CATEGORY <n> <n>…`（見 [pilot.md](pilot.md) 的 **Pool**）；分類 label 改名時，Pool 的指令加上 `--categories <label>,<label>`。

## `ready-for-agent` 的輸入條件

標 `ready-for-agent` 之前，先照 [issue-run.md](issue-run.md#readiness) 的 **Readiness** 檢查驗收與做法用到的輸入取得到；取不到的維持 `needs-info`。驗收引用串接指令或結果依 repo 狀態而定的指令（`git fetch … && git checkout …`）時，寫明 fixture 的前提狀態（哪些 ref、檔案已存在），否則 reviewer 以另一種前提驗證會回報成 P2，worker 只能自己裁定（#687：#548 驗收沒寫本機 `develop` 是否已存在）。

把本文存檔後跑 `node scripts/brief-check.mjs --paths <本文檔>`：每行 `BRIEF_PATH_MISSING <path>` 都要處理，路徑寫錯就改本文，是要新增的檔或其他 repo 的路徑就在本文寫明（advisory，exit 0，不擋 label；#515：#381 寫了不存在的 `issue-pilot/ADAPTER.md`，worker 多花四次呼叫找真正的位置）。同一次呼叫多印 `BRIEF_SUBSET_MISSING <字眼,…>` 時，本文有啟發式判斷的字眼（`視為`、`放行`、`安全`、「結果…一致」等）而沒有任何一行提到「子集」：照下面「做法是啟發式的」那條，在本文加一行列出支援的輸入子集，重跑到這行消失；字眼只是描述現況、做法不是啟發式，或「結果…一致」的驗收已寫明 import 同一段程式時不必加（advisory，exit 0；#853：#848 的 brief 沒列子集，review 兩輪各抓到一個繞過）。

驗收裡的輸出範例寫成腳本實際會印的完整字串，和 Desired behavior 的格式行逐字對得上：格式行的參數是 repo 相對路徑，範例也寫 repo 相對路徑，不寫 basename（#620：#599 的格式行是 `PORTED <條目> <目標檔>`、`<目標檔>` 相對 repo 根，驗收卻寫 `PORTED Probe pilot-round.md`，worker 只能自己挑一個讀法記成 ruling）。

做法是啟發式的（解析某種格式、判斷某物「安全」或「相同」）時，本文列出支援的輸入子集，子集以外一律往安全側處理（不標、照原樣列出），驗收寫「子集以外的情況回報成 P3，不在本單修」；要用另一支腳本的結果時，寫明取它 export 的結構化值，不解析它印給人看的行。驗收寫「結果與某支工具一致」時，寫明 import 那支工具的同一段程式（還不能 import 就把抽成共用模組列進本單範圍），不照抄它的規則：照抄版只要差一個邊角，每輪 review 都會再找到一個（#851：#845 照抄 copy-templates 的 `references()`，派工三次）。只寫「不再加其他邊角情況」不夠，reviewer 仍會把新邊角評成 P2（#767：#763 前後八輪 review 抓 symlink、非 UTF-8 檔名等邊角，第一個 worker STOP；#764 解析 `SCRIPT_AHEAD` 行的空白路徑多跑兩輪；#666 同類）。

驗收裡「改 `skills/engineering/setup-workflow/templates/` 的正本與測試，`scripts/` 副本用 `skills/engineering/setup-workflow/scripts/copy-templates.mjs` 同步」這一項，只在 `node scripts/worktree-overlap.mjs <要改的檔>…` 印 `TEMPLATE_COPY` 時才寫；沒印就不是範本副本，寫了 worker 得先查清單、記一條 ruling 才知道不適用（#438：#380 的 `scripts/sync-skills.mjs` 不在 `docs/agents/workflow-templates.json`）。

## `parent` label

帶 `parent` label 的 issue 是母單（見 [issue-tracker.md](issue-tracker.md#母單)）：`/triage` 不把它放進 Unlabeled 桶，也不給它掛上表中任何 triage label。母單的 label 由 pilot 的 Reconcile 整理（[pilot.md](pilot.md) 的 **Probe**）。

## `cloud` 與雲端流程的 label

- **`cloud`**：這張交給雲端自動流程做（[cloud-flow.md](../cloud-flow.md)、[ADR 0006](../adr/0006-cloud-flow.md)）。本機的 pilot、`/issue-run`、`/issue-queue`、`/retro-collect` 一律跳過：`scripts/issue-pool.mjs` 把它們收成一行 `CLOUD_SKIPPED <數量> #<n>…`，`claim` 印 `STOP <n> cloud`。只有 repo 擁有者開的單有效；要改回本機就拿掉這個 label。triage 的狀態 label 照掛，雲端的總管照它們決定下一步。
- **`needs-mac`**：沒有真的 Mac 驗證就不能合併的雲端單。總管另開一張 Mac 驗證單（`needs-triage`＋`needs-mac`，不掛 `cloud`，由本機處理），關閉後原單才繼續。
- **`needs-owner`**、**`cloud-run`**、**`cloud-stop`**：由總管加減（等擁有者回答、啟動雲端工作、停下整條），其中 `cloud-stop` 擁有者也可以自己掛在總開關 Issue 上。

## `priority`、`retro` 與 `retro-candidates` label

三個都不是 triage 角色。`scripts/issue-pool.mjs` 讀它們：

- **`retro`**：`/retro-collect` 判定太大、交給 worker 的 retro 候選，可以和上表的 label 同時掛，照一般 triage 進池子；`ready` 桶排在最前，勝過 `priority`。
- **`priority`**：可以和上表的 label 同時掛；`ready` 桶排在 `retro` 之後，勝過 block 開著的單的數目和號碼。
- **`retro-candidates`**：一個 session 的 `/retro` 在收集模式開的候選清單，等 `/retro-collect`；不掛任何 triage label，也不進池子。不是母單或 `ready-for-human` 時，不論掛了什麼、有沒有被 `/retro-collect` 認領指派，都歸到 `retro-candidates` 桶，不混進 `claimed`、`stale`（優先序寫在腳本檔頭，#270）。同時掛 `cloud` 的由雲端自己的回顧收，本機不收。`/triage` 比照 `parent`，不把它放進 Unlabeled 桶，也不給它掛 triage label。
