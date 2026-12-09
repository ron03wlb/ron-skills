// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 測試行程一載入就清掉 GIT_* 環境變數：在 git hook 內（linked worktree 會匯出 GIT_DIR）或帶 GIT_DIR 的 shell 執行測試時，
// fixture 與被測腳本的 git 指令才會作用在各自的暫存 repo，而不是真正的 repo。
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
// 同時 import isolate-orca-env.mjs 清掉 session 繼承的 ORCA_CLI_COMMAND、ORCA_TERMINAL_HANDLE：測試設的假 Orca 失效時改為失敗，不會碰到真的 Orca；要用假 Orca 的測試自己設（#524）。
import "./isolate-orca-env.mjs";
// 也把 heavy-slot.mjs 的鎖檔目錄換成暫存目錄：被測的 pilot-land.mjs、land.mjs 經 slot 跑檢查，不能去排全機真實的 slot。
import "./isolate-heavy-slot-env.mjs";
// 再 import isolate-claude-env.mjs 清掉 Claude session 繼承的 CLAUDE_CODE_SESSION_ID、CLAUDE_PID：被測腳本寫出 session 值時，測試只在 Claude 裡失敗（retro spay2 d5492792#1）；要用的測試自己設。
import "./isolate-claude-env.mjs";
// 再 import yield-between-tests.mjs：每個測試開始前讓出一次 event loop，同步為主的測試檔（spawnSync 一個接一個）才會逐個送出結果，
// 不會整串沒有輸出而被 check-template-standalone.mjs 當成卡住（#894、#897）；說明與量測在那一檔。
import "./yield-between-tests.mjs";
// 再清掉 pilot-capacity.mjs 讀的全機上限 PILOT_MACHINE_WORKER_CAP 與帳本路徑 PILOT_WORKERS_LEDGER：owner 在 ~/.claude/settings.json 的 env 設了上限，
// 以預設上限 4 斷言的測試因此依賴 owner 的設定（retro spay2 2bc96a65#1：spay2 #1201 只好在 6 個測試檔頂端各自 delete）；帳本沒清時被測腳本會讀寫 owner 真實的帳本。
// 要用這兩個變數的測試自己設（在 spawn 的 env 帶上）。
delete process.env.PILOT_MACHINE_WORKER_CAP;
delete process.env.PILOT_WORKERS_LEDGER;
