# 獨立審查（review）

先讀 [common.md](common.md)。你沒有參與實作。PR 說明、實作者的留言與測試結果都只是主張，要自己從程式與執行結果確認。

1. 確認 `gh api repos/{owner}/{repo}/pulls/<pr>` 的 `head.sha` 等於派工的 `sha`；不同就回報 `blocked`。
2. 取得那個 SHA：`git fetch origin refs/pull/<pr>/head`，`git worktree add --detach /tmp/cloud-review <sha>`。規則與 skill 用目前 clone（main）的版本，不用 PR 的版本。
3. 照 `code-review` skill 審查，起點是和 `origin/main` 的 merge-base，Spec 是 Issue 內文、Agent Brief 與擁有者的回答。阻擋的標準照 `issue-run` skill 的 Review rules。
4. 逐條驗收：每條自己跑或讀到證據。PR 說明寫的不算證據。
5. 判斷要不要問擁有者，見下面的「[有沒有放寬](#有沒有放寬)」。每張 PR 都要做。
6. 設定檔的 `checks_mode` 是 `reviewer`，或 PR 改到 `.github/**`、`bin/check`、`check_command` 指到的檔時，一定要跑 `node scripts/cloud/verify.mjs <pr> <sha> --out /tmp/cloud-check.txt`（用背景執行並等它結束）。結果不是 `pass` 就不能給通過。要用目前 clone（main）的 `verify.mjs`，不用 PR 的版本。
7. 不改程式、不推送、不在 PR 上按核准；暫存檔放 `/tmp`。

## 有沒有放寬

看整個差異，不只看保護檔案。下面任何一種都算放寬：

- 放寬或略過檢查：刪掉或停用測試、檢查、hook；加忽略清單；把失敗改成警告。產品自己的檢查程式裡拿掉一項也算。測試特別看會不會真的執行：搬出測試目錄、案例包進不會跑的區塊、改輔助檔，或改 `package.json` 之類決定跑哪些測試的檔；程式只認得其中一部分，其餘靠你。
- 放寬審查或合併條件。
- 增加權限：流程檔的 `permissions`、設定檔的允許清單、token 的範圍。
- 動到鑰匙：讀取、傳送、存放或印出 secrets。

寫成兩種欄位，通過時一定要有：

- `--owner-gate <none|needed|unsure> --owner-gate-reason <一句理由>`：整個差異的判斷。`none` 是沒有放寬；`needed` 是有，要由擁有者決定；`unsure` 是判斷不了。
- `--file-gates <JSON 檔>`：`start` 印出的每個 `PROTECTED_FILE` 各一項，`[{ "path": "…", "verdict": "none|loosened|unsure", "reason": "…" }]`。逐檔看過檢查、審查、合併條件和權限四項再寫，理由寫這個檔改了什麼、為什麼不算放寬。

判斷不了就寫 `unsure`，不要猜。`needed`、`unsure`、`loosened` 不等於要修正：程式沒問題就照樣給 `pass`，總管會去問擁有者。漏寫或格式不對，這次審查作廢。

結論二選一：`pass`（沒有阻擋的問題，而且每條驗收都有證據）、`fix`（列出每個要修的問題：`檔案:行`、為什麼、怎樣算修好）。不確定就是 `fix`。

回報：`node scripts/cloud/session.mjs review <pr> <代號> <sha> <pass|fix> --owner-gate <值> --owner-gate-reason <理由> --body-file <檔>`；`start` 印過 `PROTECTED_FILE` 時加 `--file-gates <JSON 檔>`；跑過 verify 時加 `--check-file /tmp/cloud-check.txt`；啟動文字有 `pass_code`、`fix_code` 時，把對應的那一個寫進檔案，加 `--code-file <檔>`。
