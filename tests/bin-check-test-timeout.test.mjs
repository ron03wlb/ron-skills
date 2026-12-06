import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

// #840：macOS CI 的 bin/check --upstream 在某個測試卡住，6 小時沒有任何輸出才被 GitHub 取消，log 看不出是哪個測試。
// bin/check 的每組 node 測試都帶單一測試逾時，卡住的測試以 ✖ 與名稱失敗，最後一行 CHECK_FAIL 帶出它。
const root = new URL('..', import.meta.url).pathname;
const source = readFileSync(join(root, 'bin/check'), 'utf8');
const TEMPLATES = 'skills/engineering/setup-workflow/templates';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('NODE_TEST') && key !== 'NODE_OPTIONS' && key !== 'CHECK_LOCK_PID' && key !== 'CHECK_FULL'));

test('bin/check 裡每一條跑 node 測試的指令都帶單一測試逾時', () => {
  const runs = source.split('\n').filter(line => !line.trimStart().startsWith('#') && /\bnode (?:--test\b|\S*node-test-guarded\.mjs)/.test(line));
  assert.ok(runs.length >= 4, `bin/check 找到的 node 測試指令少於 4 條（docs-rules、tests、template-tests、fake-orca-macos）：\n${runs.join('\n')}`);
  const bare = runs.filter(line => !line.includes('"${test_timeout[@]}"'));
  assert.deepEqual(bare, [], `這些行沒帶 "\${test_timeout[@]}"，卡住的測試不會被點名：\n${bare.join('\n')}`);
  assert.match(source, /^test_timeout=\(--test-timeout="\$\{NODE_TEST_TIMEOUT_MS:-300000\}"\)$/m);
});

/**
 * 暫存 git repo 放真的 bin/check 與 node-test-guarded；check-subset.mjs 換成只挑 tests/hang.test.mjs、不挑任何步驟的替身，
 * 測試之前的三支檢查腳本換成空檔。hang.test.mjs 的測試掛著 interval 永遠不結束。
 */
function fixture(t) {
  const repo = mkdtempSync(join(realTmpdir(), 'bin-check-timeout-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo, env }).status, 0);
  for (const dir of ['bin', 'scripts', 'tests', TEMPLATES]) mkdirSync(join(repo, dir), { recursive: true });
  cpSync(join(root, 'bin/check'), join(repo, 'bin/check'));
  chmodSync(join(repo, 'bin/check'), 0o755);
  cpSync(join(root, TEMPLATES, 'node-test-guarded.mjs'), join(repo, TEMPLATES, 'node-test-guarded.mjs'));
  cpSync(join(root, TEMPLATES, 'lib'), join(repo, TEMPLATES, 'lib'), { recursive: true });
  for (const name of ['check-node-version.mjs', 'check-conflict-markers.mjs', 'check-invisible-chars.mjs']) writeFileSync(join(repo, 'scripts', name), '');
  writeFileSync(join(repo, 'scripts/check-subset.mjs'), "console.log('SUBSET_STEPS');\nconsole.log('SUBSET_TESTS tests/hang.test.mjs');\n");
  writeFileSync(join(repo, 'tests/hang.test.mjs'), "import { test } from 'node:test';\ntest('卡住的測試', () => new Promise(() => setInterval(() => {}, 1000)));\n");
  return repo;
}

test('卡住的測試：逾時後以 ✖ 與測試名稱失敗，bin/check 最後一行 CHECK_FAIL 帶出名稱', async t => {
  const repo = fixture(t);
  // 逾時縮短到 1.5 秒；guard 單獨重跑沒有 force-exit，掛著的 interval 讓行程不會自己結束，重跑上限也縮短。
  const child = spawn('bin/check', ['--changed'], {
    cwd: repo, detached: true,
    env: { ...env, NODE_TEST_TIMEOUT_MS: '1500', NODE_TEST_RERUN_TIMEOUT_MS: '5000' },
  });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  const code = await new Promise(done => {
    const timer = setTimeout(() => done('hung'), 90_000);
    child.on('exit', status => { clearTimeout(timer); done(status); });
  });
  assert.notEqual(code, 'hung', `bin/check 90 秒沒結束：卡住的測試沒有逾時\n${stdout}`);
  assert.notEqual(code, 0, stdout);
  assert.match(stdout, /^\s*✖ 卡住的測試 \(\d+(?:\.\d+)?ms\)$/m);
  assert.equal(stdout.trimEnd().split('\n').at(-1), 'CHECK_FAIL tests 卡住的測試');
});
