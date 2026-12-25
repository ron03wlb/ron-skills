// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-heavy-slot-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateLoop, killGroup } from './test/gate-loop.mjs';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { repoSlots, repoSlotsFile, slotDelegatedLine, SLOT_DELEGATED_EXIT, ageMs, effectivePriority, holdersField, labelPriority, parseArgs, percentile, queuePlan, repoOf, resumeKey, resumeMs, repoPriority, repoPriorityFile, slotCommand, slotCount, slotDir, slotTimeoutLine, overdueMs, stallMs, stallWatch, statsLines, reclaimStaleLock, withResumeLock, SLOT_TIMEOUT_EXIT } from './heavy-slot.mjs';

const script = new URL('./heavy-slot.mjs', import.meta.url).pathname;

function fixture(t, slots = 2, extraEnv = {}) {
  const dir = mkdtempSync(join(realTmpdir(), 'heavy-slot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HEAVY_CHECK_DIR: join(dir, 'locks'), HEAVY_CHECK_SLOTS: String(slots), HEAVY_CHECK_POLL: '0.05', ...extraEnv };
  delete env.HEAVY_SLOT_HELD;
  delete env.HEAVY_CHECK_AGE_S;
  delete env.HEAVY_CHECK_RESUME_S;
  delete env.HEAVY_CHECK_OVERDUE_S;
  delete env.HEAVY_CHECK_STALL_S;
  // repo 優先序固定成預設值：不讀機器上真實的 ~/.config/orca-heavy-check/repo-priority。
  env.HEAVY_CHECK_REPO_PRIORITY = 'spay2,ron-skills';
  // 每個 repo 的名額預設不限：不讀機器上真實的 ~/.config/orca-heavy-check/repo-slots（ron-skills 0 時這裡的 ron-skills:* 都會被交給 CI）。
  env.HEAVY_CHECK_REPO_SLOTS = '';
  Object.assign(env, extraEnv);
  const children = [];
  // detached：heavy-slot 與它的命令自成一個程序群組，killGroup 連 sh 一起收（#917）。
  t.after(() => children.forEach(child => killGroup(child)));
  /** 背景跑 run：傳回 { child, done（{ code, stderr }）, stderr() }；own 是只給這一支的環境變數。 */
  const start = (label, command, extra = [], own = {}) => {
    const child = spawn(...noDesktop(process.execPath, [script, 'run', '--label', label, '--interval', '0.1', ...extra, '--', 'sh', '-c', command]), { env: { ...env, ...own }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    children.push(child);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const done = new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr })));
    return { child, done, stderr: () => stderr };
  };
  const status = () => spawnSync(process.execPath, [script, 'status'], { env, encoding: 'utf8' });
  const until = async (predicate, what) => {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await sleep(25); }
    assert.fail(`等不到：${what}`);
  };
  /** 拿著 slot 直到 release() 的持有者；傳回 { ...start 的結果, release }。 */
  const holdUntil = async (label, name = label.replace(/\W/g, '_')) => {
    const gate = join(dir, `release-${name}`);
    // 測試目錄被刪（測試失敗中途結束）時也結束：heavy-slot 被 SIGKILL 後命令是孤兒，不能一直留著。
    const run = start(label, `${gateLoop(gate, dir)}`);
    await until(() => new RegExp(`SLOT_ACQUIRED ${label} `).test(run.stderr()), `${label} 拿到 slot`);
    return { ...run, release: () => spawnSync('touch', [gate]) };
  };
  /** 背景排一支命令（記下自己的名字到 order 檔），等到 status 列出它在排隊才傳回，確保 since 依呼叫順序。 */
  const enqueue = async (label, extra = [], own = {}) => {
    const run = start(label, `echo ${label} >> ${dir}/order`, extra, own);
    await until(() => new RegExp(`^WAITER ${label} pid=${run.child.pid} `, 'm').test(status().stdout), `${label} 排進隊伍`);
    return run;
  };
  /** 把等待者的 since 改成 min 分鐘前（先寫暫存檔再 rename，別支不會讀到一半）。 */
  const backdate = (run, min) => {
    const file = join(env.HEAVY_CHECK_DIR, `wait-${run.child.pid}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), since: new Date(Date.now() - min * 60_000).toISOString() }));
    renameSync(`${file}.tmp`, file);
  };
  const order = () => (existsSync(join(dir, 'order')) ? readFileSync(join(dir, 'order'), 'utf8').trim().split('\n') : []);
  return { dir, env, start, status, until, holdUntil, enqueue, order, backdate };
}

test('同時最多 HEAVY_CHECK_SLOTS 支，第三支排隊印 SLOT_WAIT（帶持有者），有人釋放才執行', async t => {
  const { dir, start, status, until } = fixture(t, 2);
  const gate = join(dir, 'release');
  // 每支命令記下開始，等 gate 檔出現才結束。
  const hold = name => `echo ${name} >> ${dir}/started; ${gateLoop(gate, dir)}`;
  const a = start('t:a', hold('a'));
  const b = start('t:b', hold('b'));
  const started = () => (existsSync(join(dir, 'started')) ? readFileSync(join(dir, 'started'), 'utf8').trim().split('\n') : []);
  await until(() => started().length === 2, 'a、b 都開始');
  const c = start('t:c', `echo c >> ${dir}/started`);
  await until(() => /SLOT_WAIT t:c \d+s holders=t:[ab]@\d+:\d+s,t:[ab]@\d+:\d+s/.test(c.stderr()), 'c 印 SLOT_WAIT 與兩個持有者');
  assert.deepEqual(started().sort(), ['a', 'b'], 'slot 滿時 c 不執行');
  const listed = status();
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^SLOTS 2\/2 dir=/m);
  assert.match(listed.stdout, /^HOLDER slot-\d t:a pid=\d+ held=\d+s cwd=/m);
  assert.match(listed.stdout, /^WAITER t:c pid=\d+ waited=\d+s cwd=/m);
  spawnSync('touch', [gate]);
  const results = await Promise.all([a.done, b.done, c.done]);
  assert.deepEqual(results.map(r => r.code), [0, 0, 0]);
  assert.deepEqual(started().sort(), ['a', 'b', 'c']);
  assert.match(results[2].stderr, /^SLOT_ACQUIRED t:c slot-[12]\/2 waited=\d+s$/m);
  assert.match(status().stdout, /^SLOTS 0\/2 /m, '都結束後沒有持有者');
  assert.doesNotMatch(status().stdout, /^WAITER/m, '排隊檔已清掉');
});

test('exit code 照傳；命令拿到 HEAVY_SLOT_HELD，巢狀 run 直接執行不再拿 slot', async t => {
  const { start } = fixture(t, 1);
  const failed = await start('t:fail', 'exit 7').done;
  assert.equal(failed.code, 7);
  // 只有 1 個 slot：巢狀的 run 若再去拿就會等到逾時。
  const nested = await start('t:outer', `echo "held=$HEAVY_SLOT_HELD"; node ${script} run --label t:inner --timeout 1 -- sh -c 'exit 5'`).done;
  assert.equal(nested.code, 5, nested.stderr);
  assert.match(nested.stdout, /^held=t:outer slot-1$/m);
  assert.match(nested.stderr, /^SLOT_NESTED t:inner held=t:outer slot-1$/m);
});

test('持有者被 SIGKILL：flock 隨行程釋放，排隊的下一支拿到 slot', async t => {
  const { dir, start, until } = fixture(t, 1);
  const holder = start('t:dies', `echo $$ > ${dir}/sh.pid; exec sleep 30`);
  await until(() => /SLOT_ACQUIRED t:dies/.test(holder.stderr()), 't:dies 拿到 slot');
  // 等到 pid 寫完整：空字串會變成 process.kill(0)，殺到整個行程群組。
  await until(() => existsSync(join(dir, 'sh.pid')) && /^\d+\n$/.test(readFileSync(join(dir, 'sh.pid'), 'utf8')), 't:dies 的命令開始');
  // 命令本身是孤兒，測完要收掉（t.after 只殺得到 heavy-slot 本身）。
  // 先讀 pid 再註冊：t.after 依註冊順序執行，fixture 的刪目錄排在前面。
  const orphan = Number(readFileSync(join(dir, 'sh.pid'), 'utf8'));
  t.after(() => { try { process.kill(orphan, 'SIGKILL'); } catch { /* 已結束 */ } });
  const next = start('t:next', 'echo ran');
  await until(() => /SLOT_WAIT t:next/.test(next.stderr()), 't:next 排隊');
  holder.child.kill('SIGKILL');
  const result = await next.done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ran$/m);
  assert.match(result.stderr, /^SLOT_ACQUIRED t:next slot-1\/1 /m);
});

test('等到上限：印 SLOT_TIMEOUT、exit 75，不執行命令', async t => {
  const { dir, start, until } = fixture(t, 1);
  const gate = join(dir, 'release');
  const holder = start('t:hold', gateLoop(gate, dir));
  await until(() => /SLOT_ACQUIRED t:hold/.test(holder.stderr()), 't:hold 拿到 slot');
  const late = await start('t:late', `touch ${dir}/late-ran`, ['--timeout', '0.5']).done;
  assert.equal(late.code, SLOT_TIMEOUT_EXIT);
  assert.match(late.stderr, /^SLOT_TIMEOUT t:late \d+s holders=t:hold@\d+:\d+s$/m);
  assert.ok(!existsSync(join(dir, 'late-ran')), '逾時不執行命令');
  assert.equal(slotTimeoutLine(late.code, late.stderr), late.stderr.match(/^SLOT_TIMEOUT .*$/m)[0]);
  spawnSync('touch', [gate]);
  assert.equal((await holder.done).code, 0);
});

test('參數：label、--、數值都要合法；環境變數給預設值', () => {
  assert.match(parseArgs(['run', '--', 'true']).error, /--label/);
  assert.match(parseArgs(['run', '--label', 'a b', '--', 'true']).error, /--label/);
  assert.match(parseArgs(['run', '--label', 'x:y']).error, /--/);
  assert.match(parseArgs(['run', '--label', 'x:y', '--timeout', '-1', '--', 'true']).error, /--timeout/);
  assert.match(parseArgs(['run', '--label', 'x:y', '--interval', '0', '--', 'true']).error, /--interval/);
  assert.match(parseArgs(['nope']).error, /子命令/);
  assert.deepEqual(parseArgs(['run', '--label', 'x:y', '--', 'bin/check', '--upstream'], { HEAVY_CHECK_TIMEOUT: '60' }),
    { command: 'run', label: 'x:y', timeoutSec: 60, intervalSec: 30, argv: ['bin/check', '--upstream'] });
  assert.deepEqual(parseArgs(['status']), { command: 'status' });
  const usage = spawnSync(process.execPath, [script, 'run', '--label', 'x:y'], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  const badSlots = spawnSync(process.execPath, [script, 'status'], { encoding: 'utf8', env: { ...process.env, HEAVY_CHECK_SLOTS: '0' } });
  assert.equal(badSlots.status, 2);
});

test('slotCommand、slotTimeoutLine、holdersField：給呼叫端的 helper', () => {
  const [command, args] = slotCommand('repo:regression', ['sh', '-c', 'bin/check'], { timeoutSec: 120 });
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [script, 'run', '--label', 'repo:regression', '--timeout', '120', '--', 'sh', '-c', 'bin/check']);
  assert.deepEqual(slotCommand('r:x', ['true'], { fallback: true })[1], [script, 'run', '--fallback', '--label', 'r:x', '--', 'true'], 'CI 不可用時的本機退路帶 --fallback');
  assert.equal(slotCommand('個人 wiki:regression', ['true'])[1][3], '___wiki:regression', '目錄名的空白、中文換成 _');
  assert.equal(slotTimeoutLine(75, 'x\nSLOT_TIMEOUT r:x 9s holders=-\n'), 'SLOT_TIMEOUT r:x 9s holders=-');
  assert.equal(slotTimeoutLine(1, 'SLOT_TIMEOUT r:x 9s holders=-'), undefined, '不是 75 不算');
  assert.equal(slotTimeoutLine(75, 'CHECK_FAIL x'), undefined, '沒有 SLOT_TIMEOUT 行不算');
  assert.equal(holdersField([]), '-');
  assert.equal(holdersField([{ label: 'a:b', pid: 3, since: '2026-01-01T00:00:00Z' }], Date.parse('2026-01-01T00:01:05Z')), 'a:b@3:65s');
});

test('slot 數：環境變數 > ~/.config/orca-heavy-check/slots > 2；鎖檔目錄預設 ~/.local/state/orca-heavy-check', t => {
  const home = mkdtempSync(join(realTmpdir(), 'heavy-slot-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(slotCount({ HOME: home }), 2, '沒有設定檔');
  mkdirSync(join(home, '.config/orca-heavy-check'), { recursive: true });
  writeFileSync(join(home, '.config/orca-heavy-check/slots'), '3\n');
  assert.equal(slotCount({ HOME: home }), 3, '設定檔');
  assert.equal(slotCount({ HOME: home, HEAVY_CHECK_SLOTS: '1' }), 1, '環境變數優先');
  writeFileSync(join(home, '.config/orca-heavy-check/slots'), 'two');
  assert.equal(slotCount({ HOME: home }), undefined, '設定檔不是正整數');
  assert.equal(slotDir({ HOME: home }), join(home, '.local/state/orca-heavy-check'));
  assert.equal(slotDir({ HOME: home, HEAVY_CHECK_DIR: '/x' }), '/x');
});

test('每次 run 在 log.jsonl 記一行（含逾時）；stats 依 label 印件數、中位數與 P90', async t => {
  const { dir, env, start, until } = fixture(t, 1);
  const gate = join(dir, 'release');
  const ok = await start('r:pass', 'exit 0').done;
  assert.equal(ok.code, 0);
  const holder = start('r:hold', `${gateLoop(gate, dir)}; exit 3`);
  await until(() => /SLOT_ACQUIRED r:hold/.test(holder.stderr()), 'r:hold 拿到 slot');
  assert.equal((await start('r:late', 'true', ['--timeout', '0.3']).done).code, SLOT_TIMEOUT_EXIT);
  spawnSync('touch', [gate]);
  assert.equal((await holder.done).code, 3);
  const records = readFileSync(join(env.HEAVY_CHECK_DIR, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => [r.label, r.exit, r.timed_out]), [['r:pass', 0, false], ['r:late', 75, true], ['r:hold', 3, false]]);
  for (const r of records) {
    assert.equal(r.repo, 'r');
    assert.ok(Number.isInteger(r.pid) && Number.isInteger(r.wait_ms) && Number.isInteger(r.run_ms) && typeof r.load1 === 'number', JSON.stringify(r));
    assert.ok(!Number.isNaN(Date.parse(r.started_at)), r.started_at);
  }
  assert.ok(records[1].wait_ms >= 300 && records[1].run_ms === 0, '逾時的等待時間到上限、沒有執行時間');
  const stats = spawnSync(process.execPath, [script, 'stats', '--label', 'r:*'], { env, encoding: 'utf8' });
  assert.equal(stats.status, 0, stats.stderr);
  assert.match(stats.stdout, /^STATS r:late n=1 timeouts=1 wait_p50=\d+ wait_p90=\d+ run_p50=- run_p90=- run_sum=0 wait_sum=\d+ delegated=0 fallback=0$/m);
  assert.match(stats.stdout, /^STATS r:pass n=1 timeouts=0 wait_p50=\d+ wait_p90=\d+ run_p50=\d+ run_p90=\d+ run_sum=\d+ wait_sum=\d+ delegated=0 fallback=0$/m);
  const future = spawnSync(process.execPath, [script, 'stats', '--since', '2999-01-01T00:00:00Z'], { env, encoding: 'utf8' });
  assert.equal(future.stdout, 'STATS none\n');
});

test('statsLines：nearest-rank 中位數與 P90、--since、--label glob、壞行略過', () => {
  const rows = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((wait, i) => JSON.stringify({ label: 'a:x', wait_ms: wait, run_ms: wait * 2, started_at: `2026-11-23T0${i % 10}:00:00Z`, timed_out: false }));
  const text = [...rows, 'not json', JSON.stringify({ label: 'b:y', wait_ms: 5, run_ms: 0, started_at: '2026-11-23T00:00:00Z', timed_out: true })].join('\n');
  assert.deepEqual(statsLines(text), [
    'STATS a:x n=10 timeouts=0 wait_p50=50 wait_p90=90 run_p50=100 run_p90=180 run_sum=1100 wait_sum=550 delegated=0 fallback=0',
    'STATS b:y n=1 timeouts=1 wait_p50=5 wait_p90=5 run_p50=- run_p90=- run_sum=0 wait_sum=5 delegated=0 fallback=0',
  ]);
  assert.deepEqual(statsLines(text, { label: 'b:?' }), ['STATS b:y n=1 timeouts=1 wait_p50=5 wait_p90=5 run_p50=- run_p90=- run_sum=0 wait_sum=5 delegated=0 fallback=0']);
  assert.deepEqual(statsLines(text, { since: '2026-11-23T08:00:00Z', label: 'a:*' }), ['STATS a:x n=2 timeouts=0 wait_p50=90 wait_p90=100 run_p50=180 run_p90=200 run_sum=380 wait_sum=190 delegated=0 fallback=0']);
  assert.equal(percentile([], 50), undefined);
  assert.match(parseArgs(['stats', '--since', 'nope']).error, /--since/);
});

test('排隊：同優先級照先來後到（FIFO），status 依排隊順序列出名次與優先級', async t => {
  const { status, holdUntil, enqueue, order } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const first = await enqueue('t:first');
  const second = await enqueue('t:second');
  const third = await enqueue('t:third');
  const waiters = status().stdout.split('\n').filter(line => line.startsWith('WAITER'));
  assert.deepEqual(waiters.map(line => line.split(' ')[1]), ['t:first', 't:second', 't:third']);
  assert.match(waiters[0], / cwd=\S+ rank=1 priority=normal base=normal repo_rank=3$/);
  assert.match(waiters[2], / rank=3 priority=normal base=normal repo_rank=3$/);
  assert.match(await until2(() => third.stderr(), /^SLOT_WAIT t:third \d+s holders=t:hold@\d+:\d+s rank=3\/3 priority=normal$/m), /rank=3\/3/);
  hold.release();
  const results = await Promise.all([first.done, second.done, third.done, hold.done]);
  assert.deepEqual(results.map(r => r.code), [0, 0, 0, 0]);
  assert.deepEqual(order(), ['t:first', 't:second', 't:third']);
});

/** 輪詢 get() 直到符合 pattern，傳回符合的字串。 */
async function until2(get, pattern) {
  for (let i = 0; i < 200; i++) { const text = get(); if (pattern.test(text)) return text; await sleep(25); }
  assert.fail(`等不到 ${pattern}：${get()}`);
}

test('同一個 repo 內看用途：後到的 push-gate 排在先到的 pre-commit 前面；--priority 可覆寫', async t => {
  const { status, holdUntil, enqueue, order } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const commit = await enqueue('r:pre-commit');
  const forced = await enqueue('r:pre-commit-forced', ['--priority', 'normal']);
  const push = await enqueue('r:push-gate');
  const waiters = status().stdout.split('\n').filter(line => line.startsWith('WAITER'));
  assert.deepEqual(waiters.map(line => line.split(' ')[1]), ['r:push-gate', 'r:pre-commit-forced', 'r:pre-commit']);
  assert.match(waiters[2], / rank=3 priority=low base=low repo_rank=3$/);
  hold.release();
  await Promise.all([commit.done, forced.done, push.done, hold.done]);
  assert.deepEqual(order(), ['r:push-gate', 'r:pre-commit-forced', 'r:pre-commit']);
});

test('repo 優先序：spay2 在等時，較早排隊的 ron-skills（即使是 push-gate）也拿不到；spay2 沒在等就照常', async t => {
  const { dir, start, status, holdUntil, enqueue, order, until } = fixture(t, 2);
  const a1 = await holdUntil('ron-skills:one');
  const a2 = await holdUntil('ron-skills:two');
  const early = await enqueue('ron-skills:push-gate');
  // spay2 後到，拿到 slot 後記下名字、拿著直到 release-spay。
  const gate = join(dir, 'release-spay');
  const spay = start('spay2:pre-commit', `echo spay2:pre-commit >> ${dir}/order; ${gateLoop(gate, dir)}`);
  await until(() => new RegExp(`^WAITER spay2:pre-commit pid=${spay.child.pid} .* rank=1 priority=low base=low repo_rank=1$`, 'm').test(status().stdout), 'spay2 排在第一');
  assert.match(status().stdout, /^WAITER ron-skills:push-gate .* rank=2 priority=high base=high repo_rank=2$/m);
  a1.release();
  await until(() => order().includes('spay2:pre-commit'), 'spay2 拿到空出的 slot');
  assert.deepEqual(order(), ['spay2:pre-commit']);
  // spay2 已不在等：ron-skills 照常拿下一個空出的 slot（已經在跑的 spay2 不受影響）。
  a2.release();
  await until(() => order().includes('ron-skills:push-gate'), 'ron-skills:push-gate 在 spay2 沒人等之後拿到 slot');
  spawnSync('touch', [gate]);
  assert.deepEqual((await Promise.all([a1.done, a2.done, early.done, spay.done])).map(r => r.code), [0, 0, 0, 0]);
  assert.deepEqual(order(), ['spay2:pre-commit', 'ron-skills:push-gate']);
});

test('repo 優先序可設定：HEAVY_CHECK_REPO_PRIORITY 把 ron-skills 排到 spay2 前面', async t => {
  const { holdUntil, enqueue, order, status } = fixture(t, 1, { HEAVY_CHECK_REPO_PRIORITY: 'ron-skills,spay2' });
  const hold = await holdUntil('t:hold');
  const spay = await enqueue('spay2:push-gate');
  const ron = await enqueue('ron-skills:pre-commit');
  const waiters = status().stdout.split('\n').filter(line => line.startsWith('WAITER'));
  assert.deepEqual(waiters.map(line => line.split(' ')[1]), ['ron-skills:pre-commit', 'spay2:push-gate']);
  hold.release();
  await Promise.all([hold.done, spay.done, ron.done]);
  assert.deepEqual(order(), ['ron-skills:pre-commit', 'spay2:push-gate']);
});

test('repoPriority：環境變數 > ~/.config/orca-heavy-check/repo-priority（一行一個、略過空行與 #）> spay2、ron-skills', t => {
  const home = mkdtempSync(join(realTmpdir(), 'heavy-slot-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(repoPriority({ HOME: home }), ['spay2', 'ron-skills'], '沒有設定檔');
  mkdirSync(join(home, '.config/orca-heavy-check'), { recursive: true });
  writeFileSync(repoPriorityFile({ HOME: home }), '# 越前面越優先\ninvesting\n\n spay2 \n');
  assert.deepEqual(repoPriority({ HOME: home }), ['investing', 'spay2']);
  assert.deepEqual(repoPriority({ HOME: home, HEAVY_CHECK_REPO_PRIORITY: 'a,b' }), ['a', 'b'], '環境變數優先');
});

test('防餓死：pre-commit 等超過 HEAVY_CHECK_AGE_S 就升級，排到後到的 check 前面', async t => {
  const { status, holdUntil, enqueue, order, until } = fixture(t, 1, { HEAVY_CHECK_AGE_S: '1' });
  const hold = await holdUntil('t:hold');
  const commit = await enqueue('r:pre-commit');
  // 負載高時 status 一次要上百毫秒，可能直接看到第二次升級（high），兩者都算升級了。
  await until(() => / rank=1 priority=(normal|high) base=low repo_rank=3$/m.test(status().stdout), 'pre-commit 升級');
  const check = await enqueue('s:check');
  const waiters = status().stdout.split('\n').filter(line => line.startsWith('WAITER'));
  assert.deepEqual(waiters.map(line => line.split(' ')[1]), ['r:pre-commit', 's:check'], '升級後排在後到的 check 前面');
  hold.release();
  await Promise.all([commit.done, check.done, hold.done]);
  assert.deepEqual(order(), ['r:pre-commit', 's:check']);
});

test('排在前面的等待者被 SIGKILL：wait 檔被清掉，後面的照樣拿到 slot', async t => {
  const { status, holdUntil, enqueue, order, until } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const dead = await enqueue('t:dead');
  const next = await enqueue('t:next');
  dead.child.kill('SIGKILL');
  await dead.done;
  await until(() => !/^WAITER t:dead /m.test(status().stdout), 't:dead 從隊伍消失');
  hold.release();
  const result = await next.done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(order(), ['t:next']);
  await hold.done;
});

test('log.jsonl 加 priority、effective_priority；沒有這兩欄的舊紀錄 stats 照讀', async t => {
  const { env } = fixture(t, 1);
  const child = spawnSync(process.execPath, [script, 'run', '--label', 'r:push-gate', '--', 'true'], { env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const log = join(env.HEAVY_CHECK_DIR, 'log.jsonl');
  const [record] = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(record.priority, 'high');
  assert.equal(record.effective_priority, 'high');
  writeFileSync(log, `${JSON.stringify({ label: 'r:push-gate', wait_ms: 1, run_ms: 2, started_at: '2026-11-23T00:00:00Z', timed_out: false })}\n`, { flag: 'a' });
  const stats = spawnSync(process.execPath, [script, 'stats'], { env, encoding: 'utf8' });
  assert.match(stats.stdout, /^STATS r:push-gate n=2 timeouts=0 /m);
});

test('labelPriority、effectivePriority、queuePlan：對照表、升級與分配規則', () => {
  assert.equal(labelPriority('spay2:push-gate'), 'high');
  assert.equal(labelPriority('ron-skills:land-checks'), 'high');
  assert.equal(labelPriority('x:land'), 'high');
  assert.equal(labelPriority('x:pre-push'), 'high');
  assert.equal(labelPriority('spay2:check-contracts'), 'normal');
  assert.equal(labelPriority('ron-skills:regression'), 'normal');
  assert.equal(labelPriority('x:whatever'), 'normal');
  assert.equal(labelPriority('nolabel'), 'normal');
  assert.equal(labelPriority('ron-skills:pre-commit'), 'low');
  assert.equal(labelPriority('x:landing-page'), 'normal', '只認整個詞或 land- 開頭');
  const since = '2026-11-24T00:00:00Z';
  const at = min => Date.parse(since) + min * 60_000;
  assert.equal(effectivePriority('low', since, at(14), 900_000), 'low');
  assert.equal(effectivePriority('low', since, at(15), 900_000), 'normal');
  assert.equal(effectivePriority('low', since, at(31), 900_000), 'high');
  assert.equal(effectivePriority('high', since, at(60), 900_000), 'high');
  assert.equal(effectivePriority('low', since, at(60), 0), 'low', '0 不升級');
  assert.equal(ageMs({}), 900_000);
  assert.equal(ageMs({ HEAVY_CHECK_AGE_S: '60' }), 60_000);
  const w = (pid, label, priority, sec) => ({ pid, label, priority, since: new Date(Date.parse(since) + sec * 1000).toISOString() });
  const now = at(1);
  const repos = ['spay2', 'ron-skills'];
  // 2 個 slot 都空、只有一個 repo 在等：同 repo 內依用途與先後，用滿。
  let plan = queuePlan({ holders: [], waiters: [w(3, 'a:x', 'normal', 2), w(1, 'a:y', 'normal', 1), w(2, 'a:pre-commit', 'low', 0)], slots: 2, now, repos });
  assert.deepEqual(plan.order.map(x => x.pid), [1, 3, 2]);
  assert.deepEqual([...plan.granted], [1, 3]);
  // spay2 在等：先到的 ron-skills（push-gate）與其他 repo 都不拿，空著的第二個 slot 也不給（spay2 只有一個在等）。
  plan = queuePlan({ holders: [], waiters: [w(1, 'ron-skills:push-gate', 'high', 0), w(2, 'spay2:pre-commit', 'low', 50), w(3, 'x:check', 'normal', 0)], slots: 2, now, repos });
  assert.deepEqual(plan.order.map(x => x.pid), [2, 1, 3]);
  assert.deepEqual(plan.order.map(x => x.repoRank), [0, 1, 2]);
  assert.deepEqual([...plan.granted], [2]);
  // spay2 沒在等：ron-skills 優先於其他 repo。
  plan = queuePlan({ holders: [{ label: 'spay2:check', pid: 9 }], waiters: [w(3, 'x:push-gate', 'high', 0), w(1, 'ron-skills:pre-commit', 'low', 30)], slots: 2, now, repos });
  assert.deepEqual([...plan.granted], [1]);
  // 都滿：沒人拿到（不搶占）。
  plan = queuePlan({ holders: [{ label: 'ron-skills:h', pid: 8 }, { label: 'ron-skills:h', pid: 9 }], waiters: [w(1, 'spay2:push-gate', 'high', 0)], slots: 2, now, repos });
  assert.deepEqual([...plan.granted], []);
  // 防餓死只給最前面那一級：spay2 在等時，等了很久的 ron-skills pre-commit 不升級；spay2 不在時才升。
  const late = at(40); // 還沒等滿 45 分鐘
  plan = queuePlan({ holders: [], waiters: [w(1, 'ron-skills:pre-commit', 'low', 0), w(2, 'spay2:pre-commit', 'low', 2300)], slots: 1, now: late, age: 900_000, repos });
  assert.equal(plan.order.find(x => x.pid === 1).effective, 'low');
  assert.deepEqual([...plan.granted], [2]);
  plan = queuePlan({ holders: [], waiters: [w(1, 'ron-skills:pre-commit', 'low', 0)], slots: 1, now: late, age: 900_000, repos });
  assert.equal(plan.order[0].effective, 'high');
  assert.match(parseArgs(['run', '--label', 'x:y', '--priority', 'urgent', '--', 'true']).error, /--priority/);
  assert.equal(parseArgs(['run', '--label', 'x:y', '--priority', 'low', '--', 'true']).priority, 'low');
});

test('沒有冒號或用途不認得的 label（例如手動跑的 dbg）：優先級 normal，整個 label 當 repo，在 repo 優先序裡排最後', async t => {
  assert.equal(labelPriority('dbg'), 'normal');
  assert.equal(labelPriority('spay2:weird-use'), 'normal');
  const since = '2026-11-24T00:00:00Z';
  const now = Date.parse(since) + 60_000;
  assert.equal(repoOf('dbg'), 'dbg');
  // dbg 是沒列在優先序裡的 repo：ron-skills 在等時排在後面、拿不到；只剩它在等時照常拿。
  const dbgWaiter = { pid: 2, label: 'dbg', priority: labelPriority('dbg'), since };
  let plan = queuePlan({ holders: [], waiters: [dbgWaiter, { pid: 1, label: 'ron-skills:pre-commit', priority: 'low', since: '2026-11-24T00:00:10Z' }], slots: 1, now, repos: ['spay2', 'ron-skills'] });
  assert.deepEqual(plan.order.map(w => w.pid), [1, 2]);
  assert.deepEqual([...plan.granted], [1]);
  plan = queuePlan({ holders: [], waiters: [dbgWaiter], slots: 1, now, repos: ['spay2', 'ron-skills'] });
  assert.deepEqual([...plan.granted], [2]);
  // 實際跑：dbg 排進隊伍、status 顯示 normal，持有者放掉後照順序拿到。
  const { status, holdUntil, enqueue, order } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const dbg = await enqueue('dbg');
  const check = await enqueue('x:check');
  const waiters = status().stdout.split('\n').filter(line => line.startsWith('WAITER'));
  assert.match(waiters[0], /^WAITER dbg pid=\d+ .* rank=1 priority=normal base=normal repo_rank=3$/);
  hold.release();
  await Promise.all([hold.done, dbg.done, check.done]);
  assert.deepEqual(order(), ['dbg', 'x:check']);
});

/** 鎖檔目錄裡的 resume-*.json。 */
const resumeFiles = env => (existsSync(env.HEAVY_CHECK_DIR) ? readdirSync(env.HEAVY_CHECK_DIR).filter(name => /^resume-[0-9a-f]+\.json$/.test(name)) : []);

test('逾時後照原指令重跑：沿用原 since，排在逾時期間才進場的等待者前面；拿到 slot 後刪掉紀錄（retro 00abd5f9#1）', async t => {
  const { dir, env, start, status, holdUntil, enqueue, order, until } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const command = `echo t:a >> ${dir}/order`;
  const first = await start('t:a', command, ['--timeout', '0.5']).done;
  assert.equal(first.code, SLOT_TIMEOUT_EXIT, first.stderr);
  assert.doesNotMatch(first.stderr, /^SLOT_RESUMED/m, '第一次不是沿用');
  assert.equal(resumeFiles(env).length, 1, '逾時留下 resume 紀錄');
  const b = await enqueue('t:b');
  const again = start('t:a', command);
  await until(() => new RegExp(`^WAITER t:a pid=${again.child.pid} `, 'm').test(status().stdout), 't:a 重跑後排進隊伍');
  const waiters = status().stdout.split('\n').filter(line => line.startsWith('WAITER'));
  assert.deepEqual(waiters.map(line => line.split(' ')[1]), ['t:a', 't:b'], '重跑的 t:a 仍排在後到的 t:b 前面');
  assert.match(await until2(() => again.stderr(), /^SLOT_RESUMED /m), /^SLOT_RESUMED t:a since=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/m);
  hold.release();
  const results = await Promise.all([again.done, b.done, hold.done]);
  assert.deepEqual(results.map(r => r.code), [0, 0, 0]);
  assert.deepEqual(order(), ['t:a', 't:b']);
  assert.deepEqual(resumeFiles(env), [], '拿到 slot 後刪掉紀錄');
});

test('resume 紀錄過期（HEAVY_CHECK_RESUME_S）不沿用並清掉；不同指令不共用紀錄', async t => {
  const { dir, env, start, status, holdUntil, enqueue, order, until } = fixture(t, 1, { HEAVY_CHECK_RESUME_S: '0.3' });
  const hold = await holdUntil('t:hold');
  const command = `echo t:a >> ${dir}/order`;
  assert.equal((await start('t:a', command, ['--timeout', '0.3']).done).code, SLOT_TIMEOUT_EXIT);
  assert.equal(resumeFiles(env).length, 1);
  await sleep(600);
  const b = await enqueue('t:b');
  const again = start('t:a', command);
  await until(() => new RegExp(`^WAITER t:a pid=${again.child.pid} `, 'm').test(status().stdout), 't:a 重跑後排進隊伍');
  const waiters = status().stdout.split('\n').filter(line => line.startsWith('WAITER'));
  assert.deepEqual(waiters.map(line => line.split(' ')[1]), ['t:b', 't:a'], '過期紀錄不沿用：排在 t:b 後面');
  assert.doesNotMatch(again.stderr(), /^SLOT_RESUMED/m);
  assert.deepEqual(resumeFiles(env), [], '過期紀錄已清掉');
  hold.release();
  assert.deepEqual((await Promise.all([again.done, b.done, hold.done])).map(r => r.code), [0, 0, 0]);
  assert.deepEqual(order(), ['t:b', 't:a']);
  // 鍵是 label＋cwd＋argv：任一不同就是另一筆。
  assert.equal(resumeKey('t:a', '/x', ['a']), resumeKey('t:a', '/x', ['a']));
  assert.notEqual(resumeKey('t:a', '/x', ['a']), resumeKey('t:a', '/x', ['b']));
  assert.notEqual(resumeKey('t:a', '/x', ['a']), resumeKey('t:a', '/y', ['a']));
  assert.notEqual(resumeKey('t:a', '/x', ['a b']), resumeKey('t:a', '/x', ['a', 'b']));
  assert.equal(resumeMs({}), 7_200_000);
  assert.equal(resumeMs({ HEAVY_CHECK_RESUME_S: '60' }), 60_000);
  assert.equal(resumeMs({ HEAVY_CHECK_RESUME_S: '0' }), 0);
});

/** `min` 分鐘前開始等的等待者。 */
const NOW = Date.parse('2026-12-25T00:00:00Z');
const waiting = (pid, label, priority, min, extra = {}) => ({ pid, label, priority, since: new Date(NOW - min * 60_000).toISOString(), ...extra });
const overdue = 45 * 60_000;

test('等滿優先 queuePlan：等滿門檻的排到所有沒等滿的前面，不看 repo 與用途；彼此先等的先跑；沒等滿的照舊', () => {
  const plan = (waiters, extra = {}) => queuePlan({ holders: [], waiters, slots: 1, now: NOW, repos: ['a', 'b'], overdue, quotas: new Map(), ...extra });
  const pids = result => result.order.map(w => w.pid);
  // 剛好 45 分鐘就算；差一點不算。
  let result = plan([waiting(1, 'z:pre-commit', 'low', 45), waiting(2, 'a:push-gate', 'high', 44.9)]);
  assert.deepEqual(pids(result), [1, 2]);
  assert.deepEqual([...result.granted], [1]);
  assert.deepEqual(result.order.map(w => w.overdue), [true, false]);
  result = plan([waiting(1, 'z:pre-commit', 'low', 44.9), waiting(2, 'a:push-gate', 'high', 2)]);
  assert.deepEqual([...result.granted], [2], '沒等滿：照 repo 優先序');
  // 等滿的彼此只看 since：優先序第一的 repo、high 用途也不插隊。
  result = plan([waiting(1, 'a:push-gate', 'high', 50), waiting(2, 'z:pre-commit', 'low', 70), waiting(3, 'b:check', 'normal', 60)]);
  assert.deepEqual(pids(result), [2, 3, 1]);
  // 沒有「同時最多 1 個」：兩個 slot 都給等滿的。
  assert.deepEqual([...plan([waiting(1, 'z:x', 'normal', 50), waiting(2, 'z:y', 'normal', 60), waiting(3, 'a:x', 'high', 1)], { slots: 2 }).granted], [2, 1]);
  // 舊版持有者的鎖檔可能還帶 starve 記號：不影響新規則。
  assert.deepEqual([...plan([waiting(1, 'z:x', 'normal', 50), waiting(3, 'a:x', 'high', 1)], { slots: 2, holders: [{ label: 'q:x', pid: 9, starve: true }] }).granted], [1]);
  // 等滿的分完還有空 slot：剩下的照舊給沒等滿的最前面那一級。
  assert.deepEqual([...plan([waiting(1, 'z:x', 'normal', 50), waiting(2, 'b:x', 'normal', 3), waiting(3, 'a:x', 'low', 1)], { slots: 2 }).granted], [1, 3]);
  // 不搶占。
  assert.deepEqual([...plan([waiting(1, 'z:x', 'normal', 500)], { holders: [{ label: 'q:x', pid: 9 }] }).granted], []);
  // repo 名額照舊：已滿的 repo 等滿了也不拿，也不擋別人；兩個空 slot 也只給它名額內的數量。
  const quotas = new Map([['z', 1]]);
  assert.deepEqual([...plan([waiting(1, 'z:x', 'normal', 90), waiting(2, 'b:x', 'normal', 3)], { slots: 2, holders: [{ label: 'z:h', pid: 9 }], quotas }).granted], [2]);
  assert.deepEqual([...plan([waiting(1, 'z:x', 'normal', 90), waiting(2, 'z:y', 'normal', 80), waiting(3, 'b:x', 'normal', 3)], { slots: 2, quotas }).granted], [1, 3]);
  // 0 關閉。
  assert.deepEqual([...plan([waiting(1, 'z:x', 'normal', 5000), waiting(2, 'a:x', 'normal', 1)], { overdue: 0 }).granted], [2]);
  assert.equal(overdueMs({}), 2_700_000);
  assert.equal(overdueMs({ HEAVY_CHECK_OVERDUE_S: '0' }), 0);
  assert.equal(overdueMs({ HEAVY_CHECK_OVERDUE_S: '30' }), 30_000);
  assert.equal(overdueMs({ HEAVY_CHECK_OVERDUE_S: 'x' }), 2_700_000);
});

test('等滿優先實跑：後面的 repo 等滿就先跑（status、SLOT_WAIT、SLOT_ACQUIRED、log 標 overdue）；不搶占', async t => {
  const { env, status, holdUntil, enqueue, order, until, backdate } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const ron = await enqueue('ron-skills:pre-commit');
  const spay = await enqueue('spay2:push-gate');
  assert.match(status().stdout, /^WAITER spay2:push-gate .* rank=1 /m, '沒等滿時照 repo 優先序');
  backdate(ron, 46);
  assert.match(status().stdout, /^WAITER ron-skills:pre-commit .* rank=1 .* overdue=1$/m);
  await until2(() => ron.stderr(), /^SLOT_WAIT ron-skills:pre-commit \d+s holders=t:hold@\d+:\d+s rank=1\/2 priority=high overdue=1$/m);
  assert.deepEqual(order(), [], '不搶占');
  hold.release();
  assert.deepEqual((await Promise.all([hold.done, ron.done, spay.done])).map(r => r.code), [0, 0, 0]);
  assert.deepEqual(order(), ['ron-skills:pre-commit', 'spay2:push-gate']);
  assert.match(ron.stderr(), /^SLOT_ACQUIRED ron-skills:pre-commit slot-1\/1 waited=\d+s overdue=1$/m);
  const log = readFileSync(join(env.HEAVY_CHECK_DIR, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(log.map(r => [r.label, r.overdue, r.stall]).sort(), [['ron-skills:pre-commit', true, false], ['spay2:push-gate', false, false], ['t:hold', false, false]]);
});

test('等滿優先：HEAVY_CHECK_OVERDUE_S=0 關閉，等再久也照 repo 優先序', async t => {
  const { status, holdUntil, enqueue, order, backdate } = fixture(t, 1, { HEAVY_CHECK_OVERDUE_S: '0' });
  const hold = await holdUntil('t:hold');
  const ron = await enqueue('ron-skills:pre-commit');
  const spay = await enqueue('spay2:check');
  backdate(ron, 600);
  assert.doesNotMatch(status().stdout, /overdue=1/);
  hold.release();
  await Promise.all([hold.done, ron.done, spay.done]);
  assert.deepEqual(order(), ['spay2:check', 'ron-skills:pre-commit']);
});

test('排隊中改了 repo-priority：每次重算都重讀，前後開始排的等待者看法一致，不互相禮讓', async t => {
  // 自我解開的門檻拉到很長：拿得到 slot 只能是因為重讀了設定檔。
  const { dir, env, status, holdUntil, enqueue, order } = fixture(t, 1, { HEAVY_CHECK_STALL_S: '600' });
  env.HOME = join(dir, 'home');
  delete env.HEAVY_CHECK_REPO_PRIORITY;
  mkdirSync(join(env.HOME, '.config/orca-heavy-check'), { recursive: true });
  const file = repoPriorityFile(env);
  // a 開始時 b 在前、b 開始時 a 在前：只讀一次的話，兩邊都以為輪到對方。
  writeFileSync(file, 'b\na\n');
  const hold = await holdUntil('t:hold');
  const a = await enqueue('a:check', ['--timeout', '20']);
  writeFileSync(file, 'a\nb\n');
  const b = await enqueue('b:check', ['--timeout', '20']);
  assert.match(status().stdout, /^WAITER a:check .* rank=1 /m);
  hold.release();
  assert.deepEqual((await Promise.all([hold.done, a.done, b.done])).map(r => r.code), [0, 0, 0]);
  assert.deepEqual(order(), ['a:check', 'b:check']);
});

test('看法不同而互相禮讓：slot 空著沒人拿滿 HEAVY_CHECK_STALL_S 就自己解開（SLOT_ACQUIRED、log 標 stall）', async t => {
  const { env, holdUntil, enqueue, order } = fixture(t, 1, { HEAVY_CHECK_STALL_S: '1' });
  const hold = await holdUntil('t:hold');
  // 用環境變數固定各自的看法：重讀也不會一致。
  const a = await enqueue('a:check', ['--timeout', '20'], { HEAVY_CHECK_REPO_PRIORITY: 'b,a' });
  const b = await enqueue('b:check', ['--timeout', '20'], { HEAVY_CHECK_REPO_PRIORITY: 'a,b' });
  hold.release();
  const results = await Promise.all([hold.done, a.done, b.done]);
  assert.deepEqual(results.map(r => r.code), [0, 0, 0]);
  assert.deepEqual(order().sort(), ['a:check', 'b:check']);
  assert.equal(results.filter(r => / stall=1$/m.test(r.stderr)).length, 1, '第一支靠自我解開，剩下那支照常輪到');
  const log = readFileSync(join(env.HEAVY_CHECK_DIR, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(log.filter(r => r.stall).length, 1);
});

test('新舊版混跑：排在第一的舊版等待者以為輪到別人、一直不拿，新版等待者照樣解開', async t => {
  const { env, status, holdUntil, enqueue, order } = fixture(t, 1, { HEAVY_CHECK_STALL_S: '2' });
  const hold = await holdUntil('t:hold');
  // 舊版等待者在別人眼中的全部：一個活著的行程和一份沒有 queue 欄的 wait 檔。等滿 50 分鐘，所以新版把它排第一。
  const old = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => old.kill('SIGKILL'));
  writeFileSync(join(env.HEAVY_CHECK_DIR, `wait-${old.pid}.json`), JSON.stringify({ label: 'z:check', pid: old.pid, cwd: '/', since: new Date(Date.now() - 50 * 60_000).toISOString(), priority: 'normal' }));
  const one = await enqueue('spay2:check', ['--timeout', '20']);
  const two = await enqueue('ron-skills:check', ['--timeout', '20']);
  assert.match(status().stdout, /^WAITER z:check .* rank=1 .* overdue=1$/m);
  hold.release();
  assert.deepEqual((await Promise.all([hold.done, one.done, two.done])).map(r => r.code), [0, 0, 0]);
  assert.deepEqual(order(), ['spay2:check', 'ron-skills:check'], '解開時照共同順序，不是亂搶');
});

test('自我解開不突破 repo 名額：名額已滿的 repo，slot 空著再久也不拿', async t => {
  const { holdUntil, enqueue, order } = fixture(t, 2, { HEAVY_CHECK_STALL_S: '0.3', HEAVY_CHECK_REPO_SLOTS: 'r=1' });
  const hold = await holdUntil('r:hold');
  const next = await enqueue('r:next');
  await sleep(1500);
  assert.deepEqual(order(), []);
  hold.release();
  assert.deepEqual((await Promise.all([hold.done, next.done])).map(r => r.code), [0, 0]);
  assert.doesNotMatch(next.stderr(), / stall=1$/m);
});

test('stallWatch：同一個 slot 一直空著滿門檻才放行；前面每多一支新版等待者晚半個門檻；情況一變或中斷很久就重算', () => {
  const at = (watch, sec, idle, ahead = []) => watch({ idle, ahead, now: NOW + sec * 1000 });
  let watch = stallWatch(10_000);
  assert.deepEqual([0, 5, 9.9, 10].map(sec => at(watch, sec, '1:x')), [false, false, false, true]);
  watch = stallWatch(10_000);
  assert.deepEqual([0, 10, 14.9, 15].map(sec => at(watch, sec, '1:x', [7])), [false, false, false, true]);
  watch = stallWatch(10_000);
  assert.deepEqual([[0, '1:x'], [9, '1:y'], [18, '1:y'], [19, '1:y']].map(([sec, idle]) => at(watch, sec, idle)), [false, false, false, true], '中間有人用過那個 slot');
  watch = stallWatch(10_000);
  assert.deepEqual([[0, '1:x'], [9, undefined], [10, '1:x'], [20, '1:x']].map(([sec, idle]) => at(watch, sec, idle)), [false, false, false, true], '中間滿過');
  watch = stallWatch(10_000);
  at(watch, 0, '1:x');
  assert.equal(at(watch, 9, '1:x', [7]), false);
  assert.equal(at(watch, 20, '1:x', [7]), false, '前面多了一支：從那時重算，兩支才不會同時試');
  assert.equal(at(watch, 24, '1:x', [7]), true);
  watch = stallWatch(10_000);
  at(watch, 0, '1:x');
  assert.equal(at(watch, 3600, '1:x'), false, '電腦睡眠醒來不算一直空著');
  assert.equal(stallMs({}), 10_000);
  assert.equal(stallMs({ HEAVY_CHECK_STALL_S: '2' }), 2000);
  assert.equal(stallMs({ HEAVY_CHECK_STALL_S: '0' }), 10_000, '不能關閉');
});

test('外部工具把 since 往前撥一天、原值存 real_since：照撥過的排第一，status 的 waited 照原值；還原後照舊', async t => {
  const { env, status, holdUntil, enqueue, order } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const first = await enqueue('spay2:check');
  const pinned = await enqueue('z:check');
  const other = await enqueue('y:check');
  const rewrite = (pid, change) => {
    const file = join(env.HEAVY_CHECK_DIR, `wait-${pid}.json`);
    const info = change(JSON.parse(readFileSync(file, 'utf8')));
    writeFileSync(`${file}.tmp-1`, JSON.stringify(info));
    renameSync(`${file}.tmp-1`, file);
  };
  const pin = w => ({ ...w, since: new Date(Date.parse(w.since) - 86_400_000).toISOString(), real_since: w.since });
  rewrite(other.child.pid, pin);
  assert.match(status().stdout, /^WAITER y:check .* rank=1 /m);
  rewrite(other.child.pid, ({ real_since, ...w }) => ({ ...w, since: real_since }));
  rewrite(pinned.child.pid, pin);
  assert.match(status().stdout, /^WAITER z:check pid=\d+ waited=\d{1,3}s .* rank=1 .* overdue=1$/m);
  hold.release();
  assert.deepEqual((await Promise.all([hold.done, first.done, pinned.done, other.done])).map(r => r.code), [0, 0, 0, 0]);
  assert.deepEqual(order(), ['z:check', 'spay2:check', 'y:check']);
});

test('同一筆 resume 紀錄只給一個重跑行程沿用：同時重跑兩次，只有一支印 SLOT_RESUMED（spay2 #1159 Codex 發現）', async t => {
  const { dir, env, start, status, holdUntil, until } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const command = `echo t:a >> ${dir}/order`;
  assert.equal((await start('t:a', command, ['--timeout', '0.3']).done).code, SLOT_TIMEOUT_EXIT);
  const one = start('t:a', command);
  const two = start('t:a', command);
  await until(() => (status().stdout.match(/^WAITER t:a /gm) ?? []).length === 2, '兩支 t:a 都排進隊伍');
  hold.release();
  const results = await Promise.all([one.done, two.done, hold.done]);
  assert.deepEqual(results.map(r => r.code), [0, 0, 0]);
  assert.equal(results.slice(0, 2).filter(r => /^SLOT_RESUMED /m.test(r.stderr)).length, 1, '只有一支沿用');
  assert.deepEqual(resumeFiles(env), []);
});

test('同鍵兩支先後逾時：resume 紀錄保留較早的 since（spay2 #1159 Codex 發現）', async t => {
  const { dir, env, start, holdUntil } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const command = `echo t:a >> ${dir}/order`;
  const first = start('t:a', command, ['--timeout', '0.4']);
  await sleep(200);
  const second = start('t:a', command, ['--timeout', '0.6']);
  assert.equal((await first.done).code, SLOT_TIMEOUT_EXIT);
  const [file] = resumeFiles(env);
  const early = JSON.parse(readFileSync(join(env.HEAVY_CHECK_DIR, file), 'utf8')).since;
  assert.equal((await second.done).code, SLOT_TIMEOUT_EXIT);
  assert.equal(JSON.parse(readFileSync(join(env.HEAVY_CHECK_DIR, file), 'utf8')).since, early, '較晚逾時的不覆蓋較早的 since');
  hold.release();
  await hold.done;
});

test('resume 紀錄的同名路徑是目錄：檢查照常執行，目錄與裡面的檔案不被刪（spay2 #1159 Codex 發現）', async t => {
  for (const limit of ['0', '7200']) {
    const { dir, env, start } = fixture(t, 1, { HEAVY_CHECK_RESUME_S: limit });
    const argv = ['sh', '-c', `echo ran >> ${dir}/order`];
    const odd = join(env.HEAVY_CHECK_DIR, `resume-${resumeKey('t:a', process.cwd(), argv)}.json`);
    mkdirSync(odd, { recursive: true });
    writeFileSync(join(odd, 'sentinel'), 'x');
    const result = await start('t:a', argv[2]).done;
    assert.equal(result.code, 0, `${limit} ${result.stderr}`);
    assert.equal(readFileSync(join(dir, 'order'), 'utf8').trim(), 'ran');
    assert.ok(existsSync(join(odd, 'sentinel')), `${limit}：目錄裡的檔案還在`);
  }
});

test('HEAVY_CHECK_RESUME_S=0 的一次 run 不消耗仍有效的 resume 紀錄（spay2 #1159 Codex 發現）', async t => {
  const { dir, env, start, holdUntil } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const command = `echo t:a >> ${dir}/order`;
  assert.equal((await start('t:a', command, ['--timeout', '0.3']).done).code, SLOT_TIMEOUT_EXIT);
  const [file] = resumeFiles(env);
  const before = readFileSync(join(env.HEAVY_CHECK_DIR, file), 'utf8');
  const disabled = spawn(...noDesktop(process.execPath, [script, 'run', '--label', 't:a', '--interval', '0.1', '--timeout', '0.3', '--', 'sh', '-c', command]), { env: { ...env, HEAVY_CHECK_RESUME_S: '0' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  disabled.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  assert.equal(await new Promise(resolve => disabled.on('close', resolve)), SLOT_TIMEOUT_EXIT);
  assert.doesNotMatch(stderr, /^SLOT_RESUMED/m);
  assert.equal(readFileSync(join(env.HEAVY_CHECK_DIR, file), 'utf8'), before, '紀錄原封不動');
  hold.release();
  await hold.done;
});

test('resume 鎖的持有者還活著時，鎖再舊也不回收：這次不沿用、紀錄留著（spay2 #1159 Codex 發現）', async t => {
  const { dir, env, start, holdUntil } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const command = `echo t:a >> ${dir}/order`;
  assert.equal((await start('t:a', command, ['--timeout', '0.3']).done).code, SLOT_TIMEOUT_EXIT);
  const [file] = resumeFiles(env);
  const record = join(env.HEAVY_CHECK_DIR, file);
  const before = readFileSync(record, 'utf8');
  const lock = `${record}.lock`;
  writeFileSync(lock, String(process.pid));
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const again = await start('t:a', command, ['--timeout', '2.5']).done;
  assert.equal(again.code, SLOT_TIMEOUT_EXIT, again.stderr);
  assert.doesNotMatch(again.stderr, /^SLOT_RESUMED/m, '拿不到鎖就不沿用');
  assert.equal(readFileSync(lock, 'utf8'), String(process.pid), '活著的持有者的鎖沒被回收');
  assert.equal(readFileSync(record, 'utf8'), before, '紀錄原封不動');
  hold.release();
  await hold.done;
});

test('resume 鎖的持有者已死：回收鎖並照常沿用（spay2 #1159 Codex 發現）', async t => {
  const { dir, env, start, holdUntil } = fixture(t, 1);
  const hold = await holdUntil('t:hold');
  const command = `echo t:a >> ${dir}/order`;
  assert.equal((await start('t:a', command, ['--timeout', '0.3']).done).code, SLOT_TIMEOUT_EXIT);
  const [file] = resumeFiles(env);
  const dead = spawnSync('sh', ['-c', 'echo $$']).stdout.toString().trim();
  writeFileSync(join(env.HEAVY_CHECK_DIR, `${file}.lock`), dead);
  const again = start('t:a', command);
  await sleep(300);
  hold.release();
  const result = await again.done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^SLOT_RESUMED t:a /m);
  assert.deepEqual(readdirSync(env.HEAVY_CHECK_DIR).filter(name => name.startsWith('resume-')), [], '鎖與紀錄都清掉');
  await hold.done;
});

test('兩支同時回收同一個死鎖：後到的那支不刪掉先到者剛建的鎖（spay2 #1159 review 發現）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'heavy-slot-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'resume-x.json');
  const lock = `${file}.lock`;
  const dead = spawnSync('sh', ['-c', 'echo $$']).stdout.toString().trim();
  writeFileSync(lock, dead);
  const result = withResumeLock(file, () => {
    assert.equal(readFileSync(lock, 'utf8'), String(process.pid), '先到的回收死鎖後建了自己的鎖');
    // 後到的那支稍早也讀到同一個死 pid，這時才動手回收。
    reclaimStaleLock(lock, dead);
    assert.equal(readFileSync(lock, 'utf8'), String(process.pid), '先到者的鎖還在');
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.stale')), [], '回收用的暫存檔清掉');
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.deepEqual(readdirSync(dir), [], '釋放後鎖檔刪掉');
});

test('釋放 resume 鎖只刪內容是自己 pid 的鎖（spay2 #1159 review 發現）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'heavy-slot-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'resume-x.json');
  const lock = `${file}.lock`;
  const other = String(process.ppid);
  withResumeLock(file, () => { writeFileSync(lock, other); });
  assert.equal(readFileSync(lock, 'utf8'), other, '別支的鎖不被刪');
});

test('repoSlots：環境變數 > ~/.config/orca-heavy-check/repo-slots（一行 <repo> <n>，略過空行、# 與格式不對的行）> 不限；quota 子命令', t => {
  const home = mkdtempSync(join(realTmpdir(), 'heavy-slot-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.deepEqual([...repoSlots({ HOME: home })], [], '沒有設定檔：都不限');
  mkdirSync(join(home, '.config/orca-heavy-check'), { recursive: true });
  writeFileSync(repoSlotsFile({ HOME: home }), '# 名額\nron-skills 0\n\n spay2   1 \nbad x\nthree 1 2\n');
  assert.deepEqual([...repoSlots({ HOME: home })], [['ron-skills', 0], ['spay2', 1]]);
  assert.deepEqual([...repoSlots({ HOME: home, HEAVY_CHECK_REPO_SLOTS: 'a=0, b=2,c=x' })], [['a', 0], ['b', 2]], '環境變數優先');
  assert.deepEqual([...repoSlots({ HOME: home, HEAVY_CHECK_REPO_SLOTS: '' })], [], '空字串：都不限');
  const env = { ...process.env, HOME: home };
  delete env.HEAVY_CHECK_REPO_SLOTS;
  const quota = repo => spawnSync(process.execPath, [script, 'quota', repo], { encoding: 'utf8', env });
  assert.equal(quota('ron-skills').stdout, 'QUOTA ron-skills 0\n');
  assert.equal(quota('other').stdout, 'QUOTA other -\n');
  assert.equal(quota('').status, 2);
  assert.match(parseArgs(['quota']).error, /quota/);
});

test('名額 0：run 印 SLOT_DELEGATED、exit 76、不執行命令也不排隊，log 記 delegated；stats 分開計', async t => {
  const { dir, env, start, status } = fixture(t, 1, { HEAVY_CHECK_REPO_SLOTS: 'ron-skills=0' });
  const result = await start('ron-skills:bin-check', `touch ${dir}/ran`).done;
  assert.equal(result.code, SLOT_DELEGATED_EXIT);
  assert.equal(result.stderr, 'SLOT_DELEGATED ron-skills:bin-check ci\n');
  assert.ok(!existsSync(join(dir, 'ran')), '交給 CI：不執行命令');
  assert.equal(slotDelegatedLine(result.code, result.stderr), 'SLOT_DELEGATED ron-skills:bin-check ci');
  assert.equal(slotDelegatedLine(75, result.stderr), undefined, '不是 76 不算');
  assert.equal(slotDelegatedLine(76, 'CHECK_FAIL x'), undefined, '沒有 SLOT_DELEGATED 行不算');
  assert.doesNotMatch(status().stdout, /WAITER/);
  const record = JSON.parse(readFileSync(join(env.HEAVY_CHECK_DIR, 'log.jsonl'), 'utf8').trim());
  assert.equal(record.delegated, true);
  assert.equal(record.exit, SLOT_DELEGATED_EXIT);
  // 其他 repo 不受影響。
  assert.equal((await start('spay2:push-gate', `touch ${dir}/spay-ran`).done).code, 0);
  assert.ok(existsSync(join(dir, 'spay-ran')));
  const stats = spawnSync(process.execPath, [script, 'stats'], { env, encoding: 'utf8' }).stdout;
  assert.match(stats, /^STATS ron-skills:bin-check n=0 timeouts=0 wait_p50=- wait_p90=- run_p50=- run_p90=- run_sum=0 wait_sum=0 delegated=1 fallback=0$/m);
  assert.match(stats, /^STATS spay2:push-gate n=1 .* delegated=0 fallback=0$/m);
});

test('名額 0 加 --fallback（或 HEAVY_SLOT_FALLBACK=1）：照舊排隊執行，排在 spay2 後面；log 記 fallback', async t => {
  const { env, status, holdUntil, enqueue, order } = fixture(t, 1, { HEAVY_CHECK_REPO_SLOTS: 'ron-skills=0' });
  const hold = await holdUntil('t:hold');
  const ron = await enqueue('ron-skills:bin-check', ['--fallback']);
  const spay = await enqueue('spay2:check-contracts');
  assert.deepEqual(status().stdout.split('\n').filter(l => l.startsWith('WAITER')).map(l => l.split(' ')[1]), ['spay2:check-contracts', 'ron-skills:bin-check']);
  hold.release();
  assert.deepEqual((await Promise.all([hold.done, ron.done, spay.done])).map(r => r.code), [0, 0, 0]);
  assert.deepEqual(order(), ['spay2:check-contracts', 'ron-skills:bin-check']);
  const viaEnv = spawnSync(process.execPath, [script, 'run', '--label', 'ron-skills:x', '--', 'true'], { env: { ...env, HEAVY_SLOT_FALLBACK: '1' }, encoding: 'utf8' });
  assert.equal(viaEnv.status, 0);
  assert.match(viaEnv.stderr, /SLOT_ACQUIRED ron-skills:x /);
  const records = readFileSync(join(env.HEAVY_CHECK_DIR, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.find(r => r.label === 'ron-skills:bin-check').fallback, true);
  assert.equal(records.find(r => r.label === 'spay2:check-contracts').fallback, undefined);
  assert.equal(parseArgs(['run', '--label', 'x:y', '--fallback', '--timeout', '5', '--', 'true']).fallback, true);
  assert.equal(parseArgs(['run', '--label', 'x:y', '--timeout', '5', '--fallback', '--', 'true']).timeoutSec, 5);
  assert.equal(parseArgs(['run', '--label', 'x:y', '--', 'true'], { HEAVY_SLOT_FALLBACK: '1' }).fallback, true);
});

test('沒設 repo-slots：同一組等待者的分配和以前一樣；名額 n > 0 的 repo 已滿時讓給下一級，不擋後面的 repo', () => {
  const since = '2026-11-24T00:00:00Z';
  const w = (pid, label, priority, sec) => ({ pid, label, priority, since: new Date(Date.parse(since) + sec * 1000).toISOString() });
  const now = Date.parse(since) + 60_000;
  const repos = ['spay2', 'ron-skills'];
  const waiters = [w(1, 'spay2:push-gate', 'high', 0), w(2, 'spay2:check', 'normal', 1), w(3, 'ron-skills:regression', 'normal', 2)];
  // 不限（空 Map）：spay2 在等，兩個空 slot 都給 spay2。
  assert.deepEqual([...queuePlan({ holders: [], waiters, slots: 2, now, repos, quotas: new Map() }).granted], [1, 2]);
  // spay2 名額 1：只給一支 spay2，另一個空 slot 給 ron-skills。
  assert.deepEqual([...queuePlan({ holders: [], waiters, slots: 2, now, repos, quotas: new Map([['spay2', 1]]) }).granted], [1, 3]);
  // spay2 已持有 1 個（名額 1）：spay2 的等待者不拿、也不擋 ron-skills。
  assert.deepEqual([...queuePlan({ holders: [{ label: 'spay2:x', pid: 9 }], waiters, slots: 2, now, repos, quotas: new Map([['spay2', 1]]) }).granted], [3]);
  // 名額 0 的 repo（只有 --fallback 會排進來）照舊排隊、不受名額限制。
  assert.deepEqual([...queuePlan({ holders: [], waiters: [w(3, 'ron-skills:regression', 'normal', 2)], slots: 2, now, repos, quotas: new Map([['ron-skills', 0]]) }).granted], [3]);
});
