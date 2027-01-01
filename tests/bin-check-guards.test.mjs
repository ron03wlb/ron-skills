import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';

const root = new URL('..', import.meta.url).pathname;
const source = readFileSync(join(root, 'bin/check'), 'utf8');
const GUARD = join(root, 'skills/engineering/setup-workflow/templates/node-test-guarded.mjs');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('NODE_TEST') && key !== 'NODE_OPTIONS' && key !== 'CHECK_LOCK_PID'));

// #483：`tests/*.test.mjs` 組裸跑 `node --test --test-force-exit`，高負載時少了 31 個測試仍印 CHECK_PASS、exit 0。
// 帶 force-exit 的組要經 node-test-guarded（它比對子行程紀錄，補跑或判失敗；遺失的重現見 node-test-guarded.mjs 檔頭）。
test('bin/check 裡帶 --test-force-exit 的 node --test 都經 node-test-guarded 跑', () => {
  const bare = source.split('\n').filter(line => !line.trimStart().startsWith('#') && /\bnode --test\b/.test(line) && line.includes('--test-force-exit'));
  assert.deepEqual(bare, [], `這些行裸跑 node --test --test-force-exit，遺失的測試不會被發現：\n${bare.join('\n')}`);
  // tests/*.test.mjs 是 test_files 的預設（--changed 時換成挑出的子集，CoS item 67），整組經 guard 跑。
  assert.match(source, /^test_files=\(tests\/\*\.test\.mjs\)$/m);
  assert.match(source, /node-test-guarded\.mjs [^\n]*"\$\{test_files\[@\]\}"/);
});

// #483 的 fixture：一個測試檔的後段結果整段沒出現（子行程中途結束），bin/check 原本的裸跑寫法 exit 0、總數變少；經 guard 判失敗。
// cut 前放兩個測試；只有一個時紀錄數恰好等於回報總數（遺失的檔算一個）的情形見 node-test-guarded.test.mjs 的 #517 測試。
test('測試檔後段結果整段遺失：裸跑 node --test exit 0，經 node-test-guarded exit 非 0 並印 MISSING_RESULTS', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'bin-check-lossy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'lossy.test.mjs'), "import { test } from 'node:test';\ntest('a', () => {});\ntest('b', () => {});\ntest('cut', () => { process.exit(0); });\nfor (const n of [1, 2, 3]) test(`t${n}`, () => {});\n");
  writeFileSync(join(dir, 'ok.test.mjs'), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  const files = ['lossy.test.mjs', 'ok.test.mjs'];
  const bare = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-force-exit', ...files], { cwd: dir, encoding: 'utf8', env });
  assert.equal(bare.status, 0, '裸跑把遺失當通過：這正是 #483 的現象');
  assert.ok(Number(bare.stdout.match(/^ℹ tests (\d+)$/m)?.[1]) < 6, bare.stdout);
  const guarded = spawnSync(process.execPath, [GUARD, '--test-reporter=spec', '--test-force-exit', ...files], { cwd: dir, encoding: 'utf8', env });
  assert.notEqual(guarded.status, 0, guarded.stdout + guarded.stderr);
  assert.match(guarded.stderr, /^MISSING_RESULTS lossy\.test\.mjs /m);
});

/**
 * 暫存 git repo 放真的 bin/check；scripts/check-node-version.mjs 換成等 HOLD_MS 毫秒的替身（模擬跑很久的 bin/check），
 * 其後的檢查腳本不存在，bin/check 走到那裡就以 CHECK_FAIL 結束。
 */
function fixture(t) {
  const repo = mkdtempSync(join(realTmpdir(), 'bin-check-lock-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo, env }).status, 0);
  mkdirSync(join(repo, 'bin'));
  mkdirSync(join(repo, 'scripts'));
  cpSync(join(root, 'bin/check'), join(repo, 'bin/check'));
  chmodSync(join(repo, 'bin/check'), 0o755);
  // 替身在 HOLD_PID_FILE 記下自己的 pid，測試才查得到持有者底下的子行程有沒有一起收掉。
  writeFileSync(join(repo, 'scripts/check-node-version.mjs'), "import { writeFileSync } from 'node:fs';\nif (process.env.HOLD_PID_FILE) writeFileSync(process.env.HOLD_PID_FILE, String(process.pid));\nawait new Promise(done => setTimeout(done, Number(process.env.HOLD_MS ?? 0)));\n");
  // 真的 check-stamp.mjs：完整跑在 pid 檔記下它檢查的樹（#821）。
  for (const name of ['check-stamp.mjs', 'git-env.mjs']) cpSync(join(root, 'scripts', name), join(repo, 'scripts', name));
  const lock = join(repo, '.git/check.pid');
  const run = (extra = {}, args = []) => spawnSync('bin/check', args, { cwd: repo, encoding: 'utf8', env: { ...env, ...extra }, timeout: 60_000 });
  return { repo, lock, run };
}

/** 背景起一份會停在替身 30 秒的 bin/check，等它寫好 pid 檔後回傳它的 pid。 */
async function startHolder(t, { repo, lock }, extra = {}, { log, onSpawn } = {}) {
  const out = log ? openSync(log, 'w') : 'ignore';
  const first = spawn('bin/check', { cwd: repo, env: { ...env, HOLD_MS: '30000', ...extra }, stdio: ['ignore', out, 'ignore'], detached: true });
  t.after(() => first.kill());
  if (log) closeSync(out);
  onSpawn?.(first);
  // bin/check 底下等待中的 node 替身也要收掉：detached 讓它自成行程群組。
  t.after(() => { try { process.kill(-first.pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  for (const until = Date.now() + 30_000; !(existsSync(lock) && lockPid(lock) === String(first.pid)) && Date.now() < until;) await sleep(50);
  assert.equal(lockPid(lock), String(first.pid));
  return first.pid;
}

/** pid 檔第一欄是持有者的 pid；完整跑在後面記 `full <樹>`（#821）。 */
const lockPid = lock => readFileSync(lock, 'utf8').trim().split(/\s+/)[0];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** 子行程結束時的 shell 式狀態：被信號收掉的是 128+信號值。 */
const shellStatus = child => new Promise(done => child.on('exit', (code, signal) => done(signal === 'SIGTERM' ? 143 : signal ?? code)));
const treeOf = repo => spawnSync('node', ['scripts/check-stamp.mjs', 'tree'], { cwd: repo, encoding: 'utf8', env }).stdout.trim();
const lastLine = file => readFileSync(file, 'utf8').trimEnd().split('\n').at(-1);
async function waitFor(file) {
  for (const until = Date.now() + 30_000; !(existsSync(file) && readFileSync(file, 'utf8')) && Date.now() < until;) await sleep(50);
  return Number(readFileSync(file, 'utf8'));
}

/** 改檔讓持有者檢查的樹過時，跑 `bin/check --changed` 到結束；回傳它的 pid、新樹與輸出。非同步跑：spawnSync 會卡住 event loop，被收掉的持有者成了沒人回收的殭屍。 */
async function supersede(t, { repo }) {
  writeFileSync(join(repo, 'fix.txt'), 'worker 的修正\n');
  const tree = treeOf(repo);
  const child = spawn('bin/check', ['--changed'], { cwd: repo, env: { ...env, HOLD_MS: '0' } });
  t.after(() => child.kill());
  const run = { pid: child.pid, tree, stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { run.stdout += chunk; });
  child.stderr.on('data', chunk => { run.stderr += chunk; });
  await new Promise(done => child.on('close', done));
  return run;
}

test('同一棵工作樹已有一份 bin/check 在跑：第二份印 CHECK_BUSY <pid>、exit 3，不開跑（#479）', async t => {
  const fx = fixture(t);
  const pid = await startHolder(t, fx);
  const second = fx.run();
  assert.equal(second.stdout, `CHECK_BUSY ${pid}\n`, second.stderr);
  assert.equal(second.status, 3);
  assert.equal(lockPid(fx.lock), String(pid), '第二份不能動第一份的 pid 檔');
});

// #821：背景的完整 bin/check 跑在樹 A，worker 改檔成樹 B 後 commit，pre-commit 的 --changed 碰到 CHECK_BUSY、exit 3，commit 失敗等了 414 秒，
// 而那份完整跑檢查的樹已經作廢。--changed 遇到「完整跑、樹不同」的持有者：印 CHECK_SUPERSEDED、收掉它整棵行程樹（含底下的 node），照常開跑。
test('完整跑的持有者檢查的樹已過時：--changed 印 CHECK_SUPERSEDED <pid> <舊樹>、收掉持有者與子行程後照常開跑，不印 CHECK_BUSY', async t => {
  const fx = fixture(t);
  const pidFile = join(fx.repo, '.git/hold-child.pid');
  const log = join(fx.repo, '.git/holder.log');
  let ended;
  const pid = await startHolder(t, fx, { HOLD_PID_FILE: pidFile }, { log, onSpawn: first => { ended = shellStatus(first); } });
  const child = await waitFor(pidFile);
  const oldTree = treeOf(fx.repo);
  const commit = await supersede(t, fx);
  assert.doesNotMatch(commit.stdout, /CHECK_BUSY/, commit.stderr);
  assert.equal(commit.stdout.split('\n')[0], `CHECK_SUPERSEDED ${pid} ${oldTree}`, commit.stdout + commit.stderr);
  assert.match(commit.stdout, /^CHECK_FAIL /m, '收掉持有者後照常開跑（fixture 走到不存在的檢查腳本才停）');
  assert.equal(await ended, 143);
  assert.equal(lastLine(log), `CHECK_SUPERSEDED_BY ${commit.pid} ${commit.tree}`, '被收掉那份的 log 要說明是誰取代了它（#985）');
  assert.equal(alive(pid), false, '過時的持有者要結束');
  assert.equal(alive(child), false, '持有者底下的 node 不能留著');
  assert.equal(existsSync(join(fx.repo, '.git/check-pass')), false, '過時的那份不記 stamp');
  assert.equal(existsSync(join(fx.repo, '.git/check.superseded')), false, '通知檔用完要清掉');
});

// 持有者等在 heavy-slot（裡面那份 bin/check 是它的孫行程）或 ci-run 時被取代：結果行只印一次、在最後。
// 假 heavy-slot 照正本：名額查詢回一行，run 把收到的信號轉給 <command> 並等它結束。
const FAKE_SLOT = `import { spawn } from 'node:child_process';
const [mode, ...rest] = process.argv.slice(2);
if (mode === 'quota') console.log('QUOTA ron-skills ' + (process.env.FAKE_QUOTA ?? 1));
else {
  const argv = rest.slice(rest.indexOf('--') + 1);
  const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', env: { ...process.env, HEAVY_SLOT_HELD: '1' } });
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  child.on('exit', code => process.exit(code ?? 1));
}
`;
const FAKE_CI = "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.HOLD_PID_FILE, String(process.pid));\nawait new Promise(done => setTimeout(done, 30000));\n";
for (const [where, quota] of [['heavy-slot 裡', '1'], ['ci-run', '0']]) {
  test(`持有者等在 ${where} 時被取代：最後一行是唯一一行 CHECK_SUPERSEDED_BY，exit 143`, async t => {
    const fx = fixture(t);
    writeFileSync(join(fx.repo, 'scripts/heavy-slot.mjs'), FAKE_SLOT);
    writeFileSync(join(fx.repo, 'scripts/ci-run.mjs'), FAKE_CI);
    // ci-run 只在工作樹乾淨時呼叫。
    for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture']]) assert.equal(spawnSync('git', args, { cwd: fx.repo, env }).status, 0);
    const pidFile = join(fx.repo, '.git/hold-child.pid');
    const log = join(fx.repo, '.git/holder.log');
    let ended;
    await startHolder(t, fx, { HOLD_PID_FILE: pidFile, FAKE_QUOTA: quota, HEAVY_SLOT_HELD: '', CI: '' }, { log, onSpawn: first => { ended = shellStatus(first); } });
    const child = await waitFor(pidFile);
    const commit = await supersede(t, fx);
    assert.equal(await ended, 143);
    assert.equal(lastLine(log), `CHECK_SUPERSEDED_BY ${commit.pid} ${commit.tree}`, readFileSync(log, 'utf8'));
    assert.equal(readFileSync(log, 'utf8').match(/^CHECK_SUPERSEDED_BY /gm).length, 1);
    assert.equal(alive(child), false);
  });
}

test('別處來的 TERM：不印 CHECK_SUPERSEDED_BY（通知檔記別的 pid 也不算），照舊 143、清掉 pid 檔', async t => {
  const fx = fixture(t);
  writeFileSync(join(fx.repo, '.git/check.superseded'), '1 2 stale\n');
  const pidFile = join(fx.repo, '.git/hold-child.pid');
  const log = join(fx.repo, '.git/holder.log');
  let ended;
  const pid = await startHolder(t, fx, { HOLD_PID_FILE: pidFile }, { log, onSpawn: first => { ended = shellStatus(first); } });
  const child = await waitFor(pidFile);
  process.kill(-pid, 'SIGTERM');
  assert.equal(await ended, 143);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /CHECK_SUPERSEDED_BY/);
  assert.equal(alive(child), false);
  assert.equal(existsSync(fx.lock), false);
});

// 取代別份的那一份中途被中止會留下通知檔；之後拿到同一個 pid 的檢查不能誤認自己被取代（retro 1223d review）。
test('殘留的通知檔剛好記自己的 pid（pid 重用）：照常檢查，不印 CHECK_SUPERSEDED_BY', t => {
  const fx = fixture(t);
  const run = spawnSync(...noDesktop('bash', ['-c', 'echo "$$ 999 deadtree" > .git/check.superseded; exec bash bin/check']), { cwd: fx.repo, encoding: 'utf8', env: { ...env, HOLD_MS: '0' } });
  assert.doesNotMatch(run.stdout, /CHECK_SUPERSEDED_BY/);
  assert.match(run.stdout, /^CHECK_FAIL /m, '照常開跑（fixture 走到不存在的檢查腳本才停）');
  assert.notEqual(run.status, 143);
});

test('完整跑的持有者檢查的是同一棵樹：--changed 照舊印 CHECK_BUSY <pid>、exit 3，不收掉它', async t => {
  const fx = fixture(t);
  const pid = await startHolder(t, fx);
  const commit = fx.run({}, ['--changed']);
  assert.equal(commit.stdout, `CHECK_BUSY ${pid}\n`, commit.stderr);
  assert.equal(commit.status, 3);
  assert.equal(alive(pid), true);
});

test('持有者是自己的祖先（繼承的 CHECK_LOCK_PID 相同）：不擋、不改 pid 檔', async t => {
  const fx = fixture(t);
  const pid = await startHolder(t, fx);
  const nested = fx.run({ CHECK_LOCK_PID: String(pid) });
  assert.doesNotMatch(nested.stdout, /CHECK_BUSY/);
  assert.match(nested.stdout, /^CHECK_FAIL /m);
  assert.equal(lockPid(fx.lock), String(pid));
});

test('pid 檔記的行程已結束：照常開跑，結束時清掉自己的 pid 檔', t => {
  const { lock, run } = fixture(t);
  const gone = spawnSync('true');
  writeFileSync(lock, `${gone.pid}\n`);
  const result = run();
  assert.doesNotMatch(result.stdout, /CHECK_BUSY/);
  assert.match(result.stdout, /^CHECK_FAIL /m);
  assert.equal(existsSync(lock), false);
});

test('pid 檔記的行程還活著但不是 bin/check（pid 被重用）：照常開跑', t => {
  const { lock, run } = fixture(t);
  writeFileSync(lock, `${process.pid}\n`);
  const result = run();
  assert.doesNotMatch(result.stdout, /CHECK_BUSY/);
  assert.match(result.stdout, /^CHECK_FAIL /m);
});
