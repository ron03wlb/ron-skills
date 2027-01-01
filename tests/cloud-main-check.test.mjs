// 每日主線檢查（docs/cloud-flow.md 的「每日主線檢查」）：派工時機與名額、結果採不採信、停下與開單、演練。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStatus } from '../scripts/cloud/check-status.mjs';
import { requestCheck } from '../scripts/cloud/request-check.mjs';
import { requestDrill } from '../scripts/cloud/request-main-drill.mjs';
import { BOT_LOGIN, LIMITS, TIMED_TICK } from '../scripts/cloud/lib/config.mjs';
import { history } from '../scripts/cloud/lib/decide.mjs';
import { GitHub } from '../scripts/cloud/lib/github.mjs';
import { mainResult, mainTroubles } from '../scripts/cloud/lib/main-check.mjs';
import { checkPassed, format, parse } from '../scripts/cloud/lib/protocol.mjs';
import { roleReason } from '../scripts/cloud/lib/role-lock.mjs';
import { drillOutcome } from '../scripts/cloud/verify.mjs';
import { CONTROL, HOUR, OWNER, REPO, World, session } from './helpers/fake-cloud-github.mjs';

const CLOUD = { coordinator: 'cloud', merge_mode: 'auto', start_mode: 'label', checks_mode: 'reviewer' };
const TITLES = { failed: '每日主線檢查沒過', missing: '每日主線檢查沒有跑到', drill: '【演練】每日主線檢查' };
const timed = w => w.run('tick', '--timed');
const github = w => new GitHub({ token: 't', repo: REPO, fetch: (url, init) => w.fetch(url, init), sleep: async () => {} });
const drill = (w, login = OWNER, env = {}) => requestDrill(github(w), login, { env, now: () => w.now, random: w.random, log: line => w.log.push(line) });
const mains = w => w.dispatches().filter(({ role }) => role === 'main');
const running = w => w.active().find(({ role }) => role === 'main');
/** 接手的工作貼的結果；fields 蓋掉 CLOUD_CHECK 的欄位。 */
const report = (w, d, who = 5, { fields = {}, sha = d.sha, isDrill = d.mode === 'drill', on = CONTROL, app = true, by = OWNER } = {}) => {
  const body = `## 主線檢查\n\n${format.mainChecked(d.id, sha, { drill: isDrill, session: session(who) })}\n\n${w.passLine(sha, fields)}`;
  return app ? w.say(on, body, by) : w.comment(on, body, by);
};
const FAIL = { result: 'fail', exit: 1, line: null };
const NOT_RUN = { result: 'missing-tool', exit: undefined, line: null, log: null };
const CAUGHT = { result: 'drill-fail', exit: 1, line: null };
const reports = w => [...w.issues.values()].filter(({ title }) => Object.values(TITLES).includes(title));
const stopped = w => w.labelsOf(CONTROL).includes('cloud-stop');
/** 早上的定時總管派出主線檢查並接手。 */
const morning = async (w = new World(CLOUD)) => { await timed(w); const d = running(w); w.ack(d, 5); return { w, d }; };
/** 一次派工跑完、貼出結果，總管收掉。 */
const finish = async (w, fields, who = 5) => { const d = running(w); w.ack(d, who); report(w, d, who, { fields }); await w.run(); return d; };

test('每天第一次定時總管派一次，對著主線最新的 commit；沒有新 commit 隔天也派，當天不重複', async () => {
  const w = new World(CLOUD);
  await w.run();
  assert.equal(mains(w).length, 0, '定時總管還沒跑過，接力的不派');
  await timed(w);
  assert.deepEqual(mains(w).map(({ issue, pr, sha, mode }) => [issue, pr, sha, mode]), [[CONTROL, null, w.mainSha, null]]);
  assert.ok(w.labelsOf(CONTROL).includes('cloud-run'));
  await finish(w, {});
  assert.deepEqual(w.outcomes(), ['ok main-pass']);
  w.now += 10 * HOUR;
  await timed(w);
  await w.run();
  assert.equal(mains(w).length, 1, '當天已經跑到');
  w.now += 12 * HOUR;
  await timed(w);
  assert.equal(mains(w).length, 2, '隔天，commit 沒變也派');
  assert.equal(mains(w)[0].sha, mains(w)[1].sha);
  assert.deepEqual([stopped(w), reports(w).length], [false, 0]);
});

test('排在別的工作之前；別的工作還在做時等它，做完由接力的總管派；總管不在雲端時不派', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  await timed(w);
  assert.deepEqual(w.active().map(({ role }) => role), ['main']);
  const busy = new World(CLOUD);
  busy.issue(7);
  await busy.run();
  await timed(busy);
  assert.deepEqual(busy.active().map(({ role }) => role), ['work']);
  const [d] = busy.active();
  busy.ack(d, 3);
  busy.result(d, 3, 'owner');
  await busy.run();
  assert.deepEqual(busy.active().map(({ role }) => role), ['main']);
  const actions = new World({ merge_mode: 'auto', start_mode: 'label', checks_mode: 'reviewer' });
  await actions.run();
  assert.equal(actions.dispatches().length, 0);
  actions.comment(CONTROL, format.tick({ id: 'd-20261228-000000ee', session: session(50), state: 'done' }), BOT_LOGIN);
  await actions.run();
  assert.equal(actions.dispatches().length, 0);
});

test('cloud-stop 掛著時不派；拿掉之後的下一次定時總管才派', async () => {
  const w = new World(CLOUD);
  w.issues.get(CONTROL).labels.add('cloud-stop');
  await timed(w);
  assert.equal(mains(w).length, 0);
  w.issues.get(CONTROL).labels.delete('cloud-stop');
  w.now += 12 * HOUR;
  await timed(w);
  assert.equal(mains(w).length, 1);
});

test('沒過：先停下並問擁有者，再開一張不帶 cloud 的單，寫明 commit、結果和前一次通過', async () => {
  const w = new World(CLOUD);
  w.issue(7, { labels: ['cloud', 'needs-info'] });
  await timed(w);
  await finish(w, {});
  const passed = w.mainSha;
  w.land(w.otherPull());
  w.comment(CONTROL, `CLOUD_MAIN_AUDIT ${w.mainSha}`);
  w.now += 24 * HOUR;
  await timed(w);
  const d = await finish(w, FAIL);
  assert.notEqual(d.sha, passed);
  assert.equal(w.outcomes().at(-1), 'ok main-fail');
  assert.ok(['cloud-stop', 'needs-owner'].every(label => w.labelsOf(CONTROL).includes(label)));
  assert.deepEqual([w.request(CONTROL).kind, w.request(CONTROL).options], ['stop', ['resume']]);
  const [issue, ...more] = reports(w);
  assert.deepEqual([issue.title, [...issue.labels], more.length], [TITLES.failed, ['needs-triage'], 0]);
  const created = w.requests.findIndex(({ method, path }) => method === 'POST' && path === '/issues');
  const stop = w.requests.findIndex(({ method, path, body }) => method === 'POST' && path === `/issues/${CONTROL}/labels` && body.labels.includes('cloud-stop'));
  assert.ok(stop >= 0 && stop < created, '先停再開單');
  const { body } = w.requests[created].body;
  for (const text of [d.sha, passed, d.id, '`fail`（exit 1）', '#issuecomment-']) assert.ok(body.includes(text), text);
  assert.doesNotMatch(body, /演練/);
  assert.match(w.bodies(CONTROL).find(text => parse.request(text)), new RegExp(`每日主線檢查沒過：主線的 commit ${d.sha}`));
  // 停著時什麼都不派，也不重複開單。
  await w.run();
  w.now += 24 * HOUR;
  await timed(w);
  assert.deepEqual([w.active().length, reports(w).length], [0, 1]);
});

test('回答 resume 才恢復；只拿掉標籤會再掛上；恢復後同一天不重跑，隔天照常', async () => {
  const { w } = await morning();
  await finish(w, FAIL);
  w.issues.get(CONTROL).labels.delete('cloud-stop');
  await w.run();
  assert.ok(stopped(w));
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.equal(stopped(w), false);
  w.now += 10 * HOUR;
  await timed(w);
  assert.equal(mains(w).length, 1);
  w.now += 12 * HOUR;
  await timed(w);
  assert.equal(mains(w).length, 2);
  // 又沒過：單還開著就補留言，不另開。
  await finish(w, FAIL);
  assert.ok(stopped(w));
  const [issue, ...more] = reports(w);
  assert.equal(more.length, 0);
  assert.ok(w.bodies(issue.number).some(text => text.includes(mains(w)[1].id)));
  w.answer(CONTROL, 'resume');
  await w.run();
  // 單關掉之後再沒過，就開新的。
  w.issues.get(issue.number).state = 'closed';
  w.now += 24 * HOUR;
  await timed(w);
  await finish(w, FAIL);
  assert.equal(reports(w).length, 2);
});

/** 記一筆已結束的回顧派工；outcome 和 reason 是結案。 */
let extras = 0;
const settledWork = (w, outcome, reason = 'x') => { const id = `d-20261228-${String(extras += 1).padStart(8, '9')}`; w.comment(CONTROL, format.dispatch({ id, role: 'retro', issue: CONTROL })); w.comment(CONTROL, format.settled(id, outcome, reason)); };
const question = w => w.bodies(CONTROL).findLast(text => parse.request(text));
const created = w => w.requests.filter(({ method, path }) => method === 'POST' && path === '/issues').map(({ body }) => body);

test('別的原因的 resume 不解除「沒有跑到」：連續失敗停下、回答後，隔天 09:00 照樣停下，問的是沒有跑到', async () => {
  const w = new World(CLOUD);
  settledWork(w, 'failed');
  settledWork(w, 'failed');
  await timed(w);
  await finish(w, NOT_RUN);
  assert.match(question(w), /連續 3 個雲端工作失敗/);
  w.now += 12 * HOUR;
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.deepEqual([stopped(w), reports(w).length], [false, 0]);
  w.now += 11 * HOUR;
  await timed(w);
  assert.ok(stopped(w));
  assert.match(question(w), /沒有跑到（不是沒過）/);
  assert.equal(mains(w).length, 1, '沒有先派當天的');
  assert.deepEqual(created(w).map(({ title }) => title), [TITLES.missing]);
  assert.match(created(w)[0].body, /雲端已停下/);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.deepEqual([stopped(w), mains(w).length], [false, 2], '回答它自己的問題才恢復，接著派當天的');
  // 同一個 commit 隔天又沒有跑到：昨天的回答不能沿用。
  await finish(w, NOT_RUN);
  w.now += 24 * HOUR;
  await timed(w);
  assert.equal(mains(w)[0].sha, mains(w)[1].sha);
  assert.ok(stopped(w));
  assert.match(question(w), /沒有跑到（不是沒過）/);
  assert.equal(w.bodies(reports(w)[0].number).length, 1, '補在同一張單');
});

test('「沒過」也只由回答它自己的問題解除；反過來，回答主線檢查的問題不解除主線核對和啟動被拒', async () => {
  const bad = 'e'.repeat(40);
  const { w } = await morning();
  w.comment(CONTROL, `CLOUD_AUDIT_BAD ${bad}`);
  await finish(w, FAIL);
  assert.match(question(w), /不屬於任何合格的 PR 合併/);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.ok(stopped(w));
  assert.match(question(w), /每日主線檢查沒過/);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.equal(stopped(w), false);

  for (const [add, text] of [[item => item.comment(CONTROL, `CLOUD_AUDIT_BAD ${bad}`), /不屬於任何合格的 PR 合併/], [item => settledWork(item, 'failed', 'refused-429'), /啟動雲端工作被拒絕/]]) {
    const other = (await morning()).w;
    await finish(other, FAIL);
    add(other);
    other.answer(CONTROL, 'resume', { id: other.request(CONTROL).id });
    await other.run();
    assert.ok(stopped(other));
    assert.match(question(other), text);
  }
});

test('昨天整天沒有派出也算沒有跑到；從來沒有派過、只演練過的不算', async () => {
  const w = new World(CLOUD);
  await timed(w);
  await finish(w, {});
  const [d] = mains(w);
  w.now += 24 * HOUR;
  await w.run();
  assert.equal(stopped(w), false, '隔天還沒派，不算');
  w.now += 24 * HOUR;
  await timed(w);
  assert.deepEqual([stopped(w), mains(w).length], [true, 1]);
  assert.match(question(w), /沒有跑到（不是沒過）/);
  const [{ title, body }] = created(w);
  assert.equal(title, TITLES.missing);
  assert.match(body, new RegExp(`最近一次派工：${d.id}，commit ${d.sha}。之後至少有一整天沒有派出`));
  assert.match(body, /雲端已停下/);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.deepEqual([stopped(w), mains(w).length], [false, 2]);

  const fresh = new World(CLOUD);
  await drill(fresh);
  await finish(fresh, NOT_RUN);
  fresh.now += 5 * 24 * HOUR;
  await fresh.run();
  assert.equal(stopped(fresh), false);
  await timed(fresh);
  assert.deepEqual([stopped(fresh), mains(fresh).at(-1).mode], [false, null]);
});

test('停了好幾天才回答：不再多問一次，直接派；回答之後又整天沒派，才再停', async () => {
  for (const [fields, title] of [[FAIL, TITLES.failed], [NOT_RUN, TITLES.missing]]) {
    const { w } = await morning();
    await finish(w, fields);
    if (fields === NOT_RUN) { w.now += 24 * HOUR; await timed(w); }
    w.now += 4 * 24 * HOUR;
    await w.run();
    w.answer(CONTROL, 'resume');
    await w.run();
    assert.equal(stopped(w), false, title);
    w.now += 2 * 24 * HOUR;
    await timed(w);
    assert.ok(stopped(w), title);
    assert.match(question(w), /沒有跑到（不是沒過）/);
    assert.equal(reports(w).at(-1).title, TITLES.missing);
    assert.equal(reports(w).length, title === TITLES.failed ? 2 : 1);
  }
});

test('流程因為別的原因停超過一天：問題不換成「沒有跑到」，也不開那張單；回答一次就恢復並派當天的檢查', async () => {
  const failures = async w => { for (let i = 0; i < 3; i += 1) settledWork(w, 'failed'); await w.run(); };
  const cases = {
    連續失敗: [failures, /連續 3 個雲端工作失敗/, []],
    演練: [async w => { await drill(w); await finish(w, CAUGHT, 8); }, /【演練】/, [TITLES.drill]],
    啟動被拒: [async w => { settledWork(w, 'failed', 'refused-429'); await w.run(); }, /啟動雲端工作被拒絕/, []],
  };
  for (const [name, [stop, text, titles]] of Object.entries(cases)) {
    const { w } = await morning();
    await finish(w, {});
    w.now += 10 * HOUR;
    await stop(w);
    const { id } = w.request(CONTROL);
    const count = mains(w).length;
    for (let day = 0; day < 4; day += 1) {
      w.now += 12 * HOUR;
      await timed(w);
      assert.equal(w.request(CONTROL).id, id, `${name}：問題沒有換`);
      assert.match(question(w), text, name);
    }
    assert.deepEqual([stopped(w), created(w).map(({ title }) => title)], [true, titles], name);
    w.answer(CONTROL, 'resume');
    await timed(w);
    assert.deepEqual([stopped(w), mains(w).length, running(w).mode], [false, count + 1, null], `${name}：只問一次`);
    await finish(w, {});
    // 回答之後又整天沒派，照樣算沒有跑到；它自己的問題開著時不會自己消失。
    w.now += 2 * 24 * HOUR;
    for (let i = 0; i < 2; i += 1) { await timed(w); assert.match(question(w), /沒有跑到（不是沒過）/, name); }
    assert.ok(stopped(w), name);
  }
});

test('別張單回答過問題，不影響總開關的問題解得開', async () => {
  const { w } = await morning();
  await finish(w, {});
  w.issue(7, { labels: ['cloud', 'ready-for-human'] });
  await w.run();
  w.answer(7, 'retry');
  await w.run();
  assert.equal(history(await w.state()).answered.filter(({ comment }) => comment.number === 7).length, 1);
  w.issues.get(7).labels.delete('cloud');
  w.now += 24 * HOUR;
  await timed(w);
  await finish(w, FAIL);
  assert.ok(stopped(w));
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.equal(stopped(w), false);
});

/** 主線核對不合格、啟動被拒：加上去的方法與問題的文字。 */
const OTHERS = [[w => w.comment(CONTROL, `CLOUD_AUDIT_BAD ${'e'.repeat(40)}`), /不屬於任何合格的 PR 合併/], [w => settledWork(w, 'failed', 'refused-429'), /啟動雲端工作被拒絕/]];

test('回答「沒有跑到」或演練的問題，都不解除主線核對、啟動被拒；之後主線有新的派工也一樣', async () => {
  const missing = async () => { const { w } = await morning(); await finish(w, NOT_RUN); w.now += 24 * HOUR; await timed(w); return w; };
  const drilled = async () => { const w = new World(CLOUD); await drill(w); await finish(w, CAUGHT); return w; };
  for (const [name, stop] of Object.entries({ missing, drilled })) for (const [add, text] of OTHERS) {
    const w = await stop();
    const { id } = w.request(CONTROL);
    add(w);
    w.answer(CONTROL, 'resume', { id });
    // 主線往前、又派了一次：那個回答仍然是主線檢查的回答。
    w.comment(CONTROL, format.dispatch({ id: 'd-20261228-000000cc', role: 'main', issue: CONTROL, sha: 'd'.repeat(40) }));
    w.comment(CONTROL, format.settled('d-20261228-000000cc', 'ok', 'main-pass'));
    await w.run();
    assert.ok(stopped(w), name);
    assert.match(question(w), text, name);
  }
});

test('連續失敗：回答演練不會歸零；回答每日主線檢查的問題會重新算', async () => {
  const w = new World(CLOUD);
  settledWork(w, 'failed');
  settledWork(w, 'failed');
  await drill(w);
  await finish(w, CAUGHT);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.equal(stopped(w), false);
  settledWork(w, 'failed');
  await w.run();
  assert.match(question(w), /連續 3 個雲端工作失敗/);

  const { w: real } = await morning();
  settledWork(real, 'failed');
  settledWork(real, 'failed');
  await finish(real, FAIL);
  real.answer(CONTROL, 'resume');
  await real.run();
  settledWork(real, 'failed');
  await real.run();
  assert.equal(stopped(real), false, '回答之前的兩次不再算');
});

test('演練和連續失敗同時在：先問連續失敗，回答後才問演練', async () => {
  const w = new World(CLOUD);
  await drill(w);
  const d = running(w);
  w.ack(d, 5);
  for (let i = 0; i < 3; i += 1) settledWork(w, 'failed');
  report(w, d, 5, { fields: CAUGHT });
  await w.run();
  assert.match(question(w), /連續 3 個雲端工作失敗/);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.ok(stopped(w));
  assert.match(question(w), /【演練】/);
});

test('整天沒派從派工那天起算，不看結案那天；已有主線問題開著時不再多算一件', async () => {
  const { w, d } = await morning();
  report(w, d);
  // 隔天才結案，再隔天早上：昨天沒有派出。
  w.now += 24 * HOUR;
  await w.run();
  assert.equal(w.outcomes().length, 1);
  w.now += 24 * HOUR;
  await timed(w);
  assert.ok(stopped(w));
  assert.match(question(w), /沒有跑到（不是沒過）/);

  for (const fields of [FAIL, NOT_RUN]) {
    const other = (await morning()).w;
    await finish(other, fields);
    other.now += 3 * 24 * HOUR;
    await timed(other);
    await timed(other);
    assert.equal(mainTroubles(await other.state(), history(await other.state())).length, 1);
    assert.equal(created(other).length, 1);
  }
});

test('演練的問題寫出結果：沒抓到、停在別的失敗，都寫明沒有證明抓得到；兩種結果都貼時不算抓到', async () => {
  const other = { result: 'drill-other-fail', exit: 1, line: null };
  for (const [posts, proven] of [[[CAUGHT], true], [[{ result: 'drill-missed', exit: 0, line: null }], false], [[other], false], [[other, CAUGHT], false], [[CAUGHT, other], false]]) {
    const w = new World(CLOUD);
    await drill(w);
    const d = running(w);
    w.ack(d, 5);
    for (const fields of posts) report(w, d, 5, { fields });
    await w.run();
    const name = posts.map(({ result }) => result).join('、');
    assert.match(question(w), /【演練】.*不是主線真的沒過/, name);
    assert.equal(/這次\*\*沒有證明抓得到\*\*/.test(question(w)), !proven, name);
    assert.equal(/\*\*沒有證明\*\*|\*\*沒有抓到它\*\*/.test(created(w)[0].body), !proven, name);
  }
});

test('申請 PR 檢查時，先替沒人接手或逾時的每日檢查結案；還在做的照樣等', async () => {
  const ask = (w, pr) => requestCheck(github(w), pr.number, { now: () => w.now, random: w.random, log: () => {} });
  for (const [taken, wait, outcome] of [[false, 16 * 60_000, 'lost not-acked'], [true, 3 * HOUR + 1000, 'failed timeout']]) {
    const w = new World(CLOUD);
    const pr = w.otherPull();
    await timed(w);
    const d = running(w);
    if (taken) w.ack(d, 5);
    assert.equal((await ask(w, pr)).line, `CHECK_BUSY #${CONTROL} main ${d.id}`);
    w.now += wait;
    assert.match((await ask(w, pr)).line, /^CHECK_REQUESTED /);
    assert.deepEqual(w.outcomes(), [outcome]);
  }
});

test('同類的單：標籤被拿掉也找得到；別人開的同名單不算；開單後中斷，下一次不重開', async () => {
  const { w } = await morning();
  w.issue(600, { labels: ['needs-triage'], author: 'mallory', title: TITLES.failed });
  await finish(w, FAIL);
  const own = reports(w).find(({ author }) => author === OWNER);
  assert.ok(own, '自己開一張');
  assert.equal(w.bodies(600).length, 0);
  own.labels.clear();
  w.answer(CONTROL, 'resume');
  w.now += 24 * HOUR;
  await timed(w);
  await finish(w, FAIL);
  assert.equal(reports(w).length, 2);
  assert.equal(w.bodies(own.number).length, 1);

  const cut = (await morning()).w;
  let once = true;
  cut.onComment = entry => { if (once && parse.mainIssue(entry.body)) { once = false; cut.comments = cut.comments.filter(item => item !== entry); throw new Error('中斷'); } };
  await assert.rejects(finish(cut, FAIL), /連線失敗/);
  assert.ok(stopped(cut));
  await cut.run();
  assert.equal(reports(cut).length, 1);
});

test('沒有跑到：下一次定時總管再派一次；還是沒有就停下，單子寫「沒有跑到」不是「沒過」', async () => {
  const { w } = await morning();
  await finish(w, NOT_RUN);
  assert.deepEqual(w.outcomes(), ['failed main-not-run']);
  await w.run();
  assert.deepEqual([mains(w).length, stopped(w), reports(w).length], [1, false, 0], '接力的總管不重派，也還不停');
  w.now += 10 * HOUR;
  await timed(w);
  assert.equal(mains(w).length, 2);
  await finish(w, NOT_RUN);
  assert.ok(stopped(w));
  const [issue, ...more] = reports(w);
  assert.deepEqual([issue.title, more.length], [TITLES.missing, 0]);
  const { body } = w.requests.find(({ method, path }) => method === 'POST' && path === '/issues').body;
  assert.match(body, /\*\*沒有跑到\*\*，不是沒過/);
  for (const d of mains(w)) assert.ok(body.includes(d.id));
  assert.match(w.bodies(CONTROL).find(text => parse.request(text)), /沒有跑到（不是沒過）/);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.equal(stopped(w), false);
  await timed(w);
  assert.equal(mains(w).length, 2, '一天最多兩次');
});

test('第一次沒有跑到、第二次跑到：不停；第二次沒過就是沒過', async () => {
  for (const [second, title] of [[{}, null], [FAIL, TITLES.failed]]) {
    const { w } = await morning();
    await finish(w, NOT_RUN);
    w.now += 10 * HOUR;
    await timed(w);
    await finish(w, second);
    assert.deepEqual([stopped(w), reports(w).map(issue => issue.title)], [Boolean(title), title ? [title] : []]);
  }
});

test('沒有人接手、逾時、回報做不到都是沒有跑到；當天沒有第二次機會時，隔天先停下，不派新的', async () => {
  const ways = {
    沒有人接手: async w => { w.now += 16 * 60_000; await w.run(); },
    逾時: async w => { w.ack(running(w), 5); w.now += 3 * HOUR + 1000; await w.run(); },
    做不到: async w => { const d = running(w); w.ack(d, 5); w.result(d, 5, 'blocked'); await w.run(); },
    沒貼結果: async w => { const d = running(w); w.ack(d, 5); w.result(d, 5, 'done'); await w.run(); },
  };
  for (const [name, lose] of Object.entries(ways)) {
    const w = new World(CLOUD);
    await timed(w);
    await lose(w);
    assert.equal(stopped(w), false, name);
    w.now += 10 * HOUR;
    await timed(w);
    assert.equal(mains(w).length, 2, name);
    await lose(w);
    assert.deepEqual([stopped(w), reports(w).map(({ title }) => title)], [true, [TITLES.missing]], name);

    const late = new World(CLOUD);
    late.now += 11 * HOUR;
    await timed(late);
    late.now += 12 * HOUR;
    await timed(late);
    assert.deepEqual([mains(late).length, stopped(late), reports(late).map(({ title }) => title)], [1, true, [TITLES.missing]], '前一天 21:00 派的沒人接手');
  }
});

test('不採信的結果都不算通過：本機貼的、別人貼的、別的 session、別的 commit、別的單、編輯過、兩個人接手、太晚、演練的', async () => {
  const cases = {
    本機貼的: (w, d) => report(w, d, 5, { app: false }),
    別人貼的: (w, d) => report(w, d, 5, { by: 'mallory' }),
    別的session: (w, d) => report(w, d, 6),
    別的commit: (w, d) => report(w, d, 5, { sha: 'e'.repeat(40) }),
    別的單: (w, d) => { w.issue(7, { labels: ['cloud', 'needs-info'] }); report(w, d, 5, { on: 7 }); },
    編輯過: (w, d) => { report(w, d).edited = w.now + 1; },
    兩個人接手: (w, d) => { w.ack(d, 6); report(w, d); },
    太晚: (w, d) => { w.now += 3 * HOUR + 1000; report(w, d); },
    寫成演練: (w, d) => report(w, d, 5, { isDrill: true }),
    演練的結果行: (w, d) => report(w, d, 5, { fields: { result: 'drill-fail', exit: 1, line: null } }),
    派工前跑的: (w, d) => report(w, d, 5, { fields: { start: '2026-12-27T00:00:00.000Z' } }),
    沒有紀錄雜湊: (w, d) => report(w, d, 5, { fields: { log: null } }),
  };
  for (const [name, post] of Object.entries(cases)) {
    const { w, d } = await morning();
    post(w, d);
    await w.run();
    w.now += 4 * HOUR;
    await w.run();
    assert.ok(!w.outcomes().includes('ok main-pass'), name);
    w.now += 6 * HOUR;
    await timed(w);
    assert.equal(mains(w).length, 2, `${name}：當天再派一次`);
  }
});

test('結案之後才貼的通過、不是接手的 session 貼的沒過，都不算', async () => {
  const { w, d } = await morning();
  w.result(d, 5, 'blocked');
  await w.run();
  report(w, d);
  w.now += 10 * HOUR;
  await timed(w);
  assert.equal(mains(w).length, 2, '沒有跑到，照樣再派一次');
  const other = await morning();
  report(other.w, other.d, 6, { fields: FAIL });
  await other.w.run();
  assert.deepEqual([other.w.outcomes(), stopped(other.w)], [[], false]);
});

test('只看當天的定時總管：昨天 21:00 跑過，過了午夜的接力不派', async () => {
  const w = new World(CLOUD);
  w.now += 11 * HOUR;
  await timed(w);
  await finish(w, {});
  w.now += 4 * HOUR;
  await w.run();
  assert.equal(mains(w).length, 1);
});

test('沒過從嚴：編輯過、兩個人接手、逾時結案後才貼出來，都照樣停下', async () => {
  const cases = {
    編輯過: (w, d) => { report(w, d, 5, { fields: FAIL }).edited = w.now + 1; },
    兩個人接手: (w, d) => { w.ack(d, 6); report(w, d, 5, { fields: FAIL }); },
    結案後: async (w, d) => { w.now += 3 * HOUR + 1000; await w.run(); report(w, d, 5, { fields: FAIL }); },
    先過再沒過: (w, d) => { report(w, d); report(w, d, 5, { fields: FAIL }); },
    先沒過再過: (w, d) => { report(w, d, 5, { fields: FAIL }); report(w, d); },
  };
  for (const [name, post] of Object.entries(cases)) {
    const { w, d } = await morning();
    await post(w, d);
    await w.run();
    assert.deepEqual([stopped(w), reports(w).map(({ title }) => title)], [true, [TITLES.failed]], name);
  }
  for (const result of ['timeout', 'skipped', 'no-pass-line', 'dirty', 'sha-mismatch']) {
    const { w } = await morning();
    await finish(w, { result, exit: result === 'timeout' ? undefined : 0, line: null });
    assert.deepEqual(reports(w).map(({ title }) => title), [TITLES.failed], result);
  }
});

test('名額：替每日檢查留 1 個，別的工作一天最多 7 個；沒有跑到時留給第二次，跑到就不再留', async () => {
  const fill = (w, count) => { for (let i = 0; i < count; i += 1) { const id = `d-20261228-${String(i).padStart(8, '0')}`; w.comment(CONTROL, format.dispatch({ id, role: 'retro', issue: CONTROL })); w.comment(CONTROL, format.settled(id, 'ok', 'done')); } };
  const left = LIMITS.daily - TIMED_TICK.perDay - 1;
  assert.equal(left, 7);
  for (const [count, goes] of [[left - 1, 1], [left, 0]]) {
    const w = new World(CLOUD);
    fill(w, count);
    w.issue(7);
    await w.run();
    assert.equal(w.active().length, goes, `${count} 個`);
  }
  for (const [fields, second] of [[NOT_RUN, true], [{}, false]]) {
    const w = new World(CLOUD);
    fill(w, left);
    w.issue(7);
    await timed(w);
    assert.deepEqual(w.active().map(({ role }) => role), ['main'], '滿 7 個時每日檢查照跑');
    await finish(w, fields);
    assert.equal(w.active().length, 0, '總共 10 個，不再派別的');
    w.now += 10 * HOUR;
    await timed(w);
    // 一次檢查加兩次定時加 7 個，已經 10 個：第二次沒有名額。
    assert.equal(mains(w).length, 1);
    assert.ok(!w.log.some(line => line.includes('dispatch-lost')), '沒有名額就不寫派工');
    const total = w.dispatches().length + w.bodies(CONTROL).filter(parse.tick).length;
    assert.equal(total, LIMITS.daily);
    // 少一個別的工作時才有第二次。
    const roomy = new World(CLOUD);
    fill(roomy, left - 1);
    roomy.issue(7);
    await timed(roomy);
    await finish(roomy, fields);
    assert.equal(roomy.active().length, second ? 0 : 1, '沒有跑到時，最後一個名額留給第二次');
  }
});

test('每日檢查結案 ok 不把別的連續失敗歸零；它的通過不會變成任何 PR 的 cloud-check', async () => {
  const w = new World(CLOUD);
  for (const i of [1, 2]) { const id = `d-20261227-0000000${i}`; w.comment(CONTROL, format.dispatch({ id, role: 'retro', issue: CONTROL })); w.comment(CONTROL, format.settled(id, 'failed', 'x')); }
  await timed(w);
  await finish(w, {});
  const id = 'd-20261227-00000003';
  w.comment(CONTROL, format.dispatch({ id, role: 'retro', issue: CONTROL }));
  w.comment(CONTROL, format.settled(id, 'failed', 'x'));
  await w.run();
  assert.match(w.bodies(CONTROL).find(text => parse.request(text)), /連續 3 個雲端工作失敗/);
  const pr = w.otherPull();
  const { w: other, d } = await morning();
  const target = other.otherPull();
  target.sha = d.sha;
  report(other, d, 5, { on: target.number });
  report(other, d);
  const lines = [];
  await checkStatus(github(other), target.number, line => lines.push(line));
  assert.match(lines[0], /^CHECK_STATUS_NONE/);
  assert.ok(pr);
});

// ── 演練 ──
test('演練：停下、開單都標明演練；不算進當天次數，也不動前一次通過的紀錄；resume 後恢復', async () => {
  const { w } = await morning();
  await finish(w, {});
  const { line, code } = await drill(w);
  const d = running(w);
  assert.deepEqual([line, code, d.mode], [`DRILL_REQUESTED ${d.id} ${w.mainSha}`, 0, 'drill']);
  assert.match(w.bodies(CONTROL).find(text => parse.dispatch(text)?.id === d.id), /【演練】每日主線檢查/);
  assert.equal((await drill(w)).line, `DRILL_RUNNING ${d.id}`);
  await finish(w, CAUGHT, 8);
  assert.equal(w.outcomes().at(-1), 'ok drill-caught');
  assert.ok(stopped(w));
  assert.deepEqual(reports(w).map(({ title }) => title), [TITLES.drill]);
  const { body } = w.requests.find(({ method, path }) => method === 'POST' && path === '/issues').body;
  assert.match(body, /\*\*演練\*\*，不是主線真的沒過/);
  assert.match(w.bodies(CONTROL).findLast(text => parse.request(text)), /【演練】.*不是主線真的沒過/);
  assert.equal((await drill(w)).line, `DRILL_STOPPED main-check-drill ${d.sha}`);
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.deepEqual([stopped(w), w.labelsOf(CONTROL).includes('needs-owner')], [false, false]);
  w.now += 24 * HOUR;
  await timed(w);
  assert.equal(running(w).mode, null, '隔天的每日檢查照常');
  await finish(w, FAIL);
  const real = w.requests.filter(({ method, path }) => method === 'POST' && path === '/issues').at(-1).body;
  assert.equal(real.title, TITLES.failed, '真的沒過另開一張，不補在演練的單上');
  assert.ok(real.body.includes(mains(w)[0].id) || real.body.includes('#issuecomment-'));
  assert.match(real.body, /前一次通過的 commit：0/);
});

test('演練做在每日檢查之前，當天的每日檢查照樣派', async () => {
  const w = new World(CLOUD);
  await drill(w);
  await finish(w, CAUGHT);
  w.answer(CONTROL, 'resume');
  await timed(w);
  assert.deepEqual(mains(w).map(({ mode }) => mode), ['drill', null]);
});

test('演練沒有任何一種結果會變成通過；沒抓到也停下並寫明；沒有跑到就不停也不開單', async () => {
  for (const [name, fields, outcome, isDrill = true] of [
    ['寫成 pass', {}, 'failed drill-not-run'],
    ['寫成平常的 pass', {}, 'failed timeout', false],
    ['平常的 fail', FAIL, 'failed drill-not-run'],
    ['沒抓到', { result: 'drill-missed', exit: 0, line: null }, 'ok drill-missed'],
    ['沒抓到但夾帶 CHECK_PASS', { result: 'drill-missed', exit: 0 }, 'ok drill-missed'],
    ['停在別的失敗', { result: 'drill-other-fail', exit: 1, line: null }, 'ok drill-other'],
    ['沒有跑到', { result: 'drill-missing-tool', exit: undefined, line: null, log: null }, 'failed drill-not-run'],
  ]) {
    const w = new World(CLOUD);
    await drill(w);
    const d = running(w);
    w.ack(d, 5);
    const comment = report(w, d, 5, { fields, isDrill });
    await w.run();
    if (!w.outcomes().length) { w.now += 4 * HOUR; await w.run(); }
    assert.deepEqual(w.outcomes(), [outcome], name);
    const missed = outcome.startsWith('ok');
    assert.deepEqual([stopped(w), reports(w).length], [missed, missed ? 1 : 0], name);
    if (missed) assert.match(w.requests.find(({ method, path }) => method === 'POST' && path === '/issues').body.body, outcome.endsWith('missed') ? /\*\*沒有抓到它\*\*/ : /\*\*沒有證明\*\*/);
    const h = history(await w.state());
    assert.ok(h.dispatches.every(item => mainResult(item, h)?.state !== 'pass'), name);
    if (isDrill && fields.result) assert.equal(checkPassed(parse.check(comment.body), { sha: d.sha, since: 0, at: 0 }), false, name);
  }
});

test('verify 的演練結果：任何情況都不是 pass，也不留 CHECK_PASS；只有主要的 tests 步驟帶出那個測試才算抓到', () => {
  const name = '演練：這個測試一定會失敗';
  const log = `✖ ${name} (1ms)\nCHECK_FAIL tests ${name}`;
  for (const [outcome, output, expected] of [
    [{ result: 'fail', exit: 1 }, log, 'drill-fail'],
    [{ result: 'fail', exit: 1 }, `CHECK_FAIL tests 別的｜${name}\n`, 'drill-fail'],
    [{ result: 'fail', exit: 1 }, '別的測試沒過', 'drill-other-fail'],
    [{ result: 'fail', exit: 1 }, `✖ ${name}\nCHECK_FAIL docs-rules ${name}`, 'drill-other-fail'],
    [{ result: 'fail', exit: 1 }, `✖ ${name}\nCHECK_FAIL template-tests ${name}`, 'drill-other-fail'],
    [{ result: 'fail', exit: 1 }, `✖ ${name}\nCHECK_FAIL tests 別的測試`, 'drill-other-fail'],
    [{ result: 'pass', exit: 0, line: 'CHECK_PASS x' }, 'CHECK_PASS x', 'drill-missed'],
    [{ result: 'pass', exit: 0, line: 'CHECK_PASS x' }, log, 'drill-missed'],
    [{ result: 'dirty', exit: 0, line: 'CHECK_PASS x' }, log, 'drill-missed'],
    [{ result: 'timeout' }, log, 'drill-timeout'],
    [{ result: 'missing-tool' }, '', 'drill-missing-tool'],
    [{ result: 'setup-failed' }, '', 'drill-setup-failed'],
  ]) {
    const got = drillOutcome(outcome, output);
    assert.deepEqual([got.result, got.line], [expected, null]);
  }
});

test('只有擁有者帳號在本機能申請演練；雲端 session 自己寫的演練派工不算', async () => {
  const w = new World(CLOUD);
  assert.match((await drill(w, 'mallory')).line, /^DRILL_NOT_HERE 只有 repo 擁有者/);
  assert.match((await drill(w, OWNER, { CLAUDE_CODE_REMOTE: 'true' })).line, /^DRILL_NOT_HERE 雲端 session/);
  assert.equal(w.requests.filter(({ method }) => method !== 'GET').length, 0, '什麼都沒寫');
  const d = { id: 'd-20261228-000000aa', role: 'main', issue: CONTROL, sha: w.mainSha, mode: 'drill' };
  w.say(CONTROL, format.dispatch(d));
  w.comment(CONTROL, format.dispatch({ ...d, id: 'd-20261228-000000ab' }), 'mallory');
  w.say(CONTROL, format.ack(d.id, session(5)));
  report(w, d, 5, { fields: CAUGHT, isDrill: true });
  await w.run();
  assert.deepEqual([w.outcomes(), stopped(w), reports(w).length], [[], false, 0]);
});

test('演練不放寬任何上限：停止、每日上限、別的工作在做、設定不是雲端', async () => {
  const cases = [
    [w => w.issues.get(CONTROL).labels.add('cloud-stop'), 'DRILL_STOPPED cloud-stop', 3],
    [w => { for (let i = 0; i < LIMITS.daily; i += 1) w.comment(CONTROL, format.tick({ id: `d-20261228-${String(i).padStart(8, '0')}`, session: session(50 + i), state: 'done' })); }, `DRILL_LIMIT ${LIMITS.daily}`, 3],
    [async w => { w.issue(7); await w.run(); }, /^DRILL_BUSY #7 work /, 0],
    [w => Object.assign(w.config, { coordinator: 'actions' }), /^DRILL_NOT_HERE/, 3],
  ];
  for (const [change, expected, code] of cases) {
    const w = new World(CLOUD);
    await change(w);
    const result = await drill(w);
    if (typeof expected === 'string') assert.equal(result.line, expected); else assert.match(result.line, expected);
    assert.equal(result.code, code);
    assert.equal(mains(w).length, 0);
  }
});

test('演練失敗不算進連續失敗；演練停著時出現真的問題，問題換成真的，回答演練的 resume 不會解除真的', async () => {
  const w = new World(CLOUD);
  for (let i = 0; i < 3; i += 1) { await drill(w); const d = running(w); w.ack(d, 5); w.result(d, 5, 'blocked'); await w.run(); }
  assert.deepEqual([w.outcomes().length, stopped(w)], [3, false]);

  const { w: both, d } = await morning();
  both.now += 3 * HOUR + 1000;
  await both.run();
  await drill(both);
  await finish(both, CAUGHT, 8);
  const forDrill = both.request(CONTROL).id;
  // 每日檢查晚貼出來的沒過；總管還沒看到，擁有者先回答了演練。
  report(both, d, 5, { fields: FAIL });
  both.answer(CONTROL, 'resume', { id: forDrill });
  await both.run();
  assert.ok(stopped(both), '真的沒過還在，照樣停著');
  assert.notEqual(both.request(CONTROL).id, forDrill);
  assert.match(both.bodies(CONTROL).findLast(text => parse.request(text)), /每日主線檢查沒過/);
  assert.deepEqual(reports(both).map(({ title }) => title).sort(), [TITLES.drill, TITLES.failed].sort());
  both.answer(CONTROL, 'resume');
  await both.run();
  assert.equal(stopped(both), false);
});

test('角色鎖：主線檢查的工作不能改檔、推送、自己寫固定格式', () => {
  const role = { id: 'd-20261228-0000000a', role: 'main', issue: CONTROL, pr: null, sha: 'a'.repeat(40), mode: 'drill', session: session(5), files: [] };
  const tools = { repoPath: path => path, readText: () => null, branch: () => 'x' };
  const reason = (args, name = 'git') => roleReason({ tool: 'Bash', role, commands: [{ name, args, dir: '/r' }] }, tools);
  assert.match(reason(['push', 'origin', 'x']), /^CLOUD_ROLE/);
  assert.match(reason(['issue', 'comment', '1', '--body', `CLOUD_MAIN_CHECK d-20261228-0000000a ${'a'.repeat(40)} mode=daily`], 'gh'), /^CLOUD_ROLE/);
  assert.match(roleReason({ tool: 'Write', role, editing: '/r/tests/x.test.mjs' }, tools), /^CLOUD_ROLE/);
  assert.equal(reason(['scripts/cloud/verify.mjs', 'main', 'a'.repeat(40), '--drill'], 'node'), null);
});
