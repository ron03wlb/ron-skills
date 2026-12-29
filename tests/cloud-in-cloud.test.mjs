// 總管在 Claude 雲端執行（coordinator: cloud，docs/cloud-flow.md 的「總管在哪裡跑」）：接力、鎖、合併工作、計數與用量紀錄、主線判定。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { main } from '../scripts/cloud/coordinator.mjs';
import { LIMITS, POLL, TIMED_TICK, parseConfig } from '../scripts/cloud/lib/config.mjs';
import { ghFetch, GitHub } from '../scripts/cloud/lib/github.mjs';
import { format, isCoordinator, parse } from '../scripts/cloud/lib/protocol.mjs';
import { roleReason } from '../scripts/cloud/lib/role-lock.mjs';
import { main as verdictMain, mainVerdict } from '../scripts/cloud/main-verdict.mjs';
import { CONTROL, HOUR, OWNER, REPO, World, session } from './helpers/fake-cloud-github.mjs';
import { env, write } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const CLOUD = { coordinator: 'cloud', merge_mode: 'auto', start_mode: 'label', checks_mode: 'reviewer' };
const temp = mkdtempSync(join(realTmpdir(), 'cloud-in-cloud-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const writes = w => w.requests.filter(({ method }) => method !== 'GET');
const only = w => { const active = w.active(); assert.equal(active.length, 1, w.log.slice(-6).join(' | ')); return active[0]; };
const roleOf = (d, who) => ({ id: d.id, role: d.role, issue: d.issue, pr: d.pr, sha: d.sha, session: session(who) });

/** 走到派出合併工作；回傳世界、PR 與合併派工。 */
const toMerge = async (config = {}) => {
  const w = new World({ ...CLOUD, ...config });
  w.issue(7);
  const pr = await w.implement(7);
  const r = await w.startReview(7);
  w.review(r, 2, 'pass', { check: w.passLine(pr.sha) });
  await w.run();
  const d = only(w);
  return { w, pr, d, review: r };
};
/** 合併工作：接手、合併、回報。 */
const mergeWork = async ({ w, d }, { outcome = 'done', who = 3 } = {}) => {
  w.ack(d, who);
  w.role = roleOf(d, who);
  await w.run('merge');
  w.result(d, who, outcome);
};

test('整條接力：實作 → 審查 → 合併工作 → 收尾並派下一張；全程是擁有者帳號，沒有 Deployment', async () => {
  const all = await toMerge();
  const { w, pr, d, review } = all;
  assert.deepEqual([d.role, d.issue, d.pr, d.sha], ['merge', 7, pr.number, pr.sha]);
  assert.equal(w.merges().length, 0, 'tick 自己不合併');
  assert.ok(w.labelsOf(7).includes('cloud-run'), '合併工作也用標籤啟動');
  w.issue(8);
  await mergeWork(all);
  assert.equal(w.merges().length, 1);
  const work = w.dispatches().find(({ role }) => role === 'work');
  assert.equal(w.bodies(pr.number).at(-1).split('\n')[0], format.merge({ pr: pr.number, sha: pr.sha, work: work.id, workSession: session(1), review: review.id, reviewSession: session(2) }));
  await w.run();
  assert.equal(w.issues.get(7).state, 'closed');
  assert.equal(w.issues.get(7).assignees.size, 0);
  assert.ok(w.outcomes().includes('ok merged'));
  assert.deepEqual([only(w).role, only(w).issue], ['work', 8]);
  assert.ok(!w.labelsOf(CONTROL).includes('cloud-stop'), '主線核對認得這次合併');
  assert.equal(w.deployments.length, 0);
  assert.deepEqual(new Set(w.lock.log), new Set(['acquire', 'release']));
  assert.equal(w.lock.held, false);
});

test('單子因 Closes 先關掉：合併算完成；沒合併就關掉的算作廢', async () => {
  const merged = await toMerge();
  await mergeWork(merged);
  merged.w.issues.get(7).state = 'closed';
  await merged.w.run();
  assert.ok(merged.w.outcomes().includes('ok merged'));
  assert.ok(merged.w.bodies(7).some(parse.done));
  const { w } = await toMerge();
  w.issues.get(7).state = 'closed';
  await w.run();
  assert.equal(w.outcomes().at(-1), 'cancelled issue-left');
});

test('merge_mode 是 human 時不派合併工作，照樣問擁有者；同意後停在可以合併', async () => {
  const w = new World({ ...CLOUD, merge_mode: 'human' });
  w.issue(7);
  const pr = await w.implement(7);
  w.review(await w.startReview(7), 2, 'pass', { check: w.passLine(pr.sha) });
  await w.run();
  assert.equal(w.active().length, 0);
  assert.equal(w.deployments.length, 0, '雲端建不了 Deployment，不試');
  w.answer(7, 'merge');
  await w.run();
  assert.ok(pr.labels.has('ready-to-merge'));
  w.land(pr);
  await w.run();
  assert.equal(w.issues.get(7).state, 'closed');
  assert.ok(!w.labelsOf(CONTROL).includes('cloud-stop'), '有「可以合併」紀錄的擁有者合併算合格');
});

// ── 完整檢查擋得住 ──
/** 審查結案、硬塞一個已接手的合併派工，再跑合併指令：這時擋得住的只剩合併條件本身。 */
const forceMerge = async (w, r, sha = r.sha) => {
  const d = { id: 'd-20261228-ffffffff', role: 'merge', issue: r.issue, pr: r.pr, sha };
  w.comment(r.issue, format.settled(r.id, 'ok', 'pass'));
  w.comment(r.issue, format.dispatch(d));
  w.ack(d, 3);
  w.role = roleOf(d, 3);
  await w.run('merge');
};
/** 審查一律寫通過，只有檢查不成立：不派合併工作，就算有人硬跑合併指令也不合併。 */
const UNCHECKED = {
  '沒過': (w, pr) => w.passLine(pr.sha, { result: 'fail', exit: 1, line: null }),
  '沒跑': () => undefined,
  '逾時': (w, pr) => w.passLine(pr.sha, { result: 'timeout', exit: undefined, line: null }),
  'commit 對不上': w => w.passLine('e'.repeat(40)),
  '跑到一半 PR 換了版本': (w, pr) => w.passLine(pr.sha, { result: 'sha-mismatch' }),
};
test('對照：檢查成立時，同一個硬塞的合併派工會合併', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  const pr = await w.implement(7);
  const r = await w.startReview(7);
  w.review(r, 2, 'pass', { check: w.passLine(pr.sha) });
  await forceMerge(w, r);
  assert.equal(w.merges().length, 1, w.log.at(-1));
});
for (const [name, line] of Object.entries(UNCHECKED)) test(`完整檢查${name}：不派合併，也合併不了`, async () => {
  const w = new World(CLOUD);
  w.issue(7);
  const pr = await w.implement(7);
  const r = await w.startReview(7);
  w.review(r, 2, 'pass', { check: line(w, pr) });
  const forced = structuredClone(w.comments);
  for (let i = 0; i < 3; i += 1) await w.run();
  assert.equal(w.dispatches().filter(({ role }) => role === 'merge').length, 0);
  assert.ok(!pr.labels.has('ready-to-merge'));
  w.comments = forced;
  await forceMerge(w, r);
  assert.equal(w.merges().length, 0);
});
test('完整檢查通過後又有新 commit：舊結果不算，不派合併，也合併不了', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  const pr = await w.implement(7);
  const r = await w.startReview(7);
  w.review(r, 2, 'pass', { check: w.passLine(pr.sha) });
  w.push(7, 1);
  assert.notEqual(r.sha, pr.sha);
  const forced = structuredClone(w.comments);
  for (let i = 0; i < 3; i += 1) await w.run();
  assert.equal(w.dispatches().filter(({ role }) => role === 'merge').length, 0);
  for (const sha of [r.sha, pr.sha]) { w.comments = structuredClone(forced); await forceMerge(w, r, sha); }
  assert.equal(w.merges().length, 0);
});

// ── 主線的必要檢查（reviewer 模式也要看）──
const ALL = ['checks', 'privacy / check', 'cloud-check'];
/** 走到審查通過；要求哪些必要檢查、GitHub 的檢查結果由測試決定。 */
const reviewed = async ({ required = ['checks'], conclusion = 'success', config = {}, before = () => {} } = {}) => {
  const w = new World({ ...CLOUD, ...config });
  w.required = required;
  w.issue(7);
  const pr = await w.implement(7, { conclusion });
  if (required.includes('privacy / check')) w.check(pr, 'success', { name: 'privacy / check' });
  const r = await w.startReview(7);
  await before(w, pr, r);
  w.review(r, 2, 'pass', { check: w.passLine(pr.sha) });
  return { w, pr, r };
};
const status = (w, pr, state) => w.statuses.push({ sha: pr.sha, context: 'cloud-check', state, created_at: new Date(w.tick()).toISOString() });
const rolesOf = w => w.dispatches().map(({ role, mode }) => (mode ? `${role}:${mode}` : role));
const wakes = (w, pr) => w.bodies(pr.number).filter(body => body.startsWith(`CLOUD_CHECK_RETRY ${pr.sha}\n`)).length;
const held = (w, pr) => { assert.ok(!rolesOf(w).includes('merge'), '沒有派合併'); assert.ok(!pr.labels.has('ready-to-merge'), '沒有標成可以合併'); };

test('必要檢查紅了：派修正，不標成可以合併；審查前就紅了也一樣，不浪費一次審查', async () => {
  const late = await reviewed({ before: (w, pr) => w.check(pr, 'failure') });
  await late.w.run();
  held(late.w, late.pr);
  assert.deepEqual(rolesOf(late.w), ['work:new', 'review', 'work:fix']);
  const early = new World(CLOUD);
  early.issue(7);
  await early.implement(7, { conclusion: 'failure' });
  await early.run();
  assert.deepEqual(rolesOf(early), ['work:new', 'work:fix']);
});

test('必要檢查還在跑：照樣先審查；審查通過後等它，跑完就在同一輪派合併', async () => {
  const { w, pr } = await reviewed({ conclusion: null });
  w.issue(8);
  let naps = 0;
  w.onSleep = () => { naps += 1; held(w, pr); assert.equal(w.active().length, 0, '等的時候不先開別張'); if (naps === 3) { pr.checks = []; w.check(pr, 'success'); } };
  await w.run();
  assert.equal(naps, 3);
  assert.match(w.log.join('\n'), /^WAITING #7 等待：必要檢查還沒有通過：checks$/m);
  assert.equal(only(w).role, 'merge');
});

test('必要檢查一直沒跑完：等幾次就先做別張，之後過了再合併；超過 3 小時才問擁有者', async () => {
  const { w, pr } = await reviewed({ conclusion: null });
  w.issue(8);
  await w.run();
  held(w, pr);
  assert.equal(w.slept, POLL.everyMs * POLL.times);
  assert.deepEqual([only(w).role, only(w).issue], ['work', 8]);
  const slow = await reviewed({ conclusion: null });
  await slow.w.run();
  const later = structuredClone({ comments: slow.w.comments, now: slow.w.now });
  slow.pr.checks = [];
  slow.w.check(slow.pr, 'success');
  await slow.w.run();
  assert.equal(only(slow.w).role, 'merge');
  Object.assign(slow.w, later);
  slow.w.now += LIMITS.timeoutMs + 60_000;
  slow.pr.checks = [];
  slow.w.check(slow.pr, null);
  await slow.w.run();
  assert.equal(slow.w.request(7), undefined, '剛重跑的重新計時');
  slow.w.now += LIMITS.timeoutMs + 60_000;
  await slow.w.run();
  assert.match(slow.w.bodies(7).join('\n'), /必要檢查超過 3 小時沒有可信的結果/);
  held(slow.w, slow.pr);
});

test('必要檢查是 cloud-check：狀態寫得比審查慢時等它，寫好就在同一輪派合併，不必叫醒', async () => {
  for (const required of [['cloud-check', 'privacy / check'], ALL]) {
    const { w, pr } = await reviewed({ required });
    let naps = 0;
    w.onSleep = ms => { w.now += ms; naps += 1; if (naps === 2) status(w, pr, 'success'); };
    await w.run();
    assert.deepEqual([naps, only(w).role, wakes(w, pr)], [2, 'merge', 0], required.join());
  }
});

test('cloud-check 還留著舊的沒過：不派修正；叫醒流程檔一次，寫好就合併', async () => {
  for (const old of ['failure', 'pending']) {
    const { w, pr } = await reviewed({ required: ALL, before: (world, pull) => status(world, pull, old) });
    w.onSleep = ms => { w.now += ms; if (wakes(w, pr) && w.statuses.at(-1).state !== 'success') status(w, pr, 'success'); };
    await w.run();
    assert.deepEqual([wakes(w, pr), only(w).role], [1, 'merge'], old);
    assert.ok(!rolesOf(w).includes('work:fix'));
  }
});

test('cloud-check 一直寫不上去：只叫醒一次，之後問擁有者；回答再試就重新叫醒', async () => {
  const { w, pr } = await reviewed({ required: ALL });
  w.onSleep = ms => { w.now += ms; };
  await w.run();
  assert.equal(wakes(w, pr), 1);
  held(w, pr);
  assert.equal(w.request(7), undefined);
  w.now += LIMITS.timeoutMs + 1000;
  await w.run();
  assert.equal(wakes(w, pr), 1);
  assert.equal(w.request(7).kind, 'decision');
  w.answer(7, 'retry');
  await w.run();
  assert.equal(wakes(w, pr), 2);
  status(w, pr, 'success');
  await w.run();
  assert.equal(only(w).role, 'merge');
});

test('隔很久才輪到：先叫醒再等，不直接問擁有者；別人貼的叫醒不算', async () => {
  const { w, pr } = await reviewed({ required: ALL });
  w.comment(pr.number, format.checkRetry(pr.sha), 'mallory');
  w.now += LIMITS.timeoutMs + 1000;
  await w.run();
  assert.equal(w.request(7), undefined);
  assert.equal(wakes(w, pr) + w.bodies(pr.number).filter(body => body === format.checkRetry(pr.sha)).length, 2);
  held(w, pr);
});

test('正在問要不要合併時 cloud-check 變回沒寫好：照樣叫醒流程檔，問題留著', async () => {
  const { w, pr } = await reviewed({ required: ALL, config: { merge_mode: 'human' }, before: (world, pull) => status(world, pull, 'success') });
  await w.run();
  const request = w.request(7);
  assert.equal(request.kind, 'merge');
  status(w, pr, 'pending');
  w.now += LIMITS.wakeMs + 1000;
  await w.run();
  assert.equal(wakes(w, pr), 1);
  assert.deepEqual([w.request(7).id, w.request(7).state], [request.id, 'open']);
});

test('總管在 Actions 時叫不動流程檔：只等，不留沒用的留言', async () => {
  const { w, pr } = await reviewed({ required: ALL, config: { coordinator: 'actions', start_mode: 'label' } });
  w.now += LIMITS.wakeMs + 1000;
  await w.run();
  assert.equal(wakes(w, pr), 0);
  assert.notEqual(w.log.at(-1), 'MERGE_PENDING');
  held(w, pr);
});

test('讀不到必要檢查：等，不當成通過；讀得到之後照常合併', async () => {
  const cases = {
    '回應裡沒有清單': w => { w.required = undefined; },
    '讀檢查被拒': w => w.failures.push({ method: 'GET', path: /check-runs$/, status: 403 }),
    '讀狀態被拒': w => w.failures.push({ method: 'GET', path: /\/statuses$/, status: 403 }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const { w, pr } = await reviewed({ required: ALL });
    status(w, pr, 'success');
    change(w);
    await w.run();
    held(w, pr);
    assert.equal(w.active().length, 0, name);
    assert.match(w.log.join('\n'), /^WAITING #7 等待：必要檢查讀不到/m, name);
    Object.assign(w, { required: ALL, failures: [] });
    await w.run();
    assert.equal(only(w).role, 'merge', name);
  }
});

test('job 一個步驟都沒跑（GitHub 分鐘用完）：等，不派修正；有跑而失敗照樣派', async () => {
  for (const [steps, wanted] of [[[], false], [[{ name: 'x' }], true]]) {
    const { w, pr } = await reviewed({ before: (world, pull) => { pull.checks = []; world.check(pull, 'failure'); world.runs.at(-1).steps = steps; } });
    await w.run();
    held(w, pr);
    assert.equal(rolesOf(w).includes('work:fix'), wanted);
  }
});

test('擁有者的合併問題開著時，必要檢查暫時沒過或讀不到：問題照舊、代號不變，主線前進也不派更新', async () => {
  const cases = {
    'GitHub 回 500': w => w.failures.push({ method: 'GET', path: /check-runs$/, status: 500 }),
    'GitHub 回 403': w => w.failures.push({ method: 'GET', path: /check-runs$/, status: 403 }),
    '讀不到狀態': w => w.failures.push({ method: 'GET', path: /\/statuses$/, status: 500 }),
    '重跑中': (w, pr) => w.check(pr, null),
    '被取消': (w, pr) => { w.tick(); w.check(pr, 'cancelled'); },
    'cloud-check 變成 pending': (w, pr) => status(w, pr, 'pending'),
  };
  for (const [name, change] of Object.entries(cases)) for (const ahead of [false, true]) for (const wait of [0, LIMITS.timeoutMs * 2]) {
    const { w, pr } = await reviewed({ required: ALL, config: { merge_mode: 'human' }, before: (world, pull) => status(world, pull, 'success') });
    await w.run();
    const { id } = w.request(7);
    const saved = { checks: [...pr.checks], statuses: [...w.statuses] };
    if (ahead) w.land(w.otherPull());
    w.now += wait;
    change(w, pr);
    const at = `${name} ahead=${ahead} wait=${wait}`;
    for (let i = 0; i < 2; i += 1) await w.run();
    assert.deepEqual([w.request(7).id, w.request(7).state, w.labelsOf(7).includes('needs-owner'), w.active().length], [id, 'open', true, 0], at);
    // 這時回答同意：檢查沒過之前不放行，過了才標成可以合併。
    w.answer(7, 'merge', { id });
    await w.run();
    held(w, pr);
    w.failures = [];
    pr.checks = saved.checks;
    status(w, pr, 'success');
    await w.run();
    assert.ok(pr.labels.has('ready-to-merge'), at);
    assert.ok(!rolesOf(w).includes('work:update'), at);
  }
});

test('合併問題開著時必要檢查真的失敗：作廢問題，派修正', async () => {
  const { w, pr } = await reviewed({ config: { merge_mode: 'human' } });
  await w.run();
  w.check(pr, 'failure');
  await w.run();
  assert.equal(w.request(7).state, 'void');
  assert.equal(only(w).mode, 'fix');
});

test('必要檢查被取消、逾時、過期：等，不派修正也不放行；重跑通過就合併；超過 3 小時才問，不算失敗', async () => {
  for (const conclusion of ['cancelled', 'timed_out', 'stale']) {
    const { w, pr } = await reviewed({ before: (world, pull) => { world.tick(); world.check(pull, conclusion); } });
    await w.run();
    held(w, pr);
    assert.deepEqual([rolesOf(w), w.active().length], [['work:new', 'review'], 0], `${conclusion}：先前的通過比較舊，不算`);
    w.tick();
    w.check(pr, 'success');
    await w.run();
    assert.equal(only(w).role, 'merge', conclusion);
    const late = await reviewed({ before: (world, pull) => { world.tick(); world.check(pull, conclusion); } });
    late.w.now += LIMITS.timeoutMs + 60_000;
    await late.w.run();
    assert.equal(late.w.slept, POLL.everyMs * POLL.times, '先重看幾次');
    assert.match(late.w.bodies(7).join('\n'), /必要檢查超過 3 小時沒有可信的結果/);
    assert.ok(!late.w.outcomes().some(line => line.startsWith('failed')));
    held(late.w, late.pr);
  }
});

test('重跑後又被取消：從那次重跑開始重新算 3 小時', async () => {
  const { w, pr } = await reviewed({ conclusion: 'cancelled' });
  w.now += LIMITS.timeoutMs + 60_000;
  pr.checks = [];
  w.check(pr, 'cancelled');
  await w.run();
  assert.equal(w.request(7), undefined);
  held(w, pr);
});

test('別的 App 的同名檢查不看：失敗不派修正，通過也不算數', async () => {
  const foreign = conclusion => (w, pr) => { w.tick(); w.check(pr, conclusion, { job: false }); pr.checks.at(-1).app = { slug: 'other-app' }; };
  const good = await reviewed({ before: foreign('failure') });
  await good.w.run();
  assert.equal(only(good.w).role, 'merge');
  const { w, pr } = await reviewed({ conclusion: 'none', before: foreign('success') });
  await w.run();
  held(w, pr);
  assert.equal(w.active().length, 0);
});

test('過了 3 小時才遇到一次讀不到：先重看，讀得到就照常合併，不問擁有者', async () => {
  const { w } = await reviewed();
  w.now += LIMITS.timeoutMs * 2;
  w.failures.push({ method: 'GET', path: /check-runs$/, status: 403 });
  w.onSleep = () => { w.failures = []; };
  await w.run();
  assert.equal(only(w).role, 'merge');
  assert.equal(w.request(7), undefined);
});

test('主線沒有必要檢查：沒有東西會擋，審查附的完整檢查通過就合併', async () => {
  const { w } = await reviewed({ required: [], conclusion: 'none' });
  await w.run();
  assert.equal(only(w).role, 'merge');
  assert.equal(w.slept, undefined);
});

test('標成可以合併之後必要檢查變紅：收回標籤', async () => {
  const { w, pr } = await reviewed({ config: { merge_mode: 'human' } });
  await w.run();
  w.answer(7, 'merge');
  await w.run();
  assert.ok(pr.labels.has('ready-to-merge'));
  w.check(pr, 'failure');
  await w.run();
  held(w, pr);
});

test('等必要檢查時鎖被別人接手：馬上停；硬塞的合併派工也合併不了', async () => {
  const lost = await reviewed({ conclusion: null });
  lost.w.onSleep = () => { lost.w.lock.lost = () => true; };
  await lost.w.run();
  assert.equal(lost.w.log.at(-1), 'LOCK_LOST');
  assert.equal(lost.w.slept, POLL.everyMs);
  for (const conclusion of [null, 'failure']) {
    const { w, r } = await reviewed({ before: (world, pr) => { pr.checks = []; world.check(pr, conclusion); } });
    await forceMerge(w, r);
    assert.equal(w.merges().length, 0);
  }
});

// ── 合併工作只合併派給它的那一個 ──
const REFUSE = {
  '沒接手過派工': w => { w.role = null; },
  '接手的是實作': w => { w.role.role = 'work'; },
  '派工的版本不是最新': w => { w.role.sha = 'e'.repeat(40); },
  '派工的 PR 不同': w => { w.role.pr = 999; },
  '派工的單不同': w => { w.role.issue = 8; },
  '總開關停下': w => w.issues.get(CONTROL).labels.add('cloud-stop'),
  '主線核對不合格，標籤還沒掛上': w => w.comment(CONTROL, `CLOUD_AUDIT_BAD ${'e'.repeat(40)}`),
  '有新的 commit': w => w.push(7, 1),
  '補了要修正的結論': (w, { review }) => w.review(review, 2, 'fix'),
  '主線前進': w => w.land(w.otherPull()),
  '拿不到鎖': w => { w.lock.busy = true; },
  '鎖被別人接手': w => { w.lock.lost = () => true; },
  '合併派工超過 3 小時': w => { w.now += LIMITS.timeoutMs + 1; },
  '合併派工超過 3 小時，已結案': async w => { w.now += LIMITS.timeoutMs + 1; const { role } = w; w.role = null; await w.run(); w.role = role; assert.ok(w.outcomes().includes('failed timeout')); },
  '已回報做不到': (w, { d }) => w.result(d, 3, 'blocked'),
  '回報做不到，已結案': async (w, { d }) => { w.result(d, 3, 'blocked'); await w.run(); assert.ok(w.outcomes().includes('failed blocked')); },
  '派工被當成沒人接手而收回': (w, { d }) => w.comment(7, format.settled(d.id, 'lost', 'not-acked')),
  '派工留言不見了': (w, { d }) => { w.comments = w.comments.filter(({ body }) => parse.dispatch(body)?.id !== d.id); },
  '最後核對時設定變了': w => { let reads = 0; const real = w.route.bind(w); w.route = (method, path, ...rest) => { if (path.startsWith('/contents/.github/cloud-flow.json') && (reads += 1) === 2) w.config = { ...w.config, check_timeout_minutes: 44 }; return real(method, path, ...rest); }; },
};
for (const [name, change] of Object.entries(REFUSE)) test(`合併工作不合併：${name}`, async () => {
  const all = await toMerge();
  const { w, d } = all;
  w.ack(d, 3);
  w.role = roleOf(d, 3);
  await change(w, all);
  await w.run('merge');
  assert.equal(w.merges().length, 0);
  assert.equal(w.bodies(all.pr.number).filter(parse.merge).length, 0, '沒合併就不留合併紀錄');
});

test('合併工作做不到：回報 blocked 就標成可以合併，不再派；GitHub 拒絕也一樣', async () => {
  const blocked = await toMerge();
  blocked.w.ack(blocked.d, 3);
  blocked.w.result(blocked.d, 3, 'blocked');
  const refused = await toMerge();
  refused.w.failures = [{ method: 'PUT', path: /merge$/, status: 403 }];
  await mergeWork(refused);
  for (const { w, pr } of [blocked, refused]) {
    for (let i = 0; i < 3; i += 1) await w.run();
    assert.ok(pr.labels.has('ready-to-merge'));
    assert.equal(w.dispatches().filter(({ role }) => role === 'merge').length, 1);
  }
});

test('合併工作說做完但沒合併：同一版最多派 2 次，之後標成可以合併', async () => {
  const { w, pr, d: first } = await toMerge();
  let d = first;
  for (let i = 0; i < 2; i += 1) {
    w.ack(d, 3 + i);
    w.result(d, 3 + i, 'done');
    await w.run();
    d = w.active()[0];
  }
  assert.equal(d, undefined);
  assert.equal(w.dispatches().filter(({ role }) => role === 'merge').length, 2);
  assert.ok(pr.labels.has('ready-to-merge'));
});

test('角色鎖：只有合併工作能跑合併指令，而且只有那一條', () => {
  const say = (role, name, args) => roleReason({ tool: 'Bash', role: { role }, commands: [{ name, args, dir: '/' }] }, { repoPath: () => undefined, readText: () => undefined, branch: () => 'x' });
  const fixed = ['scripts/cloud/coordinator.mjs', 'merge'];
  for (const role of ['work', 'review', 'refine', 'retro', null]) assert.match(say(role, 'node', fixed), /^CLOUD_ROLE 雲端工作不能合併/);
  assert.equal(say('merge', 'node', fixed), null);
  assert.match(say('merge', 'gh', ['pr', 'merge', '5']), /不能合併/);
  assert.match(say('merge', 'gh', ['api', '-X', 'PUT', 'repos/a/b/pulls/5/merge']), /不能合併/);
  for (const role of ['work', 'review', 'merge']) assert.equal(say(role, 'node', ['scripts/cloud/coordinator.mjs', 'tick']), null);
});

// ── 鎖 ──
test('鎖一直被占著：等到放棄，什麼都不寫；放開後照常', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  await w.run();
  w.requests = [];
  w.lock.busy = true;
  assert.equal(await w.run(), 0);
  assert.equal(w.log.at(-1), 'TICK_BUSY');
  assert.ok(w.slept >= 60_000);
  assert.deepEqual(writes(w), []);
});

test('途中失去鎖：馬上停，之後不再寫', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  await w.run();
  const d = only(w);
  w.ack(d, 1);
  w.result(d, 1, 'blocked');
  w.requests = [];
  w.lost = undefined;
  w.lock.lost = () => true;
  await w.run();
  assert.equal(w.log.at(-1), 'LOCK_LOST');
  assert.deepEqual(writes(w), []);
});

test('做到一半丟錯也會放開鎖', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  w.failures = [{ method: 'POST', path: /comments$/, status: 500 }];
  await assert.rejects(w.run());
  assert.equal(w.lock.log.at(-1), 'release');
});

// ── 在哪裡跑 ──
test('設定不是自己時什麼都不做：Actions 與雲端互不重複', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  const actions = (command, log) => main([command], { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: REPO }, { fetch: (url, init) => w.fetch(url, init), log: line => log.push(line), sleep: async () => {} });
  w.requests = [];
  for (const command of ['run', 'merge', 'request-retro', 'tick']) {
    const log = [];
    assert.equal(await actions(command, log), 0);
    assert.deepEqual(log, ['NOT_HERE coordinator=cloud']);
  }
  const mode = [];
  await actions('mode', mode);
  assert.equal(mode[0], 'start_mode=off', '流程檔不開合併 job 與 api job');
  const other = new World({});
  other.issue(7);
  for (const command of ['tick', 'merge', 'run']) await other.runInCloud([command]);
  assert.deepEqual(other.log, Array(3).fill('NOT_HERE coordinator=actions'));
  assert.deepEqual([...writes(w), ...writes(other)], []);
});

test('設定：雲端總管只能配 label 與 reviewer；沒寫就是 actions', () => {
  const parsed = extra => parseConfig(JSON.stringify({ ...new World(CLOUD).config, ...extra }));
  assert.deepEqual(parsed({}).errors, []);
  assert.equal(parsed({ start_mode: 'api' }).errors.length, 1);
  assert.equal(parsed({ checks_mode: 'github' }).errors.length, 1);
  assert.equal(parsed({ coordinator: 'mac' }).errors.length, 1);
  assert.equal(parsed({ coordinator: undefined }).config.coordinator, 'actions');
});

test('actions 模式不收擁有者帳號寫的派工；cloud 模式才收，別人的都不收', () => {
  const by = (login, type = 'User') => ({ login, type });
  assert.ok(!isCoordinator(by(OWNER), { owner: OWNER, coordinator: 'actions' }));
  assert.ok(!isCoordinator(by(OWNER), { owner: OWNER }));
  assert.ok(isCoordinator(by(OWNER), { owner: OWNER, coordinator: 'cloud' }));
  assert.ok(!isCoordinator(by('mallory'), { owner: OWNER, coordinator: 'cloud' }));
});

// ── 計數與用量 ──
test('定時總管：留一則紀錄，結束時補上動作數、請求數與秒數；接力的 tick 不留', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  const ticks = () => w.bodies(CONTROL).filter(body => parse.tick(body));
  await w.run();
  assert.equal(ticks().length, 0);
  await w.run('tick', '--timed');
  assert.equal(ticks().length, 1);
  const [, actions, requests] = ticks()[0].match(/state=done actions=(\d+) requests=(\d+) seconds=\d+$/m);
  assert.equal(Number(actions), 0);
  assert.ok(Number(requests) > 5);
  assert.match(ticks()[0], /session=https:\/\/claude\.ai\/code\/session_0000000099 /);
  assert.match(ticks()[0], new RegExp(`^CLOUD_USAGE ${parse.tick(ticks()[0]).id} role=tick model=unknown `, 'm'), '用量和這次 tick 同一則');
});

test('定時總管算進每日 10 次；頻率與算不算寫在同一處', async () => {
  assert.deepEqual(TIMED_TICK, { everyHours: 12, perDay: 2 });
  assert.equal(LIMITS.daily, 10);
  for (const [ticks, started] of [[LIMITS.daily - 1, 1], [LIMITS.daily, 0]]) {
    const w = new World(CLOUD);
    busyDay(w, { ticks });
    w.issue(7);
    await w.run();
    assert.equal(w.active().length, started, `${ticks} 次`);
  }
  const other = new World(CLOUD);
  busyDay(other, { ticks: LIMITS.daily, day: '20261227' });
  other.now += 24 * HOUR;
  other.issue(7);
  await other.run();
  assert.equal(other.active().length, 1, '昨天的不算');
});

/** 一天的安排：started 次已結束的派工、ticks 次定時總管，全部在台北時間 12-28 當天。 */
const busyDay = (w, { started = 0, ticks = 0, day = '20261228' } = {}) => {
  for (let i = 0; i < started; i += 1) { const id = `d-${day}-${String(i).padStart(8, '0')}`; w.comment(CONTROL, format.dispatch({ id, role: 'retro', issue: CONTROL })); w.comment(CONTROL, format.settled(id, 'ok', 'done')); }
  for (let i = 0; i < ticks; i += 1) w.comment(CONTROL, format.tick({ id: `d-${day}-${String(i).padStart(8, 'e')}`, session: session(50 + i), state: 'done' }));
};
/** 今天總共啟動了幾個雲端 session：派工加定時總管。 */
const startedToday = w => w.dispatches().length + w.bodies(CONTROL).filter(parse.tick).length;

/** 已經做完並通過的每日主線檢查。 */
const mainChecked = w => {
  const d = { id: 'd-20261228-000000cc', role: 'main', issue: CONTROL, sha: w.mainSha };
  w.comment(CONTROL, format.dispatch(d));
  w.ack(d, 90);
  w.say(CONTROL, `${format.mainChecked(d.id, d.sha, { drill: false, session: session(90) })}\n\n${w.passLine(d.sha)}`);
  w.comment(CONTROL, format.settled(d.id, 'ok', 'main-pass'));
};

test('每日上限：替還沒跑的定時總管和每日主線檢查保留名額', async () => {
  const left = LIMITS.daily - TIMED_TICK.perDay - 1;
  for (const [day, goes] of [[{ started: left - 1 }, true], [{ started: left }, false], [{ started: left, ticks: 1 }, false], [{ started: left - 1, ticks: 1 }, true], [{ started: left - 1, ticks: TIMED_TICK.perDay }, true], [{ started: left, ticks: TIMED_TICK.perDay }, false]]) {
    const w = new World(CLOUD);
    busyDay(w, day);
    // 定時總管跑過的話，每日主線檢查也做完了。
    if (day.ticks) mainChecked(w);
    w.issue(7);
    await w.run();
    assert.equal(w.active().length, goes ? 1 : 0, JSON.stringify(day));
  }
});

test('一整天一直有事做：派工加定時總管，總數不超過 10；拿不到鎖的那次也算', async () => {
  for (const at of [[0, 1], [5, 11], [30, 31]]) for (const busy of [false, true]) {
    const w = new World(CLOUD);
    for (let n = 10; n < 30; n += 1) w.issue(n);
    for (let round = 0; round < 32; round += 1) {
      if (at.includes(round)) { if (w.lock) w.lock.busy = busy; await w.run('tick', '--timed'); w.lock.busy = false; }
      await w.run();
      for (const d of w.active()) {
        w.ack(d, 60 + round);
        if (d.role === 'main') w.say(CONTROL, `${format.mainChecked(d.id, d.sha, { drill: false, session: session(60 + round) })}\n\n${w.passLine(d.sha)}`);
        else w.result(d, 60 + round, 'owner');
      }
    }
    assert.equal(w.dispatches().filter(({ role }) => role === 'main').length, 1);
    assert.equal(startedToday(w), LIMITS.daily, `定時在第 ${at} 輪，占著 ${busy}`);
  }
});

test('定時總管拿不到鎖也留紀錄並計數；接力的 tick 拿不到鎖什麼都不寫', async () => {
  const w = new World(CLOUD);
  await w.run();
  w.lock.busy = true;
  await w.run('tick', '--timed');
  assert.equal(w.log.at(-1), 'TICK_BUSY');
  assert.deepEqual(w.bodies(CONTROL).flatMap(body => parse.tick(body)?.state ?? []), ['busy']);
});

test('派工留言寫好後重讀，發現名額已滿：收回，不啟動', async () => {
  const w = new World(CLOUD);
  busyDay(w, { started: LIMITS.daily - TIMED_TICK.perDay - 2 });
  w.issue(7);
  w.onComment = entry => { if (parse.dispatch(entry.body)) { w.onComment = undefined; busyDay(w, { started: 1, day: '20261229' }); } };
  await w.run();
  assert.equal(w.active().length, 0);
  assert.ok(!w.labelsOf(7).includes('cloud-run'));
});

// ── 從雲端改回 actions ──
const manual = (w, n) => w.log.filter(line => line.startsWith(`要人處理 #${n}：`));
/** 雲端做到一半，結束進行中的派工，改回 actions 後跑 3 次。 */
const backToActions = async w => {
  for (const d of w.active()) w.comment(d.issue, format.settled(d.id, 'cancelled', 'issue-left'));
  w.config = { ...w.config, coordinator: 'actions' };
  w.log = [];
  w.requests = [];
  for (let i = 0; i < 3; i += 1) await w.cycle();
};
test('雲端改回 actions：雲端留下的認領逐張印出要人處理，不派工、不合併', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  await w.implement(7);
  w.review(await w.startReview(7), 2, 'fix');
  await w.run();
  assert.equal(only(w).mode, 'fix');
  await backToActions(w);
  assert.equal(manual(w, 7).length, 3, w.log.join(' | '));
  assert.ok(!w.log.some(line => /別的 session 認領中/.test(line)));
  assert.equal(w.merges().length, 0);
  assert.ok(!w.comments.some(({ login, body }) => login !== OWNER && parse.dispatch(body)));
  w.issue(8);
  await w.run();
  assert.deepEqual(w.active().map(({ issue }) => issue), [8], '其他單照做');
});
test('雲端改回 actions：可以合併的 PR 也不自動合併', async () => {
  const { w } = await toMerge();
  await backToActions(w);
  assert.equal(manual(w, 7).length, 3);
  assert.equal(w.merges().length, 0);
});
test('雲端改回 actions：只拿掉負責人不算處理好；放開認領但 PR 還在，仍要人處理', async () => {
  const { w, pr } = await toMerge();
  w.issues.get(7).assignees.clear();
  await backToActions(w);
  assert.equal(manual(w, 7).length, 3);
  w.comment(7, format.release(7));
  // commit 有沒有寫 session 都一樣：現在的總管沒派過這張的實作。
  for (const message of [pr.commits[0].commit.message, 'feat: x']) {
    pr.commits[0].commit.message = message;
    w.log = [];
    await w.run();
    assert.match(manual(w, 7).join(), new RegExp(`PR #${pr.number}`));
  }
  assert.equal(w.active().length, 0);
});
test('雲端改回 actions：照文件放開認領、關掉 PR、回答重做之後，照常重新派工', async () => {
  const { w, pr } = await toMerge();
  await backToActions(w);
  w.issues.get(7).assignees.clear();
  w.comment(7, format.release(7));
  Object.assign(pr, { state: 'closed', closedAt: w.tick() });
  await w.run();
  w.answer(7, 'retry');
  await w.run();
  assert.deepEqual(w.active().map(({ role, mode }) => [role, mode]), [['work', 'new']], w.log.slice(-4).join(' | '));
  // 沒刪舊分支、從它接著做：新 PR 帶著雲端期間的 commit，也要人處理。
  const [d] = w.active();
  w.ack(d, 5);
  const next = w.push(7, 5);
  next.commits.unshift(...pr.commits);
  w.result(d, 5, 'done', { sha: next.sha });
  w.log = [];
  await w.run();
  assert.equal(manual(w, 7).length, 1, w.log.join(' | '));
});
test('雲端改回 actions：還沒有 PR 的，放開認領就重新派工；雲端期間啟動的次數仍算進當天', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  await w.run();
  await backToActions(w);
  assert.equal(manual(w, 7).length, 3);
  w.issues.get(7).assignees.clear();
  await w.run();
  assert.equal(w.active().length, 0, '只拿掉負責人不算處理好');
  w.comment(7, format.release(7));
  await w.run();
  assert.equal(w.active().length, 1);
  const full = new World(CLOUD);
  busyDay(full, { started: LIMITS.daily });
  full.config = { ...full.config, coordinator: 'actions' };
  full.issue(7);
  await full.run();
  assert.equal(full.active().length, 0);
});

test('外人的留言卡不住流程，也不占名額：認領、派工、接手、定時紀錄、停下的紀錄都不算', async () => {
  for (const coordinator of ['actions', 'cloud']) {
    const w = new World({ ...CLOUD, coordinator });
    w.issue(7);
    const id = 'd-20261228-aaaaaaaa';
    const say = (n, body) => w.say(n, body, 'mallory');
    say(7, format.claim(7));
    say(7, format.dispatch({ id, role: 'work', issue: 7, mode: 'new' }));
    say(7, format.ack(id, session(1)));
    say(CONTROL, `CLOUD_AUDIT_BAD ${'e'.repeat(40)}`);
    for (let i = 0; i < 20; i += 1) {
      say(CONTROL, format.tick({ id: `d-20261228-${String(i).padStart(8, '0')}`, session: session(50 + i), state: 'done' }));
      say(CONTROL, format.dispatch({ id: `d-20261228-${String(i).padStart(8, 'b')}`, role: 'retro', issue: CONTROL }));
    }
    // 真的工作用同一個 session 連結：外人的紀錄若算數，這個 PR 會被當成雲端期間做的。
    const pr = await w.implement(7);
    await w.run();
    assert.deepEqual(w.active().map(({ role, pr: on }) => [role, on]), [['review', pr.number]], `${coordinator}：${w.log.slice(-3).join(' | ')}`);
    assert.deepEqual(manual(w, 7), []);
  }
});

// ── 主線核對 ──
test('雲端 PR 沒有總管的紀錄就進了主線：整條停下；一般 PR 由擁有者合併照舊合格', async () => {
  const { w, pr } = await toMerge();
  w.land(pr);
  await w.run();
  assert.ok(w.labelsOf(CONTROL).includes('cloud-stop'));
  assert.ok(w.bodies(CONTROL).some(body => /no-merge-record/.test(body)));
  const plain = new World(CLOUD);
  plain.land(plain.otherPull());
  await plain.run();
  assert.ok(!plain.labelsOf(CONTROL).includes('cloud-stop'));
});

// ── gh api ──
const bin = join(temp, 'bin');
write(bin, { gh: `#!/usr/bin/env node
const args = process.argv.slice(2);
const body = args.includes('--input') ? require('node:fs').readFileSync(0, 'utf8') : '';
const path = args[args.indexOf('--method') + 2];
if (path.endsWith('down')) { console.error('error connecting'); process.exit(1); }
const status = path.endsWith('missing') ? 404 : args.includes('DELETE') ? 204 : 200;
process.stdout.write('HTTP/2.0 ' + status + ' X\\r\\nContent-Type: application/json\\r\\nLink: <a>; rel="next"\\r\\n\\r\\n' + (status === 204 ? '' : JSON.stringify({ args, body, text: 'a\\n\\nb' })));
process.exit(status > 299 ? 1 : 0);
` });
chmodSync(join(bin, 'gh'), 0o755);
test('雲端經 gh api 讀寫：狀態碼、內容、404、204 與斷線都分得出來', async () => {
  const gh = new GitHub({ repo: REPO, fetch: ghFetch({ ...env, PATH: `${bin}:${env.PATH}` }), sleep: async () => {} });
  const got = await gh.get('/issues/1?x=1');
  assert.deepEqual(got.args, ['api', '--include', '--method', 'GET', `repos/${REPO}/issues/1?x=1`]);
  assert.equal(got.text, 'a\n\nb');
  assert.equal((await gh.comment(1, '內文')).body, JSON.stringify({ body: '內文' }));
  assert.equal(await gh.find('/missing'), null);
  assert.equal(await gh.request('DELETE', '/x'), null);
  await assert.rejects(gh.get('/down'), /連線失敗/);
  assert.equal(gh.requests, 7, '斷線的讀取重試 3 次也算');
});

// ── session.mjs 認得雲端總管 ──
test('session start：雲端模式收擁有者帳號寫的派工，接手後自己拿掉 cloud-run；actions 模式不收', () => {
  const ID = 'd-20261228-0000000a';
  const calls = join(temp, 'calls');
  const fake = join(temp, 'bin-session');
  write(fake, { gh: `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, args.join(' ') + '\\n');
const store = process.env.CALLS + '.json';
const all = JSON.parse(fs.readFileSync(store, 'utf8'));
if (args[1] === 'repos/{owner}/{repo}') console.log(JSON.stringify({ owner: { login: 'acme' } }));
else if (args.includes('DELETE')) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
else if (args.includes('POST')) { all.push({ id: 9, performed_via_github_app: { slug: 'claude', id: 1236702 }, user: { login: 'acme', type: 'User' }, body: JSON.parse(fs.readFileSync(0, 'utf8')).body }); fs.writeFileSync(store, JSON.stringify(all)); console.log('{}'); }
else console.log(JSON.stringify(all));
` });
  chmodSync(join(fake, 'gh'), 0o755);
  for (const [coordinator, status] of [['cloud', 0], ['actions', 4]]) {
    const root = join(temp, `repo-${coordinator}`);
    cpSync(new URL('../scripts/cloud', import.meta.url), join(root, 'scripts/cloud'), { recursive: true });
    write(root, { '.github/cloud-flow.json': JSON.stringify({ ...new World(CLOUD).config, coordinator }), 'home/.keep': '' });
    writeFileSync(calls, '');
    writeFileSync(`${calls}.json`, JSON.stringify([{ id: 1, user: { login: 'acme', type: 'User' }, body: format.dispatch({ id: ID, role: 'work', issue: 7, mode: 'new' }) }]));
    const result = spawnSync(process.execPath, [join(root, 'scripts/cloud/session.mjs'), 'start', '7'], { encoding: 'utf8', env: { ...env, HOME: join(root, 'home'), PATH: `${fake}:${env.PATH}`, CALLS: calls, CLOUD_ACK_SETTLE_MS: '1', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_AAAAAAAAAA' } });
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(/DELETE repos\/\{owner\}\/\{repo\}\/issues\/7\/labels\/cloud-run/.test(readFileSync(calls, 'utf8')), coordinator === 'cloud');
  }
});

// ── 主線算不算通過 ──
const landed = async () => {
  const all = await toMerge();
  await mergeWork(all);
  const { w, pr } = all;
  w.trees = new Map([[w.mainSha, pr.sha]]);
  return all;
};
const ghOf = w => new GitHub({ repo: REPO, fetch: (url, init) => w.fetch(url, init), sleep: async () => {} });
const NEVER = [{ status: 'completed', conclusion: 'failure', steps: [] }];
const RAN = [{ status: 'completed', conclusion: 'failure', steps: [{ name: 'x' }] }];
const run = (w, fields) => w.mainRuns.push({ id: w.mainRuns.length + 1, workflow_id: 'checks', path: '.github/workflows/checks.yml', head_sha: w.mainSha, status: 'completed', conclusion: 'failure', jobs: NEVER, run_attempt: 1, event: 'push', head_repository: { full_name: REPO }, ...fields });
const OLD = { head_sha: '0'.repeat(39) + 'f' };
const DONE = [{ status: 'completed', conclusion: 'success', steps: [{ name: 'x' }] }];
/** fork 的 main 分支開的 PR：GitHub 用 branch=main 查時也會列出來。 */
const FORK = { ...OLD, event: 'pull_request', head_repository: { full_name: 'mallory/demo' } };

test('主線判定：內容相同、審查跑過完整檢查、檢查沒開始、沒有舊的失敗，才算通過', async () => {
  const { w, pr, review } = await landed();
  assert.deepEqual(await mainVerdict(ghOf(w)), { sha: w.mainSha, pr: pr.number, review: review.id });
  run(w, { ...OLD, jobs: RAN });
  run(w, { ...OLD, conclusion: 'success' });
  run(w, {});
  // 之前那次也沒開始、重跑才通過：從來沒有真的失敗過。
  run(w, { conclusion: 'success', run_attempt: 2, earlier: NEVER, jobs: DONE });
  // 外人的 PR 不管待核准還是失敗，都和主線無關。
  run(w, { ...FORK, conclusion: 'action_required', jobs: [] });
  run(w, { ...FORK, head_sha: w.mainSha, jobs: RAN });
  run(w, { ...FORK, event: 'push', jobs: RAN });
  run(w, { ...FORK, head_repository: null, jobs: RAN });
  const log = [];
  assert.equal(await verdictMain([], {}, { repo: REPO, fetch: (url, init) => w.fetch(url, init), log: line => log.push(line) }), 0);
  assert.deepEqual(log, [`MAIN_PASS ${w.mainSha} pr=${pr.number} review=${review.id}`]);
});

const UNVERIFIED = {
  '最新的 commit 不是雲端 PR': [w => w.land(w.otherPull()), /^not-cloud-merge$/],
  '內容和 PR 不同': [w => w.trees.clear(), /^tree-differs$/],
  '沒有合併紀錄': [w => { w.comments = w.comments.filter(({ body }) => !parse.merge(body)); }, /^no-review-check$/],
  '審查沒跑完整檢查': [w => { const c = w.comments.find(({ body }) => parse.review(body)); c.body = c.body.replace('result=pass', 'result=timeout'); }, /^no-review-check$/],
  '審查留言是本機貼的': [w => { Object.assign(w.comments.find(({ body }) => parse.review(body)), { app: undefined, appId: undefined }); }, /^no-review-check$/],
  '審查超過 3 小時才貼': [w => { const c = w.comments.find(({ body }) => parse.review(body)); c.at += 4 * 3600_000; }, /^no-review-check$/],
  '審查留言被編輯': [w => { w.comments.find(({ body }) => parse.review(body)).edited = w.tick(); }, /^no-review-check$/],
  '事後補了要修正': [(w, { review }) => w.review(review, 2, 'fix'), /^no-review-check$/],
  '檢查有跑而失敗': [w => run(w, { jobs: RAN }), /^main-check /],
  '檢查被取消，一步都沒跑': [w => run(w, { conclusion: 'cancelled' }), /^main-check /],
  '檢查逾時': [w => run(w, { conclusion: 'timed_out' }), /^main-check /],
  '檢查真的失敗過，重跑一步都沒跑': [w => run(w, { run_attempt: 2, earlier: RAN }), /^main-check /],
  '檢查真的失敗過，重跑才通過': [w => run(w, { conclusion: 'success', run_attempt: 2, earlier: RAN, jobs: DONE }), /^main-check /],
  '之前的失敗重跑一步都沒跑': [w => run(w, { ...OLD, run_attempt: 3, earlier: RAN }), /^main-failure .*checks/],
  '之前的失敗，重跑變成略過': [w => { run(w, { ...OLD, jobs: RAN }); run(w, { ...OLD, conclusion: 'skipped', run_attempt: 2, earlier: NEVER, jobs: [] }); }, /^main-failure .*checks/],
  '主線失敗後，fork 的 PR 執行成功': [w => { run(w, { ...OLD, jobs: RAN }); run(w, { ...FORK, conclusion: 'success', jobs: DONE }); }, /^main-failure .*checks/],
  '主線失敗後，fork 自己推送的執行成功': [w => { run(w, { ...OLD, jobs: RAN }); run(w, { ...FORK, event: 'push', conclusion: 'success', jobs: DONE }); }, /^main-failure .*checks/],
  '主線失敗後，同一個 repo 的 PR 執行成功': [w => { run(w, { ...OLD, jobs: RAN }); for (const event of ['pull_request', 'pull_request_target']) run(w, { ...OLD, event, conclusion: 'success', jobs: DONE }); }, /^main-failure .*checks/],
  'fork 的執行多到查不完': [w => { run(w, { ...OLD, jobs: RAN }); for (let i = 0; i < 1000; i += 1) run(w, FORK); }, /^history-unclear /],
  '檢查還在跑': [w => run(w, { status: 'in_progress', conclusion: null }), /^main-check /],
  '失敗但一個 job 都沒有': [w => run(w, { jobs: [] }), /^main-check /],
  '每週檢查之前失敗還沒處理': [w => { run(w, { ...OLD, workflow_id: 'weekly', jobs: RAN }); run(w, { ...OLD, workflow_id: 'weekly' }); }, /^main-failure .*weekly/],
  '每週檢查失敗後只有略過的執行': [w => { run(w, { ...OLD, workflow_id: 'weekly', jobs: RAN }); run(w, { ...OLD, workflow_id: 'weekly', conclusion: 'skipped' }); }, /^main-failure .*weekly/],
  '往回看太久都沒有真的跑過': [w => { for (let i = 0; i < 300; i += 1) run(w, OLD); run(w, { ...OLD, jobs: RAN }); w.mainRuns.unshift(w.mainRuns.pop()); }, /^history-unclear /],
  'Actions 以外的檢查失敗': [w => { w.mainChecks = [{ conclusion: 'failure', app: { slug: 'other' } }]; }, /^main-check other$/],
  '「可以合併」紀錄已作廢': [(w, { pr }) => { const c = w.comments.find(({ body }) => parse.merge(body)); c.body = format.ready({ ...parse.merge(c.body), pr: pr.number, sha: pr.sha, by: 'auto', state: 'void' }); }, /^no-review-check$/],
  '核對途中主線又前進': [w => { const real = w.route.bind(w); w.route = (method, path, ...rest) => { if (path === '/actions/workflows') w.land(w.otherPull()); return real(method, path, ...rest); }; }, /^main-moved$/],
  '設定壞了': [w => { w.configText = '{'; }, /^config-error$/],
};
for (const [name, [change, reason]] of Object.entries(UNVERIFIED)) test(`主線判定不算通過：${name}`, async () => {
  const all = await landed();
  change(all.w, all);
  const verdict = await mainVerdict(ghOf(all.w));
  assert.match(verdict.reason ?? 'pass', reason);
});
