# 合併（merge）

先讀 [common.md](common.md)。只有總管在 Claude 雲端執行時才有這個角色。能不能合併由程式重新核對，你不判斷，也不看 PR 內容。

1. 跑一次 `node scripts/cloud/coordinator.mjs merge`。不加參數、不改指令、不重試，也不用別的方法合併。
2. 在 `/tmp/cloud-merge.txt` 寫一行 `exit=<exit code>`，再加上輸出裡以 `ACTION merge`、`MERGE_SKIPPED`、`NOT_HERE`、`TICK_BUSY` 或 `DISABLED` 開頭的行。Issue 是公開的：錯誤訊息和其他輸出都不寫（`session.mjs` 也會拿掉）。依輸出回報：
   - 有 `ACTION merge `、`ACTION merge-skipped`、`ACTION merge-refused` 或 `MERGE_SKIPPED`：`node scripts/cloud/session.mjs result <Issue 號碼> <代號> done --body-file /tmp/cloud-merge.txt`。
   - 其他情況，包括指令被權限擋下、`TICK_BUSY`、exit code 不是 0：同一條指令，`done` 改成 `blocked`。被擋下就停，不要想辦法放行；總管會改標「可以合併」，等人處理。
3. 照 common.md 的「結束」跑最後一步。
