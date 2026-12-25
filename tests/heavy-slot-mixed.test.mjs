// 新舊版 heavy-slot 混跑：各 repo 的副本同步時間不同，同一台機器上會有一段時間兩版一起排隊。
// 舊版用 git 歷史裡真正的那一份（等滿優先之前的最後一版）；淺 clone（CI）讀不到就跳過，那裡由範本測試裡「不動的舊版等待者」涵蓋。
import '../skills/engineering/setup-workflow/templates/test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateLoop, killGroup } from '../skills/engineering/setup-workflow/templates/test/gate-loop.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';
import { realTmpdir } from '../skills/engineering/setup-workflow/templates/test/real-tmpdir.mjs';

const root = new URL('..', import.meta.url).pathname;
const NEW = join(root, 'scripts/heavy-slot.mjs');
const old = spawnSync('git', ['-C', root, 'show', '8ec7ec8f:scripts/heavy-slot.mjs'], { encoding: 'utf8' });
const skip = old.status === 0 ? false : '讀不到舊版（淺 clone）';

/** 一個 slot、一個持有者；waiters 依序排進去（[label, 版本, 自己看到的 repo 優先序, 已等分鐘數]），放掉持有者後傳回 { order, stderr（依 label） }。 */
async function mixed(t, waiters) {
  const dir = mkdtempSync(join(realTmpdir(), 'heavy-slot-mixed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = join(dir, 'old-heavy-slot.mjs');
  writeFileSync(legacy, old.stdout);
  const locks = join(dir, 'locks');
  const base = { ...process.env, HOME: join(dir, 'home'), HEAVY_CHECK_DIR: locks, HEAVY_CHECK_SLOTS: '1', HEAVY_CHECK_REPO_SLOTS: '', HEAVY_CHECK_POLL: '0.1', HEAVY_CHECK_STALL_S: '2' };
  for (const name of ['HEAVY_SLOT_HELD', 'HEAVY_CHECK_AGE_S', 'HEAVY_CHECK_OVERDUE_S', 'HEAVY_CHECK_STARVE_S', 'HEAVY_CHECK_TIMEOUT']) delete base[name];
  const children = [];
  t.after(() => children.forEach(child => killGroup(child)));
  const start = (script, label, command, view = '') => {
    const child = spawn(...noDesktop(process.execPath, [script, 'run', '--label', label, '--timeout', '30', '--', 'sh', '-c', command]), { env: { ...base, HEAVY_CHECK_REPO_PRIORITY: view }, stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    children.push(child);
    const run = { label, child, stderr: '' };
    child.stderr.setEncoding('utf8').on('data', chunk => { run.stderr += chunk; });
    run.done = new Promise(resolve => child.on('close', resolve));
    return run;
  };
  const until = async (predicate, what) => {
    for (let i = 0; i < 400; i++) { if (predicate()) return; await sleep(25); }
    assert.fail(`等不到：${what}`);
  };
  const gate = join(dir, 'release');
  const hold = start(NEW, 'hold:x', gateLoop(gate, dir));
  await until(() => /SLOT_ACQUIRED/.test(hold.stderr), '持有者拿到 slot');
  const runs = [];
  for (const [label, version, view, minutes] of waiters) {
    const run = start(version === 'old' ? legacy : NEW, label, `echo ${label} >> ${dir}/order`, view);
    const file = join(locks, `wait-${run.child.pid}.json`);
    const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
    await until(() => read(), `${label} 排進隊伍`);
    assert.equal(read().queue, version === 'old' ? undefined : 2);
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...read(), since: new Date(Date.now() - minutes * 60_000).toISOString() }));
    renameSync(`${file}.tmp`, file);
    runs.push(run);
  }
  await sleep(500); // 每一支都依改過的 since 重算過
  assert.ok(!existsSync(join(dir, 'order')), '持有者還在時沒人搶占');
  spawnSync('touch', [gate]);
  assert.deepEqual(await Promise.all(runs.map(run => run.done)), runs.map(() => 0), runs.map(run => run.stderr).join('\n'));
  await hold.done;
  return { order: readFileSync(join(dir, 'order'), 'utf8').trim().split('\n'), stderr: Object.fromEntries(runs.map(run => [run.label, run.stderr])) };
}

test('混跑：等滿的舊版等待者與沒等滿的新版等待者互相禮讓，由新版解開，舊版接著跑', { skip }, async t => {
  const { order, stderr } = await mixed(t, [['z:check', 'old', 'a', 50], ['a:check', 'new', 'a', 5]]);
  assert.deepEqual(order, ['a:check', 'z:check']);
  assert.match(stderr['a:check'], /^SLOT_ACQUIRED .* stall=1$/m);
});

test('混跑：舊版等待者拿著改之前的 repo 優先序，兩支新版等待者照共同順序解開', { skip }, async t => {
  const { order, stderr } = await mixed(t, [['a:check', 'old', 'c,b,a', 20], ['b:check', 'new', 'a,b,c', 10], ['c:check', 'new', 'a,b,c', 10]]);
  assert.equal(order[0], 'b:check');
  assert.deepEqual([...order].sort(), ['a:check', 'b:check', 'c:check']);
  assert.match(stderr['b:check'], /^SLOT_ACQUIRED .* stall=1$/m);
});

test('混跑：看法一致時照順序輪，不靠自我解開', { skip }, async t => {
  const { order, stderr } = await mixed(t, [['a:check', 'old', 'a,b', 20], ['b:check', 'new', 'a,b', 5]]);
  assert.deepEqual(order, ['a:check', 'b:check']);
  assert.doesNotMatch(stderr['b:check'], / stall=1$/m);
});
