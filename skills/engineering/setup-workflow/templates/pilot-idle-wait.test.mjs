// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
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
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const rounds = ${JSON.stringify(rounds)};
const counter = ${JSON.stringify(join(temp, 'count'))};
const i = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(i + 1));
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
appendFileSync(${JSON.stringify(`${log}.jsonl`)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const round = rounds[Math.min(i, rounds.length - 1)];
const checkout = process.argv[2];
if (round.act === 'gates') writeFileSync(checkout + '/.scratch/pilot/gates.md', '# gates\\n| G1 | #9 | 問題 | resolved 選 A |\\n');
if (round.act === 'commit') spawnSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', '-m', 'x', '-p', 'pilot/integration', 'pilot/integration^{tree}'], { encoding: 'utf8' }).stdout.trim()
  .replace(/.+/, sha => spawnSync('git', ['-C', checkout, 'update-ref', 'refs/heads/pilot/integration', sha]));
if (round.ledger !== undefined) writeFileSync(process.env.PILOT_WORKERS_LEDGER, round.ledger);
if (round.act === 'fail') { process.stderr.write('gh: API rate limit\\n'); process.exit(3); }
process.stdout.write(round.lines.map(line => line + '\\n').join(''));
`);
  const run = (args = [], env = {}) => spawnSync('node', [join(scripts, 'pilot-idle-wait.mjs'), checkout, '--interval', '0.02', ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, ...env } });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n');
  const argvs = () => readFileSync(`${log}.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { checkout, run, calls, argvs };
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
