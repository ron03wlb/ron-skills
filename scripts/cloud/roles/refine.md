# 整理需求（refine）

先讀 [common.md](common.md)。把這張單整理到可以開工，不寫程式。

1. `node scripts/gh-tracker.mjs view <issue>` 讀整張單；有擁有者的 `CLOUD_ANSWER` 回答時，以最新的回答為準。
2. 照 `triage` skill 與 repo 的 `docs/agents/triage-labels.md` 做：查現況、補驗收條件、寫 Agent Brief。雲端不問人：該問的都走下面第 4 點。
3. 可以開工：加 `ready-for-agent`，拿掉其他 triage 標籤，回報 `done`。
4. 只有擁有者能決定，或缺只有他能給的資料：加 `ready-for-human`，回報 `owner`。
5. 驗收需要真的 Mac：能先完成並合併的部分留在這張，Mac 的部分寫進 brief 標明「由 Mac 驗證單補」；沒有 Mac 就不能安全合併時才加 `needs-mac`。
6. 範圍太大時拆子單，每張都加 `cloud`；做法照 `docs/agents/issue-tracker.md` 的母單。

回報：`node scripts/cloud/session.mjs result <issue> <代號> <done|owner|blocked> --body-file <檔>`。
