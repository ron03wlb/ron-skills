// scripts/check-template-standalone.mjs（#877）：測試正本以 `copy-templates.mjs <repo> <名> --yes` 單獨帶進空 repo 之後要跑得過。
// 選用檔（`join(here, '<檔名>')`）刻意不算相依，測試需不需要它只有跑了才知道（#473、#513、#746、#870 都是 review 或 consumer 紅燈才發現）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env as baseEnv, git, write } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const root = new URL('..', import.meta.url).pathname;
const script = join(root, 'scripts/check-template-standalone.mjs');
const TEMPLATES = join(root, 'skills/engineering/setup-workflow/templates');
// 在 node:test 裡再開 node --test：帶著 NODE_TEST_CONTEXT 時子行程不印 spec 報告。
const env = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !key.startsWith('NODE_TEST') && key !== 'NODE_OPTIONS'));

const check = (...args) => spawnSync('node', [script, ...args.filter(arg => typeof arg === 'string')], { cwd: root, encoding: 'utf8', env: { ...env, ...args.find(arg => typeof arg === 'object') } });
const lines = text => text.split('\n').filter(Boolean);

/** 行程已經不在跑：不存在，或已終止只是還沒被回收（殭屍，`process.kill(pid, 0)` 對它照樣成功，要看 ps 的狀態欄是不是 Z）。 */
function ended(pid) {
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  return spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z');
}

/** 等行程結束，最多 ms 毫秒（SIGKILL 送出後行程不是同步消失）；回它最後是不是結束了。 */
async function waitEnded(pid, ms = 5000) {
  for (const deadline = Date.now() + ms; !ended(pid) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50));
  return ended(pid);
}

const PASS = "import { test } from 'node:test';\ntest('不靠別的檔', () => {});\n";
/** 讀旁邊的 opt.mjs：選用檔，沒宣告就不會被帶入。 */
const NEEDS_OPT = `import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
test('不靠別的檔', () => {});
test('要旁邊的 opt.mjs', () => { readFileSync(join(import.meta.dirname, 'opt.mjs')); });
`;

/** 假的範本目錄：copy-templates.mjs import 的 lib/template-refs.mjs 與 git-env.mjs（#929）取真的，其餘照 files。 */
function templates(t, files) {
  const dir = mkdtempSync(join(realTmpdir(), 'standalone-templates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['lib/template-refs.mjs', 'git-env.mjs']) cpSync(join(TEMPLATES, name), join(dir, name), { recursive: true });
  write(dir, { 'opt.mjs': 'export const opt = 1;\n', ...files });
  return dir;
}

test('測試要的選用檔沒宣告：STANDALONE_FAIL <名> pass=<n> fail=<n>、exit 1，stderr 列出失敗的測試與第一行錯誤', t => {
  const dir = templates(t, { 'a.mjs': 'export const a = 1;\n', 'a.test.mjs': NEEDS_OPT });
  const result = check('--templates', dir, 'a');
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL a pass=1 fail=1'], result.stderr);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^a: 要旁邊的 opt\.mjs: .*ENOENT.*opt\.mjs/m);
  assert.ok(lines(result.stderr).length <= 3, `stderr 不印整份輸出：\n${result.stderr}`);
});

test('宣告 `// copy-templates: requires` 之後帶得到：STANDALONE_OK <名>、exit 0', t => {
  const dir = templates(t, { 'a.mjs': 'export const a = 1;\n', 'a.test.mjs': `// copy-templates: requires opt.mjs\n${NEEDS_OPT}` });
  const result = check('--templates', dir, 'a');
  assert.deepEqual(lines(result.stdout), ['STANDALONE_OK a'], result.stderr);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
});

test('多個名稱各一行、照參數順序；沒有 <名>.test.mjs 印 STANDALONE_SKIP <名> no-test；正本是 .sh 的也查；有一個 FAIL 就 exit 1', t => {
  const dir = templates(t, {
    'ok.mjs': 'export const ok = 1;\n', 'ok.test.mjs': PASS,
    'bare.mjs': 'export const bare = 1;\n',
    'shell.sh': '#!/bin/sh\necho hi\n', 'shell.test.mjs': PASS,
    'bad.mjs': 'export const bad = 1;\n', 'bad.test.mjs': NEEDS_OPT,
  });
  const result = check('--templates', dir, 'ok', 'bare', 'shell', 'bad');
  assert.deepEqual(lines(result.stdout), ['STANDALONE_OK ok', 'STANDALONE_SKIP bare no-test', 'STANDALONE_OK shell', 'STANDALONE_FAIL bad pass=1 fail=1'], result.stderr);
  assert.equal(result.status, 1);
  const skipped = check('--templates', dir, 'ok', 'bare');
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
});

test('copy-templates.mjs 自己失敗（宣告的相依不存在）：STANDALONE_FAIL <名> copy exit=2，stderr 帶它的訊息', t => {
  const dir = templates(t, { 'a.mjs': 'export const a = 1;\n', 'a.test.mjs': `// copy-templates: requires gone.mjs\n${PASS}` });
  const result = check('--templates', dir, 'a');
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL a copy exit=2']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^a: copy-templates: 正本不存在：templates\/gone\.mjs/m);
});

test('沒有名稱或不認得的旗標：印用法、exit 2', () => {
  for (const args of [[], ['--templates'], ['--nope', 'a']]) {
    const result = check(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /^用法：node scripts\/check-template-standalone\.mjs/);
    assert.equal(result.stdout, '');
  }
  const missing = check('--templates', join(root, 'no-such-dir'), 'a');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /不是範本目錄/);
});

const SKILL = 'skills/engineering/setup-workflow';
/**
 * 假的 repo（還不是 git repo）：真的檢查腳本與 setup-workflow 的 scripts/，範本目錄只有真的 lib/template-refs.mjs 與 files。
 * 回 { repo, run }：run(參數..., 要加的環境變數) 在裡面跑那份檢查腳本。
 */
function fakeRepo(t, files) {
  const repo = mkdtempSync(join(realTmpdir(), 'standalone-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  cpSync(script, join(repo, 'scripts/check-template-standalone.mjs'), { recursive: true });
  cpSync(join(root, SKILL, 'scripts'), join(repo, SKILL, 'scripts'), { recursive: true });
  for (const name of ['lib/template-refs.mjs', 'git-env.mjs']) cpSync(join(TEMPLATES, name), join(repo, SKILL, 'templates', name), { recursive: true });
  write(join(repo, SKILL, 'templates'), files);
  const run = (...args) => spawnSync('node', [join(repo, 'scripts/check-template-standalone.mjs'), ...args.filter(arg => typeof arg === 'string')], { cwd: repo, encoding: 'utf8', env: { ...env, ...args.find(arg => typeof arg === 'object') } });
  return { repo, run };
}

/** 等對方的記號檔出現才過：兩份測試同時在跑才等得到。 */
const waitsFor = (mine, other) => `import { test } from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
test('和 ${other} 同時在跑', async () => {
  writeFileSync(join(process.env.STANDALONE_TRACE, '${mine}'), '');
  for (let i = 0; i < 200 && !existsSync(join(process.env.STANDALONE_TRACE, '${other}')); i++) await new Promise(resolve => setTimeout(resolve, 50));
  if (!existsSync(join(process.env.STANDALONE_TRACE, '${other}'))) throw new Error('${other} 沒有同時在跑');
});
`;

test('--concurrency <n>：同時查 n 個名稱，結果行仍照參數順序；預設一次一個；不是正整數時印用法、exit 2', t => {
  const dir = templates(t, {
    'a.mjs': 'export const a = 1;\n', 'a.test.mjs': waitsFor('a', 'b'),
    'b.mjs': 'export const b = 1;\n', 'b.test.mjs': waitsFor('b', 'a'),
    'c.mjs': 'export const c = 1;\n', 'c.test.mjs': PASS,
  });
  const trace = () => {
    const path = mkdtempSync(join(realTmpdir(), 'standalone-trace-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    return { STANDALONE_TRACE: path };
  };
  const together = check('--templates', dir, '--concurrency', '2', 'c', 'b', 'a', trace());
  assert.deepEqual(lines(together.stdout), ['STANDALONE_OK c', 'STANDALONE_OK b', 'STANDALONE_OK a'], together.stderr);
  assert.equal(together.status, 0);
  const oneByOne = check('--templates', dir, 'a', 'c', trace());
  assert.deepEqual(lines(oneByOne.stdout), ['STANDALONE_FAIL a pass=0 fail=1', 'STANDALONE_OK c'], oneByOne.stderr);
  for (const value of ['0', 'x', '1.5']) {
    const result = check('--templates', dir, '--concurrency', value, 'c');
    assert.equal(result.status, 2, value);
    assert.match(result.stderr, /^用法：/);
  }
});

// review 第一輪：pre-commit 的 bin/check 以要 commit 的樹（CHECK_INDEX_TREE）挑名稱，檢查卻複製工作樹，
// 只暫存一部分時，待 commit 的壞版配著工作樹的好版就過關。--tree 讓快照取自同一棵樹。
test('--tree <tree>：快照取自那棵樹的 copy-templates.mjs 與範本，不看工作樹；和 --templates 一起用時印用法', t => {
  const { repo, run } = fakeRepo(t, { 'opt.mjs': 'export const opt = 1;\n', 'a.mjs': 'export const a = 1;\n', 'a.test.mjs': PASS });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  // index 是壞版（要旁邊沒宣告的 opt.mjs），工作樹又改回好版、沒有 add。
  writeFileSync(join(repo, SKILL, 'templates/a.test.mjs'), NEEDS_OPT);
  git(repo, 'add', '-A');
  const tree = git(repo, 'write-tree');
  writeFileSync(join(repo, SKILL, 'templates/a.test.mjs'), PASS);
  const worktree = run('a');
  assert.deepEqual(lines(worktree.stdout), ['STANDALONE_OK a'], worktree.stderr);
  const staged = run('--tree', tree, 'a');
  assert.deepEqual(lines(staged.stdout), ['STANDALONE_FAIL a pass=1 fail=1'], staged.stderr);
  assert.equal(staged.status, 1);
  // 那棵樹沒有的測試正本算 no-test，即使工作樹有。
  write(join(repo, SKILL, 'templates'), { 'b.mjs': 'export const b = 1;\n', 'b.test.mjs': PASS });
  assert.deepEqual(lines(run('--tree', tree, 'b').stdout), ['STANDALONE_SKIP b no-test']);
  const both = run('--tree', tree, '--templates', join(repo, SKILL, 'templates'), 'a');
  assert.equal(both.status, 2);
  assert.match(both.stderr, /^用法：/);
  const unknown = run('--tree', 'no-such-tree', 'a');
  assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
  assert.equal(unknown.stdout, '');
});

// review 第三輪：Issue 寫的是 `copy-templates.mjs <repo> <名> --yes`，名稱不帶副檔名；先前傳 `<名>.mjs`，copy-templates 省略副檔名的那條路沒被走到。
test('傳給 copy-templates.mjs 的是不帶副檔名的 <名>；正本只有 .sh 時傳 <名>.sh；正本不在、只剩測試時照 copy-templates 的結果算 FAIL', t => {
  const { repo, run } = fakeRepo(t, {
    'a.mjs': 'export const a = 1;\n', 'a.test.mjs': PASS,
    'shell.sh': '#!/bin/sh\necho hi\n', 'shell.test.mjs': PASS,
    'orphan.test.mjs': PASS,
  });
  // copy-templates.mjs 換成先記下參數、再跑真的那支的包裝。
  renameSync(join(repo, SKILL, 'scripts/copy-templates.mjs'), join(repo, SKILL, 'scripts/copy-templates-real.mjs'));
  writeFileSync(join(repo, SKILL, 'scripts/copy-templates.mjs'), "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.COPIER_ARGS, `${process.argv.slice(3).join(' ')}\\n`);\nawait import('./copy-templates-real.mjs');\n");
  const args = join(repo, 'copier-args');
  const result = run('a', 'shell', 'orphan', { COPIER_ARGS: args });
  assert.deepEqual(lines(result.stdout), ['STANDALONE_OK a', 'STANDALONE_OK shell', 'STANDALONE_FAIL orphan copy exit=2'], result.stderr);
  assert.deepEqual(lines(readFileSync(args, 'utf8')), ['a --yes', 'shell.sh --yes', 'orphan --yes']);
  assert.match(result.stderr, /^orphan: copy-templates: 正本不存在：templates\/orphan\.mjs/m);
  assert.equal(result.status, 1);
});

/**
 * 卡住的測試正本：測試本身通過，卻留著 handle（keep 是留下它的那段程式）讓測試行程不結束。
 * 它把自己的 pid 寫進 $STANDALONE_TRACE/pid，另開一個自成行程群組的子行程（detached，pilot-land.test.mjs 也這樣開），pid 寫進 $STANDALONE_TRACE/child。
 */
const stuck = keep => `import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
test('留著 handle', () => {
  writeFileSync(join(process.env.STANDALONE_TRACE, 'pid'), String(process.pid));
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  child.unref();
  writeFileSync(join(process.env.STANDALONE_TRACE, 'child'), String(child.pid));
  ${keep}
});
`;

/** 卡住的測試（stuck）留下的行程都結束了：測試行程、它另開的子行程，和它之後才開的（$STANDALONE_TRACE/late，有的話）；沒結束的在測試收尾時收掉。 */
async function assertNoneLeft(t, trace) {
  const pids = ['pid', 'child', 'late'].filter(file => existsSync(join(trace, file))).map(file => Number(readFileSync(join(trace, file), 'utf8')));
  t.after(() => { for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  assert.ok(pids.length >= 2, '卡住的測試沒有寫下 pid 與 child');
  const names = ['測試行程', '測試另開行程群組的子行程', '中止途中才開出來的子行程'];
  for (const [i, pid] of pids.entries()) assert.ok(await waitEnded(pid), `${names[i]} ${pid} 還活著`);
}

// review 第三輪：測試跑完還留著 handle（setInterval、沒關的 server）時 node --test 不會結束，--test-timeout 只管單一測試，整個檢查就卡住、一行結果都沒有。
test('測試行程太久沒有輸出：整組中止，印 STANDALONE_FAIL <名> hung idle=<秒>s，其他名稱照常查完，不留行程（測試另開行程群組的子行程也是）', async t => {
  const dir = templates(t, {
    'hang.mjs': 'export const hang = 1;\n',
    'hang.test.mjs': stuck('setInterval(() => {}, 1000);'),
    'ok.mjs': 'export const ok = 1;\n', 'ok.test.mjs': PASS,
  });
  const trace = mkdtempSync(join(realTmpdir(), 'standalone-trace-'));
  t.after(() => rmSync(trace, { recursive: true, force: true }));
  const result = spawnSync('node', [script, '--templates', dir, 'hang', 'ok'], { cwd: root, encoding: 'utf8', env: { ...env, STANDALONE_TRACE: trace, STANDALONE_IDLE_MS: '2000' }, timeout: 60_000 });
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL hang hung idle=2s', 'STANDALONE_OK ok'], `${result.error ?? ''}${result.stderr}`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^hang: 測試行程 2 秒沒有輸出，已中止/m);
  await assertNoneLeft(t, trace);
});

// #897：「最後的輸出」那行讀成「下一個測試卡住」是誤判（同步測試串不送結果），中止時另列 runner 還活著的後代，看得出實際在跑什麼。
test('hung 中止時 stderr 另列測試 runner 還活著的後代（pid、已跑秒數、指令列）；STANDALONE_FAIL 行與原本那行不變', async t => {
  const dir = templates(t, {
    'hang.mjs': 'export const hang = 1;\n',
    'hang.test.mjs': stuck('setInterval(() => {}, 1000);'),
  });
  const trace = mkdtempSync(join(realTmpdir(), 'standalone-trace-'));
  t.after(() => rmSync(trace, { recursive: true, force: true }));
  const result = spawnSync('node', [script, '--templates', dir, 'hang'], { cwd: root, encoding: 'utf8', env: { ...env, STANDALONE_TRACE: trace, STANDALONE_IDLE_MS: '2000' }, timeout: 60_000 });
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL hang hung idle=2s'], `${result.error ?? ''}${result.stderr}`);
  const [first, ...rest] = lines(result.stderr);
  assert.match(first, /^hang: 測試行程 2 秒沒有輸出，已中止；最後的輸出：/);
  // 測試另開行程群組的 `sleep 300`：不在 runner 的群組裡，只有照 ppid 找得到。
  // runner 的子行程（測試檔行程）先、它另開的 sleep 在後；每行都是「後代 pid 已跑 秒數 指令列」，指令列不超過 120 字元。
  assert.equal(rest.length, 2, result.stderr);
  for (const row of rest) assert.match(row, /^hang: {3}後代 pid=\d+ 已跑 \d+ 秒：.{1,120}$/);
  assert.match(rest[1], /^hang: {3}後代 pid=\d+ 已跑 \d+ 秒：sleep 300$/);
  await assertNoneLeft(t, trace);
});

// 最後一輪 review-only：留著的 handle 持續有輸出時（每 100ms 印一行的 interval），無輸出計時器一直被重設，檢查不會中止、一行結果都沒有。
test('測試行程持續有輸出卻不結束：到總時限整組中止，印 STANDALONE_FAIL <名> hung total=<秒>s，其他名稱照常查完，不留行程（測試另開行程群組的子行程也是）', async t => {
  const dir = templates(t, {
    'chatty.mjs': 'export const chatty = 1;\n',
    'chatty.test.mjs': stuck("setInterval(() => console.log('還在印'), 100);"),
    'ok.mjs': 'export const ok = 1;\n', 'ok.test.mjs': PASS,
  });
  const trace = mkdtempSync(join(realTmpdir(), 'standalone-trace-'));
  t.after(() => rmSync(trace, { recursive: true, force: true }));
  // 無輸出逾時（1 秒）比輸出間隔長得多，擋不到這一種；總時限 3 秒。
  const result = spawnSync('node', [script, '--templates', dir, 'chatty', 'ok'], { cwd: root, encoding: 'utf8', env: { ...env, STANDALONE_TRACE: trace, STANDALONE_IDLE_MS: '1000', STANDALONE_TOTAL_MS: '3000' }, timeout: 30_000, killSignal: 'SIGTERM' });
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL chatty hung total=3s', 'STANDALONE_OK ok'], `${result.error ?? ''}${result.stderr}`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^chatty: 測試行程跑了 3 秒還沒結束，已中止；最後的輸出：還在印$/m);
  await assertNoneLeft(t, trace);
});

// 最後一輪 review-only：計數取第一筆 `ℹ fail <n>`，測試自己印出同樣格式的行時，通過的範本被判 FAIL。
test('測試自己印出 `ℹ fail <n>`、`✖ failing tests:` 這類行：計數與失敗清單只取 node --test 的正式摘要', t => {
  const fake = "console.log('ℹ pass 9');\nconsole.log('ℹ fail 7');\nconsole.log('ℹ cancelled 2');\nconsole.log('✖ failing tests:');\nconsole.log('✖ 假的失敗 (1.5ms)');\n";
  const dir = templates(t, {
    'loud.mjs': 'export const loud = 1;\n', 'loud.test.mjs': `${PASS}${fake}`,
    'loudbad.mjs': 'export const loudbad = 1;\n', 'loudbad.test.mjs': `${NEEDS_OPT}${fake}`,
  });
  const result = check('--templates', dir, 'loud', 'loudbad');
  assert.deepEqual(lines(result.stdout), ['STANDALONE_OK loud', 'STANDALONE_FAIL loudbad pass=1 fail=1'], result.stderr);
  assert.equal(result.status, 1);
  assert.deepEqual(lines(result.stderr).filter(line => /^loudbad: /.test(line)).map(line => line.replace(/ENOENT.*/, 'ENOENT')), ['loudbad: 要旁邊的 opt.mjs: Error: ENOENT']);
});

// fresh 最後一輪 review-only：--test-isolation=none 時測試就跑在 runner 裡，它的 exit 回呼印的東西排在正式摘要之後，計數取到假的 `ℹ fail 7`，通過的範本被判 FAIL。
test('通過與否以 node --test 的 exit code 為準：測試在正式摘要之後印出 `ℹ fail <n>`，通過的範本仍是 STANDALONE_OK，沒過的仍是 STANDALONE_FAIL', t => {
  const late = "process.on('exit', () => { console.log('ℹ tests 9'); console.log('ℹ pass 2'); console.log('ℹ fail 7'); });\n";
  const dir = templates(t, {
    'late.mjs': 'export const late = 1;\n', 'late.test.mjs': `${PASS}${late}`,
    'latebad.mjs': 'export const latebad = 1;\n', 'latebad.test.mjs': `${NEEDS_OPT}${late}`,
  });
  const result = check('--templates', dir, 'late', 'latebad', { NODE_OPTIONS: '--test-isolation=none' });
  // 計數只是顯示用：這裡取到的是測試自己印的那一組。
  assert.deepEqual(lines(result.stdout), ['STANDALONE_OK late', 'STANDALONE_FAIL latebad pass=2 fail=7'], result.stderr);
  assert.equal(result.status, 1);
});

test('STANDALONE_TOTAL_MS、STANDALONE_IDLE_MS 大過計時器上限（2^31-1 毫秒）：照上限算，不會一開跑就中止', t => {
  const dir = templates(t, { 'a.mjs': 'export const a = 1;\n', 'a.test.mjs': PASS });
  for (const key of ['STANDALONE_TOTAL_MS', 'STANDALONE_IDLE_MS']) {
    const result = check('--templates', dir, 'a', { [key]: '99999999999' });
    assert.deepEqual(lines(result.stdout), ['STANDALONE_OK a'], `${key}\n${result.stderr}`);
    assert.equal(result.stderr, '', key);
  }
});

// 最後一輪 review-only：延後回收子行程的環境裡，被中止的測試行程會以殭屍留一陣子，`process.kill(pid, 0)` 對它照樣成功，「不留行程」就誤報。
test('「不留行程」的判斷：已終止、還沒被回收的殭屍行程算已結束', async t => {
  // sh 在背景開 true、印出它的 pid，再 exec 成 sleep：sleep 不會 wait，true 結束後就是殭屍。
  const parent = spawn('sh', ['-c', 'true & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => parent.kill('SIGKILL'));
  const [chunk] = await once(parent.stdout, 'data');
  const zombie = Number(String(chunk).trim());
  assert.ok(zombie > 0, String(chunk));
  assert.ok(await waitEnded(zombie, 3000), `殭屍行程 ${zombie} 被當成還活著`);
  assert.equal(ended(parent.pid), false, '還在跑的行程不算結束');
});

// fresh review 第一輪：輸出全部留在記憶體，留著的 handle 大量輸出時，檢查器在總時限前就 `RangeError: Invalid string length`，一行結果都沒有。
test('測試行程大量輸出卻不結束：檢查器只留結尾的輸出，照樣到總時限印 STANDALONE_FAIL <名> hung total=<秒>s，其他名稱照常查完', async t => {
  const dir = templates(t, {
    'flood.mjs': 'export const flood = 1;\n',
    'flood.test.mjs': stuck("const block = `${'x'.repeat(1023)}\\n`.repeat(1024); setInterval(() => process.stdout.write(block), 2);"),
    'ok.mjs': 'export const ok = 1;\n', 'ok.test.mjs': PASS,
  });
  const trace = mkdtempSync(join(realTmpdir(), 'standalone-trace-'));
  t.after(() => rmSync(trace, { recursive: true, force: true }));
  // 檢查器自己的 heap 壓到 96 MiB：輸出照單全收的話幾秒內就撐爆，不必真的印到字串長度上限（512 MiB）。
  const result = spawnSync('node', ['--max-old-space-size=96', script, '--templates', dir, 'flood', 'ok'], { cwd: root, encoding: 'utf8', env: { ...env, STANDALONE_TRACE: trace, STANDALONE_TOTAL_MS: '6000' }, timeout: 60_000, killSignal: 'SIGTERM' });
  t.after(() => { for (const file of ['pid', 'child']) try { process.kill(Number(readFileSync(join(trace, file), 'utf8')), 'SIGKILL'); } catch { /* 已結束或沒開起來 */ } });
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL flood hung total=6s', 'STANDALONE_OK ok'], `${result.error ?? ''} status=${result.status} signal=${result.signal}\n${result.stderr.slice(-2000)}`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^flood: 測試行程跑了 6 秒還沒結束，已中止；最後的輸出：x{0,1023}$/m);
  await assertNoneLeft(t, trace);
});

// fresh review 第二輪：找後代只取一次 ps 快照，快照之後、SIGKILL 之前，還在跑的測試再開出來的 detached 子行程不在快照裡，就留下來。
test('中止途中測試又另開子行程：先停住整棵樹再找，找到沒有新的為止，一個都不留', async t => {
  const dir = templates(t, {
    // 看到 $STANDALONE_TRACE/go 就再開一個 detached 子行程（只開一次），pid 寫進 late。
    'racy.mjs': 'export const racy = 1;\n',
    'racy.test.mjs': stuck("let late; setInterval(() => { if (!late && existsSync(join(process.env.STANDALONE_TRACE, 'go'))) { late = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }); late.unref(); writeFileSync(join(process.env.STANDALONE_TRACE, 'late'), String(late.pid)); } console.log('還在印'); }, 20);"),
    'ok.mjs': 'export const ok = 1;\n', 'ok.test.mjs': PASS,
  });
  const trace = mkdtempSync(join(realTmpdir(), 'standalone-trace-'));
  t.after(() => rmSync(trace, { recursive: true, force: true }));
  // 包裝 ps：檢查器第一次列行程時（測試已經寫下 pid），先取真的快照，再放出 go、等一秒才把快照交回去，固定走到「快照之後才開」的時序。
  const bin = join(trace, 'bin');
  mkdirSync(bin);
  const realPs = spawnSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\nout=$("${realPs}" "$@"); code=$?\nif [ -e "$STANDALONE_TRACE/pid" ] && [ ! -e "$STANDALONE_TRACE/go" ]; then : > "$STANDALONE_TRACE/go"; sleep 1; fi\nprintf '%s\\n' "$out"\nexit $code\n`);
  chmodSync(join(bin, 'ps'), 0o755);
  const result = spawnSync('node', [script, '--templates', dir, 'racy', 'ok'], { cwd: root, encoding: 'utf8', env: { ...env, PATH: `${bin}:${env.PATH}`, STANDALONE_TRACE: trace, STANDALONE_TOTAL_MS: '3000' }, timeout: 60_000, killSignal: 'SIGTERM' });
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL racy hung total=3s', 'STANDALONE_OK ok'], `${result.error ?? ''}${result.stderr}`);
  assert.ok(existsSync(join(trace, 'go')), '包裝的 ps 沒被叫到');
  await assertNoneLeft(t, trace);
});

/**
 * 測試行程（runner）先結束、它另開的子行程還握著輸出管線的現場：回 { trace, args, options, sent }。
 * 範本 pipe 的測試本身通過、不留 handle；另開的 sleep 繼承 stdout、stderr。--test-isolation=none 時測試就跑在 runner 裡（pid 寫進 $STANDALONE_TRACE/pid），
 * sleep（pid 寫進 child）握著的正是檢查器在讀的管線。以 `node ...args`、options(要加的環境變數) 開檢查器查 pipe 與 ok。
 * 檢查器帶一份 preload，process.kill 每呼叫一次就記一行 `<訊號> <對象>`；PATH 最前面的 ps 每被叫一次也記一行。sent() 回 { signals, ps }：兩份紀錄的內容，沒有就是空字串。
 */
function heldPipe(t) {
  const dir = templates(t, {
    'pipe.mjs': 'export const pipe = 1;\n',
    'pipe.test.mjs': "import { test } from 'node:test';\nimport { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\ntest('另開的子行程握著管線', () => {\n  writeFileSync(join(process.env.STANDALONE_TRACE, 'pid'), String(process.pid));\n  const child = spawn('sleep', ['300'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });\n  child.unref();\n  writeFileSync(join(process.env.STANDALONE_TRACE, 'child'), String(child.pid));\n});\n",
    'ok.mjs': 'export const ok = 1;\n', 'ok.test.mjs': PASS,
  });
  const trace = mkdtempSync(join(realTmpdir(), 'standalone-trace-'));
  // 那個 sleep 的父行程已經結束、被 init 收養，檢查找不到它（檔頭寫明不在範圍），這裡自己收。它的 pid 記在 trace 裡：先收它，再刪目錄。
  t.after(() => {
    try { process.kill(Number(readFileSync(join(trace, 'child'), 'utf8')), 'SIGKILL'); } catch { /* 已結束或沒開起來 */ }
    rmSync(trace, { recursive: true, force: true });
  });
  const preload = join(trace, 'log-signals.cjs');
  writeFileSync(preload, "const { appendFileSync } = require('node:fs');\nconst { join } = require('node:path');\nconst kill = process.kill;\nprocess.kill = function (pid, signal) { appendFileSync(join(process.env.STANDALONE_TRACE, 'signals'), `${signal} ${pid}\\n`); return kill.apply(this, arguments); };\n");
  const bin = join(trace, 'bin');
  mkdirSync(bin);
  const realPs = spawnSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\necho "$*" >> "$STANDALONE_TRACE/ps-calls"\nexec "${realPs}" "$@"\n`);
  chmodSync(join(bin, 'ps'), 0o755);
  const args = ['--require', preload, script, '--templates', dir, 'pipe', 'ok'];
  const options = extra => ({ cwd: root, encoding: 'utf8', env: { ...env, PATH: `${bin}:${env.PATH}`, NODE_OPTIONS: '--test-isolation=none', STANDALONE_TRACE: trace, ...extra } });
  const read = file => (existsSync(join(trace, file)) ? readFileSync(join(trace, file), 'utf8') : '');
  return { trace, args, options, sent: () => ({ signals: read('signals'), ps: read('ps-calls') }) };
}

// fresh review 第三輪：runner 自己先結束、測試另開的子行程還握著輸出管線時，時限到了只殺行程（已經沒有可殺的），沒有人關管線，檢查器一直等。
// fresh 最後一輪 review-only：那時 runner 的 pid 已被回收，再對它、它的行程群組或照它找到的後代送訊號，pid 被重用時會打到無關的行程。
test('測試行程結束了、另開的子行程還握著輸出管線：時限到就放掉管線，印 STANDALONE_FAIL <名> hung idle=<秒>s，其他名稱照常查完；不再送任何訊號、不找後代', t => {
  const { args, options, sent } = heldPipe(t);
  const result = spawnSync('node', args, { ...options({ STANDALONE_IDLE_MS: '2000' }), timeout: 30_000, killSignal: 'SIGTERM' });
  assert.deepEqual(lines(result.stdout), ['STANDALONE_FAIL pipe hung idle=2s', 'STANDALONE_OK ok'], `${result.error ?? ''}${result.stderr}`);
  assert.equal(result.status, 1);
  assert.deepEqual(sent(), { signals: '', ps: '' }, '測試行程結束之後還在送訊號或找後代');
});

test('檢查自己收到 SIGTERM 時，已經結束的測試行程也不再送訊號、不找後代：exit 143', async t => {
  const { trace, args, options, sent } = heldPipe(t);
  // 無輸出逾時拉長到這個測試用不到：只走「檢查被中止」那條路。
  const checker = spawn('node', args, { ...options({ STANDALONE_IDLE_MS: '120000' }), stdio: 'ignore' });
  t.after(() => checker.kill('SIGKILL'));
  const exited = once(checker, 'exit');
  // 等 runner 寫下 pid，再等到檢查器回收它（kill 0 拿到 ESRCH；還是殭屍時檢查器還沒看到它結束）。
  const reaped = () => { try { process.kill(Number(readFileSync(join(trace, 'pid'), 'utf8')), 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
  for (const deadline = Date.now() + 30_000; !reaped() && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(reaped(), '測試行程沒有結束');
  checker.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 143);
  assert.deepEqual(sent(), { signals: '', ps: '' }, '測試行程結束之後還在送訊號或找後代');
});
