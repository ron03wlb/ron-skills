# 每日主線檢查（main）

先讀 [common.md](common.md)。替主線的一個 commit 跑完整檢查。你不修正、不開單，也不判斷結果；沒過時停下和開單由總管做。

1. 看 `start` 印的 `sha` 和 `mode`，用背景執行並等它結束：
   - `mode` 是 `-`：`node scripts/cloud/verify.mjs main <sha> --out /tmp/cloud-main-check.txt`
   - `mode` 是 `drill`（擁有者申請的演練）：`node scripts/cloud/verify.mjs main <sha> --drill --out /tmp/cloud-main-check.txt`
2. 不管結果是什麼，都跑一次 `node scripts/cloud/session.mjs main-checked <總開關 Issue> <代號> <sha> --check-file /tmp/cloud-main-check.txt`。沒過也照實送出，不重跑、不解釋。
3. 沒有 `/tmp/cloud-main-check.txt`，或上一步失敗：把指令、exit code 和原因寫進檔案（不貼原始輸出），`node scripts/cloud/session.mjs result <總開關 Issue> <代號> blocked --body-file <檔>`。
4. 照 common.md 的「結束」跑最後一步。
