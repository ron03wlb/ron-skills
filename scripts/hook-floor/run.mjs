// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// Bash hook 的底線判定：新版判定放行後，再把同一份輸入原封不動交給凍結的舊版主程式跑一次，舊版會擋的就擋。
// 「舊版擋的新版一定擋」靠這個結構成立，不靠逐類比對；新版只能多擋，不能少擋。
//
// 凍結：git-bypass.mjs、zsh-equals.mjs、lib/shell-quote.mjs 是 ron-skills 歷史裡的原檔，一個位元組都不改（格式化、改註解也不行）。
// 以後改新版判定時不要動它們，也不要為了誤擋去改：舊版的誤擋是接受的代價。claude-hook-git-bypass.test.mjs 與 claude-hook-zsh-equals.test.mjs
// 比對 git blob 雜湊（`git hash-object <檔>` 可手動核對）。它們自帶 lib/shell-quote.mjs，新版改 templates/lib/ 不影響底線。
//
// 在同一個行程執行（多約 5 ms；另開行程或 worker 要多 20～40 ms）。舊版主程式自己讀 fd 0、寫 stderr、process.exit(2)，
// 這裡只換掉 fd 0 的內容與 argv[1]。丟例外、缺檔、逾時、沒讀到輸入都 exit 2：Claude Code 只在 exit 2 才拒絕，其他非零等於放行。
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/** 舊版對某些 100 KB 級的指令是平方成長，會跑到 hook 逾時（逾時等於放行）；超過就拒絕。真實指令在 0.1 秒內。 */
export const FLOOR_TIMEOUT_MS = 3000;

const NOTE = '（以上是保留作底線的舊版判定；新版判定沒有攔。舊版較容易誤擋：照上面的改法改寫，內容只是文字時改用 Write 工具寫進檔案。）\n';

/**
 * 跑一支凍結的舊版 hook。會擋時由它自己印訊息並 exit 2；放行時正常返回。
 * @param {URL} floor 舊版 hook 的 file URL
 * @param {string} input hook 從 stdin 讀到的原文
 */
export function runFloor(floor, input) {
  const { readFileSync } = fs;
  let read = false;
  const deny = message => { process.stderr.write(message); process.exit(2); };
  const note = code => { if (code === 2) process.stderr.write(NOTE); };
  process.on('exit', note);
  try {
    const path = fs.realpathSync(fileURLToPath(floor));
    fs.readFileSync = (file, ...rest) => (file === 0 ? (read = true, input) : readFileSync(file, ...rest));
    syncBuiltinESMExports();
    process.argv = [process.argv[0], path, ...process.argv.slice(2)];
    const run = () => { createRequire(import.meta.url)(path); };
    vm.runInNewContext('run()', { run }, { timeout: FLOOR_TIMEOUT_MS });
    if (!read) throw new Error('舊版主程式沒有執行');
  } catch (err) {
    process.off('exit', note);
    if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      deny(`拒絕：底線判定 ${FLOOR_TIMEOUT_MS / 1000} 秒內沒有跑完，判斷不了這條指令。拆成幾個較短的呼叫；長文字改用 Write 工具寫進檔案。\n`);
    }
    deny(`拒絕：底線判定沒有跑完（${err?.code ?? err?.name ?? 'Error'}：${String(err?.message ?? err).split('\n')[0]}），判斷不了這條指令。`
      + '指令很長或巢狀很深時拆成較短的呼叫；每條指令都這樣時是 hook-floor/ 缺檔或壞了，以 copy-templates.mjs 重新複製這支 hook。\n');
  } finally {
    fs.readFileSync = readFileSync;
    syncBuiltinESMExports();
  }
}
