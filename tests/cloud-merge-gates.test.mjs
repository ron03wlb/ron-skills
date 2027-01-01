// 自動合併的三道關（docs/cloud-flow.md 的「誰決定合併」）：審查寫過要問就跨次保留、主線要過、擁有者帳號寫的要修正與看不懂的東西。
// 每一種都在兩個地方驗：派合併之前，以及合併工作核對完、真正送出之前。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHub } from '../scripts/cloud/lib/github.mjs';
import { format, parse } from '../scripts/cloud/lib/protocol.mjs';
import { mainGate } from '../scripts/cloud/main-verdict.mjs';
import { CONTROL, HOUR, OWNER, REPO, VIA_CLOUD, World, session } from './helpers/fake-cloud-github.mjs';

const CONFIGS = {
  actions: { merge_mode: 'auto', start_mode: 'label' },
  cloud: { coordinator: 'cloud', merge_mode: 'auto', start_mode: 'label', checks_mode: 'reviewer' },
};
const OTHER = 'd-20261228-0000feed';
/** 走到審查寫好通過、總管還沒判斷要不要合併。before 在審查之前改世界。 */
const reviewed = async (config, before = () => {}) => {
  const w = new World(config);
  before(w);
  w.issue(7);
  const pr = await w.implement(7);
  const d = await w.startReview(7);
  w.review(d, 2, 'pass', { check: w.passLine(pr.sha) });
  return { w, pr, d };
};
/** 總管決定要不要合併；要的話 actions 是合併 job 等著，cloud 是合併工作派出並接手。 */
const decideMerge = async ({ w }) => {
  await w.run();
  if (!w.cloud) return w.log.at(-1) === 'MERGE_PENDING';
  const d = w.active().find(({ role }) => role === 'merge');
  if (!d) return false;
  w.ack(d, 3);
  w.role = { id: d.id, role: d.role, issue: d.issue, pr: d.pr, sha: d.sha, session: session(3) };
  return true;
};
const send = w => w.run('merge');
/** 合併工作讀完第一次、覺得可以合併之後才改變；每次讀狀態都從 /issues/comments 開始讀留言。 */
const later = (w, change) => {
  const real = w.route.bind(w);
  const seen = { reads: 0 };
  w.route = (method, path, ...rest) => {
    if (method === 'GET' && path === '/issues/comments' && (seen.reads += 1) === 2) change();
    return real(method, path, ...rest);
  };
  return seen;
};
const local = (w, pr, body, extra = {}) => w.comment(pr.number, body, OWNER, extra);
const gated = (w, pr, id, verdict, gate) => `${format.review(id, pr.sha, verdict, session(8))}\n\n${gate}\n\n看過了。`;
const RED = [{ status: 'completed', conclusion: 'failure', steps: [{ name: 'x' }] }];
const IDLE = { conclusion: 'failure', jobs: [{ status: 'completed', conclusion: 'failure', steps: [] }] };

/** 會擋下的情況：名稱 → [改變, 結果]。結果是問題內文要有的字；'fix' 是退回修正；'wait' 是安靜地等。 */
const BLOCKS = {
  // 1. 同一版任何一次審查寫過要問
  '另一次審查寫 needed，沒有附檢查結果': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('needed', '要先問'))), /另一次審查認為要由擁有者決定：要先問/],
  '另一次審查寫 unsure': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('unsure', '看不出來'))), /另一次審查認為不確定要不要由擁有者決定：看不出來/],
  '另一次審查的 file_gate 寫放寬': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', `${format.ownerGate('none', 'x')}\n${format.fileGate('docs/agents/a.md', 'loosened', '少一項')}`)), /另一次審查寫「放寬」：.*少一項/],
  '另一次審查的 file_gate 寫不確定': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', `${format.ownerGate('none', 'x')}\n${format.fileGate('docs/agents/a.md', 'unsure', '看不出來')}`)), /另一次審查寫「不確定」/],
  '寫 needed 的那次被編輯過': [(w, { pr }) => { w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('needed', '要先問'))).edited = w.tick(); }, /要先問/],
  '另一次審查被編輯過，已經看不到寫什麼': [(w, { pr }) => { w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('none', 'x'))).edited = w.tick(); }, /被編輯過，看不出原本/],
  // 2. 主線
  '主線最新的 commit 檢查沒過': [w => w.mainRun({ conclusion: 'failure', jobs: RED }), /主線最新的 commit 有檢查沒過/],
  '還在跑，但已經有 job 失敗': [w => w.mainRun({ conclusion: null, jobs: [...RED, { status: 'in_progress', conclusion: null, steps: [] }] }), /主線最新的 commit 有檢查沒過/],
  '主線之前的失敗還沒處理，最新的還在跑': [w => { w.mainRun({ head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }); w.mainRun({ conclusion: null }); }, /還沒處理好的失敗：.*checks\.yml/],
  '每週檢查的失敗還沒處理': [w => { w.files.set('.github/workflows/weekly.yml', 'x'); w.mainRun({ workflow_id: 'weekly', path: '.github/workflows/weekly.yml', head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }); }, /還沒處理好的失敗：.*weekly\.yml/],
  '別的檢查工具說沒過': [w => { w.mainChecks = [{ status: 'completed', conclusion: 'failure', app: { slug: 'other' } }]; }, /主線最新的 commit 有檢查沒過/],
  '檢查沒有開始，也證明不了': [w => { w.noMainRuns(); w.mainRun(IDLE); }, /沒有完整檢查的結果，而且它不是剛合併的雲端 PR/],
  '合併後本來就不跑檢查，也證明不了': [w => w.noMainRuns(), /沒有完整檢查的結果/],
  '主線只有部署流程通過': [w => { w.files.set('.github/workflows/deploy.yml', '# bin/check 在別處跑\nrun: deploy\n'); w.noMainRuns(); w.mainRun({ workflow_id: 'deploy', path: '.github/workflows/deploy.yml' }); }, /沒有完整檢查的結果/],
  '主線跑的是只檢查一部分的指令': [w => w.files.set('.github/workflows/checks.yml', 'steps:\n  - name: bin/check\n    run: bin/check --changed\n  - run: bin/check-links\n  - run: other/bin/check\n'), /沒有完整檢查的結果/],
  '沒有權限讀主線的執行紀錄': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403 }]; }, /讀不到主線的檢查結果（unreadable-403）/],
  '暫時讀不到主線的執行紀錄': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 502 }]; }, 'wait'],
  // 3. 擁有者帳號在 PR 上寫的
  '沒有 App 標記、不是總管派的要修正': [(w, { pr }) => local(w, pr, format.review(OTHER, pr.sha, 'fix', session(8))), 'fix'],
  '要修正被編輯過': [(w, { pr }) => { local(w, pr, format.review(OTHER, pr.sha, 'fix', session(8)), VIA_CLOUD).edited = w.tick(); }, 'fix'],
  '寫在 GitHub 審查裡的要修正': [(w, { pr }) => w.remark(pr, 'reviews', format.review(OTHER, pr.sha, 'fix', session(8))), 'fix'],
  '寫在逐行留言裡的要修正': [(w, { pr }) => w.remark(pr, 'lines', format.review(OTHER, pr.sha, 'fix', session(8))), 'fix'],
  '格式不完整的要修正': [(w, { pr }) => local(w, pr, `CLOUD_REVIEW ${pr.sha} fix`), /程式看不懂意思/],
  '對著別的 commit 的要修正': [(w, { pr }) => local(w, pr, format.review(OTHER, 'd'.repeat(40), 'fix', session(8))), /程式看不懂意思/],
  '一般文字的留言': [(w, { pr }) => local(w, pr, '這裡還有問題，先不要合併'), /擁有者帳號在這一版寫了留言，程式看不懂意思：https:/],
  '雲端 session 貼的一般文字': [(w, { pr }) => w.say(pr.number, '補充說明'), /寫了留言，程式看不懂意思/],
  'GitHub 審查寫了文字': [(w, { pr }) => w.remark(pr, 'reviews', '第 3 點沒改'), /寫了審查，程式看不懂意思/],
  'GitHub 審查按「要求修改」，沒有內文': [(w, { pr }) => w.remark(pr, 'reviews', '', { state: 'CHANGES_REQUESTED' }), /寫了審查，程式看不懂意思/],
  '逐行留言': [(w, { pr }) => w.remark(pr, 'lines', '這行不對'), /寫了逐行留言，程式看不懂意思/],
  'commit 的時間被填成未來，之後才寫的留言': [(w, { pr }) => { pr.commits.at(-1).commit.committer.date = new Date(w.now + 99 * HOUR).toISOString(); local(w, pr, '先不要合併'); }, /程式看不懂意思/],
  '以前的留言現在才編輯': [(w, { pr }) => { local(w, pr, '舊的').at = 0; w.comments.at(-1).edited = w.tick(); }, /寫了留言，程式看不懂意思/],
};
const check = (w, expected) => {
  assert.equal(w.merges().length, 0, '不合併');
  const request = w.request(7);
  if (expected === 'fix') assert.equal(w.active()[0]?.mode, 'fix', w.log.slice(-4).join(' | '));
  else if (expected === 'wait') { assert.equal(request, undefined, '不問'); assert.match(w.log.join('\n'), /暫時讀不到主線的檢查結果，下次再看/); }
  else { assert.equal(request?.kind, 'merge', w.log.slice(-4).join(' | ')); assert.match(w.bodies(7).join('\n'), expected); assert.ok(w.labelsOf(7).includes('needs-owner')); }
};
for (const [where, config] of Object.entries(CONFIGS)) for (const [name, [change, expected]] of Object.entries(BLOCKS)) {
  test(`${where}：派合併前擋下——${name}`, async () => {
    const all = await reviewed(config);
    await change(all.w, all);
    assert.equal(await decideMerge(all), false, '沒有派合併');
    check(all.w, expected);
  });
  test(`${where}：送出合併前擋下——${name}`, async () => {
    const all = await reviewed(config);
    const { w } = all;
    assert.equal(await decideMerge(all), true, '派的時候還可以合併');
    const seen = later(w, () => change(w, all));
    await send(w);
    assert.ok(seen.reads >= 2, '送出前又讀了一次');
    assert.ok(w.log.some(line => /^ACTION merge-skipped .*state-changed$/.test(line)), w.log.slice(-4).join(' | '));
    assert.equal(w.merges().length, 0);
    // 合併工作結束後，下一輪總管照同一份判斷問擁有者、退回修正或等。
    if (w.cloud) w.result(w.active()[0], 3, 'done');
    w.role = null;
    await w.run();
    check(w, expected);
  });
}

/** 正常情況：照樣合併。 */
const PASSES = {
  '主線的檢查通過': () => {},
  '主線的檢查還在跑，沒有別的失敗': w => { w.noMainRuns(); w.mainRun({ conclusion: null }); },
  '之前的失敗後來有新的一次通過': w => { w.mainRun({ head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }); w.mainRun(); },
  '別的流程只有略過的執行，多到看不完': w => { w.files.set('.github/workflows/busy.yml', 'x'); for (let i = 0; i < 1005; i += 1) w.mainRun({ workflow_id: 'busy', path: '.github/workflows/busy.yml', conclusion: 'skipped', jobs: [] }); },
  '失敗的流程檔已經從主線刪掉': w => w.mainRun({ workflow_id: 'gone', path: '.github/workflows/gone.yml', head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }),
  '外人寫的要修正、留言、審查、逐行留言': (w, { pr }) => { w.comment(pr.number, `${format.review(OTHER, pr.sha, 'fix', session(8))}\n${format.ownerGate('needed', 'x')}`, 'stranger'); w.comment(pr.number, '不要合併', 'stranger'); w.remark(pr, 'reviews', '不行', { login: 'stranger' }); w.remark(pr, 'lines', '不行', { login: 'stranger' }); },
  '最新 commit 之前寫的一般留言與逐行留言': (w, { pr }) => { local(w, pr, '舊的').at = 1; w.remark(pr, 'lines', '舊的', { at: 1, sha: 'd'.repeat(40) }); w.remark(pr, 'reviews', '舊的', { at: 1, sha: 'd'.repeat(40) }); },
  '別的 commit 的審查寫過 needed': (w, { pr }) => { w.say(pr.number, `${format.review(OTHER, 'd'.repeat(40), 'pass', session(8))}\n${format.ownerGate('needed', '舊版')}`).at = 1; },
  '流程自己的固定格式': (w, { pr }) => { local(w, pr, `${format.checkRetry(pr.sha)}\n\n重新觸發一次。`); w.say(pr.number, `## 雲端完整檢查\n\n${format.checked(OTHER, pr.sha, session(8))}\n\n${w.passLine(pr.sha)}`); },
  '同意、只裝著逐行留言、還沒送出的審查': (w, { pr }) => { w.remark(pr, 'reviews', '', { state: 'APPROVED' }); w.remark(pr, 'reviews', ''); w.remark(pr, 'reviews', '草稿', { state: 'PENDING', at: NaN }); },
};
for (const [where, config] of Object.entries(CONFIGS)) for (const [name, change] of Object.entries(PASSES)) test(`${where}：照樣合併——${name}`, async () => {
  const all = await reviewed(config);
  change(all.w, all);
  assert.equal(await decideMerge(all), true, all.w.log.slice(-4).join(' | '));
  await send(all.w);
  assert.equal(all.w.merges().length, 1, all.w.log.slice(-4).join(' | '));
  assert.equal(all.w.request(7), undefined);
});

// ── 1. 重審之後 ──
test('第一次審查寫 needed 但沒附檢查結果：重審寫 none 也不自動合併；新的 commit 才重新算', async () => {
  const w = new World(CONFIGS.cloud);
  w.issue(7);
  const pr = await w.implement(7);
  w.review(await w.startReview(7), 2, 'pass', { gates: format.ownerGate('needed', '要先問擁有者') });
  const again = await w.startReview(7, 4);
  w.review(again, 4, 'pass', { check: w.passLine(pr.sha) });
  await w.run();
  assert.deepEqual([w.active().length, w.request(7)?.kind], [0, 'merge']);
  assert.match(w.bodies(7).join('\n'), /要先問擁有者/);
  w.answer(7, 'revise');
  await w.run();
  const fix = w.active()[0];
  assert.equal(fix.mode, 'fix');
  w.ack(fix, 5);
  const next = w.push(7, 5);
  w.check(next);
  w.result(fix, 5, 'done', { sha: next.sha });
  const last = await w.startReview(7, 6);
  w.review(last, 6, 'pass', { check: w.passLine(next.sha) });
  assert.equal(await decideMerge({ w }), true, w.log.slice(-4).join(' | '));
  await send(w);
  assert.equal(w.merges().length, 1);
});

// ── 2. 主線 ──
const CLOUD = CONFIGS.cloud;
const daily = async (w, fields = {}) => {
  await w.run('tick', '--timed');
  const d = w.active().find(({ role }) => role === 'main');
  w.ack(d, 5);
  w.say(CONTROL, `${format.mainChecked(d.id, d.sha, { drill: false, session: session(5) })}\n\n${w.passLine(d.sha, fields)}`);
  await w.run();
  return d;
};
test('主線沒有檢查結果：剛合併的雲端 PR 內容相同就算過，下一張照樣自動合併', async () => {
  const first = await reviewed(CLOUD);
  const { w } = first;
  w.noMainRuns();
  await daily(w);
  assert.equal(await decideMerge(first), true, w.log.slice(-4).join(' | '));
  w.issue(8);
  await send(w);
  assert.equal(w.merges().length, 1);
  w.trees = new Map([[w.mainSha, first.pr.sha]]);
  w.result(w.active()[0], 3, 'done');
  w.role = null;
  const pr = await w.implement(8, { who: 11 });
  w.review(await w.startReview(8, 12), 12, 'pass', { check: w.passLine(pr.sha) });
  assert.equal(await decideMerge({ w }), true, w.log.slice(-4).join(' | '));
  await send(w);
  assert.equal(w.merges().length, 2);
  // 內容不同就不算。
  w.trees = new Map();
  assert.deepEqual(await gateOf(w), { state: 'unproven', reason: 'tree-differs' });
});
test('主線沒有檢查結果：當天的每日主線檢查對同一個 commit 通過才算；隔天、或主線又前進就不算', async () => {
  const today = await reviewed(CLOUD, w => w.noMainRuns());
  await daily(today.w);
  assert.equal(await decideMerge(today), true, today.w.log.slice(-4).join(' | '));
  const moved = await reviewed(CLOUD, w => w.noMainRuns());
  await daily(moved.w);
  assert.equal(await decideMerge(moved), true);
  moved.w.land(moved.w.otherPull());
  moved.pr.base = moved.w.mainSha;
  await send(moved.w);
  assert.equal(moved.w.merges().length, 0, '通過的是前一個 commit');
  // 隔天清晨、當天的檢查還沒跑：昨天的不算。
  const w = new World(CLOUD);
  w.noMainRuns();
  await daily(w);
  w.now += 15 * HOUR;
  w.issue(7);
  const pr = await w.implement(7);
  w.review(await w.startReview(7), 2, 'pass', { check: w.passLine(pr.sha) });
  assert.equal(await decideMerge({ w }), false);
  assert.match(w.bodies(7).join('\n'), /沒有完整檢查的結果/);
});
test('當天的每日主線檢查補不了看不出來的紀錄；因為主線在問時，暫時讀不到不會收回問題', async () => {
  const unclear = await reviewed(CLOUD, w => w.noMainRuns());
  await daily(unclear.w);
  unclear.w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403 }];
  const d = unclear.w.active()[0];
  unclear.w.ack(d, 3);
  unclear.w.role = { id: d.id, role: d.role, issue: d.issue, pr: d.pr, sha: d.sha, session: session(3) };
  await send(unclear.w);
  assert.equal(unclear.w.merges().length, 0);
  const { w } = await reviewed(CLOUD, world => world.noMainRuns());
  await w.run();
  const { id } = w.request(7);
  w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 502 }];
  await w.run();
  assert.deepEqual([w.request(7).id, w.request(7).state], [id, 'open']);
});
test('每日主線檢查對這個 commit 沒過：恢復之後，GitHub 的檢查通過也不自動合併', async () => {
  const all = await reviewed(CLOUD);
  const { w } = all;
  await daily(w, { result: 'fail', exit: 1, line: null });
  assert.ok(w.labelsOf(CONTROL).includes('cloud-stop'));
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.equal(w.merges().length, 0);
  assert.match(w.bodies(7).join('\n'), /每日主線檢查對主線最新的 commit 沒過/);
});
test('因為主線停下來問之後：不重複問；主線過了自己往下走，不必回答；回答 merge 就交給外部工具', async () => {
  for (const [where, config] of Object.entries(CONFIGS)) {
    const all = await reviewed(config);
    const { w, pr } = all;
    w.mainRun({ conclusion: 'failure', jobs: RED });
    for (let i = 0; i < 3; i += 1) await w.run();
    const asked = () => w.bodies(7).filter(body => parse.request(body)).length;
    assert.equal(asked(), 1, where);
    const { id } = w.request(7);
    w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 502 }];
    await w.run();
    assert.deepEqual([w.request(7).id, w.request(7).state], [id, 'open'], '暫時讀不到時問題不變');
    w.failures = [];
    w.mainRun();
    // 失敗是這個 commit 自己的：要新的 commit 才算好。
    await w.run();
    assert.equal(w.request(7).state, 'open');
    w.land(w.otherPull());
    await w.run();
    assert.equal(w.request(7).state, 'void');
    assert.ok(!w.labelsOf(7).includes('needs-owner'));
    assert.equal(w.active()[0].mode, 'update', '主線前進了，先跟上再審一次');
    assert.equal(asked(), 1);

    const other = await reviewed(config);
    other.w.mainRun({ conclusion: 'failure', jobs: RED });
    await other.w.run();
    other.w.answer(7, 'merge');
    await other.w.run();
    assert.ok(other.pr.labels.has('ready-to-merge'), where);
    assert.equal(other.w.merges().length, 0);
  }
});
test('一般的 bot 合併之後，第一張雲端 PR 不會卡住：檢查還在跑就合併；沒有跑就等當天的每日主線檢查', async () => {
  const running = await reviewed(CLOUD, w => { w.mainChecked = false; w.land(w.otherPull()); w.mainRun({ conclusion: null }); });
  assert.equal(await decideMerge(running), true, running.w.log.slice(-4).join(' | '));
  const silent = await reviewed(CLOUD, w => { w.noMainRuns(); w.land(w.otherPull()); });
  const { w } = silent;
  assert.equal(await decideMerge(silent), false);
  assert.equal(w.request(7).state, 'open');
  await daily(w);
  assert.equal(w.request(7).state, 'void', '檢查通過後自己往下走');
  assert.equal(await decideMerge(silent), true, w.log.slice(-4).join(' | '));
  await send(w);
  assert.equal(w.merges().length, 1);
});

const gateOf = w => mainGate(new GitHub({ repo: REPO, fetch: (url, init) => w.fetch(url, init), sleep: async () => {} }), { base: 'main', sha: w.mainSha, config: { coordinator: 'cloud', start_mode: 'label', check_command: ['bin/check'] } });
test('主線判定：重跑、取消、總管自己的執行、列不完的紀錄', async () => {
  const COORDINATOR = { workflow_id: 'cloud-coordinator', path: '.github/workflows/cloud-coordinator.yml' };
  const cases = {
    重跑才通過仍算失敗: [w => w.mainRun({ run_attempt: 2, earlier: RED }), 'fail'],
    重跑中而之前真的失敗過: [w => w.mainRun({ conclusion: null, run_attempt: 2, earlier: RED }), 'fail'],
    檢查被取消: [w => w.mainRun({ conclusion: 'cancelled', jobs: [] }), 'fail'],
    總管的執行還沒開始就被取代: [w => { w.files.set(COORDINATOR.path, 'x'); w.mainRun({ ...COORDINATOR, conclusion: 'cancelled', jobs: [] }); }, 'pass'],
    總管的執行跑到一半被取消: [w => { w.files.set(COORDINATOR.path, 'x'); w.mainRun({ ...COORDINATOR, conclusion: 'cancelled', jobs: [{ status: 'completed', conclusion: 'cancelled', steps: [{ name: 'x' }] }] }); }, 'fail'],
    略過之前真的失敗過: [w => { w.files.set('.github/workflows/busy.yml', 'x'); const busy = { workflow_id: 'busy', path: '.github/workflows/busy.yml' }; w.mainRun({ ...busy, conclusion: 'failure', jobs: RED }); w.mainRuns.at(-1).head_sha = 'd'.repeat(40); for (let i = 0; i < 1005; i += 1) w.mainRun({ ...busy, conclusion: 'skipped', jobs: [] }); }, 'fail'],
    沒開始的執行多到列不完: [w => { w.files.set('.github/workflows/busy.yml', 'x'); for (let i = 0; i < 400; i += 1) w.mainRun({ workflow_id: 'busy', path: '.github/workflows/busy.yml', head_sha: 'd'.repeat(40), ...IDLE }); }, 'unclear'],
    斷線: [w => { const real = w.route.bind(w); w.route = (method, path, ...rest) => { if (path === '/actions/workflows') throw new TypeError('fetch failed'); return real(method, path, ...rest); }; }, 'unread'],
    'GitHub 說太頻繁': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 429 }]; }, 'unread'],
    回應看不懂: [w => { const real = w.route.bind(w); w.route = (method, path, ...rest) => (path === '/actions/workflows' ? {} : real(method, path, ...rest)); }, 'unclear'],
    讀的途中主線前進: [w => { const real = w.route.bind(w); w.route = (method, path, ...rest) => { if (path === '/actions/workflows') w.land(w.otherPull()); return real(method, path, ...rest); }; }, 'unread'],
  };
  for (const [name, [change, state]] of Object.entries(cases)) {
    const w = new World(CLOUD);
    change(w);
    assert.equal((await gateOf(w)).state, state, name);
  }
});

// ── 3. 擁有者的回答 ──
test('看不懂的留言：回答 merge 就照回答；回答之後又寫一則就再問', async () => {
  const all = await reviewed(CLOUD);
  const { w, pr } = all;
  local(w, pr, '這段怪怪的');
  await w.run();
  const { id } = w.request(7);
  w.answer(7, 'merge');
  await w.run();
  assert.ok(pr.labels.has('ready-to-merge'));
  await w.run();
  assert.ok(pr.labels.has('ready-to-merge'), '同一則不再問');
  local(w, pr, '等等，先別合併');
  await w.run();
  assert.ok(!pr.labels.has('ready-to-merge'));
  assert.notEqual(w.request(7).id, id);
  assert.equal(w.merges().length, 0);
});
