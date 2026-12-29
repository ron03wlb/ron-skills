// 必要檢查 cloud-check：寫狀態的小步驟、本機 PR 的申請、只跑檢查的雲端工作（docs/cloud-flow.md 的「必要檢查 cloud-check」）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkStatus } from '../scripts/cloud/check-status.mjs';
import { requestCheck } from '../scripts/cloud/request-check.mjs';
import { LIMITS, TIMED_TICK } from '../scripts/cloud/lib/config.mjs';
import { GitHub } from '../scripts/cloud/lib/github.mjs';
import { format } from '../scripts/cloud/lib/protocol.mjs';
import { roleReason } from '../scripts/cloud/lib/role-lock.mjs';
import { CONTROL, HOUR, OWNER, REPO, World, session } from './helpers/fake-cloud-github.mjs';

const CLOUD = { coordinator: 'cloud', merge_mode: 'auto', start_mode: 'label', checks_mode: 'reviewer' };
const github = w => new GitHub({ token: 't', repo: REPO, fetch: (url, init) => w.fetch(url, init), sleep: async () => {} });
const request = (w, pr, options = {}) => requestCheck(github(w), pr.number, { now: () => w.now, random: w.random, log: line => w.log.push(line), ...options });
/** 小步驟跑一次；回傳印出的那一行去掉 PR 編號之後的部分。 */
const write = async (w, pr) => { const lines = []; await checkStatus(github(w), pr.number, line => lines.push(line)); assert.equal(lines.length, 1); return lines[0].replace(` ${pr.number}`, ''); };
const shown = (w, sha) => w.statuses.findLast(item => item.sha === sha && item.context === 'cloud-check')?.state;
/** 只跑檢查的工作貼的結果；fields 蓋掉 CLOUD_CHECK 的欄位。 */
const report = (w, d, who, { sha = d.sha, check = w.passLine(sha), login = OWNER, on = d.pr } = {}) => w.comment(on, `## 雲端完整檢查\n\n${format.checked(d.id, sha, session(who))}\n\n${check}`, login);

/** 本機開的 PR：申請、接手；回傳派工。 */
const requested = async (options = {}) => {
  const w = new World(CLOUD);
  const pr = w.otherPull();
  assert.match((await request(w, pr, options)).line, /^CHECK_REQUESTED 900 0+\w+ d-/);
  const [d] = w.active();
  w.ack(d, 5);
  return { w, pr, d };
};

// ── 寫狀態 ──
test('五種情況：通過才寫 success；沒過、逾時寫 failure；沒跑、之後又推新 commit 都沒有狀態', async () => {
  const ok = await requested();
  report(ok.w, ok.d, 5);
  assert.equal(await write(ok.w, ok.pr), `CHECK_STATUS ${ok.pr.sha} success`);
  assert.equal(await write(ok.w, ok.pr), `CHECK_STATUS_SAME ${ok.pr.sha} success`, '重跑不重複寫');
  assert.deepEqual(ok.w.statuses.length, 1);
  assert.match(ok.w.statuses[0].target_url, /#issuecomment-/);
  const old = ok.pr.sha;
  ok.pr.sha = ok.w.sha();
  assert.equal(await write(ok.w, ok.pr), 'CHECK_STATUS_NONE no-evidence');
  assert.deepEqual([shown(ok.w, old), shown(ok.w, ok.pr.sha)], ['success', undefined], '舊 commit 的結果不會跟過去');

  for (const [result, exit] of [['fail', 1], ['timeout', undefined], ['skipped', 0], ['missing-tool', undefined], ['sha-mismatch', 0]]) {
    const { w, pr, d } = await requested();
    report(w, d, 5, { check: w.passLine(pr.sha, { result, exit, ...(exit === undefined ? { line: null, log: null } : {}) }) });
    assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} failure`, result);
    assert.match(w.statuses[0].description, new RegExp(result));
  }
  const silent = await requested();
  assert.equal(await write(silent.w, silent.pr), 'CHECK_STATUS_NONE no-evidence');
  assert.equal(silent.w.statuses.length, 0);
});

const REFUSE = {
  '別人的留言': (w, d) => report(w, d, 5, { login: 'mallory' }),
  '編輯過的留言': (w, d) => { report(w, d, 5).edited = w.tick(); },
  '不是接手的那個 session': (w, d) => report(w, d, 6),
  '沒有這個派工代號': (w, d) => report(w, { ...d, id: 'd-20261228-ffffffff' }, 5),
  '結果對著別的 commit': (w, d) => report(w, d, 5, { check: w.passLine('e'.repeat(40)) }),
  '整則對著別的 commit': (w, d) => report(w, d, 5, { sha: 'e'.repeat(40), check: w.passLine(d.sha) }),
  '貼在總開關 Issue，不在 PR': (w, d) => report(w, d, 5, { on: CONTROL }),
  '貼了兩行結果': (w, d) => report(w, d, 5, { check: `${w.passLine(d.sha)}\n${w.passLine(d.sha, { result: 'fail', exit: 1 })}` }),
  '只有 CLOUD_CHECK，沒有代號': (w, d) => w.comment(d.pr, w.passLine(d.sha)),
  '派工留言被編輯過': (w, d) => { w.comments.find(({ body }) => body.includes(`CLOUD_DISPATCH ${d.id}`)).edited = w.tick(); report(w, d, 5); },
  '兩個 session 都接手過': (w, d) => { w.ack(d, 6); report(w, d, 5); },
  '派工已經結束才貼': (w, d) => { w.comment(CONTROL, format.settled(d.id, 'lost', 'not-acked')); report(w, d, 5); },
  '派工是別人寫的': (w, d) => { w.comments.find(({ body }) => body.includes(`CLOUD_DISPATCH ${d.id}`)).login = 'mallory'; report(w, d, 5); },
};
for (const [name, act] of Object.entries(REFUSE)) test(`不寫 success：${name}`, async () => {
  const { w, pr, d } = await requested();
  act(w, d);
  await write(w, pr);
  assert.equal(w.statuses.length, 0);
});

test('派工和結果要對著同一個 PR、同一版：派給舊版的拿新版的結果、別的 PR 剛好同一個 commit，都不算', async () => {
  const { w, pr, d } = await requested();
  const twin = w.otherPull(901);
  twin.sha = pr.sha;
  report(w, d, 5, { on: 901 });
  assert.equal(await write(w, twin), 'CHECK_STATUS_NONE no-evidence');
  pr.sha = w.sha();
  report(w, d, 5, { sha: pr.sha });
  assert.equal(await write(w, pr), 'CHECK_STATUS_NONE no-evidence');
});

test('檢查在派工之前就開始：不算通過', async () => {
  const { w, pr, d } = await requested();
  report(w, d, 5, { check: w.passLine(pr.sha, { start: '2026-12-01T00:00:00Z' }) });
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} failure`);
});

test('寫過 success 之後留言被編輯或刪除：改成 pending；failure 不會因此變回來', async () => {
  for (const act of [(w, entry) => { entry.edited = w.tick(); }, (w, entry) => { w.comments = w.comments.filter(item => item !== entry); }]) {
    const { w, pr, d } = await requested();
    const entry = report(w, d, 5);
    await write(w, pr);
    act(w, entry);
    assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} pending`);
    const failed = await requested();
    const bad = report(failed.w, failed.d, 5, { check: failed.w.passLine(failed.pr.sha, { result: 'fail', exit: 1 }) });
    await write(failed.w, failed.pr);
    act(failed.w, bad);
    await write(failed.w, failed.pr);
    assert.equal(shown(failed.w, failed.pr.sha), 'failure');
  }
});

test('雲端流程自己的 PR：審查留言附的檢查也算；別張單的派工不算', async () => {
  for (const [check, state] of [[w => w.passLine(w.head), 'success'], [w => w.passLine(w.head, { result: 'timeout', exit: undefined }), 'failure'], [() => undefined, undefined]]) {
    const w = new World(CLOUD);
    w.issue(7);
    const pr = await w.implement(7);
    w.head = pr.sha;
    const r = await w.startReview(7);
    w.review(r, 2, 'pass', { check: check(w) });
    await write(w, pr);
    assert.equal(shown(w, pr.sha), state);
    if (state !== 'success') continue;
    pr.ref = 'cloud/issue-8';
    w.statuses = [];
    w.issue(8);
    await write(w, pr);
    assert.equal(w.statuses.length, 0);
  }
});

test('fork、目標不是主線、已關閉、設定停用：不寫 success', async () => {
  for (const change of [(w, pr) => { pr.headRepo = 'mallory/demo'; }, (w, pr) => { pr.target = 'other'; }, (w, pr) => { pr.state = 'closed'; }, w => { w.config.enabled = false; }]) {
    const { w, pr, d } = await requested();
    report(w, d, 5);
    change(w, pr);
    await write(w, pr);
    assert.equal(w.statuses.length, 0);
  }
});

// ── 申請 ──
test('申請：派到總開關 Issue、加 cloud-run；重複申請不再派；工作做完由總管結案', async () => {
  const { w, pr, d } = await requested();
  assert.deepEqual([d.role, d.issue, d.pr, d.sha, d.mode], ['check', CONTROL, pr.number, pr.sha, null]);
  assert.ok(w.labelsOf(CONTROL).includes('cloud-run'));
  assert.equal((await request(w, pr)).line, `CHECK_RUNNING ${d.id}`);
  report(w, d, 5);
  await w.run();
  assert.deepEqual(w.outcomes(), ['ok checked']);
  assert.ok(!w.labelsOf(CONTROL).includes('cloud-run'));
  assert.match((await request(w, pr)).line, /^CHECK_REPORTED success https:/);
  assert.match((await request(w, pr, { again: true })).line, /^CHECK_REQUESTED /);
  assert.equal(w.dispatches().length, 2);
});

test('申請：沒過也算做完，不算流程失敗；工作回報做不到才算', async () => {
  const { w, pr, d } = await requested({ short: true });
  assert.equal(d.mode, 'short');
  report(w, d, 5, { check: w.passLine(pr.sha, { result: 'timeout', exit: undefined, line: null, log: null }) });
  await w.run();
  assert.deepEqual(w.outcomes(), ['ok checked']);
  const blocked = await requested();
  blocked.w.result(blocked.d, 5, 'blocked');
  await blocked.w.run();
  assert.deepEqual(blocked.w.outcomes(), ['failed blocked']);
});

test('申請：沒有人接手時由申請程式照同一套規則結案再派，不必等定時總管', async () => {
  const w = new World(CLOUD);
  const pr = w.otherPull();
  await request(w, pr);
  w.now += 16 * 60_000;
  assert.match((await request(w, pr)).line, /^CHECK_REQUESTED /);
  assert.deepEqual(w.outcomes(), ['lost not-acked']);
  assert.equal(w.active().length, 1);
});

test('申請不放寬任何上限：停止、每日上限、落後主線、別的工作在做、雲端流程的 PR、設定不是雲端', async () => {
  const cases = [
    [w => w.issues.get(CONTROL).labels.add('cloud-stop'), 'CHECK_STOPPED cloud-stop', 3],
    [w => w.comment(CONTROL, `CLOUD_AUDIT_BAD ${'e'.repeat(40)}`), /^CHECK_STOPPED main-unverified/, 3],
    [w => { for (let i = 0; i < LIMITS.daily; i += 1) w.comment(CONTROL, format.tick({ id: `d-20261228-${String(i).padStart(8, '0')}`, session: session(50 + i), state: 'done' })); }, `CHECK_LIMIT ${LIMITS.daily}`, 3],
    // 先替還沒跑的定時總管保留名額，和總管派工同一套。
    [w => { for (let i = 0; i < LIMITS.daily - TIMED_TICK.perDay; i += 1) { const id = `d-20261228-${String(i).padStart(8, '0')}`; w.comment(CONTROL, format.dispatch({ id, role: 'retro', issue: CONTROL })); w.comment(CONTROL, format.settled(id, 'ok', 'done')); } }, `CHECK_LIMIT ${LIMITS.daily - TIMED_TICK.perDay}`, 3],
    [w => w.land(w.otherPull(901)), 'CHECK_BEHIND 1', 3],
    [async w => { w.issue(7); await w.run(); }, /^CHECK_BUSY #7 work /, 0],
    [(w, pr) => { pr.ref = 'cloud/issue-7'; }, /^CHECK_NOT_HERE 雲端流程的 PR/, 3],
    [(w, pr) => { pr.headRepo = 'mallory/demo'; }, /^CHECK_NOT_HERE/, 3],
    [w => Object.assign(w.config, { coordinator: 'actions' }), /^CHECK_NOT_HERE/, 3],
  ];
  for (const [change, expected, code] of cases) {
    const w = new World(CLOUD);
    const pr = w.otherPull();
    await change(w, pr);
    const before = w.dispatches().length;
    const result = await request(w, pr);
    if (typeof expected === 'string') assert.equal(result.line, expected); else assert.match(result.line, expected);
    assert.equal(result.code, code, result.line);
    assert.equal(w.dispatches().length, before);
  }
});

test('檢查工作逾時 3 小時：算失敗，不留著占名額', async () => {
  const { w, pr } = await requested();
  w.now += 3 * HOUR + 1000;
  assert.match((await request(w, pr)).line, /^CHECK_REQUESTED /);
  assert.deepEqual(w.outcomes(), ['failed timeout']);
});

test('角色鎖：只跑檢查的工作不能合併、改檔、推送', () => {
  const role = { id: 'd-20261228-0000000a', role: 'check', issue: CONTROL, pr: 9, sha: 'a'.repeat(40), session: session(5), files: [] };
  const tools = { repoPath: path => path, readText: () => null, branch: () => 'x' };
  const reason = commands => roleReason({ tool: 'Bash', role, commands }, tools);
  assert.match(reason([{ name: 'node', args: ['scripts/cloud/coordinator.mjs', 'merge'], dir: '/r' }]), /^CLOUD_ROLE/);
  assert.match(reason([{ name: 'git', args: ['push', 'origin', 'x'], dir: '/r' }]), /^CLOUD_ROLE/);
  assert.equal(reason([{ name: 'node', args: ['scripts/cloud/verify.mjs', '9', 'a'.repeat(40)], dir: '/r' }]), null);
});

// ── 流程檔 ──
const flow = readFileSync(new URL('../.github/workflows/cloud-check-status.yml', import.meta.url), 'utf8');
test('流程檔：只有 statuses 能寫，沒有鑰匙；只取出 main，不取出 PR；PR 編號以環境變數傳入', () => {
  assert.match(flow, /^permissions: \{\}$/m);
  assert.deepEqual(flow.match(/^ {6}[\w-]+: (?:read|write)$/gm).map(line => line.trim()), ['contents: read', 'issues: read', 'pull-requests: read', 'statuses: write']);
  assert.doesNotMatch(flow, /secrets\.|environment:|pull_request:|pull_request_target|head_ref|head\.sha/);
  assert.match(flow, /^ {10}ref: main$/m);
  assert.match(flow, /persist-credentials: false/);
  assert.deepEqual(flow.match(/^ +run: .*$/gm).map(line => line.trim()), ['run: node scripts/cloud/check-status.mjs "$PR"']);
  for (const [, ref] of flow.matchAll(/uses: \S+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/);
});
test('流程檔：留言新增、編輯、刪除都重新判斷，等待位置只給會跑的 job', () => {
  assert.match(flow, /^ {2}issue_comment:\n {4}types: \[created, edited, deleted\]$/m);
  assert.match(flow, /changes\.body\.from, 'CLOUD_CHECK'/);
  assert.doesNotMatch(flow, /^concurrency:/m);
  assert.match(flow, /^ {4}concurrency:\n {6}group: cloud-check-status-\$\{\{ github\.event\.issue\.number \}\}\n {6}cancel-in-progress: false$/m);
});
