// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = new URL('./pilot-idle-wait.mjs', import.meta.url).pathname;
const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

// 暫存的主 checkout（有 pilot/integration 分支）＋ 一份 scripts/：pilot-idle-wait.mjs 的副本與假 pilot-probe.mjs。
// 假 probe 第 i 次被呼叫時印 rounds[i]（超過就印最後一個）的 lines，並先做它的 act：
//   gates → 改寫 .scratch/pilot/gates.md；commit → 在整合分支加一個 commit；fail → stderr 印一行並 exit 3。
// files（相對主 checkout 的路徑 → 內容）在該輪寫入。被 import 時（帶 --capacity，#1030）不跑假 probe，只轉出正本的 countRunning、maintainSessions。
// 每次呼叫的參數記進 probe.log（空白相接的一行）與 probe.log.jsonl（JSON 陣列，保留每個參數的邊界，#871）。
function fixture(t, rounds) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-idle-wait-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  mkdirSync(join(checkout, '.scratch/pilot'), { recursive: true });
  git(temp, 'init', '-q', '-b', 'main', checkout);
  git(checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  git(checkout, 'branch', 'pilot/integration');
  writeFileSync(join(checkout, '.scratch/pilot/gates.md'), '# gates\n');
  const scripts = join(temp, 'scripts');
  mkdirSync(scripts);
  copyFileSync(script, join(scripts, 'pilot-idle-wait.mjs'));
  copyFileSync(new URL('./pilot-capacity.mjs', import.meta.url).pathname, join(scripts, 'pilot-capacity.mjs'));
  const log = join(temp, 'probe.log');
  writeFileSync(join(scripts, 'pilot-probe.mjs'), `
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const main = import.meta.url === pathToFileURL(process.argv[1]).href;
const real = main ? undefined : await import(${JSON.stringify(new URL('./pilot-probe.mjs', import.meta.url).href)});
export const countRunning = (...args) => real.countRunning(...args);
export const maintainSessions = (...args) => real.maintainSessions(...args);
if (main) {
const rounds = ${JSON.stringify(rounds)};
const counter = ${JSON.stringify(join(temp, 'count'))};
const i = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(i + 1));
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
appendFileSync(${JSON.stringify(`${log}.jsonl`)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const round = rounds[Math.min(i, rounds.length - 1)];
const checkout = process.argv[2];
if (round.act === 'gates' || round.act === 'gates-hang') writeFileSync(checkout + '/.scratch/pilot/gates.md', '# gates\\n| G1 | #9 | 問題 | resolved 選 A |\\n');
if (round.act === 'commit') spawnSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', '-m', 'x', '-p', 'pilot/integration', 'pilot/integration^{tree}'], { encoding: 'utf8' }).stdout.trim()
  .replace(/.+/, sha => spawnSync('git', ['-C', checkout, 'update-ref', 'refs/heads/pilot/integration', sha]));
if (round.ledger !== undefined) writeFileSync(process.env.PILOT_WORKERS_LEDGER, round.ledger);
if (round.act === 'ledger-dir') { rmSync(process.env.PILOT_WORKERS_LEDGER, { recursive: true, force: true }); mkdirSync(process.env.PILOT_WORKERS_LEDGER); }
for (const [name, content] of Object.entries(round.files ?? {})) writeFileSync(checkout + '/' + name, content);
if (round.act === 'unstreak') rmSync(checkout + '/.scratch/pilot/idle-wait.json', { force: true });
if (round.act === 'hang' || round.act === 'gates-hang') await new Promise(resolve => setTimeout(resolve, 60_000));
if (round.act === 'fail') { process.stderr.write('gh: API rate limit\\n'); process.exit(3); }
process.stdout.write(round.lines.map(line => line + '\\n').join(''));
}
`);
  // env 值給 undefined ＝ 從繼承的環境移除該變數（#912：測試不能吃到父程序真實的 PILOT_LOAD_MAX／PILOT_LOAD_NOW）。
  const run = (args = [], env = {}) => {
    const merged = { ...process.env, ...env };
    for (const [key, value] of Object.entries(merged)) if (value === undefined) delete merged[key];
    return spawnSync('node', [join(scripts, 'pilot-idle-wait.mjs'), checkout, '--interval', '0.02', ...args], { encoding: 'utf8', timeout: 20000, env: merged });
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n');
  const argvs = () => readFileSync(`${log}.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // probe 還沒寫 log 就在結束時被殺掉算 0 次：--wait-load 的 probe 非同步，啟動快慢沒有保證，只能斷言次數上限。
  const callCount = () => {
    try { return calls().length; } catch (error) { if (error.code !== 'ENOENT') throw error; return 0; }
  };
  return { checkout, run, calls, callCount, argvs };
}

const idle = { lines: ['POOL_EMPTY'] };

test('probe 輸出一直不變：不結束，跑到上限時間印 IDLE_TIMEOUT', t => {
  const { run, calls } = fixture(t, [idle]);
  const result = run(['--max-wait', '0.1']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^IDLE_TIMEOUT 0\.1\n$/);
  // 不依賴牆鐘內的次數（高負載下 probe 啟動可能超過 max-wait，#566）：保證基準一次加至少一次比對
  assert.ok(calls().length >= 2, `probe 只跑了 ${calls().length} 次`);
});

test('probe 慢過 max-wait：仍比對過基準至少一次才印 IDLE_TIMEOUT', t => {
  const { run, calls } = fixture(t, [idle]);
  const result = run(['--max-wait', '0.001']);
  assert.equal(result.stdout, 'IDLE_TIMEOUT 0.001\n');
  assert.equal(calls().length, 2);
});

test('probe 出現基準沒有的新行：結束並印那一行', t => {
  const { run, calls } = fixture(t, [idle, idle, { lines: ['POOL_READY 412', 'GATE G3 #9 要不要改格式'] }]);
  const result = run(['--max-wait', '30']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE probe POOL_READY 412\nWAKE probe GATE G3 #9 要不要改格式\n');
  assert.equal(calls().length, 3);
});

test('probe 少了一行、其餘不變：不算變化', t => {
  const { run } = fixture(t, [{ lines: ['POOL_EMPTY', 'BEHIND_MAIN 1 abc'] }, idle]);
  const result = run(['--max-wait', '0.2']);
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
});

test('probe 行只差隨時間變動的欄位（oldest=、WORKER RUNNING 分鐘、SLOT_HELD 秒）：不算新行，真正的新行仍印（#673）', t => {
  const base = ['RETRO_IDLE 1 oldest=1.5h threshold count=5 age=8h', 'WORKER 7 RUNNING 12', 'WORKER 8 STUCK stuck-after 40', 'WORKER 9 SLOT_HELD 30'];
  const later = ['RETRO_IDLE 1 oldest=1.6h threshold count=5 age=8h', 'WORKER 7 RUNNING 17', 'WORKER 8 STUCK stuck-after 45', 'WORKER 9 SLOT_HELD 330'];
  const quiet = fixture(t, [{ lines: base }, { lines: later }]);
  // base 已觀察得到：時間欄位不同的行逐字不等於基準（改前這裡會 WAKE）
  assert.notEqual(base[0], later[0]);
  const idleResult = quiet.run(['--max-wait', '0.2']);
  assert.match(idleResult.stdout, /^IDLE_TIMEOUT /);
  const real = fixture(t, [{ lines: base }, { lines: [...later, 'RETRO_DUE 5 oldest=1.6h → go'] }]);
  const wake = real.run(['--max-wait', '30']);
  assert.equal(wake.stdout, 'WAKE probe RETRO_DUE 5 oldest=1.6h → go\n');
});

// #1057：OVERLAP 的檔數與共同檔隨 worker 的 commit 變，沒有可做的事，卻每次都叫醒 coordinator。
test('OVERLAP 新出現、檔數變：不喚醒；同一輪別的新行仍喚醒，而且不帶 OVERLAP（#1057）', t => {
  const base = ['OVERLAP 7 8 a.mjs +2', 'WORKER 7 RUNNING 3'];
  const later = ['OVERLAP 7 8 a.mjs +5', 'OVERLAP 7 9 b.mjs', 'WORKER 7 RUNNING 8'];
  assert.match(fixture(t, [{ lines: base }, { lines: later }]).run(['--max-wait', '0.2']).stdout, /^IDLE_TIMEOUT /);
  assert.match(fixture(t, [idle, { lines: later.slice(0, 2) }]).run(['--max-wait', '0.2']).stdout, /^IDLE_TIMEOUT /);
  for (const line of ['WORKER 7 DONE abc1234', 'REQUEST 7 plan', 'BRAND_NEW_LINE 1']) {
    assert.equal(fixture(t, [{ lines: base }, { lines: [...later, line] }]).run(['--max-wait', '30']).stdout, `WAKE probe ${line}\n`);
  }
});

// #975：`RETRO_RUNNING … stuck=<h>` 的 stuck 小時數也是隨時間自己變動的數字，不能讓 4.9h → 5.0h 每約 5 分鐘 WAKE 一次。
test('POOL_TRIAGE 第一次出現醒一次；單號沒變、變少或換順序都不醒，多一張才醒（#1098）', t => {
  const at = numbers => ({ lines: ['POOL_READY 60', ...(numbers ? [`POOL_TRIAGE ${numbers}`] : [])] });
  const wait = (before, after, seconds) => fixture(t, [at(before), at(after)]).run(['--max-wait', seconds]).stdout;
  assert.equal(wait('', '1 2 3 4 5', '30'), 'WAKE probe POOL_TRIAGE 1 2 3 4 5\n');
  assert.equal(wait('1 2 3 4 5', '2 3 4 5 6', '30'), 'WAKE probe POOL_TRIAGE 2 3 4 5 6\n');
  // 上限極短時剛好比對一次。
  for (const after of ['1 2 3 4 5', '5 1 2 3', '']) assert.equal(wait('1 2 3 4 5', after, '0.001'), 'IDLE_TIMEOUT 0.001\n', after);
});

test('RETRO_RUNNING 只差 stuck=<h>：不算新行；基準沒有 stuck= 而現在有仍 WAKE（#975）', t => {
  const base = ['RETRO_RUNNING term_x 4 oldest=13.2h stuck=4.9h → 讀'];
  const later = ['RETRO_RUNNING term_x 4 oldest=13.3h stuck=5.0h → 讀'];
  const quiet = fixture(t, [{ lines: base }, { lines: later }]);
  assert.match(quiet.run(['--max-wait', '0.2']).stdout, /^IDLE_TIMEOUT /);
  const fresh = fixture(t, [{ lines: ['RETRO_RUNNING term_x 4 oldest=13.2h → 讀'] }, { lines: later }]);
  assert.equal(fresh.run(['--max-wait', '30']).stdout, `WAKE probe ${later[0]}\n`);
});

// #864：唯一的 worker 依決策等排程時點時，probe 每輪印同一條 `WORKER <n> WAITING until <時間>`（#849，時間是 worker 寫下的固定值），
// coordinator 視同閒置、起 idle wait；這一行重複出現不能喚醒，等待結束換成 RUNNING／STUCK 才喚醒。
const waiting = { lines: ['WORKER 7 WAITING until 2026-12-09T09:00:00+08:00', 'POOL_EMPTY'] };

test('基準與之後各輪都是同一條 WORKER WAITING until 行：不喚醒，印 IDLE_TIMEOUT（#864）', t => {
  const { run, calls } = fixture(t, [waiting]);
  const result = run(['--max-wait', '0.2']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'IDLE_TIMEOUT 0.2\n');
  assert.ok(calls().length >= 2, `probe 只跑了 ${calls().length} 次`);
});

test('WAITING 的 worker 之後變成 RUNNING 或 STUCK：新行喚醒（#864）', t => {
  const running = fixture(t, [waiting, waiting, { lines: ['WORKER 7 RUNNING 3', 'POOL_EMPTY'] }]);
  assert.equal(running.run(['--max-wait', '30']).stdout, 'WAKE probe WORKER 7 RUNNING 3\n');
  const stuck = fixture(t, [waiting, { lines: ['WORKER 7 STUCK stuck-after 95', 'POOL_EMPTY'] }]);
  assert.equal(stuck.run(['--max-wait', '30']).stdout, 'WAKE probe WORKER 7 STUCK stuck-after 95\n');
});

// #1001：超過 stuck-after 但仍在前進的 worker 印 `WORKER <n> SLOW <分鐘> <來源>`，沒有可做的事，不喚醒；真的停住（STUCK）才喚醒。
test('RUNNING 或 SLOT_HELD 變 SLOW、SLOW 的分鐘數增加、來源改變：不喚醒（#1001）', t => {
  const round = (...states) => ({ lines: states.map((state, i) => `WORKER ${i + 7} ${state}`) });
  const { run, calls } = fixture(t, [
    round('RUNNING 88', 'SLOW 91 checkpoint', 'SLOT_HELD 600'),
    round('SLOW 93 commit', 'SLOW 96 checkpoint', 'SLOW 95 checkpoint'),
    round('SLOW 98 check', 'SLOW 101 check', 'SLOW 100 check'),
  ]);
  const result = run(['--max-wait', '1']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'IDLE_TIMEOUT 1\n');
  assert.ok(calls().length >= 2);
});

test('SLOW 變 STUCK 喚醒；WAITING 的等待結束變 SLOW 也喚醒（#1001）', t => {
  const stuck = fixture(t, [{ lines: ['WORKER 7 SLOW 170 check'] }, { lines: ['WORKER 7 SLOW 175 check'] }, { lines: ['WORKER 7 STUCK stuck-after 181'] }]);
  assert.equal(stuck.run(['--max-wait', '30']).stdout, 'WAKE probe WORKER 7 STUCK stuck-after 181\n');
  const waited = fixture(t, [waiting, { lines: ['WORKER 7 SLOW 95 checkpoint', 'POOL_EMPTY'] }]);
  assert.equal(waited.run(['--max-wait', '30']).stdout, 'WAKE probe WORKER 7 SLOW 95 checkpoint\n');
});

test('gate 檔變了：結束並印 WAKE gates', t => {
  const { run } = fixture(t, [idle, { ...idle, act: 'gates' }]);
  const result = run(['--max-wait', '30']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE gates .scratch/pilot/gates.md\n');
});

test('整合分支 HEAD 移動：結束並印新舊 SHA', t => {
  const { checkout, run } = fixture(t, [idle, { ...idle, act: 'commit' }]);
  const before = git(checkout, 'rev-parse', 'pilot/integration');
  const result = run(['--max-wait', '30']);
  const after = git(checkout, 'rev-parse', 'pilot/integration');
  assert.notEqual(before, after);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `WAKE integration ${before.slice(0, 7)} ${after.slice(0, 7)}\n`);
});

test('--integration、--main 原樣交給 probe，整合分支照 --integration 讀', t => {
  const { checkout, run, calls } = fixture(t, [idle, { ...idle, act: 'commit' }]);
  git(checkout, 'branch', 'int2');
  const result = run(['--max-wait', '0.2', '--integration', 'int2', '--main', 'trunk']);
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
  assert.equal(calls()[0], `${checkout} --integration int2 --main trunk`);
});

// #871：consumer 的 Probe 帶非預設的 --worker-state（checkpoint 不在 `<worktree>/.scratch/issue-run-<n>/state.md`）時，
// idle wait 裡的 probe 也要帶同一個值，才讀得到 `WORKER <n> WAITING until`；佔位交給 probe 展開，這裡一個字都不改。
test('--worker-state 原樣交給每一次 probe 呼叫：佔位不展開、含空白仍是一個參數（#871）', t => {
  const { checkout, run, argvs } = fixture(t, [idle]);
  const path = '/data root/agent-notes/issue-<n>/<worktree>/state.md';
  const result = run(['--max-wait', '0.2', '--worker-state', path]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
  assert.ok(argvs().length >= 2, `probe 只跑了 ${argvs().length} 次`);
  for (const argv of argvs()) assert.deepEqual(argv, [checkout, '--integration', 'pilot/integration', '--worker-state', path]);
});

test('不帶 --worker-state：每一次 probe 的參數與加這個選項之前相同（#871）', t => {
  const plain = fixture(t, [idle]);
  plain.run(['--max-wait', '0.2']);
  assert.ok(plain.argvs().length >= 2, `probe 只跑了 ${plain.argvs().length} 次`);
  for (const argv of plain.argvs()) assert.deepEqual(argv, [plain.checkout, '--integration', 'pilot/integration']);
  const withMain = fixture(t, [idle]);
  withMain.run(['--max-wait', '0.2', '--main', 'trunk']);
  for (const argv of withMain.argvs()) assert.deepEqual(argv, [withMain.checkout, '--integration', 'pilot/integration', '--main', 'trunk']);
});

test('--worker-state 與 --main 併用排在 --main 之後；重複給時後者生效，和 --integration、--main 一樣（#871）', t => {
  const { checkout, run, argvs } = fixture(t, [idle]);
  run(['--max-wait', '0.2', '--worker-state', 'first/<n>.md', '--main', 'trunk', '--worker-state', 'notes/issue-<n>/state.md']);
  assert.ok(argvs().length >= 2, `probe 只跑了 ${argvs().length} 次`);
  for (const argv of argvs()) assert.deepEqual(argv, [checkout, '--integration', 'pilot/integration', '--main', 'trunk', '--worker-state', 'notes/issue-<n>/state.md']);
});

// 空字串（路徑變數展開成空的）也算缺值：probe 自己對空值 exit 2，這裡若當成沒給就會靜默改讀預設 checkpoint。
test('--worker-state 缺值或空字串：exit 2、不跑 probe，用法字串列出這個選項（#871）', t => {
  const { run, argvs } = fixture(t, [idle]);
  for (const args of [['--worker-state'], ['--worker-state', '--main', 'trunk'], ['--worker-state', ''], ['--max-wait', '0.1', '--worker-state', '']]) {
    const result = run(args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^--worker-state 要有值\n/);
    assert.match(result.stderr, /\[--main <分支>\] \[--worker-state <路徑>\] \[--interval <秒>\]/);
  }
  assert.throws(argvs, { code: 'ENOENT' });
});

test('probe 失敗一次只警告；連續 3 次失敗印 ERROR、exit 1', t => {
  const once = fixture(t, [idle, { act: 'fail' }, { lines: ['POOL_READY 5'] }]);
  const recovered = once.run(['--max-wait', '30']);
  assert.equal(recovered.stdout, 'WAKE probe POOL_READY 5\n');
  assert.match(recovered.stderr, /WARN probe exit 3 gh: API rate limit/);
  const broken = fixture(t, [idle, { act: 'fail' }]);
  const result = broken.run(['--max-wait', '30']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'ERROR probe exit 3 rounds 3 gh: API rate limit\n');
});

test('用法錯誤 exit 2', t => {
  const { run } = fixture(t, [idle]);
  assert.equal(run(['--max-wait', '0']).status, 2);
  assert.equal(run(['--bogus']).status, 2);
  assert.equal(spawnSync('node', [script], { encoding: 'utf8' }).status, 2);
});

test('連續 IDLE_TIMEOUT 逐次加倍上限（#766）：base、2×、4×、仍 4×；WAKE 後歸零', t => {
  const { checkout, run } = fixture(t, [idle]);
  const caps = [1, 2, 3, 4].map(() => run(['--max-wait', '0.1']).stdout);
  assert.deepEqual(caps, ['IDLE_TIMEOUT 0.1\n', 'IDLE_TIMEOUT 0.2\n', 'IDLE_TIMEOUT 0.4\n', 'IDLE_TIMEOUT 0.4\n']);
  assert.equal(JSON.parse(readFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), 'utf8')).timeouts, 4);
  // 有變化（gate 檔被改）：WAKE 並歸零，下一次回到 base
  const woke = fixture(t, [idle, { ...idle, act: 'gates' }]);
  writeFileSync(join(woke.checkout, '.scratch/pilot/idle-wait.json'), `${JSON.stringify({ timeouts: 2, at: Date.now() })}\n`);
  assert.equal(woke.run(['--max-wait', '30']).stdout, 'WAKE gates .scratch/pilot/gates.md\n');
  assert.equal(woke.run(['--max-wait', '0.1']).stdout, 'IDLE_TIMEOUT 0.1\n');
});

// #912 review：等 load 的 wait 可能和另一支 wait 並行（不同 batch），另一支 WAKE 歸零後，這支逾時不能把等待前讀到的次數寫回。
test('等待中 idle-wait.json 被別支 WAKE 清掉：逾時時重讀，計數從 0 加一（Wait then act，#912）', t => {
  const { checkout, run } = fixture(t, [idle, { ...idle, act: 'unstreak' }, idle]);
  writeFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), `${JSON.stringify({ timeouts: 1, at: Date.now() })}\n`);
  assert.equal(run(['--max-wait', '0.1']).stdout, 'IDLE_TIMEOUT 0.2\n');
  assert.equal(JSON.parse(readFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), 'utf8')).timeouts, 1);
});

// #912 review：啟動時對 idle-wait.json 只讀一次，次數與比對用的原文出自同一份內容。
// 以 --import 預載把第一次讀到 idle-wait.json 之後立刻刪檔（模擬另一支 wait 在兩次讀取之間 WAKE 歸零）：逾時要寫 1，不是舊次數＋1。
test('啟動讀到 idle-wait.json 後另一支 wait 立刻 WAKE 刪檔：逾時寫回 1，下一次上限是 2 倍（Wait then act，#912）', t => {
  const { checkout, run } = fixture(t, [idle]);
  writeFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), `${JSON.stringify({ timeouts: 1, at: Date.now() })}\n`);
  const preload = join(checkout, '..', 'interleave.mjs');
  writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = fs.readFileSync;
let done = false;
fs.readFileSync = function (path, ...rest) {
  const text = real.call(this, path, ...rest);
  if (!done && String(path).endsWith('idle-wait.json')) { done = true; fs.rmSync(path); }
  return text;
};
syncBuiltinESMExports();
`);
  assert.equal(run(['--max-wait', '0.1'], { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }).stdout, 'IDLE_TIMEOUT 0.2\n');
  assert.equal(JSON.parse(readFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), 'utf8')).timeouts, 1);
  assert.equal(run(['--max-wait', '0.1']).stdout, 'IDLE_TIMEOUT 0.2\n');
});

// #912 review：等待中沒人動過 idle-wait.json 時沿用啟動時的計數；等待本身超過 15 分鐘（7200 秒的上限）不能讓計數在逾時時被當成過期歸零。
test('等待中 idle-wait.json 沒變、但等待期間跨過 15 分鐘：逾時照舊加一，不歸零（#912）', t => {
  const { checkout, run } = fixture(t, [idle]);
  writeFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), `${JSON.stringify({ timeouts: 1, at: Date.now() - 15 * 60_000 + 1500 })}\n`);
  assert.equal(run(['--max-wait', '1']).stdout, 'IDLE_TIMEOUT 2\n');
  assert.equal(JSON.parse(readFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), 'utf8')).timeouts, 2);
});

test('idle-wait.json 壞掉或缺：當成 0', t => {
  const { checkout, run } = fixture(t, [idle]);
  writeFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), 'not json');
  assert.equal(run(['--max-wait', '0.1']).stdout, 'IDLE_TIMEOUT 0.1\n');
});

test('上次逾時超過 15 分鐘才再起：當成新一輪，用 base 上限（coordinator 中間有事做，#766）', t => {
  const { checkout, run } = fixture(t, [idle]);
  writeFileSync(join(checkout, '.scratch/pilot/idle-wait.json'), `${JSON.stringify({ timeouts: 2, at: Date.now() - 16 * 60_000 })}\n`);
  assert.equal(run(['--max-wait', '0.1']).stdout, 'IDLE_TIMEOUT 0.1\n');
});

// #802：idle-wait 不帶 --capacity（probe 不印 CAPACITY_FULL／OVER_CAP），改唯讀讀機器帳本（pilot-capacity 的 check）：
// 基準 total >= cap 而之後 total < cap 才 WAKE capacity。假 probe 每輪先把該輪的 ledger 寫進 $PILOT_WORKERS_LEDGER。
const stamp = new Date().toISOString();
const rows = (...list) => list.map(([repo, n]) => `${repo}\t${n}\t${stamp}\n`).join('');
function capacity(t, rounds, { cap = '3', args = ['--max-wait', '5'] } = {}) {
  const f = fixture(t, rounds);
  const ledger = join(f.checkout, '..', 'ledger.tsv');
  const env = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: cap };
  if (cap === undefined) delete env.PILOT_MACHINE_WORKER_CAP;
  return f.run(args, env);
}
const pending = ['POOL_READY 9'];

test('基準有候選行、帳本 3/3，之後 2/3：WAKE capacity 2/3（#802）', t => {
  const result = capacity(t, [{ lines: pending, ledger: rows(['a', 3]) }, { lines: pending, ledger: rows(['a', 2]) }]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE capacity 2/3\n');
});

test('基準有 RETRO_DUE（POOL_EMPTY）、帳本超過上限，之後降到上限以下：WAKE capacity（#802）', t => {
  const lines = ['RETRO_DUE x → node y', 'POOL_EMPTY'];
  const result = capacity(t, [{ lines, ledger: rows(['a', 4], ['b', 1]) }, { lines, ledger: rows(['a', 1]) }]);
  assert.equal(result.stdout, 'WAKE capacity 1/3\n');
});

test('近似不喚醒：基準沒有候選行，帳本滿了又空出（#802）', t => {
  const result = capacity(t, [{ lines: ['POOL_EMPTY'], ledger: rows(['a', 3]) }, { lines: ['POOL_EMPTY'], ledger: rows(['a', 0]) }], { args: ['--max-wait', '0.1'] });
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
});

test('近似不喚醒：仍然滿，只是組成變了（#802）', t => {
  const result = capacity(t, [{ lines: pending, ledger: rows(['a', 3]) }, { lines: pending, ledger: rows(['a', 2], ['b', 1]) }], { args: ['--max-wait', '0.1'] });
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
});

test('近似不喚醒：基準本來就沒滿（#802）', t => {
  const result = capacity(t, [{ lines: pending, ledger: rows(['a', 1]) }, { lines: pending, ledger: rows(['a', 0]) }], { args: ['--max-wait', '0.1'] });
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
});

test('上限環境變數寫壞（machineCap 是 undefined）：不做 capacity 喚醒（#802）', t => {
  const result = capacity(t, [{ lines: pending, ledger: rows(['a', 3]) }, { lines: pending, ledger: rows(['a', 0]) }], { cap: 'abc', args: ['--max-wait', '0.1'] });
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
});

// #912：pilot-land 印 `STOP load` 後，coordinator 以 --wait-load 背景等負載降到門檻，不再固定 1800/2400 秒重跑。
// 每輪（含基準輪）在 probe 前讀一次 1 分鐘 load；$PILOT_LOAD_NOW 以逗號給序列（每讀一次用一個，停在最後一個）。
const noLoadEnv = { PILOT_LOAD_MAX: undefined, PILOT_LOAD_NOW: undefined };

test('--wait-load：load 序列 35.99,127.57,107.26,54.45,12.3 到第 5 次才降到 30 以下才喚醒（#912）', t => {
  const { run, callCount } = fixture(t, [idle]);
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30'], { ...noLoadEnv, PILOT_LOAD_NOW: '35.99,127.57,107.26,54.45,12.3' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE load 12.3 30\n');
  // probe 改非同步、同時最多一個（#912）：呼叫次數取決於 probe 啟動快慢（可能是 0），只保證不超過讀 load 的前 4 輪
  const ran = callCount();
  assert.ok(ran <= 4, `probe 跑了 ${ran} 次`);
});

test('--wait-load：load 一直高於門檻：照常 IDLE_TIMEOUT 並退避加倍，不印 WAKE load（#912）', t => {
  const { run } = fixture(t, [idle]);
  const env = { ...noLoadEnv, PILOT_LOAD_NOW: '35.99,127.57' };
  const first = run(['--wait-load', '--load-max', '30', '--max-wait', '0.2'], env);
  assert.equal(first.stdout, 'IDLE_TIMEOUT 0.2\n');
  const second = run(['--wait-load', '--load-max', '30', '--max-wait', '0.2'], env);
  assert.equal(second.stdout, 'IDLE_TIMEOUT 0.4\n');
});

test('--wait-load：等負載期間 gate 變了或有新 probe 行仍照常喚醒（#912）', t => {
  const env = { ...noLoadEnv, PILOT_LOAD_NOW: '99' };
  const gates = fixture(t, [idle, { ...idle, act: 'gates' }]);
  assert.equal(gates.run(['--wait-load', '--load-max', '30', '--max-wait', '30'], env).stdout, 'WAKE gates .scratch/pilot/gates.md\n');
  const probe = fixture(t, [idle, { lines: ['POOL_EMPTY', 'POOL_READY 5'] }]);
  assert.equal(probe.run(['--wait-load', '--load-max', '30', '--max-wait', '30'], env).stdout, 'WAKE probe POOL_READY 5\n');
});

test('--wait-load：第一次讀就已低於門檻：立刻印 WAKE load，不跑 probe（#912）', t => {
  const { run, calls } = fixture(t, [idle]);
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30'], { ...noLoadEnv, PILOT_LOAD_NOW: '3' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE load 3 30\n');
  assert.throws(calls, { code: 'ENOENT' });
});

// #912 review：load 降下的那一輪不跑 probe，probe 卡住（tracker 請求沒有逾時）或失敗都擋不住 WAKE load；其他變化留給 coordinator 醒來後自己的 probe。
test('--wait-load：load 降下的那一輪不跑 probe，下一次 probe 卡住或失敗也照樣印 WAKE load、exit 0（#912）', t => {
  for (const act of ['hang', 'fail']) {
    const { run, callCount } = fixture(t, [idle, { ...idle, act }]);
    const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30'], { ...noLoadEnv, PILOT_LOAD_NOW: '99,10' });
    assert.equal(result.status, 0, `${act}: ${result.stderr}`);
    assert.equal(result.stdout, 'WAKE load 10 30\n');
    // 降下那一輪不啟動新 probe：只有基準輪啟動的那一個（可能還沒來得及寫 log 就被結束時殺掉）
    const ran = callCount();
    assert.ok(ran <= 1, `${act}: probe 跑了 ${ran} 次`);
  }
});

// #912 review：load 還高時跑的 probe 卡住，也不能讓下一輪讀不到 load：--wait-load 的 probe 最多跑一個輪詢間隔（至少 10 秒），逾時以 SIGTERM 結束、算一次 probe 失敗（WARN），load 降下照樣 WAKE load。
test('--wait-load：probe 卡住超過 10 秒被砍：WARN probe exit SIGTERM，load 降下照樣 WAKE load（#912）', t => {
  const { run } = fixture(t, [{ ...idle, act: 'hang' }]);
  const loads = [...Array(24).fill(99), 10].join(',');
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30', '--interval', '0.5'], { ...noLoadEnv, PILOT_LOAD_NOW: loads });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE load 10 30\n');
  assert.match(result.stderr, /^WARN probe exit SIGTERM/);
});

// #912 final review：probe 逾時那一輪仍比對 gate 檔與整合分支 HEAD，人回答 gate 不會因 probe 慢而被吞掉。
test('--wait-load：probe 逾時的那一輪 gate 被回答：仍印 WAKE gates（#912）', t => {
  const { run } = fixture(t, [idle, { ...idle, act: 'gates-hang' }]);
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30', '--interval', '0.5'], { ...noLoadEnv, PILOT_LOAD_NOW: '99' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE gates .scratch/pilot/gates.md\n');
});

// #912 review：probe 改非同步後，load 取樣間隔不受 probe 卡住或逾時影響（改前 probe 逾時 10 秒再睡一個 interval，WAKE load 要到 ~20 秒）。
test('--wait-load：probe 卡住時 load 仍約每個 interval 讀一次：第 2 次讀到 10 就 WAKE load，遠早於 probe 逾時（#912）', t => {
  const { run } = fixture(t, [{ ...idle, act: 'hang' }]);
  const started = Date.now();
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30', '--interval', '0.5'], { ...noLoadEnv, PILOT_LOAD_NOW: '99,10' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE load 10 30\n');
  assert.ok(Date.now() - started < 5000, `WAKE load 花了 ${Date.now() - started} ms`);
});

// #912 review：基準輪 probe 失敗或逾時時，gate 檔與整合分支 HEAD 的基準仍是第一輪讀到的值，之後 gate 被回答要喚醒。
test('--wait-load：基準輪 probe 失敗、之後 gate 被回答：仍印 WAKE gates，不被當成基準（#912）', t => {
  const { run } = fixture(t, [{ act: 'fail' }, { ...idle, act: 'gates' }]);
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30', '--interval', '0.3'], { ...noLoadEnv, PILOT_LOAD_NOW: '99' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE gates .scratch/pilot/gates.md\n');
});

// #912 review：非同步 probe 一結束就比對，不等下一輪；新 probe 行在約一個 interval 內喚醒，與不帶 --wait-load 相同（改前要約兩個 interval）。
test('--wait-load：probe 很快結束時新行在約一個 interval 內喚醒，不多等一輪（#912）', t => {
  const { run } = fixture(t, [idle, { lines: ['POOL_EMPTY', 'POOL_READY 5'] }]);
  const started = Date.now();
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '30', '--interval', '2'], { ...noLoadEnv, PILOT_LOAD_NOW: '99' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE probe POOL_READY 5\n');
  assert.ok(Date.now() - started < 3500, `WAKE probe 花了 ${Date.now() - started} ms`);
});

test('--wait-load：--interval 帶小數（毫秒非整數）也能跑 probe，不因 timeout 參數出錯（#912）', t => {
  const { run } = fixture(t, [idle]);
  const result = run(['--wait-load', '--load-max', '30', '--max-wait', '0.01', '--interval', '16.001'], { ...noLoadEnv, PILOT_LOAD_NOW: '35.99' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'IDLE_TIMEOUT 0.01\n');
});

test('--wait-load 門檻來源：--load-max > $PILOT_LOAD_MAX > 3 × availableParallelism（#912）', t => {
  const { run } = fixture(t, [idle]);
  assert.equal(run(['--wait-load'], { PILOT_LOAD_MAX: '40', PILOT_LOAD_NOW: '39' }).stdout, 'WAKE load 39 40\n');
  assert.equal(run(['--wait-load'], { ...noLoadEnv, PILOT_LOAD_NOW: '0' }).stdout, `WAKE load 0 ${3 * availableParallelism()}\n`);
  assert.equal(run(['--wait-load', '--load-max', '5'], { PILOT_LOAD_MAX: '40', PILOT_LOAD_NOW: '39,4' }).stdout, 'WAKE load 4 5\n');
});

test('--wait-load：$PILOT_LOAD_NOW 有不合格的值就整串不用，改讀真的 loadavg，並取兩位小數（#912）', t => {
  const { run } = fixture(t, [idle]);
  const result = run(['--wait-load', '--load-max', '1000000'], { ...noLoadEnv, PILOT_LOAD_NOW: '1,abc' });
  assert.match(result.stdout, /^WAKE load \d+(\.\d{1,2})? 1000000\n$/);
});

test('不帶 --wait-load：不讀 load，$PILOT_LOAD_NOW 被忽略，行為與以前相同（#912）', t => {
  const { run } = fixture(t, [idle]);
  assert.equal(run(['--max-wait', '0.1'], { ...noLoadEnv, PILOT_LOAD_NOW: '0' }).stdout, 'IDLE_TIMEOUT 0.1\n');
});

test('--wait-load 的用法錯誤 exit 2、不跑 probe（#912）', t => {
  const { run, calls } = fixture(t, [idle]);
  for (const [args, env] of [
    [['--load-max', '30'], {}],
    [['--wait-load', '--load-max', 'abc'], {}],
    [['--wait-load', '--load-max', '-1'], {}],
    [['--wait-load', '--load-max'], {}],
    [['--wait-load'], { PILOT_LOAD_MAX: 'abc' }],
  ]) {
    const result = run(args, { ...noLoadEnv, PILOT_LOAD_NOW: '0', ...env });
    assert.equal(result.status, 2, `${args.join(' ')} ${JSON.stringify(env)}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /\[--wait-load \[--load-max <n>\]\]/);
  }
  assert.throws(calls, { code: 'ENOENT' });
  // 不帶 --wait-load 時壞掉的 $PILOT_LOAD_MAX 不管
  assert.equal(run(['--max-wait', '0.1'], { ...noLoadEnv, PILOT_LOAD_MAX: 'abc' }).stdout, 'IDLE_TIMEOUT 0.1\n');
});

test('WAKE load 把退避連續次數歸零：之後一直高負載的逾時回到 base 上限（#912）', t => {
  const { run } = fixture(t, [idle]);
  const high = { ...noLoadEnv, PILOT_LOAD_NOW: '99' };
  const args = ['--wait-load', '--load-max', '30', '--max-wait', '0.1'];
  assert.equal(run(args, high).stdout, 'IDLE_TIMEOUT 0.1\n');
  assert.equal(run(args, high).stdout, 'IDLE_TIMEOUT 0.2\n');
  assert.equal(run(args, { ...noLoadEnv, PILOT_LOAD_NOW: '1' }).stdout, 'WAKE load 1 30\n');
  assert.equal(run(args, high).stdout, 'IDLE_TIMEOUT 0.1\n');
});

// #1030：帶和 probe、dispatch 相同的 repo 上限旗標時，本 repo 名額（開著的 batch 的在跑成員＋清單內 kind 的 session 列）從滿變有空也要喚醒。
const sessions = (...list) => list.map(([repo, kind, handle, at = stamp]) => `session\t${repo}\t${kind}\t${handle}\t${at}\n`).join('');
const OLD = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
const repoFlags = ['--capacity', 'ron', '--repo-cap', '1', '--repo-cap-sessions', 'fix,retro'];
const batchFile = (...states) => `# batch 7
current: dispatched
integration: pilot/integration @ 1234567

| Issue | branch | worktree | handle | started | stuck-after | state | candidate |
|---|---|---|---|---|---|---|---|
${states.map((state, i) => `| ${i + 7} | issue/${i + 7}-x | /w/issue-${i + 7} | term_${i + 7} | ${stamp} | 90m | ${state} | |`).join('\n')}
`;
const BATCH = '.scratch/pilot/batch-7.md';

/** 假 orca：terminal read 一律回指定的 status。 */
function fakeOrca(checkout, status) {
  const cli = join(checkout, '..', `orca-${status}`);
  writeFileSync(cli, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ ok: true, result: { terminal: { status: '${status}', tail: [] } } }));\n`);
  chmodSync(cli, 0o755);
  return cli;
}

function repo(t, rounds, { cap = '5', flags = repoFlags, args = ['--max-wait', '5'], orca, env = {} } = {}) {
  const f = fixture(t, rounds);
  const ledger = join(f.checkout, '..', 'ledger.tsv');
  // 不能讀到這台機器真的 Orca 與帳本。
  const merged = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: cap, ORCA_CLI_COMMAND: orca && fakeOrca(f.checkout, orca), ...env };
  return { ...f, ledger, result: f.run([...flags, ...args], merged) };
}
const quietArgs = ['--max-wait', '0.3'];
const assertIdle = result => {
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^IDLE_TIMEOUT /);
};

test('repo 名額被 session 列占滿、之後那一列消失（全機未滿）：WAKE repo-cap 0/1（#1030）', t => {
  const { result, argvs } = repo(t, [
    { lines: pending, ledger: sessions(['ron', 'retro', 'term_x']) },
    { lines: pending, ledger: '' },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'WAKE repo-cap 0/1\n');
  // 旗標不交給 probe（probe 帶 --capacity 會寫帳本）。
  assert.ok(argvs().every(argv => !argv.some(arg => /^--(capacity|repo-cap)/.test(arg))));
});

test('候選是被 repo 上限擋住的 retro（probe 印 RETRO_WAIT repo-cap 而非 RETRO_DUE）：名額空出也喚醒，其他原因的 RETRO_WAIT 不算（#1030）', t => {
  const rounds = line => [{ lines: [line], ledger: sessions(['ron', 'fix', 'term_x']) }, { lines: [line], ledger: '' }];
  const { result } = repo(t, rounds('RETRO_WAIT repo-cap 2/1 6 oldest=9.0h'));
  assert.equal(result.stdout, 'WAKE repo-cap 0/1\n', result.stderr);
  assertIdle(repo(t, rounds('RETRO_WAIT paused 6 oldest=9.0h'), { args: quietArgs }).result);
});

test('不帶 repo 旗標：同一個情境仍不喚醒（行為不變，#1030）', t => {
  const { result } = repo(t, [{ lines: pending, ledger: sessions(['ron', 'retro', 'term_x']) }, { lines: pending, ledger: '' }], { flags: [], args: quietArgs });
  assertIdle(result);
});

test('repo 名額被在跑成員占滿、成員列變 done：WAKE repo-cap（#1030）', t => {
  const { result } = repo(t, [
    { lines: pending, ledger: '', files: { [BATCH]: batchFile('running') } },
    { lines: pending, files: { [BATCH]: batchFile('done') } },
  ]);
  assert.equal(result.stdout, 'WAKE repo-cap 0/1\n', result.stderr);
});

test('成員與清單內 session 列合計：上限 2 從 2 降到 1 喚醒（#1030）', t => {
  const { result } = repo(t, [
    { lines: pending, ledger: sessions(['ron', 'fix', 'term_x']), files: { [BATCH]: batchFile('running') } },
    { lines: pending, ledger: '' },
  ], { flags: ['--capacity', 'ron', '--repo-cap', '2', '--repo-cap-sessions', 'fix,retro'] });
  assert.equal(result.stdout, 'WAKE repo-cap 1/2\n', result.stderr);
});

test('repo 仍滿只是組成變了、不在清單的 kind、別的 repo、沒有候選行、本來沒滿：都不喚醒（#1030）', t => {
  const full = sessions(['ron', 'fix', 'term_x']);
  for (const [rounds, options] of [
    [[{ lines: pending, ledger: full }, { lines: pending, ledger: sessions(['ron', 'retro', 'term_y']) }], {}],
    [[{ lines: pending, ledger: full }, { lines: pending, ledger: '' }], { flags: ['--capacity', 'ron', '--repo-cap', '1', '--repo-cap-sessions', 'retro'] }],
    [[{ lines: pending, ledger: full }, { lines: pending, ledger: '' }], { flags: ['--capacity', 'ron', '--repo-cap', '1'] }],
    [[{ lines: pending, ledger: sessions(['other', 'fix', 'term_x']) }, { lines: pending, ledger: '' }], {}],
    [[{ lines: ['POOL_EMPTY'], ledger: full }, { lines: ['POOL_EMPTY'], ledger: '' }], {}],
    [[{ lines: pending, ledger: '' }, { lines: pending, ledger: '' }], {}],
    // 基準的 session 列已超過 2 小時（沒有 Orca 可確認）：本來就沒滿。
    [[{ lines: pending, ledger: sessions(['ron', 'fix', 'term_x', OLD]) }, { lines: pending, ledger: '' }], {}],
  ]) assertIdle(repo(t, rounds, { ...options, args: quietArgs }).result);
});

test('全機與 repo 都滿時只空出一邊不喚醒；兩邊都空出才印兩行（#1030）', t => {
  const mine = ['ron', 'fix', 'term_x'];
  const other = ['other', 'fix', 'term_o'];
  const both = { lines: pending, ledger: sessions(mine, other) };
  // 只有 repo 空出，全機仍 2/2 → 派不出去。
  assertIdle(repo(t, [both, { lines: pending, ledger: sessions(other, ['third', 'fix', 'term_t']) }], { cap: '2', args: quietArgs }).result);
  // 只有全機空出，repo 仍 1/1。
  assertIdle(repo(t, [both, { lines: pending, ledger: sessions(mine) }], { cap: '2', args: quietArgs }).result);
  const freed = repo(t, [both, { lines: pending, ledger: sessions(mine) }, { lines: pending, ledger: '' }], { cap: '2' }).result;
  assert.equal(freed.stdout, 'WAKE capacity 0/2\nWAKE repo-cap 0/1\n', freed.stderr);
});

test('帶 repo 旗標而 repo 仍滿：全機名額空出不喚醒（#1030）', t => {
  const { result } = repo(t, [
    { lines: pending, ledger: sessions(['ron', 'fix', 'term_x'], ['other', 'fix', 'term_o']) },
    { lines: pending, ledger: sessions(['ron', 'fix', 'term_x']) },
  ], { cap: '2', args: quietArgs });
  assertIdle(result);
});

test('帳本讀不到：不做名額喚醒、照常逾時（#1030）', t => {
  const { result } = repo(t, [{ lines: pending, ledger: sessions(['ron', 'fix', 'term_x']) }, { lines: pending, act: 'ledger-dir' }], { args: quietArgs });
  assertIdle(result);
});

test('session 分頁已 exited：同 probe 的算法不算它（帳本列還在也喚醒），帳本一個字不改（#1030）', t => {
  const ledger = sessions(['ron', 'retro', 'term_x']);
  const f = fixture(t, [{ lines: pending }, { lines: pending }]);
  const file = join(f.checkout, '..', 'ledger.tsv');
  writeFileSync(file, ledger);
  // 假 orca：第一次讀 running，之後 exited。
  const cli = join(f.checkout, '..', 'orca');
  const mark = join(f.checkout, '..', 'orca-read');
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const status = fs.existsSync(${JSON.stringify(mark)}) ? 'exited' : 'running';
fs.writeFileSync(${JSON.stringify(mark)}, '');
process.stdout.write(JSON.stringify({ ok: true, result: { terminal: { status, tail: [] } } }));
`);
  chmodSync(cli, 0o755);
  const result = f.run([...repoFlags, '--max-wait', '5'], { PILOT_WORKERS_LEDGER: file, PILOT_MACHINE_WORKER_CAP: '5', ORCA_CLI_COMMAND: cli });
  assert.equal(result.stdout, 'WAKE repo-cap 0/1\n', result.stderr);
  assert.equal(readFileSync(file, 'utf8'), ledger);
});

test('超過 2 小時沒刷新但分頁還在跑的 session 列仍算滿（等待中沒有 probe 幫它刷新），不寫帳本（#1030）', t => {
  const ledger = sessions(['ron', 'retro', 'term_x']);
  const { result, ledger: file } = repo(t, [
    { lines: pending, ledger },
    { lines: pending, ledger: sessions(['ron', 'retro', 'term_x', OLD]) },
  ], { orca: 'running', args: quietArgs });
  assertIdle(result);
  assert.equal(readFileSync(file, 'utf8'), sessions(['ron', 'retro', 'term_x', OLD]));
});

test('--wait-load：repo 名額空出照樣喚醒（#1030）', t => {
  const { result } = repo(t, [
    { lines: pending, ledger: sessions(['ron', 'retro', 'term_x']) },
    { lines: pending, ledger: '' },
  ], { args: ['--wait-load', '--load-max', '30', '--max-wait', '10', '--interval', '0.3'], env: { ...noLoadEnv, PILOT_LOAD_NOW: '99' } });
  assert.equal(result.stdout, 'WAKE repo-cap 0/1\n', result.stderr);
});

test('repo 旗標的用法錯誤和 probe 一致：exit 2、不跑 probe（#1030）', t => {
  const { run, calls } = fixture(t, [idle]);
  for (const [args, env] of [
    [['--repo-cap', '1'], {}],
    [['--capacity', 'ron', '--repo-cap', '0'], {}],
    [['--capacity', 'ron', '--repo-cap', 'x'], {}],
    [['--capacity', 'ron', '--repo-cap'], {}],
    [['--capacity', ''], {}],
    [['--capacity', 'session'], {}],
    [['--capacity', 'ron', '--repo-cap-sessions', 'fix'], {}],
    [['--capacity', 'ron', '--repo-cap', '1', '--repo-cap-sessions', 'fix,bot'], {}],
    [['--capacity', 'ron', '--repo-cap', '1', '--repo-cap', '2'], {}],
    [['--capacity', 'ron'], { PILOT_MACHINE_WORKER_CAP: 'abc' }],
  ]) {
    const result = run(args, env);
    assert.equal(result.status, 2, `${JSON.stringify(args)} ${result.stdout}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /\[--capacity <repo> \[--repo-cap <n>/);
  }
  assert.throws(calls, { code: 'ENOENT' });
});
