// setup-workflow 的 templates/test/yield-between-tests.mjs（isolate-git-env.mjs 會 import 它）：同步為主的測試檔在每個測試開始前讓出一次 event loop，
// runner 才會逐個收到結果（#894、#897）。沒有它時，一串同步測試的結果全扣在測試檔行程裡，check-template-standalone.mjs 以無輸出時間判斷卡住，
// 高負載下誤報 `hung idle=360s`。這裡不量時間：第二個測試同步地等「runner 已印出第一個測試的 ✔」才結束，結果被扣住時它等不到。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const helper = name => new URL(`../skills/engineering/setup-workflow/templates/test/${name}.mjs`, import.meta.url).href;
// 在 node:test 裡再開 node --test：帶著 NODE_TEST_CONTEXT 時子行程不印 spec 報告。
const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
/** 第二個測試等 marker 檔最久多久（毫秒）：通過時只等到 runner 印出第一個 ✔（幾十毫秒），失敗時等滿。 */
const WAIT_MS = 20_000;

// 測試檔的樣子：兩個同步測試，中間不回 event loop。second 以 Atomics.wait 同步地等 marker 檔（同 spawnSync，期間不處理任何 I/O）。
const fixture = imported => `
import ${JSON.stringify(imported)};
import { test } from 'node:test';
import { existsSync } from 'node:fs';
const cell = new Int32Array(new SharedArrayBuffer(4));
test('first', () => {});
test('second', () => {
  const deadline = Date.now() + ${WAIT_MS};
  while (!existsSync(process.env.FIRST_SEEN)) {
    if (Date.now() > deadline) throw new Error('runner 沒有在 second 結束前收到 first 的結果');
    Atomics.wait(cell, 0, 0, 20);
  }
});
`;

/** 在暫存目錄寫一份 sync.test.mjs 並以 node --test 跑：runner 的 stdout 一出現 first 的 ✔ 就建 marker 檔。回傳 { code, stdout }。 */
function runFixture(t, imported) {
  const dir = mkdtempSync(join(realTmpdir(), 'yield-between-tests-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'sync.test.mjs'), fixture(imported));
  const marker = join(dir, 'first-seen');
  const child = spawn(process.execPath, ['--test', '--test-reporter=spec', 'sync.test.mjs'], { cwd: dir, env: { ...env, FIRST_SEEN: marker }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  let stdout = '';
  child.stdout.on('data', chunk => {
    stdout += chunk;
    if (/✔ first/.test(stdout)) writeFileSync(marker, '');
  });
  return new Promise(done => child.on('close', code => done({ code, stdout })));
}

for (const name of ['yield-between-tests', 'isolate-git-env', 'repo-fixture']) {
  test(`${name}：import 它的測試檔，前一個同步測試的結果在下一個測試開始前送到 runner`, async t => {
    const { code, stdout } = await runFixture(t, helper(name));
    assert.equal(code, 0, stdout);
    assert.match(stdout, /✔ second/);
  });
}

// 在 node:test 以外的行程呼叫 beforeEach 會啟動 test harness，結束時在 stdout 多印一份測試摘要；繼承了 NODE_TEST_CONTEXT 時印的是 v8 序列化的位元組。
// 測試另開一般 node 行程來 import 隔離檔時（tests/template-isolate-env.test.mjs）stdout 會被當成結果解析，所以只在進入點是測試檔的行程掛 hook。
test('isolate-git-env：一般的 node 行程 import 它，stdout 不多印測試摘要（帶不帶 NODE_TEST_CONTEXT 都一樣）', () => {
  const source = `import ${JSON.stringify(helper('isolate-git-env'))};\nprocess.stdout.write('only-this');\n`;
  for (const context of [{}, { NODE_TEST_CONTEXT: 'child-v8' }]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', env: { ...env, ...context } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'only-this');
    assert.equal(result.stderr, '');
  }
});
