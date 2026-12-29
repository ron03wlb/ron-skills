// 必要檢查 cloud-check：寫狀態的小步驟、本機 PR 的申請、只跑檢查的雲端工作（docs/cloud-flow.md 的「必要檢查 cloud-check」）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkStatus } from '../scripts/cloud/check-status.mjs';
import { requestCheck } from '../scripts/cloud/request-check.mjs';
import { CLAUDE_APP_ID, LIMITS, TIMED_TICK } from '../scripts/cloud/lib/config.mjs';
import { history, stopReason } from '../scripts/cloud/lib/decide.mjs';
import { GitHub } from '../scripts/cloud/lib/github.mjs';
import { format } from '../scripts/cloud/lib/protocol.mjs';
import { roleReason } from '../scripts/cloud/lib/role-lock.mjs';
import { CONTROL, HOUR, OWNER, REPO, SECRET, World, session } from './helpers/fake-cloud-github.mjs';

const CLOUD = { coordinator: 'cloud', merge_mode: 'auto', start_mode: 'label', checks_mode: 'reviewer' };
const github = w => new GitHub({ token: 't', repo: REPO, fetch: (url, init) => w.fetch(url, init), sleep: async () => {} });
const request = (w, pr, options = {}) => requestCheck(github(w), pr.number, { now: () => w.now, random: w.random, log: line => w.log.push(line), ...options });
/** 小步驟跑一次；回傳印出的那一行去掉 PR 編號之後的部分。 */
const write = async (w, pr) => { const lines = []; await checkStatus(github(w), pr.number, line => lines.push(line)); assert.equal(lines.length, 1); return lines[0].replace(` ${pr.number}`, ''); };
const shown = (w, sha) => w.statuses.findLast(item => item.sha === sha && item.context === 'cloud-check')?.state;
/** 只跑檢查的工作貼的結果；fields 蓋掉 CLOUD_CHECK 的欄位。 */
const report = (w, d, who, { sha = d.sha, check = w.passLine(sha), login = OWNER, on = d.pr } = {}) => w.say(on, `## 雲端完整檢查\n\n${format.checked(d.id, sha, session(who))}\n\n${check}`, login);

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
  // 沒有跑到檢查和檢查沒過，處理方法不同：說明要分得出來，但都擋合併。
  for (const [result, exit, ran] of [['missing-tool', undefined, false], ['setup-failed', undefined, false], ['wrong-user', undefined, false], ['sha-mismatch', undefined, false], ['sha-mismatch', 0, true], ['timeout', undefined, true], ['fail', 127, true]]) {
    const { w, pr, d } = await requested();
    report(w, d, 5, { check: w.passLine(pr.sha, { result, exit, line: null, ...(exit === undefined ? { log: null } : {}) }) });
    assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} failure`, result);
    assert.match(w.statuses[0].description, ran ? /^雲端完整檢查沒有通過：/ : /^沒有跑到檢查，不是檢查沒過：/, `${result} ${exit}`);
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
  '只有 CLOUD_CHECK，沒有代號': (w, d) => w.say(d.pr, w.passLine(d.sha)),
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

test('派工寫錯地方：檢查結果不算，就算其他欄位都對', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  const pr = await w.implement(7);
  const d = { id: 'd-20261228-000000aa', role: 'review', issue: pr.number, pr: pr.number, sha: pr.sha };
  // 寫在 PR 上：寫狀態的步驟讀得到，但不是這張單。
  w.comment(pr.number, format.dispatch(d));
  w.ack(d, 2);
  w.review(d, 2, 'pass', { check: w.passLine(pr.sha) });
  assert.equal(await write(w, pr), 'CHECK_STATUS_NONE no-evidence');
  const mine = { ...d, id: 'd-20261228-000000ab', issue: 7 };
  w.comment(7, format.dispatch(mine));
  w.ack(mine, 2);
  w.review(mine, 2, 'pass', { check: w.passLine(pr.sha) });
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} success`, '對照組');
  // 只跑檢查的派工要寫在總開關 Issue。
  const other = new World(CLOUD);
  const plain = other.otherPull();
  const c = { id: 'd-20261228-000000ac', role: 'check', issue: plain.number, pr: plain.number, sha: plain.sha };
  other.comment(plain.number, format.dispatch(c));
  other.ack(c, 2);
  report(other, c, 2);
  assert.equal(await write(other, plain), 'CHECK_STATUS_NONE no-evidence');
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

// ── 舊的通過不能復活 ──
/** 通過一次之後用 --again 再派一次並接手；回傳第二次的派工。 */
const again = async ({ w, pr, d }, who = 6) => {
  report(w, d, 5);
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} success`);
  await w.run();
  assert.match((await request(w, pr, { again: true })).line, /^CHECK_REQUESTED /);
  const [next] = w.active();
  w.ack(next, who);
  return next;
};
const failing = (w, sha) => w.passLine(sha, { result: 'fail', exit: 1 });

for (const [name, act] of Object.entries({
  '刪掉沒過的留言': (w, bad) => { w.comments = w.comments.filter(item => item !== bad); },
  '編輯沒過的留言': (w, bad) => { bad.edited = w.tick(); },
  '把沒過的留言改寫成通過': (w, bad, sha) => { bad.body = bad.body.replace(failing(w, sha), w.passLine(sha)); bad.edited = w.tick(); },
  '把結果行整行刪掉': (w, bad) => { bad.body = '沒了'; bad.edited = w.tick(); },
  '沒過之後第二個 session 也接手': (w, bad, sha, d) => w.ack(d, 8),
  '連派工、接手、結果都刪掉': (w, bad, sha, d) => { w.comments = w.comments.filter(({ body }) => !body.includes(d.id)); },
})) test(`通過之後重跑沒過，再${name}：不退回更早的通過，要有更新的通過`, async () => {
  const all = await requested();
  const { w, pr } = all;
  const d = await again(all);
  const bad = report(w, d, 6, { check: failing(w, pr.sha) });
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} failure`, '取最新的結果，不取最舊的');
  await w.run();
  act(w, bad, pr.sha, d);
  await write(w, pr);
  assert.equal(shown(w, pr.sha), 'failure');
  // 更新的通過才改得回來。
  const line = (await request(w, pr, { again: true })).line;
  assert.match(line, /^CHECK_REQUESTED /);
  const next = w.active().at(-1);
  w.ack(next, 9);
  report(w, next, 9);
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} success`);
});

test('重跑沒過的留言在寫狀態之前就被刪掉：從來沒寫過 failure，也不沿用更早的通過', async () => {
  const all = await requested();
  const d = await again(all);
  const bad = report(all.w, d, 6, { check: failing(all.w, all.pr.sha) });
  all.w.comments = all.w.comments.filter(item => item !== bad);
  assert.equal(await write(all.w, all.pr), `CHECK_STATUS ${all.pr.sha} pending`);
  // 總管已經結案（ok）之後，連接手的留言也刪掉：一樣。
  const more = await requested();
  const next = await again(more);
  report(more.w, next, 6, { check: failing(more.w, more.pr.sha) });
  await more.w.run();
  more.w.comments = more.w.comments.filter(({ body }) => !body.includes(next.id) || /CLOUD_(DISPATCH|SETTLED)/.test(body));
  assert.equal(await write(more.w, more.pr), `CHECK_STATUS ${more.pr.sha} pending`);
});

test('重跑的派工有第二個 session 接手：更早的通過也不算；沒過仍然算沒過', async () => {
  const all = await requested();
  const { w, pr } = all;
  const d = await again(all);
  w.ack(d, 8);
  report(w, d, 6);
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} pending`);
  report(w, d, 6, { check: failing(w, pr.sha) });
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} failure`);
});

test('已經是 failure 或 pending：比那個狀態舊、或同一秒的通過寫不進去，看不懂時間也不寫', async () => {
  for (const state of ['failure', 'pending']) for (const [created, expected] of [[1, `CHECK_STATUS_NONE older-than-${state}`], [0, `CHECK_STATUS_NONE older-than-${state}`], [null, `CHECK_STATUS_NONE older-than-${state}`], [-60_000, 'success']]) {
    const { w, pr, d } = await requested();
    const entry = report(w, d, 5);
    w.statuses.push({ sha: pr.sha, context: 'cloud-check', state, created_at: created === null ? undefined : new Date(entry.at + created).toISOString() });
    assert.equal(await write(w, pr), expected === 'success' ? `CHECK_STATUS ${pr.sha} success` : expected);
  }
});

test('重跑沒有人接手而收回、狀態還沒改過：先前的通過照樣算', async () => {
  const { w, pr, d } = await requested();
  report(w, d, 5);
  await write(w, pr);
  await w.run();
  await request(w, pr, { again: true });
  w.now += 16 * 60_000;
  await w.run();
  assert.deepEqual(w.outcomes(), ['ok checked', 'lost not-acked']);
  assert.equal(await write(w, pr), `CHECK_STATUS_SAME ${pr.sha} success`);
});

// ── 超過 3 小時 ──
test('派工超過 3 小時才貼的通過：寫 failure；剛好在時限內的照樣算', async () => {
  const wait = async (before, after) => {
    const w = new World(CLOUD);
    const pr = w.otherPull();
    await request(w, pr);
    const [d] = w.active();
    w.now += before; w.ack(d, 5); w.now += after;
    report(w, d, 5);
    return { w, pr, line: await write(w, pr) };
  };
  const inTime = await wait(0, LIMITS.timeoutMs - 60_000);
  assert.equal(inTime.line, `CHECK_STATUS ${inTime.pr.sha} success`);
  for (const [before, after] of [[0, 30 * HOUR], [20 * HOUR, 60_000], [0, LIMITS.timeoutMs + 60_000]]) {
    const late = await wait(before, after);
    assert.equal(late.line, `CHECK_STATUS ${late.pr.sha} failure`);
    assert.match(late.w.statuses[0].description, /超過 3 小時/);
  }
});

// ── 本機貼的不算 ──
const LOCAL = {
  '本機的 gh 貼的，沒有標記': {},
  '標記是別的 App': { app: 'claude', appId: 15368 },
  '標記只有名稱，讀不到 id': { app: 'claude' },
};
for (const [how, extra] of Object.entries(LOCAL)) test(`雲端留言要有 Claude App 的標記（${how}）：接手、檢查紀錄、審查各換成本機貼的都不算`, async () => {
  assert.equal(CLAUDE_APP_ID, 1236702);
  const strip = entry => { Object.assign(entry, { app: undefined, appId: undefined }, extra); };
  const find = (w, text) => w.comments.findLast(({ body }) => body.includes(text));
  for (const text of ['已接手', 'CLOUD_CHECKED']) {
    const { w, pr, d } = await requested();
    report(w, d, 5);
    strip(find(w, text));
    assert.equal(await write(w, pr), 'CHECK_STATUS_NONE no-evidence', text);
    await w.run();
    assert.deepEqual(w.outcomes(), [], `${text}：總管也不認`);
  }
  for (const text of ['已接手', 'CLOUD_REVIEW']) {
    const w = new World(CLOUD);
    w.issue(7);
    const pr = await w.implement(7);
    const r = await w.startReview(7);
    w.review(r, 2, 'pass', { check: w.passLine(pr.sha) });
    strip(find(w, text));
    assert.equal(await write(w, pr), 'CHECK_STATUS_NONE no-evidence', text);
    await w.run();
    assert.deepEqual([w.outcomes(), w.active().map(({ role }) => role)], [['ok done'], ['review']], `${text}：總管也不認`);
  }
});

test('整串都由本機貼（派工、接手、結果）：沒有 success', async () => {
  const w = new World(CLOUD);
  const pr = w.otherPull();
  const d = { id: 'd-20261228-000000aa', role: 'check', issue: CONTROL, pr: pr.number, sha: pr.sha };
  w.comment(CONTROL, format.dispatch(d));
  w.comment(CONTROL, format.ack(d.id, session(5)));
  w.comment(pr.number, `${format.checked(d.id, pr.sha, session(5))}\n${w.passLine(pr.sha)}`);
  assert.equal(await write(w, pr), 'CHECK_STATUS_NONE no-evidence');
});

// ── api 模式 ──
test('api 模式：審查代碼對了才算，不看 App 標記；沒有鑰匙就核對不了，不寫 success', async () => {
  for (const [secret, code, expected] of [[SECRET, undefined, 'success'], [undefined, undefined, undefined], [SECRET, 'f'.repeat(64), undefined], ['別的鑰匙', undefined, undefined]]) {
    const w = new World({ merge_mode: 'auto', start_mode: 'api', checks_mode: 'reviewer' });
    w.issue(7);
    const pr = await w.implement(7);
    const r = await w.startReview(7);
    w.review(r, 2, 'pass', { check: w.passLine(pr.sha), ...(code ? { code } : {}) });
    for (const comment of w.comments) Object.assign(comment, { app: undefined, appId: undefined });
    await checkStatus(github(w), pr.number, () => {}, secret);
    assert.equal(shown(w, pr.sha), expected);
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
  assert.match((await request(w, pr)).line, /^CHECK_WRITING https:/, '狀態還沒寫好');
  await write(w, pr);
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

test('申請：有結果但狀態沒寫上去，10 分鐘後叫醒流程檔一次；還是沒有就停下說原因', async () => {
  for (const change of [() => {}, (w, pr) => w.statuses.push({ sha: pr.sha, context: 'cloud-check', state: 'success', created_at: '2026-12-28T00:00:00Z' })]) {
    const { w, pr, d } = await requested();
    change(w, pr);
    report(w, d, 5, { check: failing(w, pr.sha) });
    const retries = () => w.bodies(pr.number).filter(body => body.startsWith(`CLOUD_CHECK_RETRY ${pr.sha}\n`));
    const ask = async () => { const { line, code } = await request(w, pr); return [line.split(' ')[0], code, retries().length]; };
    assert.deepEqual(await ask(), ['CHECK_WRITING', 0, 0]);
    w.now += LIMITS.statusMs + 1000;
    assert.deepEqual(await ask(), ['CHECK_WRITING', 0, 1]);
    assert.deepEqual(await ask(), ['CHECK_WRITING', 0, 1], '不重複留言');
    w.now += LIMITS.statusMs + 1000;
    assert.deepEqual(await ask(), ['CHECK_NOT_WRITTEN', 3, 1]);
    assert.equal(w.dispatches().length, 1);
    assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} failure`, '叫醒用的留言不是結果');
    assert.deepEqual(await ask(), ['CHECK_REPORTED', 0, 1]);
  }
});

test('申請：檢查工作做不到時停下，不管再問幾次都不自動重派，也不會把整條流程停掉', async () => {
  const { w, pr, d } = await requested();
  w.result(d, 5, 'blocked');
  for (let i = 0; i < 5; i += 1) {
    const { line, code } = await request(w, pr);
    assert.match(line, new RegExp(`^CHECK_NO_RESULT ${d.id} failed blocked `));
    assert.equal(code, 3);
  }
  assert.equal(w.dispatches().length, 1);
  assert.match((await request(w, pr, { again: true })).line, /^CHECK_REQUESTED /);
});

test('重跑一派出就叫醒流程檔，舊的通過改成 pending；重跑沒有人接手也不會自己變回來', async () => {
  const { w, pr, d } = await requested();
  const wakes = () => w.bodies(pr.number).filter(body => body.startsWith(`CLOUD_CHECK_RETRY ${pr.sha}\n`)).length;
  report(w, d, 5);
  await write(w, pr);
  await w.run();
  assert.equal(wakes(), 0);
  await request(w, pr, { again: true });
  assert.equal(wakes(), 1);
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} pending`, '還沒有人接手');
  w.now += 16 * 60_000;
  assert.match((await request(w, pr)).line, /^CHECK_NO_RESULT d-\S+ lost /);
  assert.equal(await write(w, pr), 'CHECK_STATUS_NONE older-than-pending');
  // 狀態不是通過時不必叫醒；叫醒失敗也照樣重跑。
  await request(w, pr, { again: true });
  assert.equal(wakes(), 1);
  const broken = await requested();
  report(broken.w, broken.d, 5);
  await write(broken.w, broken.pr);
  await broken.w.run();
  broken.w.failures.push({ method: 'POST', path: new RegExp(`^/issues/${broken.pr.number}/comments$`), status: 500 });
  assert.match((await request(broken.w, broken.pr, { again: true })).line, /^CHECK_REQUESTED /);
  assert.match(broken.w.log.join('\n'), /^WARN recheck /m);
});

test('總管重派審查時也叫醒流程檔：舊的通過先改成 pending，重審通過才回來', async () => {
  const w = new World(CLOUD);
  w.issue(7);
  const pr = await w.implement(7);
  // 檢查通過，但漏寫 owner_gate：狀態是通過，審查要重做一次。
  w.review(await w.startReview(7), 2, 'pass', { check: w.passLine(pr.sha), gates: '' });
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} success`);
  const again = await w.startReview(7, 3);
  assert.equal(w.bodies(pr.number).filter(body => body.startsWith(`CLOUD_CHECK_RETRY ${pr.sha}\n`)).length, 1);
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} pending`);
  w.review(again, 3, 'pass', { check: w.passLine(pr.sha) });
  assert.equal(await write(w, pr), `CHECK_STATUS ${pr.sha} success`);
});

test('申請：別人貼的 CLOUD_CHECK_RETRY 不算已經叫醒過', async () => {
  const { w, pr, d } = await requested();
  report(w, d, 5);
  w.comment(pr.number, format.checkRetry(pr.sha), 'mallory');
  w.now += LIMITS.statusMs + 1000;
  assert.match((await request(w, pr)).line, /^CHECK_WRITING /);
  assert.equal(w.bodies(pr.number).filter(body => body.startsWith('CLOUD_CHECK_RETRY')).length, 2);
});

test('申請：通過失效而狀態是 pending 時，不必 --again 也會重派；舊的通過比 failure 舊時也一樣', async () => {
  const edited = await requested();
  const entry = report(edited.w, edited.d, 5);
  await write(edited.w, edited.pr);
  entry.edited = edited.w.tick();
  assert.equal(await write(edited.w, edited.pr), `CHECK_STATUS ${edited.pr.sha} pending`);
  await edited.w.run();
  assert.match((await request(edited.w, edited.pr)).line, /^CHECK_REQUESTED /);
  const older = await requested();
  report(older.w, older.d, 5);
  older.w.statuses.push({ sha: older.pr.sha, context: 'cloud-check', state: 'failure', created_at: new Date(older.w.tick()).toISOString() });
  await older.w.run();
  assert.match((await request(older.w, older.pr)).line, /^CHECK_REQUESTED /);
});

test('檢查工作沒貼結果就回報 done：算失敗，不算 ok', async () => {
  const { w, d } = await requested();
  w.result(d, 5, 'done');
  await w.run();
  assert.deepEqual(w.outcomes(), ['failed no-verdict']);
});

test('連續失敗：檢查工作結案 ok 不歸零；它自己失敗照樣算，別的工作 ok 才歸零', () => {
  const stop = list => {
    const comments = list.flatMap(([role, outcome], i) => {
      const id = `d-20261228-${String(i).padStart(8, '0')}`;
      const issue = role === 'check' ? CONTROL : 7;
      const by = { number: issue, login: OWNER, type: 'User', edited: false };
      return [{ ...by, id: i * 2, at: i * 2, body: format.dispatch({ id, role, issue }) }, { ...by, id: i * 2 + 1, at: i * 2 + 1, body: format.settled(id, outcome, 'x') }];
    });
    const state = { comments, owner: OWNER, config: CLOUD, control: { number: CONTROL } };
    return stopReason(state, history(state));
  };
  const [bad, good, check, broken] = [['work', 'failed'], ['work', 'ok'], ['check', 'ok'], ['check', 'failed']];
  assert.equal(stop([bad, bad, check, bad]), 'failures-3');
  assert.equal(stop([bad, check, bad, check, check, bad, check]), 'failures-3');
  assert.equal(stop([bad, bad, broken]), 'failures-3');
  assert.equal(stop([bad, bad, good, bad]), null);
  assert.equal(stop([bad, check, bad, check]), null);
});

test('申請：沒有人接手時由申請程式照同一套規則結案再派，不必等定時總管', async () => {
  const w = new World(CLOUD);
  const pr = w.otherPull();
  await request(w, pr);
  w.now += 16 * 60_000;
  assert.match((await request(w, pr)).line, /^CHECK_NO_RESULT d-\S+ lost not-acked /);
  assert.equal(w.active().length, 0);
  assert.match((await request(w, pr, { again: true })).line, /^CHECK_REQUESTED /);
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
  const { line, code } = await request(w, pr);
  assert.match(line, /^CHECK_NO_RESULT d-\S+ failed timeout /);
  assert.equal(code, 3);
  assert.deepEqual(w.outcomes(), ['failed timeout']);
  assert.equal(w.active().length, 0);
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
test('流程檔：只有 PR 上、擁有者帳號留的留言才開機器', () => {
  const [, condition] = flow.match(/^ {4}if: >-\n((?: {6}.*\n)+)/m);
  assert.equal(condition.replace(/\s+/g, ' ').trim(), "github.event.issue.pull_request && github.event.comment.user.login == github.repository_owner && (contains(github.event.comment.body, 'CLOUD_CHECK') || contains(github.event.changes.body.from, 'CLOUD_CHECK'))");
});
test('流程檔：留言新增、編輯、刪除都重新判斷，等待位置只給會跑的 job', () => {
  assert.match(flow, /^ {2}issue_comment:\n {4}types: \[created, edited, deleted\]$/m);
  assert.match(flow, /changes\.body\.from, 'CLOUD_CHECK'/);
  assert.doesNotMatch(flow, /^concurrency:/m);
  assert.match(flow, /^ {4}concurrency:\n {6}group: cloud-check-status-\$\{\{ github\.event\.issue\.number \}\}\n {6}cancel-in-progress: false$/m);
});
