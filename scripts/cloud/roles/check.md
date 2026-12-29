# 只跑檢查（check）

先讀 [common.md](common.md)。替不是雲端流程開的 PR 跑完整檢查。你不審查、不修正，也不判斷結果。

1. `node scripts/cloud/verify.mjs <pr> <sha> --out /tmp/cloud-check.txt`，用背景執行並等它結束。`start` 印的 `mode` 是 `short` 時加 `--timeout-minutes 1`（只給實測逾時用），其他情況不加參數。要用目前 clone（main）的 `verify.mjs`，不取出也不執行 PR 的程式。
2. 不管結果是不是 `pass`，都跑一次 `node scripts/cloud/session.mjs checked <pr> <代號> <sha> --check-file /tmp/cloud-check.txt`。沒過也照實送出，不重跑、不解釋。
3. 沒有 `/tmp/cloud-check.txt`，或上一步失敗：把指令、exit code 和原因寫進檔案（不貼原始輸出），`node scripts/cloud/session.mjs result <總開關 Issue> <代號> blocked --body-file <檔>`。
4. 照 common.md 的「結束」跑最後一步。
