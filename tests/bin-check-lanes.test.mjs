import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

// #918：三組 node 測試依序跑時，每組的尾段只剩最長的單檔在跑（template-tests 的 pilot-dispatch.test.mjs 382 秒），
// 其餘名額閒著，本機完整 bin/check 超過 900 秒。template-tests 與「tests 接 fake-orca-macos」改成兩條線同時跑，名額平分 NODE_TEST_CONCURRENCY。
const root = new URL('..', import.meta.url).pathname;
const TEMPLATES = 'skills/engineering/setup-workflow/templates';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('NODE_TEST') && key !== 'NODE_OPTIONS' && key !== 'CHECK_LOCK_PID' && key !== 'CHECK_FULL' && key !== 'FAKE_ORCA_PLATFORM'));

// bin/check 以 `grep -l` 這個字挑 fake-orca-macos 組的檔：拆開寫，本檔自己才不會被挑進去重跑。
const ORCA_MARK = ['orcaReply', 'Source'].join('');

/** 測試檔原始碼：寫出 $MEET/<mine>，等 $MEET/<theirs> 出現（最多 60 秒）；fail 為真時直接以斷言失敗，failMacos 只在 macOS 樣本那輪失敗；
 * killLane 為真時先以 SIGKILL 殺掉最近一個指令含 bin/check 的祖先（就是這條線的 subshell），測試本身照常通過。 */
const meeting = (name, mine, theirs, { fail = false, failMacos = false, orca = false, killLane = false } = {}) => `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
${orca ? `// 用到假 Orca：${ORCA_MARK}（bin/check 以 grep -l 挑進 fake-orca-macos 組）\n` : ''}test(${JSON.stringify(name)}, async () => {
  const meet = process.env.MEET;
  const macos = process.env.FAKE_ORCA_PLATFORM === 'macos';
  writeFileSync(join(meet, macos ? 'macos' : ${JSON.stringify(mine)}), '');
  ${fail ? `assert.fail(${JSON.stringify(`${name} 壞了`)});` : ''}
  ${killLane ? `for (let pid = process.ppid; pid > 1;) {
    const [ppid, ...command] = spawnSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().split(/\\s+/);
    if (command.join(' ').includes('bin/check')) { process.kill(pid, 'SIGKILL'); break; }
    pid = Number(ppid);
  }` : ''}
  ${failMacos ? `if (macos) assert.fail(${JSON.stringify(`${name} 在 macOS 樣本壞了`)});` : ''}
  if (macos) return;
  for (let i = 0; i < 2400 && !existsSync(join(meet, ${JSON.stringify(theirs)})); i++) await sleep(25);
  assert.ok(existsSync(join(meet, ${JSON.stringify(theirs)})), ${JSON.stringify(`等不到 ${theirs}：兩組沒有同時跑`)});
});
`;

/**
 * 暫存 git repo 放真的 bin/check 與 node-test-guarded；check-subset.mjs 換成挑 tests/meet.test.mjs 與範本 meet.test.mjs、不挑任何步驟的替身，
 * 測試之前的三支檢查腳本換成空檔。兩個測試互等對方的標記檔：兩組依序跑時先跑的那組等到逾時失敗。範本那支帶 ORCA_MARK，會再進 fake-orca-macos 組。
 */
function fixture(t, { failIn, killLane = false } = {}) {
  const repo = mkdtempSync(join(realTmpdir(), 'bin-check-lanes-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo, env }).status, 0);
  for (const dir of ['bin', 'scripts', 'tests', TEMPLATES, 'meet']) mkdirSync(join(repo, dir), { recursive: true });
  cpSync(join(root, 'bin/check'), join(repo, 'bin/check'));
  chmodSync(join(repo, 'bin/check'), 0o755);
  cpSync(join(root, TEMPLATES, 'node-test-guarded.mjs'), join(repo, TEMPLATES, 'node-test-guarded.mjs'));
  cpSync(join(root, TEMPLATES, 'lib'), join(repo, TEMPLATES, 'lib'), { recursive: true });
  for (const name of ['check-node-version.mjs', 'check-conflict-markers.mjs', 'check-invisible-chars.mjs']) writeFileSync(join(repo, 'scripts', name), '');
  writeFileSync(join(repo, 'scripts/check-subset.mjs'), `console.log('SUBSET_STEPS');\nconsole.log('SUBSET_TESTS tests/meet.test.mjs ${TEMPLATES}/meet.test.mjs');\n`);
  writeFileSync(join(repo, 'tests/meet.test.mjs'), meeting('tests 會合', 'tests', 'template', { fail: failIn === 'tests', killLane }));
  writeFileSync(join(repo, TEMPLATES, 'meet.test.mjs'), meeting('template 會合', 'template', 'tests', { fail: failIn === 'template', failMacos: failIn === 'macos', orca: true }));
  return repo;
}

/** 在 repo 跑 bin/check --changed，傳回 { code, stdout }。 */
async function check(t, repo) {
  const child = spawn('bin/check', ['--changed'], { cwd: repo, detached: true, env: { ...env, MEET: join(repo, 'meet') } });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  const code = await new Promise(done => {
    const timer = setTimeout(() => done('hung'), 180_000);
    child.on('exit', status => { clearTimeout(timer); done(status); });
  });
  return { code, stdout };
}

test('template-tests 與 tests 同時跑；fake-orca-macos 照樣重跑用到假 Orca 的檔，CHECK_PASS 依 tests、template-tests、fake-orca-macos 的順序加總', async t => {
  const repo = fixture(t);
  const { code, stdout } = await check(t, repo);
  assert.equal(code, 0, stdout);
  assert.equal(stdout.trimEnd().split('\n').at(-1), 'CHECK_PASS_SUBSET tests 1+1+1');
  assert.ok(existsSync(join(repo, 'meet/macos')), 'fake-orca-macos 組沒有跑');
  // 第二條線的輸出整段印在第一條線之後，不和它交錯；兩組的檔名行都還在。
  assert.match(stdout, /^TEMPLATE_TESTS 1: meet\.test\.mjs$/m);
  assert.match(stdout, /^FAKE_ORCA_PLATFORM=macos 1: meet\.test\.mjs$/m);
});

for (const [failIn, step, name] of [['tests', 'tests', 'tests 會合'], ['template', 'template-tests', 'template 會合'], ['macos', 'fake-orca-macos', 'template 會合']]) {
  test(`${step} 組有測試失敗：最後一行 CHECK_FAIL ${step} 帶出測試名稱`, async t => {
    const repo = fixture(t, { failIn });
    const { code, stdout } = await check(t, repo);
    assert.notEqual(code, 0, stdout);
    assert.equal(stdout.trimEnd().split('\n').at(-1), `CHECK_FAIL ${step} ${name}`);
  });
}

// #918 review（Standards P2）：第二條線不是因測試失敗而結束（被 SIGKILL、OOM）時不會寫失敗標記，原本 `wait … || true` 就以殘缺的結果印 CHECK_PASS。
test('另一條線被 SIGKILL：bin/check 失敗，最後一行 CHECK_FAIL tests', async t => {
  const repo = fixture(t, { killLane: true });
  const { code, stdout } = await check(t, repo);
  assert.notEqual(code, 0, stdout);
  assert.equal(stdout.trimEnd().split('\n').at(-1), 'CHECK_FAIL tests');
});
