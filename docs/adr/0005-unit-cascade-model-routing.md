# 改程式碼的單位用 Cascade：Sonnet 先寫、Opus 把關（先在 ron-skills 試行）

`skills/engineering/issue-run/SKILL.md` 的 Models 條規定：探查、掃描、只審不改的那輪用 `model: sonnet`；改程式碼、修衝突、修工具的單位沿用 session 模型，理由是便宜模型寫正式程式碼，多出來的 review 來回比省下的多。2026-11-25 的 token 量測顯示 worker 與 retro-collect 合計占牌價近一半，而 Sonnet 5.5 每項價格是 Opus 5.5 的一半，所以這條規則值得用試行重新驗證。我們決定（owner 2026-12-10 確認，在 skills bot 的 grill-with-docs 中採用三項建議）：

1. **單位層級的 Cascade。** worker 本身維持 Opus，當 judge。開關打開時，code-change 和 tooling-fix 單位由 `model: sonnet` 子代理先寫，worker 用 `bin/check --changed` 加上既有的 review 判斷收不收。沒過就由 Opus（worker 本身）重做該單位，不讓 Sonnet 再試。conflict-fix 單位維持 Opus。
2. **先只在 ron-skills 試行。** 用 adapter 開關控制，預設關；跑一批 8–10 張單後評估，過門檻才同步到 spay2。還原方式是關掉開關。
3. **retro-collect 的子代理（tooling-fix）納入同一個開關、同一批試行。**

開關關著時，Models 條照舊；這份 ADR 只在開關打開時修改它。

範圍外：coordinator 維持 Opus（CoS 134，`docs/agents/pilot.md` 的 **Coordinator model.**）；Critique（交給另一家模型審）沿用 Codex review 路由（CoS 124）。

## 背景

- **量測。** 2026-11-25 的 token 量測涵蓋 11 月 18～25 日，約 7.4 天：worker 占牌價 31%，retro-collect 占 16%（多數是 Opus 子代理）；97% 是 cache 讀取，context 超過 150k 的 session 占 88%。
- **參考做法。** GitHub Copilot Fusion／Project HydraFusion 的 Cascade：便宜的模型先寫，judge 決定收下或升級。它宣稱成本降 36–67%、品質在 −1.5 到 +4.9 分之間，但只驗證過第一輪、單一 prompt 的任務，多輪還沒做。
- **retro-collect 現行的分流。** `skills/engineering/retro-collect/SKILL.md` 的 Implement 步驟已經把「只擁有單一檔案加它的測試、而且不新增檢查」的群組交給 `model: sonnet`，其餘沿用 session 模型（理由：新增的檢查要在真實的舊錯誤上證明自己）。開關打開時，這條分流和決定 3 怎麼合併，留給 `/to-spec` 定。

## 試行的預設值

以下由 skills bot 依證據決定，不是 owner 逐項確認，`/to-spec` 時可以調整。

- **開關。** adapter 的 Pilot 段選填一行 `Unit cascade: on`；沒宣告或其他值等於關。讀法比照 `Coordinator model:`。
- **評估方式。** 用 setup-workflow 的 `token-usage.mjs`（正本在 `skills/engineering/setup-workflow/templates/`，本 repo 的副本是 `scripts/token-usage.mjs`）。以試行前最近 8–10 張同類單為基準，比較每張單的牌價成本、review 來回次數、check 失敗率、Opus 升級率。
- **成功門檻。** 每張單的 worker 成本降 ≥ 20%，而且 review 來回次數、check 失敗率都沒有增加超過 25%，也沒有因試行而 revert 或重開的 PR。
- **提早停止。** 連續 10 個以上單位的升級率 > 50% 就關開關，因為重做會吃掉省下的成本。
- **已知風險。** 升級時整段 context 要重寫 cache；Sonnet 寫的 diff 可能讓 review 多跑幾輪。

## 被否決的做法

- **不試行，直接在所有專案打開。** Fusion 的數字只驗證過第一輪、單一 prompt 的任務，多輪還沒做；worker 的單位是多輪工作，現行 Models 條擔心的 review 來回要靠試行量出來。
- **拿 spay2 試行。** 優先順序是 CI > spay > skills，spay 不當實驗對象。

## 後果

試行期間 ron-skills 的 issue-run 行為依開關分兩種；spay2 不變。試行結果寫回這份 ADR，或另開一份 ADR 取代它。

## 試行結果與決定（2026-12-14）

證據是主 checkout 的 `.scratch/unit-cascade/results.md`（不 commit）加上 `token-usage.mjs` 的量測，試行 2026-12-11～12-14。

- **retro-collect：收下 4/5。** 5 個群組有 4 個 `accepted`，只有 `retro-1211a` 的 `pilot-dispatch` 因 spec review P2 升級。
- **issue-run worker：升級 4/5。** 5 個單位只有 #912 的 `U1-idle-wait-load` 收下；#910、#912 的第二個單位、#917、#924 都因 review P2 升級。跟基準比，每張單加權 token 的中位數多了 37%（1.62M 對 1.18M），review 呼叫中位數 6.5 對 2，牆鐘 0.82h 對 0.36h。樣本只有 4 張 worker 單，但三項都往壞的方向走，而且升級率已經超過提早停止門檻的 50%。

決定（owner 2026-12-14，CoS item 318「可以，照建議做」，skills item 316）：

1. **retro-collect 保留 Cascade。** `Unit cascade: on` 繼續作用在 retro-collect 的 Implement 步驟：Sonnet 先寫群組、session（Opus）把關。
2. **issue-run worker 關掉 Cascade。** issue-run SKILL 拿掉 Unit cascade 段；改程式碼、修工具的單位回到 **Models** 條原本的規則，由 worker 自己的模型寫，開關也不再作用在 worker。ADAPTER.md 的 **Unit cascade** 條目改成只講 retro-collect。
3. **不同步 spay2**，其他 repo 不變。

上面「試行的預設值」的成功門檻與提早停止只用在這次 worker 試行；retro-collect 繼續累積 `.scratch/unit-cascade/results.md` 的紀錄，之後要擴大或撤回時再評估。
