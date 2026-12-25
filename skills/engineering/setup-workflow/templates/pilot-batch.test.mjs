// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// close-nochange 的 STOP retro 偵測（#824）要 pilot-stop-retro.mjs 在旁邊；pilot-batch.mjs 只把它當選用檔，所以宣告在測試檔（#870）。
// copy-templates: requires pilot-stop-retro.mjs
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAST, fakeOrcaPrelude, orcaReplySource } from './test/fake-orca.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { parseBatch } from './pilot-probe.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-batch.mjs', import.meta.url));
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const HEADER = '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n';
// 空的 candidate 照 pilot-dispatch 寫成 `| |`。
const row = (n, state, candidate = '') => `| ${n} | issue/${n}-x | /w/issue-${n} | term_${n} | 2026-10-31T11:29:04+08:00 | 90m | ${state} |${candidate ? ` ${candidate} ` : ' '}|`;
const batchText = (key, current, rows) => `# batch ${key}\ncurrent: ${current}\nintegration: pilot/integration @ 48a566a\n\n${HEADER}${rows.join('\n')}\n`;

/** 只有 `.scratch/pilot/` 與給定 batch checkpoint 的 checkout（ORCA_CLI_COMMAND 預設清空：move 才不讀真的 Orca）；`run` 跑 pilot-batch，`read` 讀 batch 檔（不存在回 null）。 */
function fixture(t, batches, env = {}) {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pilot = join(dir, '.scratch/pilot');
  mkdirSync(pilot, { recursive: true });
  for (const [key, text] of Object.entries(batches)) writeFileSync(join(pilot, `batch-${key}.md`), text);
  // CLAUDE_CONFIG_DIR 指向空目錄：close-nochange 的 STOP retro 偵測（#824）不讀真的 transcript，stop 成員印 STOP_RETRO_SKIP no-transcript。
  const run = (...args) => spawnSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8', env: { ...process.env, ORCA_CLI_COMMAND: '', CLAUDE_CONFIG_DIR: join(dir, 'claude'), ...env } });
  const read = key => (existsSync(join(pilot, `batch-${key}.md`)) ? readFileSync(join(pilot, `batch-${key}.md`), 'utf8') : null);
  return { run, read, pilot, dir };
}

// d8f8c8fa 手抄過去的成員 state 還是 done，probe 下一輪印 STAGEABLE 124，又多一步改成 stop（#163）。
test('move --state stop：成員搬到 batch-<n>（表頭與成員行照抄、state stop、candidate 清空），舊行寫 moved batch-<n>', t => {
  const { run, read } = fixture(t, { '123-124': batchText('123-124', 'dispatched 2026-10-31T11:29:04+08:00', [row(123, 'done', A), row(124, 'done', B)]) });
  const result = run('move', '123-124', '124', '--state', 'stop');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'MOVED 123-124 124 batch-124\n');
  assert.equal(read('124'), batchText('124', 'dispatched 2026-10-31T11:29:04+08:00', [row(124, 'stop')]));
  assert.equal(read('123-124'), batchText('123-124', 'dispatched 2026-10-31T11:29:04+08:00', [row(123, 'done', A), row(124, 'moved batch-124', B)]));
});

// batch 133-134 兩個成員都搬走後只能手寫 `current: closed all members moved …`，前任寫的是 `closed not dispatchable …`（#163）。
test('最後一個成員搬走時舊 batch 的 current: 寫成 closed moved，結果行加 closed', t => {
  const { run, read } = fixture(t, { '133-134': batchText('133-134', 'dispatched 2026-10-31T11:29:04+08:00', [row(133, 'moved batch-133'), row(134, 'running')]) });
  const result = run('move', '133-134', '134');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'MOVED 133-134 134 batch-134 closed\n');
  assert.equal(read('134'), batchText('134', 'dispatched 2026-10-31T11:29:04+08:00', [row(134, 'running')]));
  assert.equal(read('133-134'), batchText('133-134', 'closed moved', [row(133, 'moved batch-133'), row(134, 'moved batch-134')]));
});

// batch 123-131 的兩個成員都由 pilot-dispatch --fresh 搬走，current: 卻還是 dispatched，status.md 一直列成開著（#205）。
test('move 重跑已做完的搬移：舊 batch 成員全是 moved 卻沒關時補寫 closed moved，結果行加 closed', t => {
  const stale = batchText('123-131', 'dispatched 2026-10-31T12:34:02+08:00', [row(123, 'moved batch-123'), row(131, 'moved batch-131')]);
  const { run, read } = fixture(t, { '123-131': stale, 123: batchText('123', 'dispatched 2026-10-31T13:00:00+08:00', [row(123, 'running')]) });
  const result = run('move', '123-131', '123');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'MOVED 123-131 123 batch-123 closed\n');
  assert.equal(read('123-131'), batchText('123-131', 'closed moved', [row(123, 'moved batch-123'), row(131, 'moved batch-131')]));
  assert.equal(read('123'), batchText('123', 'dispatched 2026-10-31T13:00:00+08:00', [row(123, 'running')]));
  assert.equal(run('move', '123-131', '123').stdout, 'MOVED 123-131 123 batch-123\n');
});

// #94 與 #123 改同一列：#94 已 done（candidate b0055d4），只能寫成 stop 並清掉 candidate，事實記錄失真（#163）。
test('park：done 成員搬到 batch-<n>，state 記 parked after #<m>、candidate 保留，表格下方記原因', t => {
  const { run, read } = fixture(t, { '88-94': batchText('88-94', 'dispatched 2026-10-31T13:57:05+08:00', [row(88, 'done', A), row(94, 'done', B)]) });
  const result = run('park', '88-94', '94', '--after', '123', '--reason', '與 #123 改 PILOT-STORE.md 同一列');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'MOVED 88-94 94 batch-94\n');
  const [table, note] = read('94').split(/\n(?=parked: )/);
  assert.equal(`${table}\n`, batchText('94', 'dispatched 2026-10-31T13:57:05+08:00', [row(94, 'parked after #123', B)]));
  assert.match(note, /^parked: after #123 \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d 與 #123 改 PILOT-STORE\.md 同一列\n$/);
  assert.equal(read('88-94'), batchText('88-94', 'dispatched 2026-10-31T13:57:05+08:00', [row(88, 'done', A), row(94, 'moved batch-94', B)]));
});

test('park 只收 done 成員；batch 只有它時就地改成 parked，unpark 改回 done 且 candidate 不動', t => {
  const { run, read } = fixture(t, {
    94: batchText('94', 'dispatched 2026-10-31T13:57:05+08:00', [row(94, 'done', B)]),
    '30-31': batchText('30-31', 'dispatched 2026-10-31T13:57:05+08:00', [row(30, 'stop'), row(31, 'done', A)]),
  });
  const refused = run('park', '30-31', '30', '--after', '31', '--reason', '等 #31');
  assert.equal(refused.status, 4);
  assert.equal(refused.stdout, 'STOP 30 state stop\n');
  assert.equal(read('30'), null);

  const parked = run('park', '94', '94', '--after', '123', '--reason', '等 #123');
  assert.equal(parked.status, 0, parked.stderr);
  assert.equal(parked.stdout, 'PARKED_MEMBER 94 after #123\n');
  assert.match(read('94'), /\| parked after #123 \| b{40} \|\nparked: after #123 \S+ 等 #123\n$/);

  const unparked = run('unpark', '94');
  assert.equal(unparked.status, 0, unparked.stderr);
  assert.equal(unparked.stdout, 'UNPARKED 94\n');
  assert.match(read('94'), /\| done \| b{40} \|\nparked: after #123 /);
  assert.equal(run('unpark', '94').stdout, 'STOP 94 state done\n');
});

// #469：`park 398 398 --after 344` 印 `STOP 398 state parked after #345`，只能先 unpark 再 park，中間成員是 done、Probe 會印 STAGEABLE。
test('park 已 parked 的成員就地改寫 --after 與原因，candidate 保留；同一行重跑不再寫；stop、running 仍 STOP', t => {
  const parked = `${batchText('398', 'dispatched 2026-11-20T10:00:00+08:00', [row(398, 'parked after #345', B)])}parked: after #345 2026-11-20T11:00:00+08:00 等 #345\n`;
  const { run, read } = fixture(t, {
    398: parked,
    40: batchText('40', 'dispatched 2026-11-20T10:00:00+08:00', [row(40, 'stop')]),
    41: batchText('41', 'dispatched 2026-11-20T10:00:00+08:00', [row(41, 'running')]),
  });
  const result = run('park', '398', '398', '--after', '344', '--reason', '改等 #344');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'PARKED_MEMBER 398 after #344 (was #345)\n');
  const [table, note] = read('398').split(/\n(?=parked: )/);
  assert.equal(`${table}\n`, batchText('398', 'dispatched 2026-11-20T10:00:00+08:00', [row(398, 'parked after #344', B)]));
  assert.match(note, /^parked: after #344 \S+ 改等 #344\n$/);
  const again = read('398');
  assert.equal(run('park', '398', '398', '--after', '344', '--reason', '改等 #344').stdout, 'PARKED_MEMBER 398 after #344\n');
  assert.equal(read('398'), again);
  for (const n of ['40', '41']) {
    const refused = run('park', n, n, '--after', '9', '--reason', '等 #9');
    assert.equal(refused.status, 4);
    assert.equal(refused.stdout, `STOP ${n} state ${n === '40' ? 'stop' : 'running'}\n`);
  }
});

// #482：原因是「要 fresh 重派」的成員，Probe 照樣印 UNPARK，unpark 再 stage 必然撞同一個整合衝突；--fresh 記在 state 讓 Probe 分得出來。
test('park --fresh 在 state 記 fresh（搬移與就地都是），重 park 可加上或拿掉', t => {
  const { run, read } = fixture(t, {
    '88-94': batchText('88-94', 'dispatched 2026-10-31T13:57:05+08:00', [row(88, 'done', A), row(94, 'done', B)]),
    95: batchText('95', 'dispatched 2026-10-31T13:57:05+08:00', [row(95, 'done', A)]),
  });
  const moved = run('park', '88-94', '94', '--after', '123', '--fresh', '--reason', '要 fresh 重派');
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(moved.stdout, 'MOVED 88-94 94 batch-94\n');
  assert.match(read('94'), /\| parked after #123 fresh \| b{40} \|\nparked: after #123 \S+ 要 fresh 重派\n$/);

  assert.equal(run('park', '95', '95', '--after', '123', '--reason', '等 #123', '--fresh').stdout, 'PARKED_MEMBER 95 after #123\n');
  assert.match(read('95'), /\| parked after #123 fresh \| a{40} \|\n/);
  assert.equal(run('park', '95', '95', '--after', '123', '--reason', '改成 unpark 就好').stdout, 'PARKED_MEMBER 95 after #123 (was #123)\n');
  assert.match(read('95'), /\| parked after #123 \| a{40} \|\nparked: after #123 \S+ 改成 unpark 就好\n$/);
  assert.equal(run('park', '95', '95', '--after', '123', '--fresh', '--fresh', '--reason', 'x').status, 2);
});

// 中斷在寫好新檔、還沒改舊行時，重跑同一行補完舊行；全部做完後重跑只再印一次結果。
test('move 重跑：補完舊行、已完成時照印同一行；目標檔已有別的內容或成員不在時 STOP 不動檔', t => {
  const { run, read } = fixture(t, {
    '1-2': batchText('1-2', 'dispatched 2026-10-31T11:29:04+08:00', [row(1, 'done', A), row(2, 'stop')]),
    2: batchText('2', 'dispatched 2026-10-31T11:29:04+08:00', [row(2, 'stop')]),
    '3-4': batchText('3-4', 'dispatched 2026-10-31T11:29:04+08:00', [row(3, 'done', A), row(4, 'stop')]),
    4: batchText('4', 'closed', [row(5, 'done', A)]),
  });
  assert.equal(run('move', '1-2', '2', '--state', 'stop').stdout, 'MOVED 1-2 2 batch-2\n');
  assert.equal(read('1-2'), batchText('1-2', 'dispatched 2026-10-31T11:29:04+08:00', [row(1, 'done', A), row(2, 'moved batch-2')]));
  assert.equal(run('move', '1-2', '2', '--state', 'stop').stdout, 'MOVED 1-2 2 batch-2\n');
  assert.equal(read('2'), batchText('2', 'dispatched 2026-10-31T11:29:04+08:00', [row(2, 'stop')]));

  const before = read('3-4');
  for (const [args, stop] of [
    [['move', '3-4', '4'], 'STOP 4 target batch-4.md'],
    [['move', '3-4', '9'], 'STOP 9 rows 0'],
    [['move', '3-4', '3-4'], null],
    [['move', '4', '4'], 'STOP 4 same-batch'],
    [['move', '7-8', '7'], 'STOP 7-8 missing'],
  ]) {
    const result = run(...args);
    if (stop === null) assert.equal(result.status, 2, args.join(' '));
    else {
      assert.equal(result.status, 4, args.join(' '));
      assert.equal(result.stdout, `${stop}\n`);
    }
  }
  assert.equal(read('3-4'), before);
});

test('用法錯誤 exit 2：--state 只收 stop，park 要 --after 與一行沒有 | 的 --reason', t => {
  const { run } = fixture(t, { '1-2': batchText('1-2', 'dispatched x', [row(1, 'done', A), row(2, 'done', A)]) });
  for (const args of [
    ['move', '1-2', '2', '--state', 'done'],
    ['park', '1-2', '2', '--reason', '等'],
    ['park', '1-2', '2', '--after', '2', '--reason', '等'],
    ['park', '1-2', '2', '--after', '1', '--reason', 'a | b'],
    ['park', '1-2', '2', '--after', '1', '--reason', 'a\nb'],
    ['unpark'],
    ['nope'],
  ]) assert.equal(run(...args).status, 2, args.join(' '));
});

// review：中斷在寫好新檔、還沒改舊行時，probe --apply 可能已經改了新檔的列；重跑只補舊行，不能用舊列蓋回去。
test('move 重跑時目標檔已有這個成員就不重寫目標檔', t => {
  const { run, read } = fixture(t, {
    '53-55': batchText('53-55', 'dispatched 2026-10-31T11:29:04+08:00', [row(53, 'done', A), row(55, 'running')]),
    55: `${batchText('55', 'dispatched 2026-10-31T11:29:04+08:00', [row(55, 'done', B)])}regression: ${B} exit 0\n`,
  });
  const result = run('move', '53-55', '55');
  assert.equal(result.stdout, 'MOVED 53-55 55 batch-55\n');
  assert.equal(read('55'), `${batchText('55', 'dispatched 2026-10-31T11:29:04+08:00', [row(55, 'done', B)])}regression: ${B} exit 0\n`);
  assert.match(read('53-55'), /\| 55 \|.*\| moved batch-55 \|/);
});

// review：batch-<n> 還有別的成員時就地 park，probe 會印 MOVE <n> <n>，move 又是 same-batch，沒有指令能解開。
test('park 的 <key> 是 <n> 但 batch 還有別的成員時 STOP 不動檔', t => {
  const text = batchText('94', 'dispatched 2026-10-31T13:57:05+08:00', [row(94, 'done', A), row(95, 'done', B)]);
  const { run, read } = fixture(t, { 94: text });
  const result = run('park', '94', '94', '--after', '123', '--reason', '等 #123');
  assert.equal(result.status, 4);
  assert.equal(result.stdout, 'STOP 94 members 2\n');
  assert.equal(read('94'), text);
});

// #345：coordinator 的 probe --apply 與手動 pilot-batch 同時讀改寫同一份 checkpoint，後寫的整檔蓋掉先寫的（spay2 679ce48fd）。
const holdLock = (file, pid = process.pid) => writeFileSync(`${file}.lock`, `pid=${pid} at=2026-11-21T00:00:00.000Z test\n`);

test('鎖被占用時 move 等持鎖者寫完才讀，兩邊的修改都留著', async t => {
  const { read, pilot, dir } = fixture(t, { '123-124': batchText('123-124', 'dispatched 2026-10-31T11:29:04+08:00', [row(123, 'running'), row(124, 'done', B)]) });
  const file = join(pilot, 'batch-123-124.md');
  holdLock(file);
  const child = spawn('node', [SCRIPT, dir, 'move', '123-124', '124', '--state', 'stop'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const exited = once(child, 'exit');
  await sleep(1000);
  assert.equal(child.exitCode, null, '持鎖期間 move 不該已結束');
  // 持鎖者（例如 probe --apply）以它開頭讀到的內容寫回 123 的結果，再放鎖。
  writeFileSync(file, batchText('123-124', 'dispatched 2026-10-31T11:29:04+08:00', [row(123, 'done', A), row(124, 'done', B)]));
  rmSync(`${file}.lock`);
  const [code] = await exited;
  assert.equal(code, 0);
  assert.equal(stdout, 'MOVED 123-124 124 batch-124\n');
  assert.equal(read('123-124'), batchText('123-124', 'dispatched 2026-10-31T11:29:04+08:00', [row(123, 'done', A), row(124, 'moved batch-124', B)]));
  assert.equal(existsSync(`${file}.lock`), false);
});

test('持鎖 pid 已不存在時搶回殘留鎖照常寫入', t => {
  const { run, read, pilot } = fixture(t, { '123-124': batchText('123-124', 'dispatched 2026-10-31T11:29:04+08:00', [row(123, 'running'), row(124, 'done', B)]) });
  const dead = spawnSync('node', ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  holdLock(join(pilot, 'batch-123-124.md'), dead);
  holdLock(join(pilot, 'batch-124.md'), dead);
  const result = run('move', '123-124', '124');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'MOVED 123-124 124 batch-124\n');
  assert.match(read('123-124'), /\| 124 \|.*\| moved batch-124 \|/);
  assert.equal(existsSync(join(pilot, 'batch-123-124.md.lock')), false);
  assert.equal(existsSync(join(pilot, 'batch-124.md.lock')), false);
});

test('持鎖 pid 還活著、等到逾時就印 CHECKPOINT_LOCKED、exit 3，檔案與鎖都不動', t => {
  const text = batchText('94', 'dispatched 2026-10-31T13:57:05+08:00', [row(94, 'parked after #123', A)]);
  const { read, pilot, dir } = fixture(t, { 94: text });
  const file = join(pilot, 'batch-94.md');
  holdLock(file);
  // 鎖齡一小時：pid 還活著就不論鎖齡都等，不當成殘留鎖。
  const hourAgo = new Date(Date.now() - 3600 * 1000);
  utimesSync(`${file}.lock`, hourAgo, hourAgo);
  const result = spawnSync('node', [SCRIPT, dir, 'unpark', '94'], { encoding: 'utf8', env: { ...process.env, PILOT_STORE_LOCK_TIMEOUT_MS: '300' } });
  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout, `CHECKPOINT_LOCKED ${file}.lock pid=${process.pid} at=2026-11-21T00:00:00.000Z test\n`);
  assert.equal(read('94'), text);
  assert.equal(readFileSync(`${file}.lock`, 'utf8'), `pid=${process.pid} at=2026-11-21T00:00:00.000Z test\n`);
});

test('鎖檔讀不出 pid、超過 2 秒時當成殘留鎖搶回；不到 2 秒時照樣等', t => {
  const text = batchText('94', 'dispatched 2026-10-31T13:57:05+08:00', [row(94, 'parked after #123', A)]);
  const { read, pilot, dir } = fixture(t, { 94: text });
  const lock = join(pilot, 'batch-94.md.lock');
  writeFileSync(lock, '');
  const fresh = spawnSync('node', [SCRIPT, dir, 'unpark', '94'], { encoding: 'utf8', env: { ...process.env, PILOT_STORE_LOCK_TIMEOUT_MS: '300' } });
  assert.equal(fresh.status, 3, fresh.stdout + fresh.stderr);
  assert.equal(read('94'), text);
  const old = new Date(Date.now() - 5000);
  utimesSync(lock, old, old);
  const result = spawnSync('node', [SCRIPT, dir, 'unpark', '94'], { encoding: 'utf8', env: { ...process.env, PILOT_STORE_LOCK_TIMEOUT_MS: '300' } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, 'UNPARKED 94\n');
  assert.equal(existsSync(lock), false);
});

// resume（#356、#325 第 1 項）：請停下的 worker 繼續原本只能 terminal send＋sed 改列；started 沒重設，Probe 印假的 STUCK；
// 畫面殘留的舊結果行又被 probe --apply 寫回。
// 假 Orca：`screens` 是 handle → `terminal read` 的 tail；`send` 收下的文字之後以 `> <text>` 出現在畫面上（orca-session-send 以此確認送達）；
// `reject` 時 send 回 accepted false；`<orca.log>.mutate`（JSON `{ file, text }`）存在時，send 把 text 寫進 file 一次（模擬送出時列被改）。每次呼叫記進 orca.log。
function orcaFixture(t, batches, { screens = {}, reject = false } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-batch-orca-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const log = join(temp, 'orca.log');
  writeFileSync(log, '');
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
${fakeOrcaPrelude(log)}
const [, b] = process.argv.slice(2);
${orcaReplySource()}
const screens = ${JSON.stringify(screens)};
const sentFile = ${JSON.stringify(log)} + '.sent';
const sent = fs.existsSync(sentFile) ? fs.readFileSync(sentFile, 'utf8').split('\\n').filter(Boolean) : [];
if (!screens[arg('--terminal')]) { fail('terminal_handle_stale'); process.exit(1); }
if (b === 'wait') reply('wait', { wait: { satisfied: true } });
else if (b === 'send') {
  if (!${reject}) fs.appendFileSync(sentFile, arg('--text') + '\\n');
  const mutate = ${JSON.stringify(log)} + '.mutate';
  if (fs.existsSync(mutate)) { const { file, text } = JSON.parse(fs.readFileSync(mutate, 'utf8')); fs.writeFileSync(file, text); fs.rmSync(mutate); }
  reply('send', { send: { accepted: ${!reject} } });
}
else reply('read', { terminal: { status: 'running', tail: [...screens[arg('--terminal')], ...sent.map(text => '> ' + text)], draft: '' } });
`);
  chmodSync(cli, 0o755);
  const fx = fixture(t, batches, { ORCA_CLI_COMMAND: cli, ...FAST });
  const sends = () => readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('terminal send '));
  return { ...fx, log, sends };
}

const OLD_STOP = 'STOP 234 decision pilot-close 與兩個 git 步驟偏離待 Operator 決定';
const rowAt = text => n => text.split('\n').find(line => line.startsWith(`| ${n} |`));

test('resume：stop 列改回 running、清 candidate、started 設為現在，記下畫面最後一個結果行，送出 --note', t => {
  const { run, read, sends } = orcaFixture(t, { 234: batchText('234', 'dispatched 2026-11-16T10:00:00+08:00', [row(234, 'stop')]) }, {
    screens: { term_234: ['● 報告', `│ ${OLD_STOP}      │`, '╰──────╯', '❯'] },
  });
  const before = Date.now();
  const result = run('resume', '234', '234', '--note', 'G18 選 A，照 A 繼續');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'RESUMED 234 234\n');
  const text = read('234');
  const cells = rowAt(text)(234).split('|').map(cell => cell.trim());
  assert.equal(cells[7], 'running');
  assert.equal(cells[8], '');
  assert.ok(Date.parse(cells[5]) >= before - 1000, cells[5]);
  assert.match(text, new RegExp(`\\nresumed: #234 \\S+ ${OLD_STOP}\\n$`));
  assert.deepEqual(sends().map(line => line.includes('--text G18 選 A，照 A 繼續 --enter')), [true]);
  // 其他行不動：只有成員列變了、多了 resumed 行。
  const old = batchText('234', 'dispatched 2026-11-16T10:00:00+08:00', [row(234, 'stop')]).split('\n');
  assert.deepEqual(text.split('\n').filter(line => !old.includes(line)).map(line => line.slice(0, 9)), ['| 234 | i', 'resumed: ']);
});

test('resume：done 列清掉舊 SHA；畫面沒有結果行時記 -', t => {
  const { run, read } = orcaFixture(t, { '318-319': batchText('318-319', 'dispatched 2026-11-18T10:00:00+08:00', [row(318, 'done', A), row(319, 'done', B)]) }, {
    screens: { term_319: [`DONE 319 ${B}`, '❯'], term_318: ['❯'] },
  });
  assert.equal(run('resume', '318-319', '319', '--note', '請先合入 pilot/integration').stdout, 'RESUMED 318-319 319\n');
  assert.equal(run('resume', '318-319', '318', '--note', '請重跑').stdout, 'RESUMED 318-319 318\n');
  const text = read('318-319');
  assert.match(rowAt(text)(319), /\| running \| \|$/);
  assert.match(rowAt(text)(318), /\| running \| \|$/);
  assert.match(text, new RegExp(`\\nresumed: #319 \\S+ DONE 319 ${B}\\nresumed: #318 \\S+ -\\n$`));
});

test('resume：不是 stop／done 的列、不存在的成員印 STOP <n> state <state>，不送出、不改檔；送不出時 STOP <n> send，不改檔', t => {
  const batches = { '5-6': batchText('5-6', 'dispatched 2026-11-18T10:00:00+08:00', [row(5, 'running'), row(6, 'parked after #4', A)]) };
  const { run, read, sends } = orcaFixture(t, batches, { screens: { term_5: ['❯'], term_6: ['❯'] } });
  for (const [n, state] of [['5', 'running'], ['6', 'parked after #4'], ['7', 'missing']]) {
    const result = run('resume', '5-6', n, '--note', '繼續');
    assert.equal(result.status, 4, result.stderr);
    assert.equal(result.stdout, `STOP ${n} state ${state}\n`);
  }
  assert.equal(run('resume', '9', '9', '--note', '繼續').stdout, 'STOP 9 missing\n');
  assert.deepEqual(sends(), []);
  assert.equal(read('5-6'), batches['5-6']);
  const stopped = { 7: batchText('7', 'dispatched 2026-11-18T10:00:00+08:00', [row(7, 'stop')]) };
  const rejected = orcaFixture(t, stopped, { screens: { term_7: ['STOP 7 decision x', '❯'] }, reject: true });
  const result = rejected.run('resume', '7', '7', '--note', '繼續');
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, 'STOP 7 send term_7\n');
  assert.equal(rejected.read('7'), stopped[7]);
  const stale = orcaFixture(t, stopped, { screens: {} });
  assert.match(stale.run('resume', '7', '7', '--note', '繼續').stdout, /^STOP 7 orca terminal_handle_stale\n$/);
  assert.equal(stale.read('7'), stopped[7]);
});

test('resume：送達後鎖內重檢發現列已變，印 STOP <n> delivered state <state>（與送出前的 STOP <n> state 區分），不改檔', t => {
  const stopped = batchText('7', 'dispatched 2026-11-18T10:00:00+08:00', [row(7, 'stop')]);
  const changed = batchText('7', 'dispatched 2026-11-18T10:00:00+08:00', [row(7, 'running')]);
  const { run, read, pilot, log, sends } = orcaFixture(t, { 7: stopped }, { screens: { term_7: ['STOP 7 decision x', '❯'] } });
  writeFileSync(`${log}.mutate`, JSON.stringify({ file: join(pilot, 'batch-7.md'), text: changed }));
  const result = run('resume', '7', '7', '--note', '繼續');
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, 'STOP 7 delivered state running\n');
  assert.equal(sends().length, 1);
  assert.equal(read('7'), changed);
});

test('resume 用法錯誤 exit 2：要 --note 一行文字；沒有 ORCA_CLI_COMMAND', t => {
  const { run } = orcaFixture(t, { 7: batchText('7', 'dispatched 2026-11-18T10:00:00+08:00', [row(7, 'stop')]) }, { screens: { term_7: ['❯'] } });
  assert.equal(run('resume', '7', '7').status, 2);
  assert.equal(run('resume', '7', '7', '--note', '  ').status, 2);
  assert.equal(run('resume', '7', '7', '--note', 'a\nb').status, 2);
  const plain = fixture(t, { 7: batchText('7', 'dispatched 2026-11-18T10:00:00+08:00', [row(7, 'stop')]) }, { ORCA_CLI_COMMAND: '' });
  assert.equal(plain.run('resume', '7', '7', '--note', '繼續').status, 2);
});

// accept（#338 第 1 項、#356 留言）：coordinator 代決 STOP decision、採用 worker 已回報的候選時，只能 sed 手改列（investing batch-372），
// 或重派一個 worker 只為交付已驗過的 candidate（#347 的 f688405）。
function gitFixture(t, batches) {
  return withGit(fixture(t, batches));
}

/** 在 fixture 的 checkout 開 git：main 一個 commit，`issue/372-x` 多一個；head 是分支 HEAD、base 是 main。 */
function withGit(fx) {
  const git = (...args) => spawnSync('git', ['-C', fx.dir, ...args], { encoding: 'utf8', env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) }).stdout.trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  git('branch', 'issue/372-x');
  git('checkout', '-q', 'issue/372-x');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'candidate');
  git('checkout', '-q', 'main');
  return { ...fx, head: git('rev-parse', 'issue/372-x'), base: git('rev-parse', 'main') };
}

test('accept：running 或 stop 成員、SHA 是成員分支的 HEAD 時寫 done＋完整 SHA，印 ACCEPTED', t => {
  for (const state of ['running', 'stop']) {
    const { run, read, head } = gitFixture(t, { 372: batchText('372', 'dispatched 2026-11-19T10:00:00+08:00', [row(372, state)]) });
    const result = run('accept', '372', '372', head.slice(0, 7));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `ACCEPTED 372 372 ${head}\n`);
    assert.equal(read('372'), batchText('372', 'dispatched 2026-11-19T10:00:00+08:00', [row(372, 'done', head)]));
  }
});

test('accept：SHA 不是分支 HEAD、分支不存在、成員不是 running／stop 時 STOP，不改檔', t => {
  const batches = { '372-373': batchText('372-373', 'dispatched 2026-11-19T10:00:00+08:00', [row(372, 'stop'), row(373, 'stop'), row(374, 'done', A)]) };
  const { run, read, head, base } = gitFixture(t, batches);
  let result = run('accept', '372-373', '372', base);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, `STOP 372 sha ${head}\n`);
  assert.equal(run('accept', '372-373', '373', base).stdout, 'STOP 373 sha missing\n');
  assert.equal(run('accept', '372-373', '374', head).stdout, 'STOP 374 state done\n');
  assert.equal(run('accept', '372-373', '375', head).stdout, 'STOP 375 state missing\n');
  assert.equal(read('372-373'), batches['372-373']);
  assert.equal(run('accept', '372-373', '372').status, 2);
  assert.equal(run('accept', '372-373', '372', 'xyz').status, 2);
});

// investing#709（#740）：候選 876a84dd 已 done，Operator 在 gate 後於同一分支補 commit efacecf9，accept 印 STOP state done、move 印 same-batch，只能 sed 手改。
/** gitFixture 再在 `issue/372-x` 補一個 commit（gate 之後的後代），另開與舊 candidate 分岔的 `issue/373-x`；old 是補之前的分支 HEAD。 */
function descendantFixture(t, rows) {
  const fx = gitFixture(t, {});
  const git = (...args) => spawnSync('git', ['-C', fx.dir, ...args], { encoding: 'utf8', env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) }).stdout.trim();
  const commit = (branch, message) => {
    git('checkout', '-q', branch);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message);
    git('checkout', '-q', 'main');
    return git('rev-parse', branch);
  };
  const old = fx.head;
  git('branch', 'issue/373-x', 'main');
  const fork = commit('issue/373-x', 'fork');
  const head = commit('issue/372-x', 'after gate');
  const text = batchText('372-373', 'dispatched 2026-11-19T10:00:00+08:00', rows({ old, fork, head }));
  writeFileSync(join(fx.pilot, 'batch-372-373.md'), text);
  return { ...fx, old, fork, head, text };
}

test('accept：done 成員、新 SHA 是分支 HEAD 且是舊 candidate 的後代時換成新完整 SHA、state 仍 done，印 (was <old>)', t => {
  const { run, read, old, head } = descendantFixture(t, ({ old }) => [row(372, 'done', old), row(373, 'stop')]);
  const result = run('accept', '372-373', '372', head.slice(0, 8));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `ACCEPTED 372-373 372 ${head} (was ${old})\n`);
  assert.equal(read('372-373'), batchText('372-373', 'dispatched 2026-11-19T10:00:00+08:00', [row(372, 'done', head), row(373, 'stop')]));
});

test('accept：done 成員的新 SHA 不是舊 candidate 的後代、不是分支 HEAD 時照舊 STOP，不改檔', t => {
  // 373 的舊 candidate 是 372 的舊 HEAD，分支 issue/373-x 從 main 分岔：HEAD 不是它的後代。
  const { run, read, old, fork, head, text } = descendantFixture(t, ({ old }) => [row(372, 'done', old), row(373, 'done', old)]);
  let result = run('accept', '372-373', '373', fork);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, 'STOP 373 state done\n');
  result = run('accept', '372-373', '372', old);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, `STOP 372 sha ${head}\n`);
  assert.equal(read('372-373'), text);
});

// review（#356 P2）：resume 後的 running 成員被 move 搬走時，resumed 行要跟著到新檔，Probe 才不會在新檔讀回畫面上的舊結果行。
test('move 把成員最後一行 resumed 帶到新檔；別的成員的 resumed 行不帶', t => {
  const text = `${batchText('5-6', 'dispatched 2026-11-18T10:00:00+08:00', [row(5, 'running'), row(6, 'running')])}resumed: #6 2026-11-18T11:00:00+08:00 STOP 6 old\nresumed: #5 2026-11-18T11:00:00+08:00 STOP 5 older\nresumed: #5 2026-11-18T12:00:00+08:00 DONE 5 ${A}\n`;
  const { run, read } = fixture(t, { '5-6': text });
  assert.equal(run('move', '5-6', '5').stdout, 'MOVED 5-6 5 batch-5\n');
  assert.equal(read('5'), `${batchText('5', 'dispatched 2026-11-18T10:00:00+08:00', [row(5, 'running')])}resumed: #5 2026-11-18T12:00:00+08:00 DONE 5 ${A}\n`);
});

// #502：成員的 postland 行（pilot-watch 記下的 POSTLAND 指令）跟著成員搬，否則 park 之後落地的 batch 不會印 POSTLAND_PENDING。
test('move 把成員的每一行 postland 帶到新檔；別的成員的 postland 行不帶', t => {
  const text = `${batchText('5-6', 'dispatched 2026-11-18T10:00:00+08:00', [row(5, 'running'), row(6, 'running')])}postland: #6 echo six\npostland: #5 make sync\npostland: #5 echo b\n`;
  const { run, read } = fixture(t, { '5-6': text });
  assert.equal(run('move', '5-6', '5').stdout, 'MOVED 5-6 5 batch-5\n');
  assert.equal(read('5'), `${batchText('5', 'dispatched 2026-11-18T10:00:00+08:00', [row(5, 'running')])}postland: #5 make sync\npostland: #5 echo b\n`);
});

// investing#549 第 1 項（#437）：watcher 已印 DONE 538 <sha>、Probe 還沒寫回時 move 530 538，新列仍是 running，pilot-land 538 印 STOP member 538 running。
test('move：running 成員畫面已有 DONE <n> <sha>、sha 是分支 HEAD 時新列寫 done＋完整 SHA，先印 APPLIED', t => {
  const batches = { '371-372': batchText('371-372', 'dispatched 2026-11-19T10:00:00+08:00', [row(371, 'running'), row(372, 'running')]) };
  const fx = orcaFixture(t, batches, { screens: { term_372: ['● 報告', '│ DONE 372 PLACEHOLDER │', '❯'], term_371: ['❯'] } });
  const { head } = withGit(fx);
  // 畫面上的 sha 要在 withGit 之後才知道：重寫假 Orca 的 screens 太繞，改寫 orca 腳本裡的佔位字。
  const cli = readFileSync(join(fx.log, '../orca'), 'utf8');
  writeFileSync(join(fx.log, '../orca'), cli.replace('PLACEHOLDER', head.slice(0, 7)));
  const result = fx.run('move', '371-372', '372');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `APPLIED 372 done ${head}\nMOVED 371-372 372 batch-372\n`);
  assert.equal(fx.read('372'), batchText('372', 'dispatched 2026-11-19T10:00:00+08:00', [row(372, 'done', head)]));
  assert.equal(fx.read('371-372'), batchText('371-372', 'dispatched 2026-11-19T10:00:00+08:00', [row(371, 'running'), row(372, 'moved batch-372')]));
});

test('move：畫面 DONE 的 sha 不是分支 HEAD 時 STOP <n> unapplied-result，不動檔；STOP 結果行寫成 stop；resume 記下的舊結果行不算', t => {
  const batches = {
    '371-372': batchText('371-372', 'dispatched 2026-11-19T10:00:00+08:00', [row(371, 'running'), row(372, 'running')]),
    '5-6': `${batchText('5-6', 'dispatched 2026-11-18T10:00:00+08:00', [row(5, 'running'), row(6, 'running')])}resumed: #6 2026-11-18T11:00:00+08:00 STOP 6 old\n`,
  };
  const fx = orcaFixture(t, batches, { screens: { term_372: [`DONE 372 ${A}`, '❯'], term_5: ['STOP 5 decision x', '❯'], term_6: ['STOP 6 old', '❯'] } });
  withGit(fx);
  const result = fx.run('move', '371-372', '372');
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, `STOP 372 unapplied-result DONE 372 ${A}\n`);
  assert.equal(fx.read('371-372'), batches['371-372']);
  assert.equal(fx.read('372'), null);
  assert.equal(fx.run('move', '5-6', '5').stdout, 'APPLIED 5 stop\nMOVED 5-6 5 batch-5\n');
  assert.match(fx.read('5'), /\| 5 \| .*\| stop \| \|\n/);
  assert.equal(fx.run('move', '5-6', '6').stdout, 'MOVED 5-6 6 batch-6 closed\n');
  assert.match(fx.read('6'), /\| 6 \| .*\| running \| \|\n/);
});

test('move：讀不到畫面時照舊搬成 running、stderr 印 WARN move；--state stop 不讀畫面', t => {
  const batches = { '371-372': batchText('371-372', 'dispatched 2026-11-19T10:00:00+08:00', [row(371, 'running'), row(372, 'running')]) };
  const fx = orcaFixture(t, batches, { screens: { term_371: [`DONE 371 ${A}`, '❯'] } });
  const result = fx.run('move', '371-372', '372');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'MOVED 371-372 372 batch-372\n');
  assert.match(result.stderr, /^WARN move 372 orca terminal_handle_stale$/m);
  assert.match(fx.read('372'), /\| running \| \|\n/);
  assert.equal(fx.run('move', '371-372', '371', '--state', 'stop').stdout, 'MOVED 371-372 371 batch-371 closed\n');
  assert.match(fx.read('371'), /\| stop \| \|\n/);
  assert.equal(readFileSync(fx.log, 'utf8').split('\n').filter(line => line.includes('--terminal term_371')).length, 0);
});

// investing retro 1201b（#744）：#515 結論無 diff、coordinator 以 consumer 的結案指令關掉 Issue，手改那列成 stop 後 probe 不印 STAGEABLE 515，只能手刪那列。
test('close-nochange：stop 或 done 成員改成 moved nochange、其他格與其他成員不動，印 CLOSED_NOCHANGE；重跑不寫檔、同樣成功', t => {
  const before = batchText('515-662', 'dispatched 2026-12-01T10:00:00+08:00', [row(515, 'stop'), row(662, 'done', A)]);
  const { run, read, pilot } = fixture(t, { '515-662': before });
  const result = run('close-nochange', '515-662', '515');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'STOP_RETRO_SKIP 515 no-transcript\nCLOSED_NOCHANGE 515-662 515\n');
  const after = batchText('515-662', 'dispatched 2026-12-01T10:00:00+08:00', [row(515, 'moved nochange'), row(662, 'done', A)]);
  assert.equal(read('515-662'), after);
  const file = join(pilot, 'batch-515-662.md');
  utimesSync(file, new Date(0), new Date(0));
  const again = run('close-nochange', '515-662', '515');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, 'CLOSED_NOCHANGE 515-662 515\n');
  assert.equal(read('515-662'), after);
  assert.equal(statSync(file).mtimeMs, 0);
  // done 成員（worker 印了 DONE，候選卻沒有 diff）也收，candidate 格不動。
  const done = fixture(t, { '700-701': batchText('700-701', 'dispatched 2026-12-01T10:00:00+08:00', [row(700, 'done', B), row(701, 'done', A)]) });
  assert.equal(done.run('close-nochange', '700-701', '700').stdout, 'CLOSED_NOCHANGE 700-701 700\n');
  assert.equal(done.read('700-701'), batchText('700-701', 'dispatched 2026-12-01T10:00:00+08:00', [row(700, 'moved nochange', B), row(701, 'done', A)]));
});

test('close-nochange：batch 只有這個成員時 current: 寫成 closed moved', t => {
  const { run, read } = fixture(t, { 515: batchText('515', 'dispatched 2026-12-01T10:00:00+08:00', [row(515, 'stop')]) });
  const result = run('close-nochange', '515', '515');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'STOP_RETRO_SKIP 515 no-transcript\nCLOSED_NOCHANGE 515 515 closed\n');
  assert.equal(read('515'), batchText('515', 'closed moved', [row(515, 'moved nochange')]));
});

test('close-nochange：running、parked、已移走、不存在、重複列與沒有 batch 檔時 STOP、exit 4，檔案不動；用法錯誤 exit 2', t => {
  const text = batchText('515-662', 'dispatched 2026-12-01T10:00:00+08:00', [row(515, 'running'), row(662, 'done', A), row(663, 'parked after #662', B), row(664, 'moved batch-664'), row(665, 'stop'), row(665, 'stop')]);
  const { run, read } = fixture(t, { '515-662': text });
  for (const [n, line] of [['515', 'STOP 515 state running'], ['663', 'STOP 663 state parked after #662'], ['664', 'STOP 664 state moved batch-664'], ['999', 'STOP 999 state missing'], ['665', 'STOP 665 rows 2']]) {
    const result = run('close-nochange', '515-662', n);
    assert.equal(result.status, 4, `${n}: ${result.stdout}${result.stderr}`);
    assert.equal(result.stdout, `${line}\n`);
  }
  assert.equal(read('515-662'), text);
  const missing = run('close-nochange', '700', '700');
  assert.equal(missing.status, 4);
  assert.equal(missing.stdout, 'STOP 700 missing\n');
  assert.equal(run('close-nochange', '515-662').status, 2);
  assert.equal(run('close-nochange', '515-662', '515', 'extra').status, 2);
});

// 下游專案同步時發現：`hold 7 7` 後 `close-nochange 7 7` 留下 `held: #7`，指向已收尾的成員。
test('close-nochange：一併刪掉該成員的 held 行，別的成員的 held 不動；重跑時刪掉殘留的 held', t => {
  const held = n => `held: #${n} 2026-12-02T10:00:00+08:00 暫緩\n`;
  const { run, read } = fixture(t, { '7-8': `${batchText('7-8', 'dispatched 2026-12-02T09:00:00+08:00', [row(7, 'stop'), row(8, 'stop')])}${held(7)}${held(8)}` });
  const result = run('close-nochange', '7-8', '7');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'STOP_RETRO_SKIP 7 no-transcript\nCLOSED_NOCHANGE 7-8 7\n');
  assert.equal(read('7-8'), `${batchText('7-8', 'dispatched 2026-12-02T09:00:00+08:00', [row(7, 'moved nochange'), row(8, 'stop')])}${held(8)}`);
  const stale = fixture(t, { 9: `${batchText('9', 'closed moved', [row(9, 'moved nochange')])}${held(9)}` });
  assert.equal(stale.run('close-nochange', '9', '9').stdout, 'CLOSED_NOCHANGE 9 9\n');
  assert.equal(stale.read('9'), batchText('9', 'closed moved', [row(9, 'moved nochange')]));
});

// #765（investing retro 1202a）：停在暫緩、資料的 stop 成員，blocker 全關後 Probe 每輪印 UNBLOCKED；hold 記下原因，unhold 清除。
const HELD = (n, reason) => `held: #${n} 2026-12-02T10:00:00+08:00 ${reason}\n`;

test('hold：stop 成員在表格下方記一行 held，印 HELD_MEMBER；再 hold 覆寫同一行；unhold 刪掉，沒有時不寫檔', t => {
  const text = `${batchText('412-413', 'dispatched 2026-12-02T09:00:00+08:00', [row(412, 'stop', A), row(413, 'stop')])}${HELD(413, '別的成員')}`;
  const { run, read, pilot } = fixture(t, { '412-413': text });
  const held = run('hold', '412-413', '412', '--reason', '缺月營收資料');
  assert.equal(held.status, 0, held.stderr);
  assert.equal(held.stdout, 'HELD_MEMBER 412 缺月營收資料\n');
  assert.equal(read('412-413').replace(/(held: #412) \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d /, '$1 T '), `${text}held: #412 T 缺月營收資料\n`);

  assert.equal(run('hold', '412-413', '412', '--reason', 'G96 暫緩').stdout, 'HELD_MEMBER 412 G96 暫緩\n');
  assert.equal(read('412-413').match(/^held: /gm).length, 2);
  assert.match(read('412-413'), /\nheld: #412 \S+ G96 暫緩\n$/);

  const unheld = run('unhold', '412-413', '412');
  assert.equal(unheld.status, 0, unheld.stderr);
  assert.equal(unheld.stdout, 'UNHELD 412\n');
  assert.equal(read('412-413'), text);
  utimesSync(join(pilot, 'batch-412-413.md'), 1, 1);
  assert.equal(run('unhold', '412-413', '412').stdout, 'UNHELD 412\n');
  assert.equal(statSync(join(pilot, 'batch-412-413.md')).mtimeMs, 1000);
});

test('hold：不是 stop、done 的成員、不存在的成員、沒有 batch 檔時 STOP、exit 4，不改檔；--reason 不合法與多餘參數 exit 2', t => {
  const text = batchText('5-6', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'running'), row(6, 'done', A)]);
  const { run, read } = fixture(t, { '5-6': text });
  for (const [args, stop] of [
    [['hold', '5-6', '5', '--reason', 'x'], 'STOP 5 state running\n'],
    [['hold', '5-6', '7', '--reason', 'x'], 'STOP 7 state missing\n'],
    [['hold', '9', '9', '--reason', 'x'], 'STOP 9 missing\n'],
    [['unhold', '5-6', '7'], 'STOP 7 state missing\n'],
    [['unhold', '9', '9'], 'STOP 9 missing\n'],
  ]) {
    const result = run(...args);
    assert.equal(result.stdout, stop, args.join(' '));
    assert.equal(result.status, 4);
  }
  for (const args of [
    ['hold', '5-6', '5'], ['hold', '5-6', '5', '--reason', ' '], ['hold', '5-6', '5', '--reason', 'a\nb'], ['hold', '5-6', '5', '--reason', 'a   b'],
    ['hold', '5-6', '5', '--reason', 'a|b'], ['hold', '5-6', '5', '--reason', 'a\rheld: #6 t b'], ['hold', '5-6', '5', '--reason', 'a\u2028b'], ['hold', '5-6', 'x', '--reason', 'a'], ['unhold', '5-6'], ['unhold', '5-6', '5', 'extra'],
  ]) assert.equal(run(...args).status, 2, JSON.stringify(args));
  assert.equal(read('5-6'), text);
});

test('hold：理由以空格開頭時照樣生效，move 帶得走、unhold 刪得掉', t => {
  const { run, read } = fixture(t, { '5-6': batchText('5-6', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'stop'), row(6, 'stop')]) });
  assert.equal(run('hold', '5-6', '5', '--reason', ' 缺資料').status, 0);
  assert.equal(run('move', '5-6', '5').status, 0);
  assert.match(read('5'), /^held: #5 \S+ +缺資料$/m);
  assert.equal(run('unhold', '5', '5').stdout, 'UNHELD 5\n');
  assert.doesNotMatch(read('5'), /^held: /m);
});

test('move 把 stop 成員的 held 行帶到新檔、從舊檔移除；別的成員的不動', t => {
  const { run, read } = fixture(t, { '5-6': `${batchText('5-6', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'stop'), row(6, 'stop')])}${HELD(5, '缺資料')}${HELD(6, '暫緩')}` });
  assert.equal(run('move', '5-6', '5').stdout, 'MOVED 5-6 5 batch-5\n');
  assert.equal(read('5'), `${batchText('5', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'stop')])}${HELD(5, '缺資料')}`);
  assert.equal(read('5-6'), `${batchText('5-6', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'moved batch-5'), row(6, 'stop')])}${HELD(6, '暫緩')}`);
});

test('accept 與 resume 讓成員離開 stop 時移除它的 held 行', t => {
  const held = `${batchText('372', 'dispatched 2026-12-02T09:00:00+08:00', [row(372, 'stop')])}${HELD(372, '暫緩')}`;
  const git = gitFixture(t, { 372: held });
  assert.equal(git.run('accept', '372', '372', git.head).status, 0);
  assert.equal(git.read('372'), batchText('372', 'dispatched 2026-12-02T09:00:00+08:00', [row(372, 'done', git.head)]));

  const orca = orcaFixture(t, { 234: `${batchText('234', 'dispatched 2026-12-02T09:00:00+08:00', [row(234, 'stop')])}${HELD(234, '暫緩')}` }, { screens: { term_234: [OLD_STOP, '❯'] } });
  assert.equal(orca.run('resume', '234', '234', '--note', '繼續').stdout, 'RESUMED 234 234\n');
  assert.doesNotMatch(orca.read('234'), /^held: /m);
});

// rehandle、gone（#994，investing#1048）：重開機後分頁 handle 全部換掉，只能手改 checkpoint 的 handle 與 state，帳本也沒跟著改。
// `tabs` 是 handle → `{ tail, status, at }`（at 是分頁所在的 worktree，給了才列進 terminal list），不在表裡的 handle 回 terminal_handle_stale；
// tail 是 null 時讀取失敗（Orca 暫時不能用）。checkout 是有一個 commit 的 git repo，目錄名（帳本的 repo 名稱）是 `app`。
// 選用檔用 join 組路徑：`new URL` 的引數會被當成相依帶進 consumer（lib/template-refs.mjs，#870）。
const PILOT_DISPATCH = join(import.meta.dirname, 'pilot-dispatch.mjs');
const AGENT = ['❯', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
const SHELL = ['ron@NB:~/w$ '];
function staleFixture(t, batches, tabs, ledgerRows = [], { hooks = [], extraEnv = {} } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-batch-stale-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, 'app');
  const tree = join(temp, 'tree');
  const pilot = join(dir, '.scratch/pilot');
  mkdirSync(pilot, { recursive: true });
  mkdirSync(tree);
  for (const args of [['init', '-q', '-b', 'main'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'], ['branch', 'pilot/integration']]) {
    assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0);
  }
  for (const [key, text] of Object.entries(batches)) writeFileSync(join(pilot, `batch-${key}.md`), text.replaceAll('<tree>', tree));
  const ledger = join(temp, 'workers.tsv');
  writeFileSync(ledger, ledgerRows.map(([repo, n]) => `${repo}\t${n}\t${new Date().toISOString()}\n`).join(''));
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
${fakeOrcaPrelude()}
const [a, b] = process.argv.slice(2);
${orcaReplySource()}
const tabs = ${JSON.stringify(tabs).replaceAll('<tree>', tree)};
const sentFile = ${JSON.stringify(join(temp, 'sent'))};
if (a === 'worktree') { reply('worktree-list'); process.exit(0); }
if (b === 'list') { const terminals = Object.entries(tabs).filter(([, tab]) => tab.at).map(([handle, tab]) => ({ handle, worktreePath: tab.at })); reply('list', { terminals, totalCount: terminals.length }); process.exit(0); }
// on 的第 at 次讀取（從 1 起）先把 text 寫進 file，或建出目錄 dir：模擬等 Orca 期間別人改了狀態。hang 時不回應。 tail 是該次起的畫面，fail 是該次起回的錯誤碼。
const hooks = ${JSON.stringify(hooks).replaceAll('<tree>', tree).replaceAll('<pilot>', pilot)};
if (b === 'read') {
  const countFile = ${JSON.stringify(join(temp, 'reads-'))} + arg('--terminal');
  const at = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
  fs.writeFileSync(countFile, String(at));
  for (const hook of hooks.filter(hook => hook.on === arg('--terminal') && hook.at === at)) {
    if (hook.dir) fs.mkdirSync(hook.dir, { recursive: true });
    if (hook.file) { fs.mkdirSync(require('path').dirname(hook.file), { recursive: true }); fs.writeFileSync(hook.file, hook.text ?? fs.readFileSync(hook.file, 'utf8').replace(...hook.replace)); }
  }
}
const tab = tabs[arg('--terminal')];
if (b === 'read') {
  const at = Number(fs.readFileSync(${JSON.stringify(join(temp, 'reads-'))} + arg('--terminal'), 'utf8'));
  for (const hook of hooks.filter(hook => hook.on === arg('--terminal') && at >= hook.at)) {
    if (hook.tail) tab.tail = hook.tail;
    if (hook.fail) { fail(hook.fail); process.exit(1); }
  }
}
if (tab?.hang) { setInterval(() => {}, 1000); return; }
if (!tab) { fail('terminal_handle_stale'); process.exit(1); }
if (tab.tail === null) { process.stderr.write('Unable to locate Orca.exe\\n'); process.exit(1); }
if (b === 'wait') reply('wait', { wait: { satisfied: true } });
else if (b === 'send') { fs.appendFileSync(sentFile, arg('--text') + '\\n'); reply('send'); }
else reply('read', { terminal: { status: tab.status ?? 'running', tail: [...(fs.existsSync(sentFile) ? fs.readFileSync(sentFile, 'utf8').split('\\n').filter(Boolean).map(text => '> ' + text) : []), ...tab.tail], draft: '' } });
`);
  chmodSync(cli, 0o755);
  // 假 gh 一律失敗：接著派工只看容量那幾行，不碰真的 tracker。
  mkdirSync(join(temp, 'bin'));
  writeFileSync(join(temp, 'bin/gh'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(temp, 'bin/gh'), 0o755);
  const env = { ...process.env, ...FAST, PATH: `${join(temp, 'bin')}:${process.env.PATH}`, ORCA_CLI_COMMAND: cli, PILOT_BATCH_ORCA_MS: '60000', PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '3', CLAUDE_CONFIG_DIR: join(temp, 'claude'), ...extraEnv };
  const run = (...args) => spawnSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8', env, timeout: 30000 });
  const dispatch = (...args) => spawnSync('node', [PILOT_DISPATCH, ...args], { encoding: 'utf8', env, cwd: dir });
  const read = key => readFileSync(join(pilot, `batch-${key}.md`), 'utf8');
  const counts = () => readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => line.split('\t').slice(0, 2).join('='));
  return { run, dispatch, read, counts, dir, tree, pilot };
}
const staleRow = (n, { worktree = `/nonexistent/issue-${n}`, state = 'running', handle = `term_${n}` } = {}) => row(n, state).replace(`/w/issue-${n}`, worktree).replace(`term_${n}`, handle);
const AT = 'dispatched 2026-12-23T10:00:00+08:00';
/** #996 換了 handle（旁邊有空 shell），#997 照常在跑，#998 的分頁已結束；帳本記的是舊數字。 */
const moved = (state = 'running') => [
  { 996: batchText('996', AT, [staleRow(996, { worktree: '<tree>', state })]), '997-998': batchText('997-998', AT, [row(997, 'running'), row(998, 'running')]) },
  { term_shell: { tail: SHELL, at: '<tree>' }, term_new: { tail: AGENT, at: '<tree>' }, term_997: { tail: AGENT }, term_998: { tail: ['Bye!'], status: 'exited' } },
  [['app', 3], ['other', 1]],
];

test('rehandle：同一 worktree 的 agent 分頁換進該列、記 rehandled 行、帳本是整個 repo 的在跑數；接著 resume 送得到新分頁', t => {
  const { run, read, counts } = staleFixture(t, ...moved());
  const result = run('rehandle', '996', '996', 'term_new');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, 'REHANDLED 996 996 term_996 -> term_new\nREPORTED app 2 3/3\n');
  assert.match(read('996'), /\| term_new \| 2026-10-31T11:29:04\+08:00 \| 90m \| running \|/);
  assert.match(read('996'), /\nrehandled: #996 \S+ term_996 -> term_new\n$/);
  assert.deepEqual(counts(), ['app=2', 'other=1']);
  assert.equal(run('resume', '996', '996', '--note', '重開機，請繼續').stdout, 'RESUMED 996 996\n');
  assert.ok(!read('996').includes('rehandled:'), read('996'));
  assert.equal(run('resume', '996', '996', '--note', '再一次').stdout, 'STOP 996 state running\n');
});

test('rehandle：stop 列不帶 handle 時取唯一的 agent 分頁，state 不變', t => {
  const { run, read } = staleFixture(t, ...moved('stop'));
  assert.match(run('rehandle', '996', '996').stdout, /^REHANDLED 996 996 term_996 -> term_new\n/);
  assert.match(read('996'), /\| term_new \|.*\| stop \|/);
});

test('rehandle 後的 running 列：move 帶走 rehandled 行；新分頁已有結果行時 resume 停下，不把它記成舊結果', t => {
  const [batches, tabs, ledger] = moved();
  tabs.term_new.tail = ['STOP 996 decision x', ...AGENT];
  const { run, read } = staleFixture(t, { '995-996': batches[996].replace('# batch 996', '# batch 995-996') }, tabs, ledger);
  assert.equal(run('rehandle', '995-996', '996').status, 0);
  assert.equal(run('resume', '995-996', '996', '--note', 'x').stdout, 'STOP 996 unapplied-result STOP 996 decision x\n');
  run('move', '995-996', '996');
  assert.match(read('996'), /\nrehandled: #996 /);
});

test('rehandle 分不出來或條件不成立時 STOP，checkpoint 與帳本都不變', t => {
  const cases = [
    [{ term_a: { tail: AGENT, at: '<tree>' }, term_b: { tail: AGENT, at: '<tree>' } }, [], 'STOP 996 many-agents term_a=agent term_b=agent'],
    [{ term_a: { tail: AGENT, at: '<tree>' }, term_b: { tail: AGENT, at: '<tree>' } }, ['term_a'], 'STOP 996 many-agents term_a=agent term_b=agent'],
    [{ term_shell: { tail: SHELL, at: '<tree>' } }, ['term_shell'], 'STOP 996 no-agent term_shell=shell'],
    [{ term_shell: { tail: SHELL, at: '<tree>' }, term_new: { tail: AGENT, at: '<tree>' } }, ['term_shell'], 'STOP 996 agent term_new'],
    [{ term_996: { tail: AGENT, at: '<tree>' } }, [], 'STOP 996 handle-live term_996'],
    [{ term_996: { tail: null } }, [], 'STOP 996 orca Unable to locate Orca.exe'],
  ];
  for (const [tabs, args, stop] of cases) {
    const { run, read, counts } = staleFixture(t, { 996: moved()[0][996] }, tabs, [['app', 3]]);
    const before = read('996');
    const result = run('rehandle', '996', '996', ...args);
    assert.equal(result.stdout, `${stop}\n`);
    assert.equal(result.status, 4, result.stderr);
    assert.equal(read('996'), before);
    assert.deepEqual(counts(), ['app=3']);
  }
  const gone = staleFixture(t, { 946: batchText('946', AT, [staleRow(946)]) }, {});
  assert.equal(gone.run('rehandle', '946', '946').stdout, 'STOP 946 worktree gone /nonexistent/issue-946\n');
});

/** #946 的 worktree 已不在、#997 在跑；帳本連別的 repo 剛好滿。 */
const goneFixture = t => staleFixture(t,
  { 946: batchText('946', AT, [staleRow(946)]), 997: batchText('997', AT, [row(997, 'running')]) },
  { term_997: { tail: AGENT } }, [['app', 2], ['other', 1]]);

test('gone：worktree 已不在的列改成 stop、帳本是其餘在跑的成員數', t => {
  const { run, read, counts } = goneFixture(t);
  const result = run('gone', '946', '946');
  assert.equal(result.stdout, 'GONE 946 946\nREPORTED app 1 2/3\n', result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('946'), batchText('946', AT, [staleRow(946, { state: 'stop' })]));
  assert.deepEqual(counts(), ['app=1', 'other=1']);
});

// pilot-dispatch.mjs 是選用檔：宣告成 requires 會把它的相依帶進只要 pilot-probe 的 repo（#870），所以缺檔時跳過；正本目錄（templates/）不跳過，缺了就是紅。
const NO_DISPATCH = basename(import.meta.dirname) !== 'templates' && !existsSync(PILOT_DISPATCH) && '同目錄沒有 pilot-dispatch.mjs（選用檔）';
test('gone 之後緊接著 pilot-dispatch.mjs --capacity 不印 STOP capacity，中間不必跑 Probe', { skip: NO_DISPATCH }, t => {
  const { run, dispatch } = goneFixture(t);
  assert.match(dispatch('990', '990:x', '--capacity').stdout, /^STOP capacity 4\/3 app=2 other=1 \+1 → node scripts\/pilot-capacity\.mjs wait 1$/m);
  assert.equal(run('gone', '946', '946').status, 0);
  const next = dispatch('990', '990:x', '--capacity').stdout;
  assert.doesNotMatch(next, /STOP capacity/);
  assert.match(next, /^CAPACITY ok 3\/3$/m);
});

test('gone：req-<n> 的 `-` 列也收', t => {
  const text = batchText('req-5', AT, [staleRow(5)]).replace('| 5 |', '| - |');
  const { run, read } = staleFixture(t, { 'req-5': text }, {});
  assert.match(run('gone', 'req-5', 'req-5').stdout, /^GONE req-5 req-5\n/);
  assert.match(read('req-5'), /^\| - \|.*\| stop \|/m);
});

test('gone：worktree 還在、handle 仍有效、讀不到、已存下結果、不是 running 時 STOP，checkpoint 與帳本都不變', t => {
  const cases = [
    [{ worktree: '<tree>' }, {}, 'STOP 946 worktree present <tree>'],
    [{}, { term_946: { tail: AGENT } }, 'STOP 946 handle-live term_946'],
    [{}, { term_946: { tail: null } }, 'STOP 946 orca Unable to locate Orca.exe'],
    [{ state: 'done' }, {}, 'STOP 946 state done'],
    [{ worktree: 'issue-946' }, {}, 'STOP 946 worktree unknown issue-946'],
    [{}, {}, 'STOP 946 unapplied-result STOP decision x', 'STOP 946 decision x'],
  ];
  for (const [cells, tabs, stop, saved] of cases) {
    const { run, read, counts, tree, pilot } = staleFixture(t, { 946: batchText('946', AT, [staleRow(946, cells)]) }, tabs, [['app', 3]]);
    if (saved) {
      mkdirSync(join(pilot, 'results'));
      writeFileSync(join(pilot, 'results/term_946'), `${new Date().toISOString()} ${saved}\n`);
    }
    const before = read('946');
    const result = run('gone', '946', '946');
    assert.equal(result.stdout, `${stop.replace('<tree>', tree)}\n`);
    assert.equal(result.status, 4, result.stderr);
    assert.equal(read('946'), before);
    assert.deepEqual(counts(), ['app=3']);
  }
});

// review 1（#994）：等 Orca 期間 watch 存下結果、worktree 被重建、列被改寫時，要在最後一次讀取之後重驗，不能照等待前的值寫。
test('gone、rehandle：最後一次讀 Orca 期間出現結果、worktree 重建或列的 state 改變時 STOP，不改檔', t => {
  const at = new Date().toISOString();
  const back = join(realTmpdir(), `pilot-batch-back-${process.pid}`);
  t.after(() => rmSync(back, { recursive: true, force: true }));
  const text = batchText('946', AT, [staleRow(946, { worktree: back })]);
  const result = staleFixture(t, { 946: text }, {}, [], { hooks: [{ on: 'term_946', at: 1, file: '<pilot>/results/term_946', text: `${at} DONE 946 ${A}\n` }] });
  assert.equal(result.run('gone', '946', '946').stdout, `STOP 946 unapplied-result DONE ${A}\n`);
  assert.equal(result.read('946'), text);
  const rebuilt = staleFixture(t, { 946: text }, {}, [], { hooks: [{ on: 'term_946', at: 1, dir: back }] });
  assert.equal(rebuilt.run('gone', '946', '946').stdout, `STOP 946 worktree present ${back}\n`);
  assert.equal(rebuilt.read('946'), text);
  const [batches, tabs, ledger] = moved();
  const late = staleFixture(t, batches, tabs, ledger, { hooks: [{ on: 'term_new', at: 2, file: '<pilot>/results/term_996', text: `${at} DONE 996 ${A}\n` }] });
  assert.equal(late.run('rehandle', '996', '996').stdout, `STOP 996 unapplied-result DONE ${A}\n`);
  const changed = staleFixture(t, batches, tabs, ledger, { hooks: [{ on: 'term_new', at: 1, file: '<pilot>/batch-996.md', replace: ['| running |', '| done |'] }] });
  assert.equal(changed.run('rehandle', '996', '996').stdout, 'STOP 996 changed\n');
  assert.ok(!changed.read('996').includes('term_new'));
});

// review 2（#994）：剛換過 handle 的 running 列 resume 時，watch 存下或 Probe 寫回的結果不能被蓋掉。
test('resume 剛換過 handle 的 running 列：已存下的結果 STOP、不送；送出期間列變成 done 或存下結果時 STOP delivered，不改檔', t => {
  const at = () => new Date().toISOString();
  const [batches, tabs, ledger] = moved();
  const rehandled = hooks => {
    const fx = staleFixture(t, { 996: batches[996].replace('term_996', 'term_new') + 'rehandled: #996 2026-12-23T10:00:00+08:00 term_996 -> term_new\n' }, tabs, ledger, { hooks });
    return { ...fx, resume: () => fx.run('resume', '996', '996', '--note', '繼續').stdout, sent: () => existsSync(join(fx.dir, '../sent')) };
  };
  const saved = rehandled([]);
  mkdirSync(join(saved.pilot, 'results'));
  writeFileSync(join(saved.pilot, 'results/term_new'), `${at()} DONE 996 ${A}\n`);
  assert.equal(saved.resume(), `STOP 996 unapplied-result DONE ${A}\n`);
  assert.equal(saved.sent(), false);
  // resume 讀畫面、累積輸出各一次，送出前讀一次輸出與 draft；第 4 次讀取起 note 已送出、在確認送達。
  const applied = rehandled([{ on: 'term_new', at: 4, file: '<pilot>/batch-996.md', replace: ['| running | |', `| done | ${A} |`] }]);
  assert.equal(applied.resume(), 'STOP 996 delivered state done\n');
  assert.match(applied.read('996'), new RegExp(`\\| done \\| ${A} \\|`));
  const late = rehandled([{ on: 'term_new', at: 4, file: '<pilot>/results/term_new', text: `${at()} DONE 996 ${A}\n` }]);
  assert.equal(late.resume(), `STOP 996 delivered unapplied-result DONE ${A}\n`);
  assert.ok(late.read('996').includes('rehandled:'));
});

// fresh-994：resume 等 Orca 期間（讀畫面、讀累積輸出、等 TUI 就緒、讀 draft）列變成別的 state 或換了 handle 時 note 不送；送出後才變時 STOP delivered。
test('resume 等待期間列被改寫：送出前 STOP、不送；送出後 STOP delivered；都不改列、不清 rehandled 行', t => {
  const [, tabs, ledger] = moved();
  const cases = [
    ['running', ['| running |', '| done |'], 'state done'],
    ['running', ['| term_new |', '| term_newer |'], 'state running'],
    ['stop', ['| stop |', '| done |'], 'state done'],
    ['stop', ['| term_new |', '| term_newer |'], 'changed'],
    ['done', ['| done |', '| stop |'], 'state stop'],
    ['done', ['| term_new |', '| term_newer |'], 'changed'],
  ];
  const seen = [];
  for (const [state, replace, cause] of cases) {
    // 1 讀畫面、2 讀累積輸出、3 送出前讀輸出與 draft（在等 TUI 就緒之後）、4 確認送達：第 3 次之後直接送，中間不再等 Orca，draft 才不會過期。
    for (const at of [1, 2, 3, 4]) {
      const text = moved(state)[0][996].replace('term_996', 'term_new') + 'rehandled: #996 2026-12-23T10:00:00+08:00 term_996 -> term_new\n';
      const fx = staleFixture(t, { 996: text }, tabs, ledger, { hooks: [{ on: 'term_new', at, file: '<pilot>/batch-996.md', replace }] });
      const { stdout, status } = fx.run('resume', '996', '996', '--note', '繼續');
      const sent = existsSync(join(fx.dir, '../sent'));
      seen.push([state, replace[1], at, stdout, status, sent, fx.read('996') === text.replace('<tree>', fx.tree).replace(...replace)]);
      assert.deepEqual(seen.at(-1), [state, replace[1], at, `STOP 996 ${at === 4 ? 'delivered ' : ''}${cause}\n`, 4, at === 4, true]);
    }
  }
});

test('resume：note 已送出、確認送達失敗時列已換 handle，仍印 STOP delivered', t => {
  const [, tabs, ledger] = moved();
  const text = moved('stop')[0][996].replace('term_996', 'term_new');
  const { run, read } = staleFixture(t, { 996: text }, tabs, ledger, { hooks: [{ on: 'term_new', at: 4, file: '<pilot>/batch-996.md', replace: ['term_new', 'term_newer'], fail: 'terminal_handle_stale' }] });
  assert.equal(run('resume', '996', '996', '--note', '繼續').stdout, 'STOP 996 delivered changed\n');
  assert.ok(read('996').includes('term_newer'));
});

test('resume 剛換過 handle 的 running 列：等 TUI 就緒期間畫面出現結果行時 STOP unapplied-result，不送', t => {
  const [batches, tabs, ledger] = moved();
  const text = batches[996].replace('term_996', 'term_new') + 'rehandled: #996 2026-12-23T10:00:00+08:00 term_996 -> term_new\n';
  const fx = staleFixture(t, { 996: text }, tabs, ledger, { hooks: [{ on: 'term_new', at: 3, tail: [`DONE 996 ${A}`, ...AGENT] }] });
  assert.equal(fx.run('resume', '996', '996', '--note', '繼續').stdout, `STOP 996 unapplied-result DONE 996 ${A}\n`);
  assert.equal(existsSync(join(fx.dir, '../sent')), false);
});

// 換 handle 兩次（第二次在別的 checkpoint 行之後）：重跑只看最後一筆 rehandled，和 resume 同一個解析。
test('rehandle 重跑：有多筆 rehandled 行時取最後一筆', t => {
  const [batches, tabs, ledger] = moved();
  const text = batches[996].replace('term_996', 'term_new') + ['term_a -> term_b', 'term_b -> term_new'].map(pair => `rehandled: #996 2026-12-23T10:00:00+08:00 ${pair}\n`).join('');
  const { run } = staleFixture(t, { 996: text }, tabs, ledger);
  assert.match(run('rehandle', '996', '996').stdout, /^REHANDLED 996 996 term_b -> term_new\n/);
});

test('gone、rehandle：帳本寫不進去時 exit 1，修好後重跑同一行補寫帳本、不再改列', t => {
  for (const [args, first] of [[['gone', '946', '946'], 'GONE 946 946\n'], [['rehandle', '996', '996', 'term_new'], 'REHANDLED 996 996 term_996 -> term_new\n']]) {
    const [batches, tabs] = moved();
    const { run, read, counts, dir } = staleFixture(t, { ...batches, 946: batchText('946', AT, [staleRow(946)]) }, tabs, [['app', 9]]);
    const lock = join(dir, '../workers.tsv');
    renameSync(lock, `${lock}.aside`);
    mkdirSync(lock);
    const failed = run(...args);
    assert.equal(failed.stdout, first);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /^WARN capacity-report /m);
    rmSync(lock, { recursive: true });
    renameSync(`${lock}.aside`, lock);
    const key = args[1];
    const before = read(key);
    const again = run(...args);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(again.stdout.startsWith(`${first}REPORTED app `), again.stdout);
    assert.equal(read(key), before);
    assert.notDeepEqual(counts(), ['app=9']);
  }
});

test('重數帳本期間別的成員以同一個 handle 被 resume：照新的一輪算在跑', t => {
  const text = batchText('997', AT, [row(997, 'running')]);
  const { run, counts } = staleFixture(t, { 946: batchText('946', AT, [staleRow(946)]), 997: text }, { term_997: { tail: ['STOP 997 decision x', ...AGENT] } }, [['app', 2]],
    { hooks: [{ on: 'term_997', at: 1, file: '<pilot>/batch-997.md', text: text.replace('2026-10-31T11:29:04+08:00', '2026-12-23T11:00:00+08:00') + 'resumed: #997 2026-12-23T11:00:00+08:00 STOP 997 decision x\n' }] });
  run('gone', '946', '946');
  assert.deepEqual(counts(), ['app=1']);
});

test('gone：重數帳本期間 watch 存下別的成員的結果，不算在跑', t => {
  const { run, counts } = staleFixture(t, { 946: batchText('946', AT, [staleRow(946)]), 997: batchText('997', AT, [row(997, 'running')]) }, {}, [['app', 2]],
    { hooks: [{ on: 'term_997', at: 1, file: '<pilot>/results/term_997', text: `${new Date().toISOString()} STOP 997 decision x\n` }] });
  run('gone', '946', '946');
  assert.deepEqual(counts(), ['app=0']);
});

test('gone：重數帳本時別的成員的分頁讀不回來，到上限就照在跑計入，帳本照樣更新', t => {
  const { run, counts } = staleFixture(t, { 946: batchText('946', AT, [staleRow(946)]), 997: batchText('997', AT, [row(997, 'running')]) },
    { term_997: { hang: true } }, [['app', 2]], { extraEnv: { PILOT_BATCH_COUNT_MS: '1500' } });
  assert.equal(run('gone', '946', '946').stdout, 'GONE 946 946\nREPORTED app 1 1/3\n');
  assert.deepEqual(counts(), ['app=1']);
});

test('req-<n>：rehandle 之後 resume 送得到，resumed 行記下舊結果', t => {
  const text = batchText('req-5', AT, [staleRow(5, { worktree: '<tree>', state: 'stop' })]).replace('| 5 |', '| - |');
  const { run, read } = staleFixture(t, { 'req-5': text }, { term_new: { tail: ['STOP req-5 decision x', ...AGENT], at: '<tree>' } });
  assert.match(run('rehandle', 'req-5', 'req-5').stdout, /^REHANDLED req-5 req-5 term_5 -> term_new\n/);
  assert.equal(run('resume', 'req-5', 'req-5', '--note', '繼續').stdout, 'RESUMED req-5 req-5\n');
  assert.match(read('req-5'), /\nresumed: #req-5 \S+ STOP req-5 decision x\n$/);
  assert.equal(parseBatch(read('req-5')).members[0].resumed, 'STOP req-5 decision x');
});

test('rehandle、gone 用法錯誤 exit 2：缺參數、多參數、沒有 ORCA_CLI_COMMAND', t => {
  const { run } = staleFixture(t, {}, {});
  for (const args of [['gone', '946'], ['gone', '946', '946', 'x'], ['rehandle', '996'], ['rehandle', '996', '996', 'a', 'b'], ['rehandle', '996', '996', 'a|b']]) assert.equal(run(...args).status, 2, args.join(' '));
  const plain = fixture(t, {});
  assert.equal(plain.run('gone', '946', '946').status, 2);
  assert.equal(plain.run('rehandle', '996', '996').status, 2);
});

// #1059：gate 的答案是「可以，但先改某處」、或等人決定整合順序的 done 成員，原本只能寫在交接紀錄裡，Probe 照印 STAGEABLE。
test('hold 收 done 成員；accept 新候選、park 之後那一行移除，move 帶著走', t => {
  const { run, read, pilot } = fixture(t, { '5-6': batchText('5-6', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'done', A), row(6, 'done', B)]) });
  assert.equal(run('hold', '5-6', '6', '--reason', '先改兩行').stdout, 'HELD_MEMBER 6 先改兩行\n');
  assert.match(read('5-6'), /^held: #6 \S+ 先改兩行$/m);
  assert.equal(run('move', '5-6', '6').stdout, 'MOVED 5-6 6 batch-6\n');
  assert.doesNotMatch(read('5-6'), /^held:/m);
  assert.match(read('6'), /^held: #6 \S+ 先改兩行$/m);
  assert.equal(run('park', '6', '6', '--after', '5', '--reason', '等 #5').stdout, 'PARKED_MEMBER 6 after #5\n');
  assert.doesNotMatch(read('6'), /^held:/m);
  assert.ok(existsSync(join(pilot, 'batch-6.md')));
});

// #1053：合併後才能做的驗收沒有地方記，PR body 寫 Closes、pilot-close 一律關單。
test('keep-open 寫唯一一行、move 帶著走；allow-close 連 kept-open 一起刪、沒有時不寫檔；closed 的 batch 不收', t => {
  const { run, read, pilot } = fixture(t, { '5-6': batchText('5-6', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'done', A), row(6, 'done', B)]), 8: batchText('8', 'closed', [row(8, 'done', A)]) });
  run('keep-open', '5-6', '6', '--reason', 'x');
  assert.equal(run('keep-open', '5-6', '6', '--reason', '等 main 的 CI').stdout, 'KEEP_OPEN 6 等 main 的 CI\n');
  assert.equal(read('5-6').match(/^keep-open: /gm).length, 1);
  run('move', '5-6', '6');
  assert.doesNotMatch(read('5-6'), /^keep-open:/m);
  assert.match(read('6'), /^keep-open: #6 \S+ 等 main 的 CI$/m);
  writeFileSync(join(pilot, 'batch-6.md'), `${read('6')}kept-open: 2026-12-25T00:00:00Z\n`);
  assert.equal(run('allow-close', '6', '6').stdout, 'ALLOW_CLOSE 6\n');
  assert.doesNotMatch(read('6'), /open:/);
  utimesSync(join(pilot, 'batch-6.md'), 1, 1);
  assert.equal(run('allow-close', '6', '6').stdout, 'ALLOW_CLOSE 6\n');
  assert.equal(statSync(join(pilot, 'batch-6.md')).mtimeMs, 1000);
  assert.equal(run('keep-open', '8', '8', '--reason', 'x').stdout, 'STOP 8 current closed\n');
  assert.equal(run('keep-open', '5-6', '6', '--reason', 'x').stdout, 'STOP 6 state moved batch-6\n');
  assert.equal(run('allow-close', '5-6', '7').stdout, 'STOP 7 state missing\n');
  assert.equal(run('keep-open', '5-6', '5').status, 2);
});

/** 在 fixture 的 checkout 建 git repo 與成員分支：`files` 是 { <n>: { <檔>: <內容> } }，每個分支從同一個 base 開出。 */
function branches({ dir }, files) {
  const git = (...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'same.txt'), 'base\n');
  writeFileSync(join(dir, '.gitignore'), '.scratch/\nclaude/\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  for (const [n, contents] of Object.entries(files)) {
    git('switch', '-qc', `issue/${n}-x`, 'main');
    for (const [path, text] of Object.entries(contents)) writeFileSync(join(dir, path), text);
    git('add', '.');
    git('commit', '-qm', n);
  }
  git('switch', '-q', 'main');
}

// #1070：八張已完成的單各跑一次完整 Regression；併成一批只跑一次，沒過再 move 拆回去。
test('join：done 成員併進另一個 batch（列與附註照抄），舊 batch 關閉；重跑印同一行；move 拆回原本的檔並重開', t => {
  const f = fixture(t, { 5: batchText('5', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'done', A)]),
    6: `${batchText('6', `staged ${B} onto ${A}`, [row(6, 'done', B)])}regression: ${B} exit 1\npostland: #6 make x\nkeep-open: #6 2026-12-02T09:00:00+08:00 等 CI\n` });
  branches(f, { 5: { 'a.txt': 'a\n' }, 6: { 'b.txt': 'b\n' } });
  const result = f.run('join', '6', '6', '--into', '5');
  assert.equal(result.stdout, 'JOINED 6 6 batch-5 closed\n', result.stderr);
  const joined = `${batchText('5', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'done', A), row(6, 'done', B)])}postland: #6 make x\nkeep-open: #6 2026-12-02T09:00:00+08:00 等 CI\n`;
  assert.equal(f.read('5'), joined);
  assert.match(f.read('6'), /^current: closed moved$/m);
  assert.match(f.read('6'), /\| moved batch-5 \|/);
  assert.equal(f.run('join', '6', '6', '--into', '5').stdout, 'JOINED 6 6 batch-5\n');
  assert.equal(f.read('5'), joined);

  assert.equal(f.run('move', '5', '6').stdout, 'MOVED 5 6 batch-6\n');
  const back = parseBatch(f.read('6'));
  assert.match(back.current, /^dispatched \S+$/);
  assert.deepEqual(back.members.map(({ n, state, candidate }) => [n, state, candidate]), [['6', 'done', B]]);
  assert.match(f.read('6'), /^keep-open: #6 /m);
  assert.deepEqual(parseBatch(f.read('5')).members.map(({ n, state }) => [n, state]), [['5', 'done'], ['6', 'moved batch-6']]);
  // 拆開後還能再併一次：目標檔裡它那一列換回來，不多一列。
  assert.equal(f.run('join', '6', '6', '--into', '5').stdout, 'JOINED 6 6 batch-5 closed\n');
  assert.equal(f.read('5'), joined);
});

// #1070 審查：搬回已合入的 batch 會讓 PR body 寫 Closes、Close 關單，程式碼卻沒有落地。
test('join 與 move：batch-<n> 還有別的成員時 #n 不能搬走；搬回的目標不是全員搬走而關掉的檔時 STOP、兩個檔都不動', t => {
  const at = '2026-12-02T09:00:00+08:00';
  const f = fixture(t, {
    5: batchText('5', `dispatched ${at}`, [row(5, 'done', A)]),
    6: batchText('6', `dispatched ${at}`, [row(6, 'done', B), row(7, 'done', A)]),
  });
  branches(f, { 5: { 'a.txt': 'a\n' }, 6: { 'b.txt': 'b\n' }, 7: { 'c.txt': 'c\n' } });
  assert.equal(f.run('join', '6', '6', '--into', '5').stdout, 'STOP 6 members 2\n');
  assert.equal(f.run('join', '6', '7', '--into', '5').stdout, 'JOINED 6 7 batch-5\n');
  assert.equal(f.run('join', '6', '6', '--into', '5').stdout, 'JOINED 6 6 batch-5 closed\n');
  for (const current of [`merged ${A}`, `pushed ${A}`, `closed ${at}`, `staged ${A} onto ${B}`]) {
    writeFileSync(join(f.pilot, 'batch-6.md'), f.read('6').replace(/^current: .*$/m, `current: ${current}`));
    const before = [f.read('5'), f.read('6')];
    assert.equal(f.run('move', '5', '6').stdout, 'STOP 6 target batch-6.md\n', current);
    assert.deepEqual([f.read('5'), f.read('6')], before, current);
  }
  assert.equal(f.run('move', '5', '7').stdout, 'MOVED 5 7 batch-7\n');
});

test('unhold：staged 的 batch 行尾提示重跑 Stage；keep-open 在 push 進行中時 STOP', t => {
  const f = fixture(t, { 5: `${batchText('5', `staged ${A} onto ${B}`, [row(5, 'done', A)])}regression: ${A} exit 0\nheld: #5 2026-12-02T09:00:00+08:00 x\n` });
  assert.equal(f.run('unhold', '5', '5').stdout, 'UNHELD 5 → 照 Stage 重跑 5\n');
  const script = join(f.dir, 'pilot-land.mjs');
  writeFileSync(script, 'setInterval(() => {}, 1000);');
  const land = spawn('node', [script, 'push', '--title', 'x'], { stdio: 'ignore' });
  t.after(() => land.kill());
  writeFileSync(join(f.pilot, 'landing.pid'), `pid=${land.pid} command=push key=main out=/tmp/x.out\n`);
  assert.equal(f.run('keep-open', '5', '5', '--reason', 'x').stdout, `STOP 5 landing pid=${land.pid}\n`);
});

test('join：衝突、不是 done、目標已通過或已合入、pilot-land 正在跑目標、整合分支不同時 STOP，兩個檔都不動', t => {
  const texts = {
    5: batchText('5', 'dispatched 2026-12-02T09:00:00+08:00', [row(5, 'done', A)]),
    6: batchText('6', 'dispatched 2026-12-02T09:00:00+08:00', [row(6, 'done', B)]),
    7: batchText('7', 'dispatched 2026-12-02T09:00:00+08:00', [row(7, 'running')]),
    8: batchText('8', `merged ${A}`, [row(8, 'done', A)]),
    9: `${batchText('9', `staged ${A} onto ${B}`, [row(9, 'done', A)])}regression: ${A} exit 0 CHECK_PASS\n`,
    10: batchText('10', 'dispatched 2026-12-02T09:00:00+08:00', [row(10, 'done', A)]).replace('integration: pilot/integration', 'integration: other'),
  };
  const f = fixture(t, texts);
  branches(f, { 5: { 'same.txt': 'five\n' }, 6: { 'same.txt': 'six\n' }, 10: { 'c.txt': 'c\n' } });
  for (const [args, stop] of [
    [['6', '6', '--into', '5'], 'STOP 6 conflict 5 same.txt'],
    [['7', '7', '--into', '5'], 'STOP 7 state running'],
    [['6', '6', '--into', '8'], 'STOP 8 current merged'],
    [['6', '6', '--into', '9'], 'STOP 9 current staged'],
    [['6', '6', '--into', '10'], 'STOP 10 integration other'],
    [['6', '6', '--into', '6'], 'STOP 6 same-batch'],
    [['6', '6', '--into', '99'], 'STOP 99 missing'],
  ]) {
    const result = f.run('join', ...args);
    assert.equal(result.stdout, `${stop}\n`, args.join(' ') + result.stderr);
    assert.equal(result.status, 4);
  }
  assert.equal(f.run('join', '6', '6').status, 2);
  for (const [key, text] of Object.entries(texts)) assert.equal(f.read(key), text, key);
});
