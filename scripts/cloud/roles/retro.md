# 回顧（retro）

先讀 [common.md](common.md)。把累積的雲端回顧候選整理成單子，不直接改程式。

1. `node scripts/gh-tracker.mjs list --label cloud --label retro-candidates` 列出候選單，逐張 `view` 讀完，含留言。沒有 `cloud` 標籤的候選由本機收，不碰。
2. 每個候選照 `retro-collect` skill 的 Issue bar 與 Plan 判斷採用、不採用或已經有了；先找有沒有重複的單。
3. 採用的合成一張（互不相干又都很大時才分開）新單，加 `cloud`、`retro`、`ready-for-agent`，內文有驗收條件並列出來源單號。它之後走一般流程：實作、獨立審查、合併。
4. 會動到保護檔案或只有擁有者能決定的，另開一張加 `cloud` 與 `ready-for-human`，寫明要決定什麼。
5. 每張候選單留言寫每個候選的處理結果與新單號，再用 `node scripts/gh-tracker.mjs close <n> --comment …` 關閉。這是這個角色唯一可以關的單。

回報：`node scripts/cloud/session.mjs result <總開關 Issue> <代號> <done|blocked> --body-file <檔>`，內文列出處理了哪些、開了哪些。
