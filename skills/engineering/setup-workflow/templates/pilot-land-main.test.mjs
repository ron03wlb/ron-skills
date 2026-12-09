// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// pilot-land-main.mjs 只負責串接與脫離 session：這裡把它複製進暫存 checkout 的 scripts/，旁邊放假的 pilot-land.mjs 與 pilot-close.mjs
// （記下每次呼叫的參數、cwd 與 pid，照計畫檔印結果行），所以單獨帶入時不需要真的那兩支（它們各有自己的測試）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './test/real-tmpdir.mjs';

const TEMPLATE = name => fileURLToPath(new URL(`./${name}`, import.meta.url));
const HEAD = '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n';
const REPO = ['--repo', 'o/r'];

/** 假的 pilot-land.mjs／pilot-close.mjs：把呼叫記進 $STUB_DIR/calls.log（一行一筆 JSON），照 $STUB_DIR/plan.json 印輸出、決定 exit。 */
const STUB = name => `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.STUB_DIR;
const args = process.argv.slice(2);
const plan = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
const step = ${JSON.stringify(name)} === 'pilot-land' ? plan.land : plan.close?.[args[0]] ?? { lines: ['DONE ' + args[0] + ' main', 'CLOSED ' + args[0]], code: 0 };
appendFileSync(join(dir, 'calls.log'), JSON.stringify({ script: ${JSON.stringify(name)}, args, cwd: process.cwd(), pid: process.pid, orca: process.env.ORCA_CLI_COMMAND ?? null,
  detached: process.env.PILOT_LAND_MAIN_DETACHED ?? null, relay: process.env.PILOT_LAND_MAIN_RELAY ?? null }) + '\\n');
for (const [file, text] of Object.entries(step.write ?? {})) writeFileSync(file, text);
if (step.first) process.stdout.write(step.first + '\\n');
// 等 release 檔出現才往下；暫存目錄被清掉（測試中途失敗）時也結束，不留孤兒迴圈。
if (step.wait) while (!existsSync(step.wait) && existsSync(dir)) await new Promise(done => setTimeout(done, 25));
if (step.stderr) process.stderr.write(step.stderr + '\\n');
process.stdout.write((step.lines ?? []).join('\\n') + (step.noNewline || !(step.lines ?? []).length ? '' : '\\n'));
process.exit(step.code ?? 0);
`;

function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}：${result.stderr}`);
  return result.stdout.trim();
}

/**
 * 暫存主 checkout：main 上有 staged commit（兩個 merged batch 的 staged SHA）與之後的 merge commit（LANDED 行的 merge SHA），另一條 side 分支不在 merge 裡。
 * scripts/ 有被測腳本、它 import 的 lib/pilot-store.mjs，與假的 pilot-land.mjs、pilot-close.mjs。
 */
function fixture(t, { land, close } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-land-main-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  const stub = join(temp, 'stub');
  for (const dir of [join(repo, 'scripts/lib'), join(repo, '.scratch/pilot'), stub]) mkdirSync(dir, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), '.scratch/\n');
  const commit = message => { git(repo, 'add', '-A'); git(repo, 'commit', '-q', '--allow-empty', '-m', message); return git(repo, 'rev-parse', 'HEAD'); };
  commit('base');
  git(repo, 'switch', '-q', '-c', 'side');
  const side = commit('side');
  git(repo, 'switch', '-q', 'main');
  const staged = commit('staged');
  const merge = commit('merge');
  copyFileSync(TEMPLATE('pilot-land-main.mjs'), join(repo, 'scripts/pilot-land-main.mjs'));
  copyFileSync(TEMPLATE('lib/pilot-store.mjs'), join(repo, 'scripts/lib/pilot-store.mjs'));
  for (const name of ['pilot-land', 'pilot-close']) writeFileSync(join(repo, `scripts/${name}.mjs`), STUB(name));
  const pilot = join(repo, '.scratch/pilot');
  const batch = (key, current) => writeFileSync(join(pilot, `batch-${key}.md`),
    `# batch ${key}\ncurrent: ${current}\nintegration: pilot/integration @ 1111111\n\n${HEAD}| ${key} | issue/${key}-x | /w/${key} | term_x | 2026-12-09T12:00:00+08:00 | 90m | done | ${staged} |\nregression: ${staged} exit 0\n`);
  batch('7-42', `merged ${staged}`);
  batch('req-12', `merged ${staged}`);
  batch('60', `staged ${staged} onto 1111111`);
  batch('30', 'closed');
  const f = {
    temp, repo, stub, pilot, staged, merge, side, batch,
    landed: `LANDED 12 ${merge}`,
    script: join(repo, 'scripts/pilot-land-main.mjs'),
    lock: join(pilot, 'land-main.pid'),
    out: join(pilot, 'land-main.out'),
    env: { ...process.env, STUB_DIR: stub, ORCA_CLI_COMMAND: 'orca-stub' },
    plan: plan => writeFileSync(join(stub, 'plan.json'), JSON.stringify(plan)),
    /** 存檔目錄裡本檔留下的檔（執行鎖、輸出檔、轉印檔）。 */
    left: () => readdirSync(pilot).filter(name => name.startsWith('land-main')).sort(),
    calls: () => (existsSync(join(stub, 'calls.log')) ? readFileSync(join(stub, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []),
    run: (...args) => {
      const result = spawnSync(process.execPath, [f.script, ...args], { cwd: repo, encoding: 'utf8', env: f.env });
      return { ...result, lines: result.stdout.trimEnd().split('\n'), last: result.stdout.trimEnd().split('\n').at(-1) };
    },
  };
  f.plan({ land: land ?? { lines: ['PR_BODY .scratch/pilot/pr-body.md batches 2 closes 2', f.landed], code: 0 }, close });
  return f;
}

test('一次呼叫跑完 push 與每個 merged batch 的 Close：只有這一個行程結束，最後一行 LANDED_MAIN，staged、closed 的 batch 不動', t => {
  const f = fixture(t);
  const result = f.run('--title', 'batch 7-42、req-12', ...REPO, '--check-command', 'bin/check --upstream', '--main', 'main', '--protect-path', 'private dir', '--protect-path', 'b');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.last, `LANDED_MAIN 12 ${f.merge} closed 7-42,req-12`);
  // 入口結束時整條鏈已跑完：push 一次，再依 key 順序各 Close 一次，都在主 checkout 跑，Close 帶 LANDED 行的 PR 與 merge SHA。
  assert.deepEqual(f.calls().map(({ script, args, cwd }) => ({ script, args, cwd })), [
    { script: 'pilot-land', args: ['push', '--title', 'batch 7-42、req-12', '--check-command', 'bin/check --upstream', '--main', 'main'], cwd: f.repo },
    { script: 'pilot-close', args: ['7-42', '12', f.merge, '--repo', 'o/r', '--main', 'main', '--protect-path', 'private dir', '--protect-path', 'b'], cwd: f.repo },
    { script: 'pilot-close', args: ['req-12', '12', f.merge, '--repo', 'o/r', '--main', 'main', '--protect-path', 'private dir', '--protect-path', 'b'], cwd: f.repo },
  ]);
  // 每一步的輸出照印，coordinator 只要讀這一份。
  assert.deepEqual(result.lines, ['PR_BODY .scratch/pilot/pr-body.md batches 2 closes 2', f.landed, 'DONE 7-42 main', 'CLOSED 7-42', 'DONE req-12 main', 'CLOSED req-12', result.last]);
  // 輸出檔是同一份；結束時不留執行鎖與轉印檔。
  assert.equal(readFileSync(f.out, 'utf8'), result.stdout);
  assert.ok(!existsSync(f.lock), '結束時移除 land-main.pid');
  assert.deepEqual(f.left(), ['land-main.out']);
  // 脫離用的環境變數只給本檔，不傳給鏈上的腳本；ORCA_CLI_COMMAND 照傳（pilot-close 要用）。
  for (const call of f.calls()) assert.deepEqual([call.detached, call.relay, call.orca], [null, null, 'orca-stub']);
});

test('push 印 STOP：最後一行 STOP push <原因>、exit 4，一個 batch 都不 Close', t => {
  const stopLine = 'STOP checks-timeout 12 → node scripts/pilot-land.mjs push --title x';
  const f = fixture(t, { land: { lines: ['PR_BODY x batches 2 closes 2', stopLine], code: 4 } });
  const result = f.run('--title', 'x', ...REPO);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  // push 自己的 STOP 行照印，最後一行再標出停在哪一步。
  assert.deepEqual(result.lines.slice(-2), [stopLine, 'STOP push checks-timeout 12 → node scripts/pilot-land.mjs push --title x']);
  assert.deepEqual(f.calls().map(call => call.script), ['pilot-land']);
  assert.ok(!existsSync(f.lock));
});

test('push 沒印 STOP 就失敗、或 exit 0 卻沒有 LANDED 行：都印 STOP push，不吞錯、不 Close', t => {
  const crashed = fixture(t, { land: { lines: ['PR_BODY x batches 2 closes 2'], stderr: 'TypeError: boom', code: 1 } });
  const first = crashed.run('--title', 'x', ...REPO);
  assert.equal(first.status, 4, first.stdout + first.stderr);
  assert.equal(first.last, 'STOP push exit 1 PR_BODY x batches 2 closes 2');
  assert.match(first.stderr, /TypeError: boom/);
  assert.deepEqual(crashed.calls().map(call => call.script), ['pilot-land']);

  // 沒以換行結尾的輸出：STOP 行照樣自成一行。
  const silent = fixture(t, { land: { lines: ['MERGED 7 abc'], noNewline: true, code: 0 } });
  const second = silent.run('--title', 'x', ...REPO);
  assert.equal(second.status, 4, second.stdout + second.stderr);
  assert.deepEqual(second.lines, ['MERGED 7 abc', 'STOP push no-landed-line MERGED 7 abc']);
  assert.deepEqual(silent.calls().map(call => call.script), ['pilot-land']);
});

test('Close 中途 STOP：最後一行 STOP close <key> <pr> <merge sha> <原因>、exit 4，排在後面的 batch 不 Close', t => {
  const f = fixture(t, { close: { '7-42': { lines: ['DONE 7-42 main', 'DONE 7 evidence', 'STOP 7 dirty a.txt'], code: 4 } } });
  const result = f.run('--title', 'x', ...REPO);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(result.lines.slice(-2), ['STOP 7 dirty a.txt', `STOP close 7-42 12 ${f.merge} 7 dirty a.txt`]);
  assert.deepEqual(f.calls().map(({ script, args }) => [script, args[0]]), [['pilot-land', 'push'], ['pilot-close', '7-42']]);
  assert.equal(readFileSync(f.out, 'utf8'), result.stdout);
});

test('pilot-close 的用法變了（exit 2）、或 exit 0 卻沒有 CLOSED 行：STOP close 帶 exit code 與最後一行', t => {
  const usage = fixture(t, { close: { '7-42': { lines: [], stderr: '用法：node scripts/pilot-close.mjs …', code: 2 } } });
  const first = usage.run('--title', 'x', ...REPO);
  assert.equal(first.status, 4, first.stdout + first.stderr);
  assert.equal(first.last, `STOP close 7-42 12 ${usage.merge} exit 2`);
  assert.match(first.stderr, /用法：node scripts\/pilot-close\.mjs/);

  const unclosed = fixture(t, { close: { 'req-12': { lines: ['DONE req-12 main'], code: 0 } } });
  const second = unclosed.run('--title', 'x', ...REPO);
  assert.equal(second.status, 4, second.stdout + second.stderr);
  assert.equal(second.last, `STOP close req-12 12 ${unclosed.merge} no-closed-line DONE req-12 main`);
  // 前一個 batch 已 Close 完。
  assert.deepEqual(unclosed.calls().map(({ script, args }) => [script, args[0]]), [['pilot-land', 'push'], ['pilot-close', '7-42'], ['pilot-close', 'req-12']]);
});

test('沒有 merged batch：STOP push no-merged-batch、exit 4，不跑 push', t => {
  const f = fixture(t);
  for (const key of ['7-42', 'req-12']) f.batch(key, `pushed ${f.staged}`);
  const result = f.run('--title', 'x', ...REPO);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(result.lines, ['STOP push no-merged-batch']);
  assert.deepEqual(f.calls(), []);
});

test('鏈跑到一半 Probe --apply 把 merged 寫成 pushed：照 push 之前記下的清單 Close；之前就是 pushed 的 batch 不關', t => {
  const f = fixture(t);
  f.batch('5', `pushed ${f.staged}`);
  const pushedNow = readFileSync(join(f.pilot, 'batch-7-42.md'), 'utf8').replace(/^current: .*$/m, `current: pushed ${f.staged}`);
  f.plan({ land: { lines: [f.landed], code: 0, write: { [join(f.pilot, 'batch-7-42.md')]: pushedNow } } });
  const result = f.run('--title', 'x', ...REPO);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.last, `LANDED_MAIN 12 ${f.merge} closed 7-42,req-12`);
  assert.deepEqual(f.calls().map(({ script, args }) => [script, args[0]]), [['pilot-land', 'push'], ['pilot-close', '7-42'], ['pilot-close', 'req-12']]);
});

test('batch 的 staged SHA 不在 merge SHA 裡：STOP close <key> … not-in-merge，不對它跑 pilot-close', t => {
  const f = fixture(t);
  f.batch('req-12', `merged ${f.side}`);
  const result = f.run('--title', 'x', ...REPO);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, `STOP close req-12 12 ${f.merge} not-in-merge ${f.side}`);
  assert.deepEqual(f.calls().map(({ script, args }) => [script, args[0]]), [['pilot-land', 'push'], ['pilot-close', '7-42']]);
});

test('用法錯誤與沒有 ORCA_CLI_COMMAND：exit 2 印用法，落地之前就擋下，不留任何檔', t => {
  const f = fixture(t);
  const cases = [
    [],
    [...REPO],
    ['--title', 'x'],
    ['--title', '  ', ...REPO],
    ['--title', 'x', '--repo', 'not a repo'],
    ['--title', 'x', ...REPO, '--main', '-bad'],
    ['--title', 'x', ...REPO, '--protect-path', '-x'],
    ['--title', 'x', ...REPO, '--title', 'y'],
    ['--title', 'x', ...REPO, '--macos-job', 'checks-macos'],
    ['--title', 'x', ...REPO, '--main'],
    ['push', '--title', 'x', ...REPO],
  ];
  for (const args of cases) {
    const result = f.run(...args);
    assert.equal(result.status, 2, `${JSON.stringify(args)}：${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /^用法：node scripts\/pilot-land-main\.mjs --title /);
    assert.equal(result.stdout, '');
  }
  const { ORCA_CLI_COMMAND: _orca, ...env } = f.env;
  f.env = env;
  const result = f.run('--title', 'x', ...REPO);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /需要 ORCA_CLI_COMMAND/);
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.left(), []);
});

/** 起一條停在 push（等 release 檔）的鏈，傳回前景那支與工作行程的 pid。 */
async function hangingChain(t, f) {
  const release = join(f.temp, 'release');
  f.plan({ land: { first: 'PR_BODY x batches 2 closes 2', wait: release, lines: [f.landed], code: 0 } });
  const caller = spawn(process.execPath, [f.script, '--title', 'x', ...REPO], { cwd: f.repo, env: f.env, stdio: 'ignore', detached: true });
  t.after(() => caller.kill());
  const exited = new Promise(resolve => caller.on('exit', (code, signal) => resolve({ code, signal })));
  let holder;
  for (let i = 0; i < 400 && !(holder = existsSync(f.lock) && readFileSync(f.lock, 'utf8').match(/^pid=(\d+) command=land-main key=pilot\/integration out=(.+)$/m)); i++) await sleep(25);
  assert.ok(holder, 'land-main.pid 沒出現');
  const worker = Number(holder[1]);
  t.after(() => { try { process.kill(worker, 'SIGKILL'); } catch { /* 已結束 */ } });
  assert.equal(holder[2], f.out);
  for (let i = 0; i < 400 && !/^PR_BODY /m.test(existsSync(f.out) ? readFileSync(f.out, 'utf8') : ''); i++) await sleep(25);
  assert.match(readFileSync(f.out, 'utf8'), /^PR_BODY /m);
  return { caller, exited, worker, release };
}

// #844 的情境套到整條鏈：交接時 session 收尾殺掉 coordinator 的背景任務，鏈不能停在 push 與 Close 之間。
test('前景那支連同程序群組被 SIGTERM：工作行程不在它的程序樹裡、照樣跑完 push 與 Close，land-main.pid 指向它，輸出檔寫到 LANDED_MAIN', async t => {
  const f = fixture(t);
  const { caller, exited, worker, release } = await hangingChain(t, f);
  assert.notEqual(worker, caller.pid, 'land-main.pid 要指向工作行程，不是前景那支');
  const ps = field => spawnSync('ps', ['-o', `${field}=`, '-p', String(worker)], { encoding: 'utf8' }).stdout.trim();
  assert.notEqual(ps('ppid'), String(caller.pid));
  // 工作行程是自己程序群組的 leader：中止整條鏈是 `kill -- -<pid>`。
  assert.equal(ps('pgid'), String(worker));

  process.kill(-caller.pid, 'SIGTERM');
  assert.deepEqual(await exited, { code: null, signal: 'SIGTERM' });
  process.kill(worker, 0);
  assert.deepEqual(f.calls().map(call => call.script), ['pilot-land']);

  writeFileSync(release, '');
  for (let i = 0; i < 400 && existsSync(f.lock); i++) await sleep(25);
  assert.ok(!existsSync(f.lock), '工作行程結束時移除 land-main.pid');
  assert.equal(readFileSync(f.out, 'utf8').trim().split('\n').at(-1), `LANDED_MAIN 12 ${f.merge} closed 7-42,req-12`);
  assert.deepEqual(f.calls().map(({ script, args }) => [script, args[0]]), [['pilot-land', 'push'], ['pilot-close', '7-42'], ['pilot-close', 'req-12']]);
  // 沒人轉印了：轉印檔不留。
  assert.deepEqual(f.left(), ['land-main.out']);
});

test('另一條鏈還在跑：STOP busy land-main <整合分支> pid=<pid> out=<輸出檔>、exit 4，不跑任何一步、不動它的輸出檔', async t => {
  const f = fixture(t);
  const { exited, worker, release } = await hangingChain(t, f);
  const before = readFileSync(f.out, 'utf8');
  const second = f.run('--title', 'y', ...REPO);
  assert.equal(second.status, 4, second.stdout + second.stderr);
  assert.deepEqual(second.lines, [`STOP busy land-main pilot/integration pid=${worker} out=${f.out}`]);
  assert.equal(readFileSync(f.out, 'utf8'), before);
  assert.deepEqual(f.calls().map(call => call.script), ['pilot-land']);
  assert.equal(readFileSync(f.lock, 'utf8').match(/^pid=(\d+) /)?.[1], String(worker));

  writeFileSync(release, '');
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.equal(readFileSync(f.out, 'utf8').trim().split('\n').at(-1), `LANDED_MAIN 12 ${f.merge} closed 7-42,req-12`);
});

test('鏈自己出錯（batch checkpoint 讀不了）：照樣印 STOP push error <訊息>、exit 4，不跑 push，錯誤細節在 stderr', t => {
  const f = fixture(t);
  mkdirSync(join(f.pilot, 'batch-2.md'));
  const result = f.run('--title', 'x', ...REPO);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.last, /^STOP push error EISDIR\b/);
  assert.match(result.stderr, /EISDIR/);
  assert.deepEqual(f.calls(), []);
  assert.ok(!existsSync(f.lock), '結束時移除 land-main.pid');
});
