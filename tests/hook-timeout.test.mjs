// hookCpu 逾時時分得出「迴圈不前進」與「行程卡住」（#1071）：以前兩者都寫成「多半是切字迴圈不前進」。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hookCpu, psTimeMs } from '../skills/engineering/setup-workflow/templates/test/hook-timeout.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

// 滿載時 node 啟動就要數秒：太短會把「還沒開始跑」誤認成卡住。
const LIMIT = 8000;

function script(t, body) {
  const dir = mkdtempSync(join(realTmpdir(), 'hook-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'hook.mjs');
  writeFileSync(file, body);
  return file;
}

test('psTimeMs：macOS 與 Linux 的 ps -o time= 格式', () => {
  assert.deepEqual(['0:29.51', '00:00:29', '1-02:03:04', '  1:02.03\n'].map(psTimeMs), [29_510, 29_000, 93_784_000, 62_030]);
  assert.deepEqual(['', undefined, 'x'].map(psTimeMs), [NaN, NaN, NaN]);
});

test('逾時：一直用 CPU 的寫成迴圈不前進，不重跑', t => {
  const file = script(t, 'for (;;);');
  assert.throws(() => hookCpu(file, 'x', { timeout: LIMIT }), error => {
    assert.match(error.message, /內沒有結束（用了 \d+ms CPU：切字迴圈不前進/);
    assert.ok(error.cpuMs >= 300, `${error.cpuMs}`);
    return true;
  });
});

test('逾時：沒用 CPU 的重跑一次；還是卡住才丟錯，寫明不是切字迴圈', t => {
  const stuck = script(t, "import { appendFileSync } from 'node:fs'; appendFileSync(new URL('./runs', import.meta.url), 'x'); setInterval(() => {}, 1e6);");
  assert.throws(() => hookCpu(stuck, 'x', { timeout: LIMIT }), /用了 \d+ms CPU：卡住或排不到 CPU，不是切字迴圈/);
  const once = script(t, "import { existsSync, writeFileSync } from 'node:fs'; const mark = new URL('./ran', import.meta.url); if (existsSync(mark)) process.exit(2); writeFileSync(mark, ''); setInterval(() => {}, 1e6);");
  const result = hookCpu(once, 'x', { timeout: LIMIT });
  assert.equal(result.status, 2);
  assert.ok(result.cpu > 0);
});
