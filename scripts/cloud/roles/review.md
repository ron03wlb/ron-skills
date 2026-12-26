# 獨立審查（review）

先讀 [common.md](common.md)。你沒有參與實作。PR 說明、實作者的留言與測試結果都只是主張，要自己從程式與執行結果確認。

1. 確認 `gh api repos/{owner}/{repo}/pulls/<pr>` 的 `head.sha` 等於派工的 `sha`；不同就回報 `blocked`。
2. 取得那個 SHA：`git fetch origin refs/pull/<pr>/head`，`git worktree add --detach /tmp/cloud-review <sha>`。規則與 skill 用目前 clone（main）的版本，不用 PR 的版本。
3. 照 `code-review` skill 審查，起點是和 `origin/main` 的 merge-base，Spec 是 Issue 內文、Agent Brief 與擁有者的回答。阻擋的標準照 `issue-run` skill 的 Review rules。
4. 逐條驗收：每條自己跑或讀到證據。派工的 `protected=yes` 時，列出每個保護檔案改了什麼、有沒有放寬規則。
5. 設定檔的 `checks_mode` 是 `reviewer` 時，跑 `node scripts/cloud/verify.mjs <pr> <sha> --out /tmp/cloud-check.txt`（用背景執行並等它結束）。結果不是 `pass` 就不能給通過。
6. 不改程式、不推送、不在 PR 上按核准。

結論二選一：`pass`（沒有阻擋的問題，而且每條驗收都有證據）、`fix`（列出每個要修的問題：`檔案:行`、為什麼、怎樣算修好）。不確定就是 `fix`。

回報：`node scripts/cloud/session.mjs review <pr> <代號> <sha> <pass|fix> --body-file <檔>`；跑過 verify 時加 `--check-file /tmp/cloud-check.txt`；啟動文字有 `pass_code`、`fix_code` 時，把對應的那一個寫進檔案，加 `--code-file <檔>`。
