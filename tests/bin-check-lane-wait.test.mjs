import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

// #967：CI 的 macOS job 在 template-tests 印完摘要後卡在 `wait "$lane_b"` 35 分鐘，另一條線只寫 $tmp 檔，看不出哪支測試卡住。
// 等另一條線時每 CHECK_LANE_WAIT_S 秒印 `CHECK_LANE_WAIT <秒> <組>`、行程樹（帶完整 args）與輸出尾段到 stderr；只診斷，不改結果行。
const root = new URL('..', import.meta.url).pathname;
const TEMPLATES = 'skills/engineering/setup-workflow/templates';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('NODE_TEST') && key !== 'NODE_OPTIONS' && key !== 'CHECK_LOCK_PID' && key !== 'CHECK_FULL' && key !== 'FAKE_ORCA_PLATFORM' && key !== 'CHECK_LANE_WAIT_S'));

/** 暫存 git repo 放真的 bin/check；tests/lane-hang.test.mjs 在 hang 為真時睡 $HANG_MS 毫秒（另一條線的 tests 組卡住）。 */
function fixture(t, { hang }) {
  const repo = mkdtempSync(join(realTmpdir(), 'bin-check-lane-wait-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo, env }).status, 0);
  for (const dir of ['bin', 'scripts', 'tests', TEMPLATES]) mkdirSync(join(repo, dir), { recursive: true });
  cpSync(join(root, 'bin/check'), join(repo, 'bin/check'));
  chmodSync(join(repo, 'bin/check'), 0o755);
  cpSync(join(root, TEMPLATES, 'node-test-guarded.mjs'), join(repo, TEMPLATES, 'node-test-guarded.mjs'));
  cpSync(join(root, TEMPLATES, 'lib'), join(repo, TEMPLATES, 'lib'), { recursive: true });
  for (const name of ['check-node-version.mjs', 'check-conflict-markers.mjs', 'check-invisible-chars.mjs']) writeFileSync(join(repo, 'scripts', name), '');
  writeFileSync(join(repo, 'scripts/check-subset.mjs'), "console.log('SUBSET_STEPS');\nconsole.log('SUBSET_TESTS tests/lane-hang.test.mjs');\n");
  writeFileSync(join(repo, 'tests/lane-hang.test.mjs'), `import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
test('lane 測試', async () => {
  console.log('LANE_TEST_STARTED');
  ${hang ? 'await sleep(4000);' : ''}
});
`);
  return repo;
}

async function check(t, repo, extraEnv) {
  const child = spawn('bin/check', ['--changed'], { cwd: repo, detached: true, env: { ...env, ...extraEnv } });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise(done => {
    const timer = setTimeout(() => done('hung'), 120_000);
    child.on('exit', status => { clearTimeout(timer); done(status); });
  });
  return { code, stdout, stderr };
}

test('另一條線的測試卡住：每 CHECK_LANE_WAIT_S 秒印 CHECK_LANE_WAIT、卡住的測試檔路徑與輸出尾段，結果行照舊', async t => {
  const repo = fixture(t, { hang: true });
  const { code, stdout, stderr } = await check(t, repo, { CHECK_LANE_WAIT_S: '1' });
  assert.equal(code, 0, stderr);
  assert.match(stderr, /^CHECK_LANE_WAIT \d+ tests$/m);
  assert.match(stderr, /^\s*\d+\s+\S+\s+.*tests\/lane-hang\.test\.mjs/m, `行程樹要帶出卡住的測試檔：${stderr}`);
  assert.equal(stdout.trimEnd().split('\n').at(-1), 'CHECK_PASS_SUBSET tests 1');
});

test('正常跑完（不到一個間隔）：不印 CHECK_LANE_WAIT，結果行同前', async t => {
  const repo = fixture(t, { hang: false });
  const { code, stdout, stderr } = await check(t, repo, { CHECK_LANE_WAIT_S: '30' });
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /CHECK_LANE_WAIT/);
  assert.equal(stdout.trimEnd().split('\n').at(-1), 'CHECK_PASS_SUBSET tests 1');
});

test('CHECK_LANE_WAIT_S=0 關閉：卡住時也不印', async t => {
  const repo = fixture(t, { hang: true });
  const { code, stderr } = await check(t, repo, { CHECK_LANE_WAIT_S: '0' });
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /CHECK_LANE_WAIT/);
});
