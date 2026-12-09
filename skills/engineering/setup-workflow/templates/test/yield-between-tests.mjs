// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 每個測試開始前讓出一次 event loop，測試檔行程才會逐個把結果送給 runner（#894、#897）。isolate-git-env.mjs 會 import 本檔，
// import 它（或 repo-fixture.mjs）的測試都已涵蓋；沒有 import 它們、又以同步測試為主的測試檔，在檔首 import 本檔。
// `node --test` 底下，測試檔行程要回到 event loop 才把結果寫給 runner；同步的測試（spawnSync）一個接一個只走 microtask，
// 結果全扣在測試檔行程裡，到下一個真的等 I/O 的測試或檔案跑完才一起送出。這段時間 runner 沒有任何輸出，
// 超過 check-template-standalone.mjs 的無輸出時限（單一測試逾時加 60 秒）就被當成卡住：`STANDALONE_FAIL <名> hung idle=360s`，
// 最後的輸出停在那串同步測試之前的 ✔，其實沒有測試卡住。那時單一測試逾時（--test-timeout）不會印失敗：沒有哪個測試真的超時；
// 同步測試也不受它管，spawnSync 期間 timer 不會觸發。
// 量測（4 份測試檔並行、load 7–9，最長無輸出時間）：#894 修正前 pilot-dispatch 248 秒，只在那一檔加 hook 後 20 秒；
// 其餘沒有 hook 的 pilot-probe 144 秒、land 82 秒、pilot-land 72 秒、pilot-handoff 51 秒（#897 第 1 項），所以改放在共用的這裡。
import { beforeEach } from 'node:test';

// 載入時就取真正的 setImmediate：測試以 `t.mock.timers.enable({ apis: ['setImmediate'] })` 換掉全域那個之後再開 subtest（`t.test`），
// subtest 前的這個 hook 用全域的會等不到、到單一測試逾時才失敗（實測）。
const realSetImmediate = setImmediate;

// 掛 beforeEach 而不是 afterEach（#894 在 pilot-dispatch.test.mjs 用的是 afterEach）：node:test 在 afterEach 跑完之後才回報那個測試的結果，
// afterEach 裡讓出時它還沒排進輸出，要等下一個測試的 afterEach 才送出，runner 看到的永遠慢一個測試（實測：第二個測試同步等 runner 印出
// 第一個的 ✔，afterEach 版等不到，beforeEach 版等得到）。下一個測試真的卡住時，最後的輸出就是它前一個測試的 ✔，不會再往前一個。
//
// 只在本行程的進入點是測試檔時掛。在 node:test 的行程以外呼叫 hook 會啟動 test harness，行程結束時在 stdout 多印一份測試摘要
// （`ℹ tests 0` 等八行；繼承了 NODE_TEST_CONTEXT 時是 v8 序列化的位元組）：測試為了驗隔離檔而另開的 `node -e "import '…'"` 行程就是這種，
// 它的 stdout 會被當成結果解析。NODE_TEST_CONTEXT 會被子行程繼承，不能拿來判斷；進入點不會：runner 為每份測試檔開的行程與直接
// `node <名>.test.mjs` 的 process.argv[1] 都是那份測試檔，`node -e` 沒有 argv[1]。
if (/\.test\.[cm]?js$/.test(process.argv[1] ?? '')) beforeEach(() => new Promise(resolve => realSetImmediate(resolve)));
