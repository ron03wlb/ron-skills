// 開著的擁有者問題只有在列名的原因下才作廢（scripts/cloud/lib/decide.mjs 的 voidReason）：每種問題 × 每種不相干的變化，代號、狀態與 needs-owner 都不變。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMITS } from '../scripts/cloud/lib/config.mjs';
import { format, parse } from '../scripts/cloud/lib/protocol.mjs';
import { CONTROL, World } from './helpers/fake-cloud-github.mjs';

const MODES = {
  cloud: { coordinator: 'cloud', checks_mode: 'reviewer', start_mode: 'label', merge_mode: 'auto' },
  github: { coordinator: 'actions', checks_mode: 'github', start_mode: 'label', merge_mode: 'auto' },
};
const reviewer = w => w.config.checks_mode === 'reviewer';
let who = 10;
/** 進行中的實作（或修正、更新）做完並推一版。 */
const finish = (w, conclusion = 'success') => {
  const d = w.active().find(({ role }) => role === 'work');
  who += 1;
  w.ack(d, who);
  const pr = w.push(7, who);
  if (conclusion !== 'none') w.check(pr, conclusion);
  w.result(d, who, 'done', { sha: pr.sha });
  return pr;
};
const review = async (w, verdict = 'pass', extra = {}) => {
  const d = await w.startReview(7, who += 1);
  w.review(d, who, verdict, { check: w.passLine(d.sha), ...extra });
};
const land = w => w.land(w.otherPull(900 + w.main.length));
const later = w => { w.now += LIMITS.timeoutMs + 60_000; };

/** 每種問題怎麼走到；跑完最後一次總管，問題就開著。only 是只有那個模式才問得出來的。 */
const QUESTIONS = {
  merge: { config: { merge_mode: 'human' }, async ask(w) { await w.implement(7); await review(w); } },
  // 次數已經用完、但這一版通過了：之後不成立就不能照著合併的回答再做一次。
  'merge（修正已用完）': { config: { merge_mode: 'human' }, async ask(w) { await w.implement(7); for (let i = 0; i < 2; i += 1) { await review(w, 'fix'); await w.run(); finish(w); } await review(w); } },
  'merge（審查已做兩次）': { config: { merge_mode: 'human' }, async ask(w) { await w.implement(7); await review(w, 'pass', { gates: '' }); await review(w); } },
  'owner-gate': { async ask(w) { const pr = await w.implement(7); await review(w, 'pass', { gates: w.gates(pr.number, { owner: 'needed' }) }); } },
  'checks-missing': { async ask(w) {
    const pr = await w.implement(7);
    if (reviewer(w)) await review(w);
    pr.checks = [];
    w.check(pr, reviewer(w) ? 'cancelled' : null);
    await w.run();
    later(w);
  } },
  'gates-missing': { async ask(w) { await w.implement(7); await review(w, 'pass', { gates: '' }); await review(w, 'pass', { gates: '' }); } },
  'checks-unverified': { only: 'cloud', async ask(w) { await w.implement(7); await review(w, 'pass', { check: '沒跑' }); await review(w, 'pass', { check: '沒跑' }); } },
  'fix-limit-checks': { async ask(w) { await w.implement(7, { conclusion: 'failure' }); for (let i = 0; i < 2; i += 1) { await w.run(); finish(w, 'failure'); } } },
  // 必要檢查有過，沒過的是審查附的完整檢查：必要檢查過了不代表這個問題解決了。
  'fix-limit-checks（審查附的檢查）': { only: 'cloud', async ask(w) {
    const bad = () => review(w, 'pass', { check: w.passLine([...w.pulls.values()][0].sha, { result: 'fail', exit: 1, line: null }) });
    await w.implement(7);
    for (let i = 0; i < 2; i += 1) { await bad(); await w.run(); finish(w); }
    await bad();
  } },
  'fix-limit-review': { async ask(w) { await w.implement(7); for (let i = 0; i < 2; i += 1) { await review(w, 'fix'); await w.run(); finish(w); } await review(w, 'fix'); } },
  'update-limit': { async ask(w) { await w.implement(7); for (let i = 0; i < 2; i += 1) { land(w); await w.run(); finish(w); } land(w); } },
  question: { async ask(w) { await w.run(); const [d] = w.active(); w.ack(d, 1); w.result(d, 1, 'owner', { body: '發生：x\n要決定：y\n選項 A：a\n選項 B：b' }); } },
  'repeated-failures': { async ask(w) {
    for (let i = 0; i < 3; i += 1) {
      await w.run();
      const [d] = w.active();
      w.ack(d, who += 1);
      w.result(d, who, 'blocked');
      if (i) continue;
      // 中間有別的工作成功，整條不停，只問這一張。
      await w.run();
      const [again] = w.active();
      const id = 'd-20261228-eeeeeeee';
      w.comment(CONTROL, format.dispatch({ id, role: 'retro', issue: CONTROL }), w.writer);
      w.comment(CONTROL, format.settled(id, 'ok', 'done'), w.writer);
      assert.ok(again);
    }
  } },
  'ready-for-human': { labels: ['cloud', 'ready-for-human'], async ask() {} },
  'refine-limit': { labels: ['cloud'], async ask(w) { for (let i = 0; i < 2; i += 1) { await w.run(); const [d] = w.active(); w.ack(d, who += 1); w.result(d, who, 'done'); } } },
  'pr-closed': { async ask(w) { const pr = await w.implement(7); await w.run(); Object.assign(pr, { state: 'closed', closedAt: w.tick() }); } },
  stop: { on: CONTROL, async ask(w) { w.comment(CONTROL, `CLOUD_AUDIT_BAD ${'e'.repeat(40)}`, w.writer); } },
};
const failing = status => w => { for (const path of [/check-runs$/, /\/statuses$/]) w.failures.push({ method: 'GET', path, status }); };
/** 和問題不相干的變化；套用之後再跑兩輪。 */
const CHANGES = {
  '平常再跑': () => {},
  'cloud-stop': w => w.issues.get(CONTROL).labels.add('cloud-stop'),
  '別張進行中': async w => { w.issue(8); await w.run(); },
  '讀不到 500': failing(500),
  '讀不到 403': failing(403),
  '檢查重跑中': (w, pr) => { if (pr) { pr.checks = []; w.check(pr, null); } },
  '檢查被取消': (w, pr) => { if (pr && reviewer(w)) { pr.checks = []; w.check(pr, 'cancelled'); } },
  '檢查重跑超過 3 小時': (w, pr) => { if (pr) { pr.checks = []; w.check(pr, null); } later(w); },
  '主線前進': land,
  'GitHub 還沒算出有沒有衝突': (w, pr) => { if (pr) pr.mergeable = null; },
  '超過 3 小時': later,
  '超過 3 小時、主線前進又讀不到': w => { later(w); land(w); failing(403)(w); },
};

const opened = async (mode, name) => {
  const { config = {}, labels, ask, on = 7 } = QUESTIONS[name];
  const w = new World({ ...MODES[mode], ...config });
  w.required = ['checks'];
  w.issue(7, labels ? { labels } : {});
  await ask(w);
  await w.run();
  const request = w.request(on);
  assert.equal(request?.state, 'open', `${mode} ${name} 沒有問出來：${w.log.slice(-4).join(' | ')}`);
  return { w, on, request, pr: [...w.pulls.values()].find(({ issue, state }) => issue === 7 && state === 'open') };
};
/** github 模式讀不到檢查時整輪丟錯、什麼都不寫，下次再來；那也算沒動到問題。 */
const runs = async w => { for (let i = 0; i < 2; i += 1) { try { await w.run(); } catch (error) { assert.equal(reviewer(w), false, error.message); assert.ok(w.failures.length, error.message); } } };

for (const mode of Object.keys(MODES)) for (const name of Object.keys(QUESTIONS)) {
  if (QUESTIONS[name].only && QUESTIONS[name].only !== mode) continue;
  test(`${mode}：「${name}」開著時，不相干的變化不動代號、狀態與 needs-owner，原代號的回答照收`, async () => {
    for (const [change, apply] of Object.entries(CHANGES)) {
      const { w, on, request, pr } = await opened(mode, name);
      const before = w.dispatches().filter(({ issue }) => issue === 7).length;
      const edits = () => w.requests.filter(({ method, body }) => method === 'PATCH' && parse.request(body?.body ?? '')).length;
      const edited = edits();
      await apply(w, pr);
      await runs(w);
      const now = w.request(on);
      assert.deepEqual([now.id, now.state, w.labelsOf(on).includes('needs-owner')], [request.id, 'open', true], change);
      assert.equal(edits(), edited, `${change}：問題的留言沒被改過`);
      assert.equal(w.dispatches().filter(({ issue }) => issue === 7).length, before, `${change}：沒有替這張派工`);
      assert.equal(w.merges().length, 0, change);
      w.failures = [];
      w.answer(on, request.options.at(-1), { id: request.id });
      await w.run();
      assert.ok(w.bodies(on).some(body => parse.answered(body)?.id === request.id), `${change}：回答有收下`);
    }
  });
}

// ── 列名的原因才作廢 ──
const roles = w => w.dispatches().filter(({ issue }) => issue === 7).map(({ role, mode }) => (mode ? `${role}:${mode}` : role));
const gone = (w, request) => assert.ok(w.request(7).id !== request.id || w.request(7).state === 'void', '原本的問題不再開著');

test('commit 換了：每種對著某個 commit 的問題都作廢，舊回答不算', async () => {
  for (const mode of Object.keys(MODES)) for (const name of Object.keys(QUESTIONS)) {
    if (QUESTIONS[name].only && QUESTIONS[name].only !== mode) continue;
    const { w, request } = await opened(mode, name);
    if (!request.sha) continue;
    w.push(7, 1);
    await w.run();
    gone(w, request);
    w.answer(7, request.options[0], { id: request.id });
    await w.run();
    assert.ok(!w.bodies(7).some(body => parse.answered(body)?.id === request.id), `${mode} ${name}`);
    assert.equal(w.merges().length, 0);
  }
});

test('檢查重跑通過：不必回答就往下走；主線前進過就先更新，不直接合併', async () => {
  for (const mode of Object.keys(MODES)) for (const ahead of [false, true]) {
    const { w, pr, request } = await opened(mode, 'checks-missing');
    assert.match(w.bodies(7).join('\n'), /到 PR 的 Checks 頁重跑/);
    if (ahead) land(w);
    w.tick();
    pr.checks = [];
    w.check(pr, 'success');
    await w.run();
    gone(w, request);
    assert.ok(!w.labelsOf(7).includes('needs-owner'));
    assert.equal(roles(w).at(-1), ahead ? 'work:update' : mode === 'cloud' ? 'merge' : 'review', `${mode} ahead=${ahead}`);
  }
});

test('檢查真的失敗：合併問題與 checks-missing 都作廢並派修正', async () => {
  for (const mode of Object.keys(MODES)) for (const name of ['merge', 'owner-gate', 'checks-missing']) {
    const { w, pr, request } = await opened(mode, name);
    pr.checks = [];
    w.check(pr, 'failure');
    await w.run();
    gone(w, request);
    assert.equal(roles(w).at(-1), 'work:fix', `${mode} ${name}`);
  }
});

test('合併問題開著時次數已經用完：改問已達上限，舊代號回 merge 不收，也不再多派一次', async () => {
  const last = w => w.dispatches().findLast(({ issue, role }) => issue === 7 && role === 'review');
  const failed = (w, pr) => { pr.checks = []; w.check(pr, 'failure'); };
  const refused = w => w.review(last(w), who, 'fix');
  const lost = w => { const id = last(w).id; w.comments = w.comments.filter(({ body }) => parse.review(body)?.id !== id); };
  const cases = [
    ['merge（修正已用完）', failed, '修正', 'work:fix'],
    ['merge（修正已用完）', refused, '修正', 'work:fix'],
    ['merge（審查已做兩次）', lost, '審查', 'review'],
  ];
  for (const mode of Object.keys(MODES)) for (const [name, change, about, role] of cases) {
    const { w, pr, request } = await opened(mode, name);
    const count = () => roles(w).filter(item => item === role).length;
    const used = count();
    change(w, pr);
    await w.run();
    const now = w.request(7);
    const label = `${mode} ${name} ${about}`;
    assert.deepEqual([now.id === request.id, now.state, now.kind, w.labelsOf(7).includes('needs-owner')], [false, 'open', 'decision', true], label);
    assert.ok(!now.options.includes('merge'), label);
    w.answer(7, 'merge', { id: request.id });
    await runs(w);
    assert.equal(count(), used, `${label}：沒有多派一次`);
    assert.deepEqual([w.request(7).id, w.request(7).state, w.merges().length], [now.id, 'open', 0], label);
    assert.ok(!w.bodies(7).some(body => parse.answered(body)?.id === request.id), `${label}：舊回答不收`);
  }
});

test('更新到上限：主線跟上了，但有衝突或還沒算出有沒有衝突時，問題留著', async () => {
  for (const mode of Object.keys(MODES)) for (const mergeable of [false, null]) {
    const { w, pr, request } = await opened(mode, 'update-limit');
    Object.assign(pr, { base: w.mainSha, mergeable });
    await runs(w);
    assert.deepEqual([w.request(7).id, w.request(7).state], [request.id, 'open'], `${mode} ${mergeable}`);
  }
});

test('要問擁有者的改動正在問，設定改成一律要人同意：問的是同一件事，問題留著', async () => {
  for (const mode of Object.keys(MODES)) {
    const { w, request } = await opened(mode, 'owner-gate');
    w.config.merge_mode = 'human';
    await runs(w);
    assert.deepEqual([w.request(7).id, w.request(7).state], [request.id, 'open'], mode);
  }
});

test('修正到上限的檢查重跑通過、標籤改了、PR 重新打開、跟上主線、設定改成自動：各自往下走', async () => {
  const cases = {
    'fix-limit-checks': [(w, pr) => { w.tick(); pr.checks = []; w.check(pr, 'success'); }, 'review'],
    'ready-for-human': [w => { w.issues.get(7).labels.delete('ready-for-human'); w.issues.get(7).labels.add('ready-for-agent'); }, 'work:new'],
    'refine-limit': [w => w.issues.get(7).labels.add('ready-for-agent'), 'work:new'],
    'pr-closed': [w => { w.pulls.values().next().value.state = 'open'; }, 'review'],
    'update-limit': [(w, pr) => { pr.base = w.mainSha; }, 'review'],
    merge: [w => { w.config.merge_mode = 'auto'; }, 'merge'],
  };
  for (const [name, [change, next]] of Object.entries(cases)) {
    const { w, pr, request } = await opened('cloud', name);
    await change(w, pr);
    await w.run();
    gone(w, request);
    assert.equal(roles(w).at(-1), next, name);
  }
});

test('擁有者直接合併了 PR：問題作廢並收尾', async () => {
  const { w, request } = await opened('cloud', 'ready-for-human');
  const pr = w.push(7, 1);
  w.land(pr);
  await w.run();
  gone(w, request);
  assert.equal(w.issues.get(7).state, 'closed');
});

test('作廢後又問一次的問題換了代號，一樣認得出來：再重跑通過也會往下走', async () => {
  const { w, pr, request } = await opened('cloud', 'checks-missing');
  const recheck = async conclusion => { w.tick(); pr.checks = []; w.check(pr, conclusion); await w.run(); };
  w.issues.get(CONTROL).labels.add('cloud-stop');
  await recheck('success');
  assert.equal(w.request(7).state, 'void');
  w.issues.get(CONTROL).labels.delete('cloud-stop');
  await recheck('cancelled');
  later(w);
  await w.run();
  const again = w.request(7);
  assert.deepEqual([again.state, again.gen, again.id === request.id], ['open', 1, false]);
  await recheck('success');
  gone(w, again);
  assert.equal(roles(w).at(-1), 'merge');
});

test('合併問題：有衝突就更新，審查留言不見了就重審；要先在 Mac 驗證時作廢、不派合併', async () => {
  for (const [change, next] of [[(w, pr) => { pr.mergeable = false; }, 'work:update'], [w => { w.comments = w.comments.filter(({ body }) => !parse.review(body)); }, 'review'], [w => w.issues.get(7).labels.add('needs-mac'), 'review']]) {
    const { w, pr, request } = await opened('cloud', 'merge');
    change(w, pr);
    await w.run();
    gone(w, request);
    assert.equal(roles(w).at(-1), next);
  }
});

test('PR 變成草稿：問題留著、不派工；改回來也還是原代號', async () => {
  for (const mode of Object.keys(MODES)) for (const name of ['merge', 'owner-gate', 'checks-missing', 'update-limit']) {
    const { w, pr, request } = await opened(mode, name);
    const count = roles(w).length;
    for (const draft of [true, false]) {
      pr.draft = draft;
      await w.run();
      assert.deepEqual([w.request(7).id, w.request(7).state, roles(w).length], [request.id, 'open', count], `${mode} ${name} draft=${draft}`);
    }
  }
});

test('github 模式照舊看得到別的 App 的同名失敗，照樣派修正', async () => {
  const w = new World(MODES.github);
  w.issue(7);
  const pr = await w.implement(7);
  w.check(pr, 'failure');
  pr.checks.at(-1).app = { slug: 'other-app' };
  await w.run();
  assert.equal(roles(w).at(-1), 'work:fix');
});

test('needs-owner 被拿掉但沒有回答：補回標籤，代號不變', async () => {
  const { w, request } = await opened('cloud', 'merge');
  w.issues.get(7).labels.delete('needs-owner');
  await w.run();
  assert.deepEqual([w.request(7).id, w.labelsOf(7).includes('needs-owner')], [request.id, true]);
});
