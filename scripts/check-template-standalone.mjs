#!/usr/bin/env node
// 測試正本單獨帶入後要自足（#877）：setup-workflow 的 `<名>.test.mjs` 以 `copy-templates.mjs <repo> <名> --yes` 單獨帶進空 repo 之後要跑得過。
// 選用檔（`join(here, '<檔名>')`）刻意不算相依（scripts/lib/template-refs.mjs 檔頭），測試需不需要它只有跑了才知道；
// #473、#513、#746、#870 都是 review 或 consumer 的紅燈才發現。這支是本 repo 的檢查，不是 setup-workflow 範本。
// 用法：node scripts/check-template-standalone.mjs [--templates <目錄> | --tree <tree>] [--concurrency <n>] <名>...
//   <名>                範本名稱，不帶副檔名（pilot-land）。照樣傳給 copy-templates.mjs，由它補 .mjs；正本只有 <名>.sh 時傳 <名>.sh（copy-templates 只能這樣指名）。
//   --templates <目錄>  範本目錄，預設 skills/engineering/setup-workflow/templates（測試換一份改過的複本，不動工作樹）。
//   --tree <tree>       copy-templates.mjs 與範本都取自這棵 git 樹（`git archive`），不看工作樹；不能和 --templates 一起用。
//                       pre-commit 的 bin/check 帶要 commit 的樹：挑名稱（check-subset.mjs --tree）和這裡要是同一棵，否則只暫存一部分時，
//                       待 commit 的壞版配著工作樹的好版就過關。
//   --concurrency <n>   同時查幾個名稱（正整數），預設 1：本機全掃逐份跑；bin/check 帶 NODE_TEST_CONCURRENCY（預設 6），和它其他測試組一樣。
// 每個名稱：建暫存 git repo，跑 `copy-templates.mjs <暫存 repo> <名> --yes`，再在該 repo 跑 `node --test scripts/<名>.test.mjs`。
//   copy-templates.mjs 與範本目錄先照工作樹現況（--tree 時照那棵樹）複製到暫存的來源 repo 並 commit，跑的是那份快照：真的那支遇到正本有未提交改動就 exit 2、
//   來源分支落後 upstream 就 exit 1，而 pre-commit 與開發中的工作樹正是這兩種狀態。快照與工作樹的內容一字不差。
// stdout 每個名稱一行，照參數順序：
//   STANDALONE_OK <名>                       node --test exit 0（通過與否只看它的 exit code，下面的計數是給人看的）
//   STANDALONE_FAIL <名> pass=<n> fail=<n>   測試沒過（fail 含 cancelled）；stderr 每個失敗的測試一行 `<名>: <測試名稱>: <第一行錯誤>`，不印整份輸出
//   STANDALONE_FAIL <名> copy exit=<code>     copy-templates.mjs 自己失敗（宣告的相依不存在、正本不在只剩測試）；stderr 一行 `<名>: <它 stderr 的最後一行>`
//   STANDALONE_FAIL <名> hung idle=<秒>s      測試行程這麼久沒有任何輸出（測試跑完還留著 handle 時 node --test 不會結束，--test-timeout 只管單一測試）：
//                                           整組行程連同測試另開行程群組的後代一起中止；stderr 一行 `<名>: 測試行程 <秒> 秒沒有輸出，已中止；最後的輸出：<最後一行>`
//   STANDALONE_FAIL <名> hung total=<秒>s     測試行程跑了這麼久還沒結束（留著的 handle 一直在印東西時，無輸出那一條永遠等不到）：
//                                           同樣中止；stderr 一行 `<名>: 測試行程跑了 <秒> 秒還沒結束，已中止；最後的輸出：<最後一行>`
//                                           「沒有輸出」不等於「有測試卡住」，有兩種原因：一是測試跑完還留著 handle；二是 node --test 的測試檔行程只在回到 event loop 時才把結果送給 runner，
//                                           連續一串同步的測試（spawnSync）要等到下一個真的等 I/O 的測試或檔案結束才有輸出，那串夠長就像沒有輸出，其實沒有任何測試卡住（#894；範本的 test/yield-between-tests.mjs 讓 import 它的測試檔逐個送出結果，#897）。
//                                           所以上面兩種 hung 的那行之後，stderr 再印中止當下測試 runner 還活著的每個後代行程各一行（#897），看它們實際在跑什麼：
//                                           `<名>:   後代 pid=<pid> 已跑 <秒> 秒：<指令列前 120 字元>`（名稱冒號後三個空白；較靠近 runner 的先印）。這些行在殺之前取得；runner 已經結束（只剩孤兒握著管線）時不印。
//                                           兩種 hung 到時限時測試行程已經自己結束（只剩它留下的行程握著輸出管線）的話，不送任何訊號，只放掉管線
//   STANDALONE_SKIP <名> no-test             沒有 <名>.test.mjs
// 修法：測試一定要那個檔，就在測試正本宣告 `// copy-templates: requires <檔名>`（空白分隔）；那個檔對該範本是選用檔，就讓測試在缺檔時 skip
//   （`{ skip: !existsSync(join(import.meta.dirname, '<檔名>')) && '…' }`，#870 pilot-probe.test.mjs 的做法）。
// 範圍只有「單獨明列一個範本帶進空 repo」；同時明列多個範本、已有舊副本的 UPDATE 路徑、--no-tests 不在這支檢查。
// 環境變數：NODE_TEST_TIMEOUT_MS（單一測試逾時，預設 300000，同 bin/check）；STANDALONE_IDLE_MS（無輸出多久算卡住，預設單一測試逾時加 60000）；
//   STANDALONE_TOTAL_MS（一份測試檔最多跑多久，預設 1800000：最慢的 pilot-probe 單獨跑是數分鐘，高負載時再慢幾倍也到不了）。
// exit：0；有任何 STANDALONE_FAIL 時 1；用法錯誤 2。
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKILL = 'skills/engineering/setup-workflow';
const USAGE = '用法：node scripts/check-template-standalone.mjs [--templates <目錄> | --tree <tree>] [--concurrency <n>] <名>...';
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 參數 → { templates, tree, concurrency, names }；templates 與 tree 都沒給時 templates 是 repo 的範本目錄。用法錯誤回 null。 */
function parse(argv) {
  let templates = null;
  let tree = null;
  let concurrency = 1;
  const names = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--templates' && argv[i + 1]) templates = resolve(argv[++i]);
    else if (argv[i] === '--tree' && argv[i + 1]) tree = argv[++i];
    else if (argv[i] === '--concurrency' && /^[1-9]\d*$/.test(argv[i + 1] ?? '')) concurrency = Number(argv[++i]);
    else if (argv[i].startsWith('-')) return null;
    else names.push(argv[i]);
  }
  if (!names.length || (templates && tree)) return null;
  return { templates: templates ?? join(ROOT, SKILL, 'templates'), tree, concurrency, names };
}

/** 不帶 git 的 repo 區域變數（在 hook 裡跑時會把 git 導向別的 repo）與 node:test 的子行程標記（帶著它 node --test 不印 spec 報告）。 */
function cleanEnv() {
  const local = new Set(spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean));
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !local.has(key) && key !== 'NODE_TEST_CONTEXT'));
}

/**
 * spec 報告 → { pass, fail, failures: [{ name, error }] }；failures 取自結尾的 failing tests 段。
 * 只讀正式摘要：最後一個 `ℹ tests <n>` 行起到結尾。測試自己印的東西通常排在它前面（測試檔的行程結束後 node --test 才印摘要），格式一樣也不算；
 * --test-isolation=none 時測試跑在 runner 裡，印得到摘要之後，所以這些數字只用在 FAIL 行與 stderr，通過與否由 checkOne 看 exit code。
 */
function parseSpec(output) {
  const summary = output.slice(output.lastIndexOf('\nℹ tests ') + 1);
  const count = key => Number(summary.match(new RegExp(`^ℹ ${key} (\\d+)$`, 'm'))?.[1] ?? 0);
  const failing = summary.indexOf('\n✖ failing tests:');
  const section = failing < 0 ? [] : summary.slice(failing + 1).split('\n');
  const failures = [];
  section.forEach((line, i) => {
    const name = line.match(/^✖ (.*) \([0-9.]+m?s\)$/)?.[1];
    if (name !== undefined) failures.push({ name, error: (section[i + 1] ?? '').trim() });
  });
  return { pass: count('pass'), fail: count('fail') + count('cancelled'), failures };
}

const lastLine = text => text.trim().split('\n').at(-1) ?? '';

/** 每條輸出（stdout、stderr 各自）只留結尾這麼多字元：摘要、失敗清單與「最後的輸出」都在結尾，前面的不留，卡住的測試印再多也不會撐爆記憶體。 */
const KEEP_CHARS = 8 * 1024 * 1024;
/** 只留結尾 KEEP_CHARS 個字元的累積器：push(一段輸出)、text() 取留下的部分。 */
function tailBuffer() {
  const chunks = [];
  let size = 0;
  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      while (size - chunks[0].length >= KEEP_CHARS) size -= chunks.shift().length;
    },
    text: () => chunks.join('').slice(-KEEP_CHARS),
  };
}

/** 環境變數的毫秒數：不是正數時取 fallback；setTimeout 超過 2^31-1 毫秒會變成 1 毫秒，所以封頂。 */
const millis = (value, fallback) => Math.min(Number(value) > 0 ? Number(value) : fallback, 2 ** 31 - 1);

/** 還在跑、自成一個行程群組的子行程（帶時限的那些）：本行程被中止時一起收掉，否則卡住的測試會留在機器上。 */
const groups = new Set();
/**
 * root 的所有後代 pid（照 ps 的 ppid 鏈）。測試以 detached 另開行程群組的子行程不在 root 那一組裡，只能照 ppid 找；
 * 父行程已經結束、被 init 收養的（自己變成 daemon 的）找不到，那種不在這支檢查能收的範圍。
 */
function descendants(root) {
  const children = new Map();
  for (const line of (spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8' }).stdout ?? '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid > 0) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found = [];
  for (const queue = [root]; queue.length;) for (const pid of children.get(queue.shift()) ?? []) { found.push(pid); queue.push(pid); }
  return found;
}
/** describeAlive 每行的指令列只留開頭這麼多字元。 */
const ARGS_CHARS = 120;
/** 中止當下還活著的後代（pid、已跑秒數、指令列）各一段文字，診斷用（#897）。ps 的 etime 是 [[dd-]hh:]mm:ss，Linux 與 macOS 都有；不讀 /proc。 */
function describeAlive(root) {
  const pids = descendants(root);
  if (!pids.length) return [];
  const text = spawnSync('ps', ['-o', 'pid=', '-o', 'etime=', '-o', 'args=', '-p', pids.join(',')], { encoding: 'utf8' }).stdout ?? '';
  const byPid = new Map();
  for (const line of text.split('\n')) {
    const [, pid, etime, args] = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/) ?? [];
    if (!pid) continue;
    const [clock, days = '0'] = etime.split('-').reverse();
    const [seconds = 0, minutes = 0, hours = 0] = clock.split(':').reverse().map(Number);
    byPid.set(Number(pid), `後代 pid=${pid} 已跑 ${((Number(days) * 24 + hours) * 60 + minutes) * 60 + seconds} 秒：${args.slice(0, ARGS_CHARS)}`);
  }
  return pids.filter(pid => byPid.has(pid)).map(pid => byPid.get(pid));
}
const signal = (target, name) => { try { process.kill(target, name); } catch { /* 已經結束 */ } };
/**
 * SIGKILL child 的行程群組與它所有的後代。先找後代再殺：群組一死，另開群組的後代就被 init 收養，找不到了。
 * 找之前先 SIGSTOP：還在跑的行程可以在 ps 快照之後再開出新的子行程，停住的開不了。每找到新的後代就停住它、再找一輪，
 * 到沒有新的為止（那時整棵樹都停著，不會再長），最後一起 SIGKILL。
 * child 已經結束（node 看到它的 exit，pid 已被回收）時什麼都不送、也不找後代：那個 pid 可能已經是別的行程，照它送訊號會停住或殺掉無關的行程。
 * 還沒看到 exit 的 child 不是還在跑就是還沒被回收的殭屍，pid 不會被重用；這個函式是同步的，中途 node 也收不到 exit。
 */
const killTree = child => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  signal(-child.pid, 'SIGSTOP');
  const found = new Set();
  for (let round = 0; round < 50; round++) {
    const fresh = descendants(child.pid).filter(pid => !found.has(pid));
    if (!fresh.length) break;
    for (const pid of fresh) { found.add(pid); signal(pid, 'SIGSTOP'); }
  }
  for (const target of [-child.pid, ...found]) signal(target, 'SIGKILL');
};
/** 刪掉暫存目錄；main 建好之後才有東西可刪。 */
let cleanup = () => {};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { groups.forEach(killTree); cleanup(); process.exit(signal === 'SIGINT' ? 130 : 143); });

/**
 * 跑一條指令到結束：{ status, hung, alive, stdout, stderr }；開不起來時 status 是 null、stderr 是錯誤訊息。stdout、stderr 各只有結尾 KEEP_CHARS 個字元。
 * 給時限（idleMs、totalMs 都要）時子行程自成一個行程群組，到時 SIGKILL 整組與它的後代（killTree；子行程已經結束時不送訊號，只放掉管線）並把 hung 設成原因：
 * stdout 與 stderr 連續 idleMs 都沒有輸出是 'idle'，開跑後過了 totalMs 還沒結束是 'total'（不管有沒有輸出）。不給時 hung 是 null。
 */
function run(command, args, options, { idleMs, totalMs } = {}) {
  return new Promise(done => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], detached: Boolean(idleMs) });
    const out = { stdout: tailBuffer(), stderr: tailBuffer() };
    let hung = null;
    let timer = null;
    // 被中止後不等管線關閉：測試自己開的、這支檢查收不到的行程（被 init 收養的）可能還握著它。runner 結束時（exit 事件）放掉；
    // runner 比時限早結束、只剩那種行程握著管線時，exit 早就過了，中止的當下就放掉，否則永遠等不到 close。
    const release = () => { if (hung && (child.exitCode !== null || child.signalCode !== null)) for (const stream of ['stdout', 'stderr']) child[stream].destroy(); };
    let alive = [];
    // 殺之前先記下還活著的後代（殺了就列不出來）；runner 已經結束時 pid 可能已被回收，不列。
    const abort = reason => {
      if (!hung && child.exitCode === null && child.signalCode === null) alive = describeAlive(child.pid);
      hung ??= reason;
      killTree(child);
      release();
    };
    const arm = () => {
      if (!idleMs) return;
      clearTimeout(timer);
      timer = setTimeout(abort, idleMs, 'idle');
    };
    const total = idleMs ? setTimeout(abort, totalMs, 'total') : null;
    if (idleMs) groups.add(child);
    arm();
    for (const stream of ['stdout', 'stderr']) child[stream].setEncoding('utf8').on('data', chunk => { out[stream].push(chunk); arm(); });
    const finish = result => { clearTimeout(timer); clearTimeout(total); groups.delete(child); done(result); };
    child.on('error', error => finish({ status: null, hung, alive, stdout: out.stdout.text(), stderr: String(error) }));
    child.on('exit', release);
    child.on('close', status => finish({ status, hung, alive, stdout: out.stdout.text(), stderr: out.stderr.text() }));
  });
}

/** 查一個名稱：{ line, errors }，line 是結果行，errors 是 FAIL 時要印到 stderr 的行。 */
async function checkOne(name, { templates, copier, work, env }) {
  const test = `${name}.test.mjs`;
  if (!existsSync(join(templates, test))) return { line: `STANDALONE_SKIP ${name} no-test`, errors: [] };
  const repo = mkdtempSync(join(work, 'repo-'));
  try {
    await run('git', ['init', '-q'], { cwd: repo, env });
    const template = !existsSync(join(templates, `${name}.mjs`)) && existsSync(join(templates, `${name}.sh`)) ? `${name}.sh` : name;
    const copied = await run('node', [copier, repo, template, '--yes'], { cwd: repo, env });
    if (copied.status !== 0) return { line: `STANDALONE_FAIL ${name} copy exit=${copied.status}`, errors: [`${name}: ${lastLine(copied.stderr)}`] };
    const testTimeout = Number(process.env.NODE_TEST_TIMEOUT_MS) > 0 ? Number(process.env.NODE_TEST_TIMEOUT_MS) : 300000;
    const idleMs = millis(process.env.STANDALONE_IDLE_MS, testTimeout + 60000);
    const totalMs = millis(process.env.STANDALONE_TOTAL_MS, 1800000);
    const tested = await run('node', ['--test', '--test-reporter=spec', `--test-timeout=${testTimeout}`, `scripts/${test}`], { cwd: repo, env }, { idleMs, totalMs });
    if (tested.hung) {
      const seconds = Math.round((tested.hung === 'idle' ? idleMs : totalMs) / 1000);
      const what = tested.hung === 'idle' ? `測試行程 ${seconds} 秒沒有輸出` : `測試行程跑了 ${seconds} 秒還沒結束`;
      return { line: `STANDALONE_FAIL ${name} hung ${tested.hung}=${seconds}s`, errors: [`${name}: ${what}，已中止；最後的輸出：${lastLine(tested.stdout) || lastLine(tested.stderr)}`, ...tested.alive.map(row => `${name}:   ${row}`)] };
    }
    const { pass, fail, failures } = parseSpec(tested.stdout);
    // 通過與否只看 node --test 的 exit code；計數與失敗清單是給人看的，測試印得出同樣格式的行（--test-isolation=none 時還能排在正式摘要之後）。
    if (tested.status === 0) return { line: `STANDALONE_OK ${name}`, errors: [] };
    const errors = failures.map(({ name: title, error }) => `${name}: ${title}: ${error}`);
    return { line: `STANDALONE_FAIL ${name} pass=${pass} fail=${fail}`, errors: errors.length ? errors : [`${name}: ${lastLine(tested.stderr) || lastLine(tested.stdout)}`] };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

async function main(argv) {
  const options = parse(argv);
  if (!options) { console.error(USAGE); return 2; }
  const { tree, concurrency, names } = options;
  if (!tree && !existsSync(join(options.templates, 'lib/template-refs.mjs'))) { console.error(`check-template-standalone: ${options.templates} 不是範本目錄（沒有 lib/template-refs.mjs）`); return 2; }
  const env = cleanEnv();
  const work = mkdtempSync(join(realpathSync(tmpdir()), 'template-standalone-')); // portability-ok: 已用 realpathSync 解開 symlink
  cleanup = () => rmSync(work, { recursive: true, force: true });
  try {
    // 來源快照：和真的 repo 同樣的相對位置，copy-templates.mjs 才找得到 ../templates/；commit 之後它才不會報「正本有未提交改動」。
    const source = join(work, 'source');
    const templates = join(source, SKILL, 'templates');
    if (tree) {
      const archive = spawnSync('git', ['archive', '--format=tar', tree, '--', `${SKILL}/scripts`, `${SKILL}/templates`], { cwd: ROOT, env, maxBuffer: 1024 ** 3 });
      mkdirSync(source);
      const unpack = archive.status === 0 ? spawnSync('tar', ['-xf', '-', '-C', source], { input: archive.stdout, encoding: 'utf8' }) : archive;
      if (unpack.status !== 0) { console.error(`check-template-standalone: 取不出 ${tree} 的 ${SKILL}：${lastLine(String(unpack.stderr))}`); return 2; }
    } else {
      cpSync(join(ROOT, SKILL, 'scripts'), join(source, SKILL, 'scripts'), { recursive: true });
      cpSync(options.templates, templates, { recursive: true });
    }
    for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=check', '-c', 'user.email=check@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'snapshot']]) {
      const result = spawnSync('git', args, { cwd: source, env, encoding: 'utf8' });
      if (result.status !== 0) { console.error(`check-template-standalone: git ${args[0]} 失敗：${lastLine(result.stderr)}`); return 2; }
    }
    const context = { templates, copier: join(source, SKILL, 'scripts/copy-templates.mjs'), work, env };
    // 同時跑 concurrency 個；結果照參數順序印，前面的還沒好就先留著。
    const results = [];
    let next = 0;
    let printed = 0;
    const worker = async () => {
      while (next < names.length) {
        const index = next++;
        results[index] = await checkOne(names[index], context);
        for (; results[printed]; printed++) {
          console.log(results[printed].line);
          for (const error of results[printed].errors) console.error(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, worker));
    return results.some(({ line }) => line.startsWith('STANDALONE_FAIL')) ? 1 : 0;
  } finally {
    cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
