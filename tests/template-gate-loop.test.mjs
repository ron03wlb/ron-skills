// 範本測試裡佔住 slot 的 sh 迴圈要有出口（#917）：裸的 `while [ ! -e gate ]` 在 gate 沒寫或暫存目錄先被刪時永遠不結束，
// t.after 只殺 heavy-slot 的 node 行程，sh 子行程就變成孤兒一直輪詢。靜態：範本測試不再有裸迴圈；執行：gateLoop 在三種失敗路徑下都收得掉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { gateLoop, killGroup } from '../skills/engineering/setup-workflow/templates/test/gate-loop.mjs';

const templates = fileURLToPath(new URL('../skills/engineering/setup-workflow/templates/', import.meta.url));

test('範本 *.test.mjs 沒有裸的 `while [ ! -e` 迴圈', () => {
  const offenders = [];
  for (const name of readdirSync(templates).filter(n => n.endsWith('.test.mjs'))) {
    readFileSync(join(templates, name), 'utf8').split('\n').forEach((line, i) => {
      if (line.includes('while [ ! -e')) offenders.push(`${name}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, [], `改用 test/gate-loop.mjs 的 gateLoop：\n${offenders.join('\n')}`);
});

/** 行程還在跑：存在且不是殭屍（已終止、還沒被回收時 `process.kill(pid, 0)` 照樣成功，要看 ps 的狀態欄是不是 Z）。 */
function alive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  return !spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z');
}
async function waitFor(predicate, what, ms = 5000) {
  for (let waited = 0; waited < ms; waited += 25) { if (predicate()) return; await sleep(25); }
  assert.fail(`等不到：${what}`);
}

/** 經 heavy-slot 跑 gateLoop，等 sh 把 pid 寫出來；傳回 { child, dir, gate, pid, closed（heavy-slot 的 exit code）}。
 * expectLooping 為 false 時不斷言 sh 還在迴圈：上限很短時，測試讀到 pid 前它可能已正常結束。 */
async function holder(t, limitS, { expectLooping = true } = {}) {
  const dir = mkdtempSync(join(realTmpdir(), 'gate-loop-'));
  const gate = join(dir, 'release');
  // 不讀機器上真實的 slot 設定：鎖檔目錄換成暫存目錄，名額固定 1、不限 repo 名額。
  const env = { ...process.env, HEAVY_CHECK_DIR: join(dir, 'locks'), HEAVY_CHECK_SLOTS: '1', HEAVY_CHECK_REPO_SLOTS: '' };
  delete env.HEAVY_SLOT_HELD;
  const script = join(templates, 'heavy-slot.mjs');
  const child = spawn(...noDesktop(process.execPath, [script, 'run', '--label', 'gate-loop:hold', '--', 'sh', '-c', `echo $$ > ${dir}/sh.pid; ${gateLoop(gate, dir, limitS)}`]),
    { env, stdio: 'ignore', detached: true });
  t.after(() => { killGroup(child); rmSync(dir, { recursive: true, force: true }); });
  const closed = new Promise(resolve => child.on('close', resolve));
  const pidFile = join(dir, 'sh.pid');
  await waitFor(() => existsSync(pidFile) && /^\d+\n$/.test(readFileSync(pidFile, 'utf8')), 'sh 寫出 pid');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  if (expectLooping) assert.ok(alive(pid), 'sh 應在迴圈中');
  return { child, dir, gate, pid, closed };
}

test('gateLoop：暫存目錄被刪、gate 沒寫，sh 在 2 秒內自己結束', async t => {
  const { dir, pid } = await holder(t);
  rmSync(dir, { recursive: true, force: true });
  await waitFor(() => !alive(pid), 'sh 隨目錄消失而結束', 2000);
});

test('gateLoop：killGroup 殺整個程序群組，連 sh 一起消失', async t => {
  const { child, pid } = await holder(t);
  killGroup(child);
  await waitFor(() => !alive(pid), 'killGroup 後 sh 消失', 2000);
});

// #917 驗收「父程序異常結束時不會無限輪詢」：只殺 heavy-slot（不殺群組）時 sh 變成父程序為 1 的孤兒，gate 與目錄都還在，也要很快自己結束。
test('gateLoop：父程序被單獨殺掉、gate 與目錄都還在，sh 在 2 秒內自己結束', async t => {
  const { child, dir, gate, pid } = await holder(t);
  process.kill(child.pid, 'SIGKILL');
  await waitFor(() => !alive(pid), `父程序消失後 sh ${pid} 仍在輪詢`, 2000);
  assert.ok(existsSync(dir) && !existsSync(gate), '目錄仍在、gate 沒寫');
});

test('gateLoop：gate 與目錄都還在時，到輪詢上限自己結束', async t => {
  const { gate, dir, pid, closed } = await holder(t, 0.2, { expectLooping: false });
  assert.equal(await closed, 0, 'heavy-slot 照傳迴圈正常結束的 exit 0');
  assert.ok(!alive(pid), 'sh 在上限後結束');
  assert.ok(existsSync(dir) && !existsSync(gate), '目錄仍在、gate 沒寫');
  writeFileSync(gate, '');
});

// #917 重開：macOS 對只剩殭屍的程序群組（leader 已結束、還沒被 node 回收，其餘成員都已結束）送 kill(-pgid) 回 EPERM，Linux 回成功。
// killGroup 丟錯會讓 t.after 中止、之後註冊的清理全被略過（node:test 依註冊順序跑 after，一個丟錯其餘略過）。
test('killGroup：群組只剩還沒回收的殭屍 leader 時不丟錯', t => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', detached: true });
  t.after(() => child.kill('SIGKILL'));
  // 同步等待卡住事件迴圈，node 收不到 SIGCHLD、不回收：子行程結束後停在殭屍狀態。
  for (let i = 0; i < 100 && !spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z'); i++) spawnSync('sleep', ['0.05']);
  assert.doesNotThrow(() => killGroup(child));
});

/** 寫一個子 node --test 測試檔：照 land.test 的寫法經 heavy-slot 起 gateLoop 佔住 slot（detached、t.after killGroup 再刪目錄），
 * 把 sh 的 pid 寫到 pidFile 之後依 ending 結束：'fail' 斷言失敗、'timeout' 等到 node:test 逾時。 */
function fixture(dir, pidFile, ending) {
  const file = join(dir, `${ending}.test.mjs`);
  const helper = new URL('../skills/engineering/setup-workflow/templates/test/gate-loop.mjs', import.meta.url).href;
  writeFileSync(file, `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateLoop, killGroup } from ${JSON.stringify(helper)};
import { noDesktop } from ${JSON.stringify(new URL('../skills/engineering/setup-workflow/templates/test/no-desktop.mjs', import.meta.url).href)};

test(${JSON.stringify(ending)}, async t => {
  const slots = mkdtempSync(join(${JSON.stringify(dir)}, 'land-slots-'));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  const env = { ...process.env, HEAVY_CHECK_DIR: slots, HEAVY_CHECK_SLOTS: '1', HEAVY_CHECK_REPO_SLOTS: '' };
  delete env.HEAVY_SLOT_HELD;
  const gate = join(slots, 'release');
  const other = spawn(...noDesktop(process.execPath, [${JSON.stringify(join(templates, 'heavy-slot.mjs'))}, 'run', '--label', 'other:check', '--',
    'sh', '-c', 'echo $$ > ' + ${JSON.stringify(pidFile)} + '; ' + gateLoop(gate, slots)]), { env, stdio: 'ignore', detached: true });
  t.after(() => killGroup(other));
  for (let i = 0; i < 200 && !(existsSync(${JSON.stringify(pidFile)}) && /^\\d+\\n$/.test(readFileSync(${JSON.stringify(pidFile)}, 'utf8'))); i++) await sleep(25);
  ${ending === 'fail' ? "assert.fail('斷言失敗：release 沒寫');" : 'await new Promise(() => {});'}
});
`);
  return file;
}

for (const ending of ['fail', 'timeout']) {
  test(`gateLoop：測試以${ending === 'fail' ? '斷言失敗' : ' node:test 逾時'}結束後，它起的 sh 已結束`, async t => {
    const dir = mkdtempSync(join(realTmpdir(), 'gate-loop-end-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const pidFile = join(dir, 'sh.pid');
    // 外層 node:test 設的 NODE_TEST_CONTEXT 會讓子 node --test 不跑檔案，要拿掉。
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawn(process.execPath, ['--test', '--test-timeout=3000', fixture(dir, pidFile, ending)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => run.kill('SIGKILL'));
    let out = '';
    run.stdout.on('data', chunk => { out += chunk; });
    run.stderr.on('data', chunk => { out += chunk; });
    const code = await new Promise(resolve => run.on('close', resolve));
    assert.notEqual(code, 0, `子測試應失敗：${out}`);
    assert.match(out, ending === 'fail' ? /release 沒寫/ : /timed out/, out);
    assert.match(existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '', /^\d+\n$/, `sh 沒寫出 pid：${out}`);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* 已結束 */ } });
    await waitFor(() => !alive(pid), `子測試結束後 sh ${pid} 仍在輪詢`, 2000);
  });
}
