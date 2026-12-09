#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// copy-templates: requires pilot-land.mjs pilot-close.mjs
// setup-workflow 正本（#891，母單 #880）：/issue-pilot coordinator 的「落地到 main」一條鏈，Push gate → 合入主分支 → Close 在同一個背景行程裡跑完，
// coordinator 只起這一個背景指令、只收到一次完成通知（原本每一步各是一個背景任務，每個完成通知都重跑整輪 tick；結果行見
// skills/engineering/issue-pilot/PILOT-STORE.md 的 Canonical scripts）。本檔只串接與脫離 session，每一步都是旁邊的腳本、輸出照印：
//   push   `pilot-land.mjs push --title <標題> [--check-command …] [--integration …] [--main …] [--resolver …] [--load-max …]`（Push gate 單一入口：
//          PR body → land.mjs 推整合分支、開或更新 PR、等 CI、合入主分支）。最後一行要是 `LANDED <pr> <merge sha>` 而且 exit 0 才往下。
//   close  對這次落地的每個 batch 依 key 順序（同 pilot-pr-body.mjs）跑 `pilot-close.mjs <key> <pr> <merge sha> --repo … [--main …] [--protect-path …]...`，
//          最後一行要是 `CLOSED <key>` 而且 exit 0 才做下一個。Close 跑的是那時磁碟上的 pilot-close.mjs：push 已讓主 checkout 的主分支跟上，
//          所以是剛合入的版本；它的用法變了（exit 2）就照下面印 STOP，由 coordinator 照 adapter 的 Close 接手。
// 這次落地的 batch：push 開始前 <主 checkout>/.scratch/pilot/batch-<key>.md 的 `current:` 是 `merged <sha>` 的那些（pilot-pr-body.mjs 列進 PR 的同一批）。
//   push 之前先記下來，不在 LANDED 之後才列：鏈跑到一半時 Probe --apply 會把 merged 寫成 pushed，而前一個 PR 沒 Close 完的 pushed batch 要用它自己的 PR 與 merge SHA 關。
//   Close 每個 batch 之前先確認它的 staged SHA 是 merge SHA 的祖先（checkpoint 被手改、或不在這次合入裡的 batch 不關）。一個都沒有時不跑 push。
// 脫離 session（同 pilot-land.mjs，#844）：先經中介行程 double fork 出新 session、不在呼叫端程序樹裡的工作行程，整條鏈由它跑；前景那支只把它的 stdout／stderr
//   從 `<主 checkout>/.scratch/pilot/land-main-relay-<前景 pid>.{out,err}` 轉印出來，以它的 exit code 結束。前景那支被殺（交接時 session 收尾）時工作行程照樣跑完。
//   工作行程持有 `<主 checkout>/.scratch/pilot/land-main.pid`（一行 `pid=<pid> command=land-main key=<整合分支> out=<輸出檔>`，格式同 landing.pid；結束時移除），
//   stdout 同時寫進 <輸出檔> `.scratch/pilot/land-main.out`（開始時清空）：繼任者用 `pilot-watch.mjs --pid <pid> --out <輸出檔>` 等它結束再看最後一行。
//   另一支還活著持鎖時印 STOP busy，什麼都不動。它不持有 landing.pid（那是 pilot-land.mjs push 自己的；pilot-close.mjs 在它空著時才快轉整合分支）。
//   工作行程是自己程序群組的 leader，要中止整條鏈時 `kill -- -<land-main.pid 的 pid>`；pilot-land.mjs push 另有自己脫離的工作行程（landing.pid），要一起停就照它的檔頭再停一次。
//   不在 git repo 時不脫離；轉印檔準備不起來時在 stderr 印 `WARN detach-prepare <轉印檔前綴> <錯誤碼>`、在本行程跑；中介行程起了卻讀不到工作行程的 pid 時不重跑，印 STOP detach、exit 1。
//
// 用法：node scripts/pilot-land-main.mjs --title <標題> --repo [<host>/]<owner>/<repo> [--check-command <指令>] [--integration <分支>] [--main <分支>] [--resolver <模組>] [--load-max <n>] [--protect-path <路徑>]...
//   （在主 checkout 跑，需要 ORCA_CLI_COMMAND：pilot-close.mjs 要用，落地之前就檢查）
//   --title、--check-command、--integration、--resolver、--load-max 交給 pilot-land.mjs push；--repo、--protect-path（可重複）交給 pilot-close.mjs；--main 兩邊都給。
// stdout：每一步的輸出照印（pilot-land.mjs push 與 pilot-close.mjs 的結果行，含它們自己的 STOP 行）。最後一行是
//   `LANDED_MAIN <pr> <merge sha> closed <key>[,<key>…]`（整條鏈跑完），或
//   `STOP push <原因>`（<原因> 是 pilot-land.mjs push 最後一行去掉開頭的 STOP，例如 `STOP push checks-timeout 12 → …`；它沒印 STOP 行時是 `exit <code> <最後一行>`，
//     exit 0 卻沒有 LANDED 行是 `no-landed-line <最後一行>`；沒有 merged batch 時是 `STOP push no-merged-batch`，沒跑 push；
//     本檔自己在 push 結束之前出錯（存檔讀寫不了等）是 `error <訊息第一行>`，細節在 stderr）。push 的 STOP 之後什麼都沒 Close；
//   `STOP close <key> <pr> <merge sha> <原因>`（主分支已合入；<原因> 同上取自 pilot-close.mjs，exit 0 卻沒有 CLOSED 行是 `no-closed-line <最後一行>`，
//     staged SHA 不在 merge SHA 裡是 `not-in-merge <staged sha>`，git 判斷不了（SHA 不在本機等）是 `git merge-base exit <code>`，這兩種都不對它跑 pilot-close.mjs；
//     本檔自己出錯是 `error <訊息第一行>`）。這個 batch 與排在它後面的都還沒 Close 完：照 adapter 的 Close 用同一組 <key> <pr> <merge sha> 重跑 pilot-close.mjs，
//     其餘的由 Probe 的 IN_MAIN 帶出；
//   `STOP busy land-main <整合分支> pid=<pid> out=<輸出檔>`（另一條鏈還在跑，exit 4）；`STOP checkout <原因>`（找不到主 checkout）；`STOP detach <pid 檔> <輸出檔>`（見上，exit 1）。
// exit：0 LANDED_MAIN；4 STOP；2 用法錯誤或沒有 ORCA_CLI_COMMAND（都在脫離與任何寫入之前）；1 其他失敗（含 STOP detach）。
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireLanding, pidAlive, storeDir } from './lib/pilot-store.mjs';

const USAGE = '用法：node scripts/pilot-land-main.mjs --title <標題> --repo [<host>/]<owner>/<repo> [--check-command <指令>] [--integration <分支>] [--main <分支>] [--resolver <模組>] [--load-max <n>] [--protect-path <路徑>]...（在主 checkout 跑，需要 ORCA_CLI_COMMAND）';
/** 整條鏈的執行鎖檔名（格式同 landing.pid，lib/pilot-store.mjs 的 acquireLanding）。 */
const LOCK = 'land-main.pid';
/** 已脫離的工作行程帶這個環境變數，不再脫離一次；啟動時就從 process.env 拿掉，鏈上的腳本看不到。 */
const DETACHED_ENV = 'PILOT_LAND_MAIN_DETACHED';
/** 工作行程才有：JSON `[<轉印檔前綴>, <前景那支的 pid>]`，結束時寫 `<前綴>.exit`；啟動時就從 process.env 拿掉。 */
const RELAY_ENV = 'PILOT_LAND_MAIN_RELAY';
const here = dirname(fileURLToPath(import.meta.url));
/** git 用的環境：不帶 hook 匯出的 GIT_*（同 pilot-land.mjs）。 */
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE'].includes(key)));

/** 交給 pilot-land.mjs push 的旗標（--title 另外處理）與交給 pilot-close.mjs 的旗標；--main 兩邊都給。 */
const PUSH_FLAGS = ['--check-command', '--integration', '--main', '--resolver', '--load-max'];
const CLOSE_FLAGS = ['--repo', '--main'];

/**
 * 解析命令列：傳回 `{ integration, pushArgs, closeArgs }`，用法錯誤時 undefined。
 * 只擋 pilot-close.mjs 會在落地之後才報的用法錯誤（--repo、--main、--protect-path 的形狀與 pilot-close.mjs 相同）；pilot-land.mjs push 的其他檢查由它自己在落地之前做。
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = new Map();
  const protect = [];
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) return undefined;
    if (flag === '--protect-path') {
      if (!value || value.startsWith('-')) return undefined;
      protect.push(value);
    } else if (flag !== '--title' && !PUSH_FLAGS.includes(flag) && !CLOSE_FLAGS.includes(flag)) return undefined;
    else if (options.has(flag)) return undefined;
    else options.set(flag, value);
  }
  const branch = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
  if (!options.get('--title')?.trim() || !/^(?:[a-z0-9.-]+\.[a-z]{2,}\/)?[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/i.test(options.get('--repo') ?? '')) return undefined;
  if (options.has('--main') && !branch.test(options.get('--main'))) return undefined;
  const pick = flags => flags.filter(flag => options.has(flag)).flatMap(flag => [flag, options.get(flag)]);
  return {
    integration: options.get('--integration') ?? 'pilot/integration',
    pushArgs: ['push', '--title', options.get('--title'), ...pick(PUSH_FLAGS)],
    closeArgs: [...pick(CLOSE_FLAGS), ...protect.flatMap(path => ['--protect-path', path])],
  };
}

/** 主 checkout（`git worktree list` 的第一個）；不在 git repo 時 undefined。 */
function mainCheckout() {
  const list = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'] });
  return list.status === 0 ? list.stdout.split('\n')[0].replace(/^worktree /, '') || undefined : undefined;
}

/** `current: merged <sha>` 的 batch，依 key 排序（與 pilot-pr-body.mjs 列進 PR 的相同）。 */
export function mergedBatches(main) {
  const dir = storeDir(main);
  let files = [];
  try { files = readdirSync(dir); } catch { /* 沒有存檔目錄：沒有 batch */ }
  return files.filter(name => /^batch-.+\.md$/.test(name))
    .map(name => ({ key: name.slice('batch-'.length, -'.md'.length), sha: readFileSync(join(dir, name), 'utf8').match(/^current:[ \t]*merged[ \t]+([0-9a-f]{7,40})\b/m)?.[1] }))
    .filter(batch => batch.sha)
    .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
}

/**
 * 在主 checkout 跑旁邊的腳本：stdout 邊跑邊照印（沒以換行結尾時補一個），stderr 直接顯示。
 * @returns {Promise<{ code: number, last: string }>} exit code（被信號結束或起不來時 1）與最後一個非空行
 */
function runStep(main, name, args) {
  return new Promise(done => {
    const child = spawn(process.execPath, [join(here, name), ...args], { cwd: main, stdio: ['ignore', 'pipe', 'inherit'] });
    let tail = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      tail = (tail + chunk).slice(-65536);
      process.stdout.write(chunk);
    });
    child.on('error', error => done({ code: 1, last: `spawn ${name} ${error.code ?? error.message}` }));
    child.on('close', (code, signal) => {
      if (tail && !tail.endsWith('\n')) process.stdout.write('\n');
      done({ code: code ?? 1, last: `${signal ? `${signal} ` : ''}${tail.trimEnd().split('\n').filter(line => line.trim()).at(-1) ?? ''}`.trim() });
    });
  });
}

/** 一步沒照預期結束時的原因：它自己的 STOP 行去掉開頭的 STOP；exit 0 卻沒有預期的結果行是 `<missing> <最後一行>`；其他是 `exit <code> <最後一行>`。 */
const cause = ({ code, last }, missing) => (code !== 0 && last.startsWith('STOP ') ? last.slice('STOP '.length) : `${code === 0 ? missing : `exit ${code}`} ${last}`.trim());

/**
 * 整條鏈（工作行程裡跑）：持鎖、push、依序 Close。傳回 exit code，最後一行已印出。
 * @param {string} main 主 checkout
 * @param {{ integration: string, pushArgs: string[], closeArgs: string[] }} options parseArgs 的結果
 */
async function chain(main, { integration, pushArgs, closeArgs }) {
  const stop = text => { console.log(`STOP ${text}`); return 4; };
  // 正在做的那一步：本檔自己出錯（存檔讀寫不了等）時也照這個印 STOP，不以沒有結果行的 exit 1 結束。
  let at = 'push';
  try {
    const out = join(storeDir(main), 'land-main.out');
    const busy = acquireLanding(main, { command: 'land-main', key: integration, out }, LOCK);
    if (busy) return stop(`busy ${busy.command} ${busy.key} pid=${busy.pid} out=${busy.out}`);
    writeFileSync(out, '');
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...rest) => {
      try { appendFileSync(out, chunk); } catch { /* 輸出檔寫不進去不影響本次執行 */ }
      return write(chunk, ...rest);
    };
    const batches = mergedBatches(main);
    if (!batches.length) return stop('push no-merged-batch');
    const pushed = await runStep(main, 'pilot-land.mjs', pushArgs);
    const [, pr, sha] = (pushed.code === 0 && /^LANDED (\d+) ([0-9a-f]{7,40})$/.exec(pushed.last)) || [];
    if (!sha) return stop(`push ${cause(pushed, 'no-landed-line')}`);
    for (const { key, sha: staged } of batches) {
      at = `close ${key} ${pr} ${sha}`;
      const contained = spawnSync('git', ['-C', main, 'merge-base', '--is-ancestor', staged, sha], { env: gitEnv, stdio: 'ignore' }).status;
      if (contained !== 0) return stop(`${at} ${contained === 1 ? `not-in-merge ${staged}` : `git merge-base exit ${contained}`}`);
      const closed = await runStep(main, 'pilot-close.mjs', [key, pr, sha, ...closeArgs]);
      if (closed.code !== 0 || closed.last !== `CLOSED ${key}`) return stop(`${at} ${cause(closed, 'no-closed-line')}`);
    }
    console.log(`LANDED_MAIN ${pr} ${sha} closed ${batches.map(({ key }) => key).join(',')}`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    return stop(`${at} error ${String(error?.message ?? error).split('\n')[0]}`);
  }
}

/** 中介行程：以 detached（新 session、新程序群組）起工作行程，stdout／stderr 接到轉印檔，pid 寫進 pid 檔就結束，工作行程因此不在前景那支的程序樹裡。 */
const SPAWNER = `const { spawn } = require('node:child_process'); const { openSync, writeFileSync } = require('node:fs');
const [exec, args, cwd, out, err, pidFile] = JSON.parse(process.argv[1]);
const child = spawn(exec, args, { cwd, detached: true, stdio: ['ignore', openSync(out, 'a'), openSync(err, 'a')] });
child.unref(); writeFileSync(pidFile, String(child.pid));`;

/** 行程的開始時間（`ps -o lstart=`），讀不到時 undefined。 */
function workerStart(pid) {
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'] });
  return ps.status === 0 ? ps.stdout.trim() || undefined : undefined;
}

/** 自己起的工作行程還在：kill 0 成功（或 EPERM）、不是殭屍，而且開始時間還是起它時讀到的（pid 沒被重用）。不看命令列（--title 或 ps 的寬度會讓它對不上，#844）。 */
function workerAlive(pid, since) {
  if (!pidAlive(pid)) return false;
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'] });
  if (ps.error) return true;
  const [, stat, start] = ps.stdout.trim().match(/^(\S+)\s+(.*)$/) ?? [];
  if (ps.status !== 0 || !stat || stat.startsWith('Z')) return false;
  return since === undefined || start === since;
}

/**
 * 前景那支：把整份工作交給脫離的工作行程（經中介行程 double fork），轉印它的 stdout／stderr，傳回它的 exit code（沒留下 exit code 就結束時 1）。
 * 轉印檔準備不起來或中介行程起不來時傳回 undefined（工作行程還沒起，由呼叫端在本行程跑）；中介行程起了卻讀不到 pid 時印 STOP detach、傳回 1
 * （工作行程可能已在跑，退回本行程會同一次呼叫跑兩次）。做法與 pilot-land.mjs 的 detachAndRelay 相同。
 * @param {string} main 主 checkout
 */
function detachAndRelay(main) {
  const dir = storeDir(main);
  const base = join(dir, `land-main-relay-${process.pid}`);
  const files = { out: `${base}.out`, err: `${base}.err`, exit: `${base}.exit`, pid: `${base}.pid` };
  try {
    mkdirSync(dir, { recursive: true });
    for (const name of ['out', 'err']) writeFileSync(files[name], '');
    for (const name of ['exit', 'pid']) rmSync(files[name], { force: true });
  } catch (error) {
    process.stderr.write(`WARN detach-prepare ${base} ${error?.code ?? error?.message}：轉印檔準備不起來，不脫離 session，在本行程跑\n`);
    return undefined;
  }
  const cleanup = () => { for (const file of Object.values(files)) rmSync(file, { force: true }); };
  // 中介行程的 stdout 不接（NODE_OPTIONS 預載的模組可能印字），pid 只從 pid 檔讀。
  const started = spawnSync(process.execPath, ['-e', SPAWNER, JSON.stringify([process.execPath, [...process.execArgv, process.argv[1], ...process.argv.slice(2)], process.cwd(), files.out, files.err, files.pid])],
    { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, [DETACHED_ENV]: '1', [RELAY_ENV]: JSON.stringify([base, process.pid]) } });
  if (started.error) {
    cleanup();
    return undefined;
  }
  let text = '';
  try { text = readFileSync(files.pid, 'utf8').trim(); } catch { /* 沒寫出 pid 檔 */ }
  const pid = /^\d+$/.test(text) ? Number(text) : 0;
  if (pid < 1) {
    process.stdout.write(`STOP detach ${files.pid} ${files.out}\n`);
    process.stderr.write(`pilot-land-main: 中介行程（exit ${started.status ?? started.signal}）沒寫出工作行程的 pid；工作行程可能已在跑，不在本行程重跑，看 ${join(dir, LOCK)} 與 ${files.out}\n`);
    return 1;
  }
  const since = workerStart(pid);
  const fds = { out: openSync(files.out, 'r'), err: openSync(files.err, 'r') };
  const offset = { out: 0, err: 0 };
  const buffer = Buffer.alloc(65536);
  const drain = () => {
    for (const [name, stream] of [['out', process.stdout], ['err', process.stderr]]) {
      for (let n; (n = readSync(fds[name], buffer, 0, buffer.length, offset[name])) > 0;) {
        offset[name] += n;
        stream.write(Buffer.from(buffer.subarray(0, n)));
      }
    }
  };
  const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  // 工作行程結束時寫 exit 檔；沒寫就不在了（被 kill）時每秒查一次。
  for (let i = 1; !existsSync(files.exit) && (i % 20 || workerAlive(pid, since)); i++) {
    drain();
    pause(50);
  }
  // exit 檔寫在工作行程的 exit hook 裡：等它真的結束（執行鎖已移除）再返回，呼叫端緊接著重跑不會撞 STOP busy。
  for (let i = 0; i < 100 && workerAlive(pid, since); i++) pause(20);
  drain();
  const exitText = existsSync(files.exit) ? readFileSync(files.exit, 'utf8').trim() : '';
  for (const fd of Object.values(fds)) closeSync(fd);
  cleanup();
  if (/^\d+$/.test(exitText)) return Number(exitText);
  process.stderr.write(`pilot-land-main: 工作行程 ${pid} 沒留下 exit code 就結束（被 kill？）\n`);
  return 1;
}

/** 工作行程：結束時把 exit code 寫進 `<前綴>.exit` 給前景那支；前景那支已不在（被殺）時沒人轉印，拿掉轉印檔（stderr 有內容時留著 .err 備查）。 */
function reportToRelay(relay) {
  let base;
  let parent;
  try { [base, parent] = JSON.parse(relay ?? 'null') ?? []; } catch { return; }
  if (typeof base !== 'string' || !base) return;
  process.on('exit', code => {
    try {
      if (pidAlive(Number(parent))) {
        writeFileSync(`${base}.exit`, String(code ?? process.exitCode ?? 0));
        return;
      }
      for (const suffix of ['out', 'pid']) rmSync(`${base}.${suffix}`, { force: true });
      if (!statSync(`${base}.err`).size) rmSync(`${base}.err`, { force: true });
    } catch { /* 轉印檔已不在 */ }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const detached = Boolean(process.env[DETACHED_ENV]);
  const relay = process.env[RELAY_ENV];
  delete process.env[DETACHED_ENV];
  delete process.env[RELAY_ENV];
  const options = parseArgs(process.argv.slice(2));
  if (!options || !process.env.ORCA_CLI_COMMAND) {
    console.error(USAGE);
    process.exit(2);
  }
  const main = mainCheckout();
  if (!main) {
    console.log(`STOP checkout ${process.cwd()} 不在 git repo 裡`);
    process.exit(4);
  }
  const relayed = detached ? undefined : detachAndRelay(main);
  if (relayed !== undefined) {
    // 等 stdout／stderr 寫完再結束（pipe 在 macOS 是非同步的）。
    await Promise.all([process.stdout, process.stderr].map(stream => new Promise(done => stream.write('', done))));
    process.exit(relayed);
  }
  reportToRelay(relay);
  const code = await chain(main, options);
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(done => stream.write('', done))));
  process.exit(code);
}
