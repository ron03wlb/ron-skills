// 雲端工作自己用的三支：session.mjs（接手與回報）、verify.mjs（審查跑完整檢查）、claude-hook-protected.mjs（擋保護檔案）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { after, before, test } from 'node:test';
import { blocked } from '../scripts/cloud/claude-hook-protected.mjs';
import { parseConfig } from '../scripts/cloud/lib/config.mjs';
import { matchesAny, protectedHits } from '../scripts/cloud/lib/paths.mjs';
import { ROLES, format, parse } from '../scripts/cloud/lib/protocol.mjs';
import { dispatchBody } from '../scripts/cloud/lib/render.mjs';
import { sessionUsage, usageLines } from '../scripts/cloud/lib/usage.mjs';
import { currentDispatch } from '../scripts/cloud/session.mjs';
import { mergeReport, redact, scrub } from '../scripts/cloud/lib/public.mjs';
import { CERT_VARS, DRILL, INSTALL_TIMEOUT_MS, REAPER, checkEnv, conclude, installTools, prepareTools, unexpectedSkips, shareCerts, usablePath, main as verifyMain, verify } from '../scripts/cloud/verify.mjs';
import { env, git, write } from './helpers/git-fixture.mjs';

const HOOK = fileURLToPath(new URL('../scripts/cloud/claude-hook-protected.mjs', import.meta.url));
const temp = mkdtempSync(join(realTmpdir(), 'cloud-session-'));
after(() => rmSync(temp, { recursive: true, force: true }));
// session.mjs 讀它自己所在 repo 的設定：在副本裡跑，設定固定，不受這個 repo 現在怎麼設影響。
const SCRIPT = join(temp, 'own/scripts/cloud/session.mjs');
cpSync(new URL('../scripts/cloud', import.meta.url), join(temp, 'own/scripts/cloud'), { recursive: true });
write(join(temp, 'own'), { '.github/cloud-flow.json': JSON.stringify({ ...JSON.parse(readFileSync(new URL('../.github/cloud-flow.json', import.meta.url), 'utf8')), coordinator: 'actions', checks_mode: 'github' }) });
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const APP = { performed_via_github_app: { slug: 'claude', id: 1236702 } };
const URL_A = 'https://claude.ai/code/session_AAAAAAAAAA';
const ID = 'd-20261228-0000000a';
const SHA = 'a'.repeat(40);

// ── session.mjs：假 gh 把留言存在檔案 ──
const bin = join(temp, 'bin');
const store = join(temp, 'comments.json');
write(bin, { gh: `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const all = JSON.parse(fs.readFileSync(process.env.STORE, 'utf8'));
if (args[1] === 'repos/{owner}/{repo}') { console.log(JSON.stringify({ owner: { login: 'acme' } })); process.exit(0); }
if (/\\/pulls\\/\\d+\\/(reviews|comments)/.test(args[1])) { console.log(args[1].includes('/reviews') ? process.env.REVIEWS ?? '[]' : process.env.LINES ?? '[]'); process.exit(0); }
if (args[1].includes('/pulls/')) { console.log(JSON.stringify({ head: { ref: 'cloud/issue-7' } })); process.exit(0); }
if (process.env.PULL && args[1].includes('/issues/9/')) { console.log(process.env.PULL); process.exit(0); }
if (!args.includes('POST')) { console.log(JSON.stringify(all)); process.exit(0); }
const { body } = JSON.parse(fs.readFileSync(0, 'utf8'));
const app = process.env.NO_APP ? null : { slug: 'claude', id: 1236702 };
if (process.env.RACE) all.push({ id: 90, user: { login: process.env.RACE_BY ?? 'acme', type: 'User' }, body: process.env.RACE, performed_via_github_app: process.env.RACE_LOCAL ? null : app });
all.push({ id: 100 + all.length, path: args.find(arg => arg.startsWith('repos/')), user: { login: 'acme', type: 'User' }, body, performed_via_github_app: app });
fs.writeFileSync(process.env.STORE, JSON.stringify(all));
console.log('{}');
` });
chmodSync(join(bin, 'gh'), 0o755);
const run = (args, extra = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...env, PATH: `${bin}:${env.PATH}`, STORE: store, CLOUD_ACK_SETTLE_MS: '1', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_AAAAAAAAAA', ...extra } });
/** 每個測試自己的家目錄：接手時記下的角色放在這裡。 */
let homes = 0;
const newHome = () => { const dir = join(temp, `home-${homes += 1}`); write(dir, { '.keep': '' }); return dir; };
const REVIEW_ID = 'd-20261228-000000ee';
const reviewing = (files = []) => ({ user: BOT, body: dispatchBody({ id: REVIEW_ID, role: 'review', issue: 7, pr: 9, sha: SHA, protected: files.length > 0, files }) });
const seed = (...comments) => writeFileSync(store, JSON.stringify(comments.map((comment, id) => ({ id, ...comment }))));
const posted = () => JSON.parse(readFileSync(store, 'utf8')).at(-1);
const dispatched = { user: BOT, body: `${format.dispatch({ id: ID, role: 'work', issue: 7, mode: 'new' })}\n\n派工` };

test('session start：接手總管最新的派工，角色只看那一則', () => {
  seed(dispatched, { user: { login: 'acme', type: 'User' }, body: format.dispatch({ id: 'd-20261228-0000000b', role: 'review', issue: 7 }) });
  const result = run(['start', '7']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `CLOUD_SESSION ${ID} role=work issue=7 pr=- sha=- mode=new protected=no`);
  assert.equal(posted().body, `已接手 ${ID} session=${URL_A}`);
});
test('session start：沒有派工、已結束、已有人接手、代號不是目前的都 STOP（exit 4），不留言', () => {
  const cases = [[[], []], [[dispatched, { user: BOT, body: format.settled(ID, 'ok', 'done') }], []], [[dispatched, { ...APP, user: { login: 'acme', type: 'User' }, body: format.ack(ID, 'https://claude.ai/code/session_BBBBBBBBBB') }], []], [[dispatched], ['--id', 'd-20261228-0000000c']]];
  for (const [comments, flags] of cases) {
    seed(...comments);
    const result = run(['start', '7', ...flags]);
    assert.equal(result.status, 4);
    assert.match(result.stdout, /^STOP /);
    assert.equal(JSON.parse(readFileSync(store, 'utf8')).length, comments.length);
  }
});
test('session start：兩個同時接手時，留言較晚的停下', () => {
  seed(dispatched);
  const result = run(['start', '7'], { RACE: format.ack(ID, 'https://claude.ai/code/session_BBBBBBBBBB') });
  assert.equal(result.status, 4);
});
test('session start：只認擁有者帳號在派工之後留的接手；外人搶先留言擋不住真正的工作', () => {
  const other = format.ack(ID, 'https://claude.ai/code/session_BBBBBBBBBB');
  for (const forged of [{ login: 'stranger', type: 'User' }, { login: 'acme', type: 'Bot' }, { login: 'acme[bot]', type: 'Bot' }]) {
    seed(dispatched, { user: forged, body: other });
    const result = run(['start', '7']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(posted().body, `已接手 ${ID} session=${URL_A}`);
  }
  seed(dispatched, { user: { login: 'acme', type: 'User' }, body: other });
  assert.equal(run(['start', '7']).status, 0, '本機貼的接手不算');
  seed(dispatched);
  assert.deepEqual([run(['start', '7'], { NO_APP: '1' }).stdout.trim()], [`STOP ack-not-counted ${ID}`], '自己的接手沒被標成雲端貼的');
  seed({ ...APP, user: { login: 'acme', type: 'User' }, body: other }, dispatched);
  assert.equal(run(['start', '7']).status, 0, '派工之前的不算');
  seed(dispatched);
  assert.equal(run(['start', '7'], { RACE: other, RACE_BY: 'stranger' }).status, 0, '同時搶也一樣');
});
test('session findings：修正時給擁有者帳號對這個 PR 版本留的每一則 fix（含審查與逐行留言），與擁有者的有效回答', () => {
  const REVIEW = 'd-20261228-0000000e';
  const FIX = 'd-20261228-0000000f';
  const acme = { login: 'acme', type: 'User' };
  const fix = (body, { user = acme, id = REVIEW, sha = SHA, verdict = 'fix', app = APP } = {}) => ({ ...app, user, body: `${format.review(id, sha, verdict, URL_A)}\n\n${body}` });
  const request = 'r-0123456789ab';
  const issue = [
    { user: BOT, body: format.dispatch({ id: REVIEW, role: 'review', issue: 7, pr: 9, sha: SHA }) },
    { user: BOT, body: format.request({ id: request, kind: 'merge', options: ['merge', 'revise'] }) },
    { user: acme, body: `CLOUD_ANSWER ${request} revise\n\n改成乙` },
    { user: { login: 'stranger', type: 'User' }, body: `CLOUD_ANSWER ${request} revise\n\n外人的回答` },
    { user: acme, body: 'CLOUD_ANSWER r-ffffffffffff revise\n\n舊代號的回答' },
    { user: BOT, body: format.dispatch({ id: FIX, role: 'work', issue: 7, pr: 9, sha: SHA, mode: 'fix' }) },
  ];
  const pull = [
    fix('外人的審查', { user: { login: 'stranger', type: 'User' } }), fix('別的派工', { id: 'd-20261228-000000aa' }), fix('舊版本', { sha: 'b'.repeat(40) }),
    fix('通過的說明', { verdict: 'pass' }), fix('本機貼的審查', { app: {} }), fix('要改 a.mjs:3'), { user: acme, body: '一般留言' },
  ].map((comment, id) => ({ id, ...comment }));
  seed(...issue);
  const result = run(['findings', '7', FIX], { PULL: JSON.stringify(pull), REVIEWS: JSON.stringify([fix('寫在 GitHub 審查裡')]), LINES: JSON.stringify([fix('寫在逐行留言裡'), fix('外人的逐行留言', { user: { login: 'stranger', type: 'User' } })]) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /要改 a\.mjs:3/);
  assert.match(result.stdout, /改成乙/);
  for (const text of [/本機貼的審查/, /別的派工/, /寫在 GitHub 審查裡/, /寫在逐行留言裡/]) assert.match(result.stdout, text);
  assert.doesNotMatch(result.stdout, /外人|舊版本|通過的說明|舊代號|一般留言/);
  assert.match(run(['findings', '7', FIX], { PULL: '[]' }).stdout, /^NO_REVIEW_FINDINGS$/m);
  const stale = run(['findings', '7', 'd-20261228-000000bb'], { PULL: JSON.stringify(pull) });
  assert.deepEqual([stale.status, stale.stdout.trim()], [4, 'STOP not-current d-20261228-000000bb']);
});
test('session result、review：組固定格式；內文夾帶固定格式、空的、不在雲端都不送', () => {
  const file = (name, text) => { const path = join(temp, name); writeFileSync(path, text); return path; };
  const HOME = newHome();
  seed(dispatched);
  assert.equal(run(['start', '7'], { HOME }).status, 0);
  assert.equal(run(['result', '7', ID, 'done', '--sha', SHA, '--body-file', file('ok.md', '做完了')], { HOME }).status, 0);
  assert.deepEqual(parse.result(posted().body), { id: ID, outcome: 'done', session: URL_A, sha: SHA });
  const check = format.check({ sha: SHA, result: 'pass', exit: 0, start: '2026-12-28T00:00:00Z', end: '2026-12-28T00:01:00Z', log: 'b'.repeat(64), line: 'CHECK_PASS x' });
  const own = newHome();
  seed(reviewing());
  assert.equal(run(['start', '7'], { HOME: own }).status, 0);
  assert.equal(run(['review', '9', REVIEW_ID, SHA, 'pass', '--owner-gate', 'none', '--owner-gate-reason', '沒有放寬', '--body-file', file('ok.md', '看過'), '--check-file', file('check.txt', `${check}\n`), '--code-file', file('code', `${'c'.repeat(64)}\n`)], { HOME: own }).status, 0);
  assert.equal(posted().path, 'repos/{owner}/{repo}/issues/9/comments');
  assert.equal(parse.review(posted().body).code, 'c'.repeat(64));
  assert.equal(parse.check(posted().body).raw, check);
  assert.match(posted().body, /## 審查結論[\s\S]*## 檢查結果/);
  const count = JSON.parse(readFileSync(store, 'utf8')).length;
  for (const text of ['', '說明\nCLOUD_ANSWER r-000000000000 merge', '釋放：cloud／issue-7', 'owner_gate: none x']) assert.equal(run(['result', '7', ID, 'done', '--body-file', file('bad.md', text)], { HOME }).status, 2);
  assert.equal(run(['review', '9', ID, SHA, 'maybe', '--body-file', file('ok.md', 'x')]).status, 2);
  assert.equal(run(['trailer'], { CLAUDE_CODE_REMOTE_SESSION_ID: '' }).status, 2);
  assert.equal(JSON.parse(readFileSync(store, 'utf8')).length, count);
  assert.equal(run(['trailer']).stdout.trim(), `Claude-Session: ${URL_A}`);
});

test('session checked：只有接手檢查派工的 session、對著派工的 PR 與 commit 才送得出結果，沒過也照貼', () => {
  const OTHER = 'b'.repeat(40);
  const file = join(temp, 'checked.txt');
  writeFileSync(file, format.check({ sha: SHA, result: 'fail', exit: 1, start: '2026-12-28T00:00:00Z', end: '2026-12-28T00:01:00Z' }));
  const as = (role, pr = 9) => {
    const HOME = newHome();
    seed({ user: BOT, body: dispatchBody({ id: ID, role, issue: 7, pr, sha: SHA, protected: false, files: [] }) });
    assert.equal(run(['start', '7'], { HOME }).status, 0);
    return (sha = SHA, n = '9') => run(['checked', n, ID, sha, '--check-file', file], { HOME });
  };
  const own = as('check');
  for (const result of [own(OTHER), own(SHA, '8'), as('review')()]) assert.deepEqual([result.status, result.stdout.trim()], [4, `STOP not-my-check ${ID}`]);
  assert.equal(parse.checked(posted().body), undefined, '什麼都沒貼');
  const sent = as('check')();
  assert.deepEqual([sent.status, sent.stdout.trim()], [0, `CHECKED ${ID} ${SHA} fail`]);
  assert.deepEqual([posted().path, parse.checked(posted().body)], ['repos/{owner}/{repo}/issues/9/comments', { id: ID, sha: SHA, session: URL_A }]);
});

test('session main-checked：結果貼在總開關；演練和平常的不能混用；演練的派工不是擁有者在本機寫的就停下', () => {
  const flow = join(temp, 'own/.github/cloud-flow.json');
  const before = readFileSync(flow, 'utf8');
  writeFileSync(flow, JSON.stringify({ ...JSON.parse(before), coordinator: 'cloud', checks_mode: 'reviewer' }));
  try {
    const acme = { login: 'acme', type: 'User' };
    const at = { start: '2026-12-28T00:00:00Z', end: '2026-12-28T00:01:00Z' };
    const file = (result, sha = SHA) => { const path = join(temp, `main-${result}-${sha[0]}.txt`); writeFileSync(path, format.check({ sha, result, exit: 1, ...at })); return path; };
    const as = (mode, role = 'main', extra = {}) => {
      const HOME = newHome();
      seed({ ...extra, user: acme, body: dispatchBody({ id: ID, role, issue: 7, pr: null, sha: SHA, mode, protected: false, files: [] }) });
      return { start: run(['start', '7'], { HOME }), send: (path, { n = '7', sha = SHA } = {}) => run(['main-checked', n, ID, sha, '--check-file', path], { HOME }) };
    };
    for (const [mode, result, wrong] of [[null, 'fail', 'drill-fail'], ['drill', 'drill-fail', 'pass']]) {
      const { start, send } = as(mode);
      assert.equal(start.stdout.trim(), `CLOUD_SESSION ${ID} role=main issue=7 pr=- sha=${SHA} mode=${mode ?? '-'} protected=no`);
      assert.equal(send(file(wrong)).status, 2, `${mode} 不收 ${wrong}`);
      assert.equal(send(file(result, 'b'.repeat(40))).status, 2, '別的 commit');
      for (const other of [{ n: '8' }, { sha: 'b'.repeat(40) }]) assert.equal(send(file(result), other).status, 4);
      assert.equal(parse.mainChecked(posted().body), undefined, '什麼都沒貼');
      assert.equal(send(file(result)).stdout.trim(), `CHECKED ${ID} ${SHA} ${result}`);
      const { check, ...rest } = parse.mainChecked(posted().body);
      assert.deepEqual([rest, check.result, /【演練】/.test(posted().body)], [{ id: ID, sha: SHA, drill: mode === 'drill', session: URL_A }, result, mode === 'drill']);
      assert.equal(posted().path, 'repos/{owner}/{repo}/issues/7/comments');
    }
    assert.equal(as(null, 'check').send(file('fail')).status, 4, '別的角色');
    assert.equal(as('drill', 'main', APP).start.stdout.trim(), `STOP drill-not-from-owner ${ID}`);
  } finally { writeFileSync(flow, before); }
});

// ── 用量 ──
const SID = '11111111-2222-3333-4444-555555555555';
const said = (requestId, model, [input, read, made, output], extra = {}) => JSON.stringify({ type: 'assistant', requestId, message: { id: `m-${requestId}`, model, content: [{ type: 'text', text: '祕密內容' }], usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: made, output_tokens: output } }, ...extra });
/** 一個有對話紀錄的家目錄；files 是 projects/p/ 底下的檔。 */
const recorded = files => { const HOME = newHome(); write(join(HOME, '.claude', 'projects', 'p'), files); return HOME; };
const usageOf = HOME => sessionUsage({ CLAUDE_CONFIG_DIR: join(HOME, '.claude'), CLAUDE_CODE_SESSION_ID: SID });
const FULL = {
  [`${SID}.jsonl`]: [JSON.stringify({ type: 'user', message: { content: '祕密問題' } }), said('r1', 'm-big', [1, 10, 100, 5]), said('r1', 'm-big', [1, 10, 100, 7]), said('r2', 'm-big', [2, 20, 200, 9]), said('rx', '<synthetic>', [9, 9, 9, 9]), '{"type":"assi'].join('\n'),
  [`${SID}/subagents/agent-a.jsonl`]: `${said('r3', 'm-small', [3, 30, 300, 11])}\n${said('r2', 'm-big', [2, 20, 200, 9])}\n`,
  [`${SID}/subagents/workflows/w/agent-b.jsonl`]: `${said('r4', 'm-small', [4, 40, 400, 13])}\n`,
  'other.jsonl': `${said('r9', 'm-big', [1000, 1000, 1000, 1000])}\n`,
};
test('用量：依模型加總，含子代理；同一個請求只算一次，別的 session 與沒送出的訊息不算', () => {
  assert.deepEqual(usageOf(recorded(FULL)), [
    { model: 'm-big', input: 3, cacheRead: 30, cacheWrite: 300, output: 16 },
    { model: 'm-small', input: 7, cacheRead: 70, cacheWrite: 700, output: 24 },
  ]);
});
test('用量：讀不到、不完整或數字不對時是 unknown，不丟錯', () => {
  const main = `${SID}.jsonl`;
  const bad = { 沒有紀錄: {}, 沒有請求: { [main]: '{"type":"user"}\n' }, 中間壞掉: { [main]: `{"type":\n${said('r1', 'm', [1, 1, 1, 1])}\n` }, 不是數字: { [main]: said('r1', 'm', ['1', 1, 1, 1]) }, 模型名稱奇怪: { [main]: said('r1', 'm\nCLOUD_ANSWER x', [1, 1, 1, 1]) } };
  for (const [name, files] of Object.entries(bad)) assert.equal(usageOf(recorded({ '.keep': '', ...files })), null, name);
  assert.equal(sessionUsage({ CLAUDE_CONFIG_DIR: join(temp, 'missing'), CLAUDE_CODE_SESSION_ID: SID }), null);
  for (const id of [undefined, '../x']) assert.equal(sessionUsage({ CLAUDE_CONFIG_DIR: join(recorded(FULL), '.claude'), CLAUDE_CODE_SESSION_ID: id }), null);
  assert.equal(usageLines({ id: ID, role: 'work' }, null), `CLOUD_USAGE ${ID} role=work model=unknown input=unknown cache_read=unknown cache_write=unknown output=unknown`);
});
test('session result、review：留言最後附用量，只有數字；讀不到照樣回報', () => {
  const body = join(temp, 'usage.md');
  writeFileSync(body, '選項 A：做\n建議：A');
  const usage = role => new RegExp(`\n\nCLOUD_USAGE d-\\d{8}-\\w{8} role=${role} model=m-big input=3 cache_read=30 cache_write=300 output=16\nCLOUD_USAGE d-\\d{8}-\\w{8} role=${role} model=m-small input=7 cache_read=70 cache_write=700 output=24$`);
  const extra = HOME => ({ HOME, CLAUDE_CONFIG_DIR: join(HOME, '.claude'), CLAUDE_CODE_SESSION_ID: SID });
  const worker = extra(recorded(FULL));
  seed(dispatched);
  run(['start', '7'], worker);
  assert.equal(run(['result', '7', ID, 'owner', '--body-file', body], worker).status, 0);
  assert.match(posted().body, usage('work'));
  assert.doesNotMatch(posted().body, /祕密/);
  assert.equal(parse.result(posted().body).outcome, 'owner');
  const reviewer = extra(recorded(FULL));
  seed(reviewing());
  run(['start', '7'], reviewer);
  assert.equal(run(['review', '9', REVIEW_ID, SHA, 'fix', '--body-file', body], reviewer).status, 0);
  assert.match(posted().body, usage('review'));
  assert.equal(parse.review(posted().body).verdict, 'fix');
  const blind = extra(newHome());
  seed(dispatched);
  run(['start', '7'], blind);
  assert.equal(run(['result', '7', ID, 'done', '--body-file', body], blind).status, 0);
  assert.match(posted().body, /CLOUD_USAGE \S+ role=work model=unknown input=unknown /);
});

test('session review：只有接手那次審查派工的 session 能用，代號、PR、SHA 都要相同', () => {
  const body = join(temp, 'r.md');
  writeFileSync(body, '看過');
  const review = (HOME, { pr = '9', id = REVIEW_ID, sha = SHA, extra = {} } = {}) => run(['review', pr, id, sha, 'pass', '--owner-gate', 'none', '--owner-gate-reason', '沒有', '--body-file', body], { HOME, ...extra }).status;
  seed(reviewing());
  assert.equal(review(newHome()), 4, '沒接手過');
  const worker = newHome();
  seed(dispatched);
  run(['start', '7'], { HOME: worker });
  assert.equal(review(worker, { id: ID }), 4, '實作工作不能送審查');
  const HOME = newHome();
  seed(reviewing());
  run(['start', '7'], { HOME });
  for (const change of [{ pr: '8' }, { sha: 'b'.repeat(40) }, { id: ID }, { extra: { CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_BBBBBBBBBB' } }]) assert.equal(review(HOME, change), 4, JSON.stringify(change));
  assert.equal(run(['result', '8', REVIEW_ID, 'blocked', '--body-file', body], { HOME }).status, 4, '別張單的結果');
  assert.equal(review(HOME), 0);
  seed(dispatched);
  assert.match(run(['start', '7'], { HOME }).stdout, /^STOP other-role /, '一台只接一個派工');
});
test('更新前就接手、本機沒有角色紀錄的工作：照 GitHub 上的接手紀錄認得，照樣回報得了', () => {
  const body = join(temp, 'old.md');
  writeFileSync(body, '做完了');
  const ack = (id, url = URL_A, app = APP) => ({ ...app, user: { login: 'acme', type: 'User' }, body: format.ack(id, url) });
  const result = extra => run(['result', '7', ID, 'done', '--body-file', body], { HOME: newHome(), ...extra });
  seed(dispatched, ack(ID));
  assert.equal(result().status, 0);
  assert.equal(result({ CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_BBBBBBBBBB' }).status, 4, '別的 session 接手的');
  seed(dispatched, ack(ID, URL_A.replace(/A+$/, 'BBBBBBBBBB')), ack(ID));
  assert.equal(result().status, 4, '不是最早接手的');
  seed(dispatched, ack(ID), { user: BOT, body: format.settled(ID, 'failed', 'timeout') });
  assert.equal(result().status, 4, '已結束');
  const review = () => run(['review', '9', REVIEW_ID, SHA, 'pass', '--owner-gate', 'none', '--owner-gate-reason', '沒有', '--body-file', body], { HOME: newHome() });
  seed(reviewing(), ack(REVIEW_ID));
  assert.equal(review().status, 0);
  seed(reviewing(['hooks/a.sh']), ack(REVIEW_ID));
  assert.equal(review().status, 2, '漏了保護檔案一樣不送');
});
test('session review：派工列出的保護檔案逐檔寫才送得出通過；欄位不對時不送', () => {
  const files = ['hooks/檢查 "一".sh', 'docs/agents/a`b.md'];
  const HOME = newHome();
  seed(reviewing(files));
  assert.deepEqual(run(['start', '7'], { HOME }).stdout.trim().split('\n').slice(1), files.map(path => `PROTECTED_FILE ${JSON.stringify(path)}`));
  const body = join(temp, 'g.md');
  const gates = join(temp, 'gates.json');
  writeFileSync(body, '看過');
  const review = (list, { verdict = 'pass', owner = ['--owner-gate', 'none', '--owner-gate-reason', '沒有'] } = {}) => {
    writeFileSync(gates, JSON.stringify(list ?? null));
    return run(['review', '9', REVIEW_ID, SHA, verdict, '--body-file', body, ...owner, ...(list ? ['--file-gates', gates] : [])], { HOME });
  };
  const good = files.map(path => ({ path, verdict: 'none', reason: '條件不變' }));
  for (const list of [undefined, good.slice(1), [...good, good[0]], [{ ...good[0], verdict: 'ok' }, good[1]], [{ ...good[0], reason: 'a\nb' }, good[1]], {}]) assert.equal(review(list).status, 2, JSON.stringify(list));
  for (const owner of [[], ['--owner-gate', 'none'], ['--owner-gate', 'ok', '--owner-gate-reason', 'x']]) assert.equal(review(good, { owner }).status, 2);
  assert.equal(review(undefined, { verdict: 'fix', owner: [] }).status, 0, '要修正時可以不寫');
  assert.equal(review(good).status, 0);
  const { body: sent } = posted();
  assert.deepEqual(parse.ownerGate(sent), { verdict: 'none', reason: '沒有' });
  assert.deepEqual(parse.fileGates(sent), good);
});
test('currentDispatch：不認擁有者帳號寫的派工', () => {
  assert.deepEqual(currentDispatch([{ login: 'acme', type: 'User', body: dispatched.body }]), { stop: 'no-dispatch' });
});

// ── 公開的回報 ──
// 帳號和主機分開寫：個資檢查會把連在一起的當成信箱。
const at = (name, host) => `${name}@${host}`;
const RAW = [
  'git push 失敗', `fatal: unable to access 'https://${at('user', 'proxy.internal')}:3128/acme/demo.git/': 403`, 'remote: Permission denied', ' ! [remote rejected] x -> y', 'To https://github.com/acme/demo.git',
  `看 http://10.0.0.5:3128/x 或 10.0.0.5:3128，還有 ${at('git', 'host.internal')}:acme/demo.git`, "ENOENT: open '/root/.claude/settings.json'", '在/home/ubuntu/工作/repo，或 ~/repo/x 裡',
].join('\n');
/** 鑰匙與信箱：分開組字串，個資檢查才不會當成真的。每項是 [原文, 不能留下的部分]。 */
const long = 'Zz9'.repeat(12);
const KEYS = [
  ...['ghp', 'gho', 'ghs', 'github_pat', 'sk-ant', 'xoxb', 'AKIA', 'AIza', 'glpat'].map(head => { const text = head + (/^(gh|git)/.test(head) ? '_' : /^A/.test(head) ? '' : '-') + long; return [text, long]; }),
  [`eyJ${long}.${long}.${long}`, long], [`Authorization: Bearer ${long}`, long], [`"authorization": "token ${long}"`, long], [`bearer ${long}`, long],
  [`API_KEY=${long}`, long], [`password: '${long}'`, long], [`https://x:${long}@github.com/a/b`, long], [`http://x:${long}@proxy:3128/a`, long], [`-----BEGIN RSA ${'PRIVATE'} KEY-----\n${long}\n${long}`, long],
  ...['npm', 'hf', 'rk_live', 'sk_test'].map(head => [`${head}_${long}`, long]), [`aws_secret_access_key = ${long}`, long], [`"accessKeyId": "${long}"`, long],
  ['password: ab!c', 'ab!c'], ['DB_PASSWORD=x9$y', 'x9$y'], ['password = "p w!d"', 'w!d'], [`token: ${'Zz9'.repeat(4)}!@#%`, 'Zz9'], ['Cookie: sid=q1; b=2', 'q1'], ['set-cookie: sid=q1; Path=/', 'q1'],
  ['看 https://box.tail-net.ts.net:8443/a/b', 'tail-net'], ['連 box.tail-net.ts.net', 'box'],
  [`寫信到 ${at('some.one', 'private-company.com')}。`, 'company'],
];
test('每種公開回報都拿掉鑰匙與信箱；連結、檔案位置與一般說明留著', () => {
  for (const [text, hidden] of KEYS) for (const clean of [redact, scrub]) assert.ok(!clean(`前 ${text} 後`).includes(hidden), text.slice(0, 14));
  const fine = `看 https://github.com/acme/demo/pull/9#issuecomment-1，src/a.mjs:3 的 token 沒檢查；actions/checkout@v4；/tmp/x；${SHA}\ntoken: 要換；npm_config_registry_default_url；password: 至少 8 個字；cookie: 沒設定`;
  assert.equal(redact(fine), fine);
  for (const text of ['token: process.env.GITHUB_TOKEN', 'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}', 'password: $DB_PASSWORD', 'api_key = os.environ["SOME_LONG_KEY_NAME"]', '用 a::b 與 std::fs::read 呼叫']) assert.deepEqual([redact(text), scrub(text)], [text, text]);
});
test('blocked 的回報：主機、IPv6 與各種路徑寫法', () => {
  const mac = ['', 'Users', 'me'].join('/');
  for (const [text, hidden] of [
    ['Could not resolve host: proxy.example.com', 'proxy'], ['getaddrinfo ENOTFOUND api.example.com', 'api'], ['connect ECONNREFUSED proxy.example.com:3128', 'proxy'], ['Failed to connect to proxy port 3128', 'proxy '], ['看 build.corp:8080', 'build'],
    ['fe80::1', 'fe80'], ['連 [2001:db8::7]:3128', '2001'], ['2001:db8:0:0:0:0:0:7', '2001'], ['::1', '::1'],
    ['在 /root 裡', 'root'], ['git -C/home/ubuntu/x status', 'ubuntu'], ['../../home/ubuntu/x', 'ubuntu'], [['C:', 'Users', 'me', 'x'].join('\\'), 'Users'], ['\\\\server\\share\\x', 'server'],
    [`open '${mac}/my secret dir/x'`, 'secret'], [`${mac}/my\\ secret/x`, 'secret'], ['gh api repos/acme/private-thing/pulls', 'private-thing'],
  ]) assert.ok(!scrub(text).includes(hidden), `${text} → ${scrub(text)}`);
  const fine = '10:20:30 開始，src/a.mjs:12，docs/x.md，gh api repos/{owner}/{repo}/pulls，3/4，and/or';
  assert.equal(scrub(fine), fine);
});
const PRIVATE = /proxy|internal|10\.0|denied|rejected|acme|root|ubuntu|工作|~|https?:/;
test('公開的回報：拿掉網址、本機路徑與 git 的輸出，一般說明與 repo 內的路徑留著', () => {
  assert.doesNotMatch(scrub(RAW), PRIVATE);
  const fine = 'node scripts/cloud/verify.mjs 9 → exit 1\nCHECK_PASS abc 1s\nsrc/a.mjs:3 沒過，通過 3/4';
  assert.equal(scrub(fine), fine);
});
test('合併工作的回報只留固定格式的行', () => {
  const lines = ['exit=0', `ACTION merge #7 PR #9 ${SHA}`, 'ACTION merge-skipped PR #9 lock-lost', 'ACTION merge-refused PR #9 405', 'MERGE_SKIPPED 重新核對後沒有可以合併的 PR', 'TICK_BUSY'];
  assert.equal(mergeReport([RAW, ...lines, 'ACTION merged x', '我覺得沒問題'].join('\n')), lines.join('\n'));
  assert.doesNotMatch(mergeReport(`MERGE_SKIPPED 看 https://proxy.internal/x\n${RAW}`), PRIVATE);
  assert.match(mergeReport(RAW), /^沒有固定格式的結果行/);
});
test('session result：合併工作貼整份輸出、其他工作回報 blocked 時，貼出去的都沒有原始輸出', () => {
  const raw = join(temp, 'raw.md');
  writeFileSync(raw, `MERGE_SKIPPED x\n${RAW}`);
  for (const role of ['merge', 'work']) {
    const HOME = newHome();
    seed({ user: BOT, body: format.dispatch({ id: ID, role, issue: 7, ...(role === 'merge' ? { pr: 9, sha: SHA } : { mode: 'new' }) }) });
    assert.equal(run(['start', '7'], { HOME }).status, 0);
    const result = run(['result', '7', ID, 'blocked', '--body-file', raw], { HOME });
    assert.equal(result.status, 0, result.stderr);
    const said = posted().body.split('\n').slice(1).join('\n');
    assert.match(said, /^MERGE_SKIPPED x$/m);
    assert.doesNotMatch(said, PRIVATE);
    assert.equal(/ENOENT/.test(said), role === 'work');
  }
});
test('session result done 與 review：內文和理由裡的鑰匙、信箱都不會貼出去', () => {
  const file = join(temp, 'keys.md');
  const text = KEYS.map(([item]) => item).join('\n');
  writeFileSync(file, `看 src/a.mjs:3\n${text}`);
  const HOME = newHome();
  seed(dispatched);
  assert.equal(run(['start', '7'], { HOME }).status, 0);
  for (const outcome of ['done', 'owner']) {
    assert.equal(run(['result', '7', ID, outcome, '--body-file', file], { HOME }).status, 0);
    assert.match(posted().body, /src\/a\.mjs:3/);
    assert.ok(!posted().body.includes(long) && !posted().body.includes('company'));
  }
  const own = newHome();
  seed(reviewing(['bin/check']));
  assert.equal(run(['start', '7'], { HOME: own }).status, 0);
  const gates = join(temp, 'gates.json');
  writeFileSync(gates, JSON.stringify([{ path: 'bin/check', verdict: 'none', reason: `bearer ${long}` }]));
  const result = run(['review', '9', REVIEW_ID, SHA, 'pass', '--owner-gate', 'none', '--owner-gate-reason', `token=${long}`, '--file-gates', gates, '--body-file', file], { HOME: own });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!posted().body.includes(long) && !posted().body.includes('company'));
});
test('總管出錯時印的訊息沒有網址與本機路徑', () => {
  const dir = join(temp, 'bin-bad');
  write(dir, { gh: `#!/usr/bin/env node
const body = process.argv.includes('repos/{owner}/{repo}') ? { get full_name() { return 'acme/demo'; } } : null;
process.stdout.write('HTTP/2.0 200 OK\\r\\n\\r\\n' + (body ? JSON.stringify(body) : 'https://proxy.internal/x'));
` });
  chmodSync(join(dir, 'gh'), 0o755);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/cloud/coordinator.mjs', import.meta.url)), 'merge'], { encoding: 'utf8', env: { ...env, PATH: `${dir}:${env.PATH}`, CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_AAAAAAAAAA' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /JSON/);
  assert.doesNotMatch(result.stderr, PRIVATE);
});

// ── verify.mjs ──
test('隔離用的 sh：原樣傳回檢查的 exit code，而且自己留著當父行程', () => {
  const inside = command => spawnSync(REAPER[0], [...REAPER.slice(1), '/bin/sh', '-c', command], { encoding: 'utf8' });
  for (const [command, code] of [['exit 0', 0], ['exit 3', 3], ['kill -KILL $$', 137], ['kill -TERM $$', 143]]) assert.equal(inside(command).status, code, command);
  const result = inside('echo $PPID');
  assert.equal(Number(result.stdout), result.pid, '被檢查的指令取代的話，沒有人收孤兒行程');
});
test('略過：認得三種寫法與總數，清單外的列出來', () => {
  const output = '﹣ 甲 (0.1ms) # SKIP\nok 3 - 乙 # SKIP 原因\nSKIP 丙\n\u001b[34mℹ skipped 4\u001b[39m\n';
  assert.deepEqual(unexpectedSkips(output, [{ name: '甲' }, { name: '乙' }, { name: '丙' }]), ['（1 個認不出名稱的略過）']);
  assert.deepEqual(unexpectedSkips('﹣ 甲 (0.1ms)\nℹ skipped 1\n', []), ['甲']);
  assert.deepEqual(unexpectedSkips('ℹ skipped 0\n', []), []);
});
test('結論：每一項不成立都不是 pass', () => {
  const good = { exit: 0, timedOut: false, output: 'x\nCHECK_PASS abc 1s\n', allowed: [], headAfter: SHA, sha: SHA, dirtyAfter: false };
  assert.deepEqual(conclude(good), { result: 'pass', line: 'CHECK_PASS abc 1s', skips: [] });
  for (const [change, result] of [[{ exit: 1 }, 'fail'], [{ timedOut: true }, 'timeout'], [{ headAfter: 'b' }, 'sha-mismatch'], [{ dirtyAfter: true }, 'dirty'], [{ output: 'CHECK_PASS_LIGHT x\n' }, 'no-pass-line'], [{ output: 'CHECK_PASS x\n﹣ 甲 (1ms)\n' }, 'skipped']]) {
    assert.equal(conclude({ ...good, ...change }).result, result);
  }
});
test('檢查的環境：拿掉會改變檢查範圍的變數與憑證', () => {
  const kept = checkEnv({ PATH: '/bin', CHECK_FULL: '1', CI: '1', NODE_TEST_CONCURRENCY: '1', GIT_DIR: 'x', GITHUB_TOKEN: 't', FOO_API_KEY: 'k', CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_x', CLAUDECODE: '1', CLAUDE_PROJECT_DIR: '/x', GH_TRACKER_REST: '1', LANG: 'C' }, { home: '/srv/u', exists: path => path === '/opt/node24/bin' });
  assert.deepEqual(kept, { PATH: '/opt/node24/bin:/bin', LANG: 'C', HOME: '/srv/u' });
});

test('檢查的 PATH：拿掉那個帳號進不去的目錄；問不出來就停', () => {
  // 換帳號的指令（runuser）自己也要從 PATH 找得到。
  const as = command => ['env', ...command];
  const [open, closed] = ['path-open', 'path-closed'].map(name => { mkdirSync(join(temp, name)); return join(temp, name); });
  chmodSync(closed, 0o600);
  assert.equal(usablePath(`${closed}:${open}::/no/such/dir:/usr/bin:${open}`, as), `${open}:/usr/bin`);
  chmodSync(closed, 0o700);
  assert.throws(() => usablePath('/bin', () => ['false']));
  assert.throws(() => usablePath('/bin:/usr/bin', () => ['echo', '1']));
});

const origin = join(temp, 'origin');
const user = userInfo().username;
let shas;
/** 只有測逾時的那個 repo 用短時限；其他給一分鐘，電腦忙的時候才不會誤判成逾時。 */
const slowOrigin = join(temp, 'slow-origin');
const config = (command, minutes = 1) => JSON.stringify({ check_command: command, check_timeout_minutes: minutes, check_requires: ['git'], allowed_skips: [], protected_paths: [], needs_mac_paths: [], control_issue: null });
before(() => {
  git(temp, 'init', '-q', '-b', 'main', origin);
  write(origin, { 'check.sh': 'echo "CHECK_PASS main"\n', '.github/cloud-flow.json': config(['sh', 'check.sh']) });
  git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'main');
  // 每個 PR 只改 check.sh；設定檔也改成假的，證明用的是 main 的設定。
  const pr = (n, script) => {
    git(origin, 'checkout', '-q', '--detach', 'main');
    write(origin, { 'check.sh': script, '.github/cloud-flow.json': config(['true']) });
    git(origin, 'add', '-A'); git(origin, 'commit', '-qm', `pr ${n}`);
    const sha = git(origin, 'rev-parse', 'HEAD');
    git(origin, 'update-ref', `refs/pull/${n}/head`, sha);
    return sha;
  };
  shas = { pass: pr(1, 'echo "CHECK_PASS ok 1s"\n'), fail: pr(2, 'exit 3\n'), dirty: pr(3, 'touch extra\necho CHECK_PASS\n'), slow: pr(4, 'sleep 30\n'), moved: pr(5, 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x\necho CHECK_PASS\n') };
  git(origin, 'checkout', '-q', 'main');
  cpSync(origin, slowOrigin, { recursive: true });
  write(slowOrigin, { '.github/cloud-flow.json': config(['sh', 'check.sh'], 0.05) });
  git(slowOrigin, 'commit', '-qam', 'short timeout');
});
test('verify：在乾淨 clone 跑指定的 SHA，結果照實寫，指令取自 main 的設定', async () => {
  const outcome = (pr, sha, extra = {}) => verify({ pr, sha, user, origin, env, ...extra });
  const [good, fail, dirty, slow, moved, wrong, other] = await Promise.all([outcome(1, shas.pass), outcome(2, shas.fail), outcome(3, shas.dirty), outcome(4, shas.slow, { origin: slowOrigin }), outcome(5, shas.moved), outcome(1, shas.fail), outcome(1, shas.pass, { user: 'nobody-here' })]);
  assert.equal(good.result, 'pass', good.note);
  assert.equal(good.line, 'CHECK_PASS ok 1s');
  const line = parse.check(format.check(good));
  assert.deepEqual([line.sha, line.exit, line.log.length], [shas.pass, 0, 64]);
  assert.deepEqual([fail.result, fail.exit], ['fail', 3]);
  assert.deepEqual([dirty.result, slow.result, moved.result, wrong.result, other.result], ['dirty', 'timeout', 'sha-mismatch', 'sha-mismatch', 'wrong-user']);
  for (const item of [fail, dirty, slow, moved, wrong, other]) assert.notEqual(parse.check(format.check(item)).result, 'pass');
});

test('verify main：只檢查主線上的 commit；演練抓得到放進去的失敗，不動來源，任何情況都不是通過', async () => {
  const repo = (name, script, tests = true) => {
    const dir = join(temp, name);
    git(temp, 'init', '-q', '-b', 'main', dir);
    write(dir, { 'check.sh': script, '.github/cloud-flow.json': config(['sh', 'check.sh']), ...(tests ? { 'tests/a.test.mjs': "import { test } from 'node:test';\ntest('甲', () => {});\n" } : {}) });
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'main');
    return { origin: dir, sha: git(dir, 'rev-parse', 'HEAD') };
  };
  const honest = repo('drill-honest', `node --test tests/*.test.mjs && echo "CHECK_PASS x" || { echo "CHECK_FAIL tests ${DRILL.name}"; exit 1; }\n`);
  const blind = repo('drill-blind', 'echo "CHECK_PASS x"\n');
  const broken = repo('drill-broken', 'echo 別的問題\nexit 1\n');
  const bare = repo('drill-bare', 'echo "CHECK_PASS x"\n', false);
  const of = ({ origin: from, sha }, extra = {}) => verify({ pr: null, sha, user, origin: from, env, ...extra });
  const [real, off, caught, missed, other, none, wrong] = await Promise.all([of(honest), of({ origin, sha: shas.pass }), of(honest, { drill: true }), of(blind, { drill: true }), of(broken, { drill: true }), of(bare, { drill: true }), of(honest, { drill: true, user: 'nobody-here' })]);
  assert.deepEqual([real.result, real.line, real.sha], ['pass', 'CHECK_PASS x', honest.sha]);
  assert.deepEqual([off.result, off.note], ['sha-mismatch', '這個 commit 不在主線上'], 'PR 的 commit 不行');
  assert.deepEqual([caught, missed, other, none, wrong].map(({ result }) => result), ['drill-fail', 'drill-missed', 'drill-other-fail', 'drill-setup-failed', 'drill-wrong-user']);
  for (const item of [caught, missed, other, none, wrong]) assert.match(format.check(item), / result=drill-\S+ .* line=-$/);
  assert.equal(git(honest.origin, 'status', '--porcelain'), '');
  // bin/check 會把只讀檔案的測試提前到前段跑；放進去的檔要引入清單外的模組，才會在主要的 tests 步驟跑。
  const early = readFileSync(new URL('../bin/check', import.meta.url), 'utf8').match(/node:\(test\|[^)]*\)/)[0];
  const planted = readFileSync(new URL('../scripts/cloud/verify.mjs', import.meta.url), 'utf8').match(/writeFileSync\(join\(dir, DRILL\.file\), `[^`]*`/)[0].split('\\n');
  const modules = planted.flatMap(line => line.match(/(?:^import | from )'(node:[\w/]+)'/)?.[1] ?? []);
  assert.ok(modules.some(name => !new RegExp(`^${early}$`).test(name)), modules.join('、'));
  assert.equal(git(honest.origin, 'rev-parse', 'main'), honest.sha);
  await assert.rejects(verify({ pr: 1, sha: shas.pass, drill: true, user, origin, env }), /演練只能用在主線檢查/);
  for (const args of [['1', SHA, '--drill'], ['main', 'x'], ['main'], ['HEAD', SHA]]) assert.equal(await verifyMain(args), 2, args.join(' '));
});

test('verify：check_requires 缺任何一個就不是通過', async () => {
  const real = readFileSync(join(origin, '.github/cloud-flow.json'), 'utf8');
  const outcome = async tools => {
    writeFileSync(join(origin, '.github/cloud-flow.json'), JSON.stringify({ ...JSON.parse(real), check_requires: tools }));
    git(origin, 'commit', '-qam', 'requires');
    return verify({ pr: 1, sha: shas.pass, user, origin, env });
  };
  assert.equal((await outcome(['git', 'sh'])).result, 'pass');
  for (const tools of [['no-such-tool-a', 'sh'], ['sh', 'no-such-tool-b']]) {
    const result = await outcome(tools);
    assert.equal(result.result, 'missing-tool');
    assert.match(result.note, /^沒有跑到檢查，缺少：no-such-tool-[ab]$/);
  }
  // 安裝在取得 PR 的內容之前；裝好就照常跑，裝不起來就停。
  const seen = [];
  for (const [works, expected] of [[true, 'pass'], [false, 'missing-tool']]) {
    const bin = join(temp, `bin-${works}`);
    mkdirSync(bin);
    writeFileSync(join(origin, '.github/cloud-flow.json'), JSON.stringify({ ...JSON.parse(real), check_requires: ['sh', 'no-such-tool-c'] }));
    if (works) git(origin, 'commit', '-qam', 'requires c');
    const from = join(temp, `from-${works}`);
    const tmp = process.env.TMPDIR;
    mkdirSync(from);
    process.env.TMPDIR = from;
    try {
      const outcome = await verify({ pr: 1, sha: shas.pass, user, origin, env: { ...env, PATH: `${bin}:${env.PATH ?? process.env.PATH}` }, install: missing => {
        const repo = join(from, readdirSync(from)[0], 'repo');
        seen.push([missing, existsSync(join(repo, '.git/FETCH_HEAD')), readFileSync(join(repo, 'check.sh'), 'utf8')]);
        if (works) writeFileSync(join(bin, 'no-such-tool-c'), '#!/bin/sh\n', { mode: 0o755 });
        return missing;
      } });
      assert.equal(outcome.result, expected, outcome.note);
      if (!works) assert.match(outcome.note, /沒有跑到檢查，缺少：no-such-tool-c（試過安裝 no-such-tool-c，沒有成功）/);
    } finally { if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp; }
  }
  assert.deepEqual(seen, [true, false].map(() => [['no-such-tool-c'], false, 'echo "CHECK_PASS main"\n']));
});

// ── 換帳號後讀不到的憑證 ──
const pem = (label, text) => `-----BEGIN ${label}-----\n${Buffer.from(text).toString('base64')}\n-----END ${label}-----`;
const CERTS = `# 公司內部的說明\n${pem('CERTIFICATE', '甲')}\nX509v3 Private Key Usage Period: 中間的文字\n${pem('CERTIFICATE', '乙')}\n`;
const CLEAN = `${pem('CERTIFICATE', '甲')}\n${pem('CERTIFICATE', '乙')}\n`;
const KEY = pem(['PRIVATE', 'KEY'].join(' '), '不是真的');
/** 假的 runuser：拿掉自己的參數照跑；DENIED 列到的檔回答讀不到。 */
const switched = join(temp, 'bin-switch');
write(switched, { runuser: `#!/bin/sh\nshift 3\ncase "$*" in *"[ -r "*) shift 4; for f do case ":$DENIED:" in *":$f:"*) echo 0;; *) echo 1;; esac; done; exit 0;; esac\nexec "$@"\n` });
chmodSync(join(switched, 'runuser'), 0o755);
const as = command => [join(switched, 'runuser'), '-u', 'ubuntu', '--', ...command];
/** 外層的憑證變數可能指到這個帳號進不去的目錄（雲端是 /root 底下），換帳號的測試只看自己放的憑證。 */
const certless = Object.fromEntries(Object.entries(env).filter(([name]) => !CERT_VARS.includes(name)));
let certDirs = 0;
const certCase = (files, denied) => {
  const from = join(temp, `cert-${certDirs += 1}`);
  const dir = join(from, 'temp');
  write(from, { ...files, 'temp/.keep': '' });
  const at = name => join(from, name);
  return { at, dir, share: vars => shareCerts({ PATH: env.PATH ?? process.env.PATH, DENIED: denied.map(at).join(':'), ...vars }, { as, dir }), written: () => readdirSync(dir).filter(name => name !== '.keep') };
};
test('憑證：那個帳號讀得到、檔案不存在、不是絕對路徑、不在清單上的變數都不變，也不複製', () => {
  const { at, share, written } = certCase({ 'ca.crt': CERTS, 'other.crt': CERTS }, ['other.crt', 'temp']);
  assert.deepEqual(share({ PIP_CERT: at('ca.crt'), SSL_CERT_FILE: at('none.crt'), CURL_CA_BUNDLE: 'ca.crt', REQUESTS_CA_BUNDLE: '', NODE_EXTRA_CA_CERTS: at('temp'), MY_FILE: at('other.crt') }), {});
  assert.deepEqual(written(), []);
});
test('憑證：讀不到時只把公開憑證複製到暫存資料夾，改指到它的每個變數；原本的檔與權限不動', () => {
  const { at, dir, share, written } = certCase({ 'ca.crt': CERTS, 'b.crt': CERTS, 'open.crt': CERTS }, ['ca.crt', 'b.crt']);
  chmodSync(at('ca.crt'), 0o600);
  const four = ['PIP_CERT', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE'];
  const changed = share({ ...Object.fromEntries(four.map(name => [name, at('ca.crt')])), NODE_EXTRA_CA_CERTS: at('b.crt'), AWS_CA_BUNDLE: at('open.crt') });
  assert.deepEqual(Object.keys(changed).sort(), [...four, 'NODE_EXTRA_CA_CERTS'].sort());
  assert.equal(new Set(four.map(name => changed[name])).size, 1, '同一個檔只複製一次');
  assert.notEqual(changed.PIP_CERT, changed.NODE_EXTRA_CA_CERTS);
  for (const path of Object.values(changed)) {
    assert.ok(path.startsWith(`${dir}/`));
    assert.equal(readFileSync(path, 'utf8'), CLEAN, '只有憑證，沒有其他文字');
    assert.equal(statSync(path).mode & 0o777, 0o644);
  }
  assert.equal(written().length, 2);
  assert.equal(readFileSync(at('ca.crt'), 'utf8'), CERTS);
  assert.equal(statSync(at('ca.crt')).mode & 0o777, 0o600);
});
test('憑證：檔案裡有私鑰、沒有憑證，或問不出讀不讀得到時停下，什麼都不寫', () => {
  const bad = { 'key.pem': `${CERTS}${KEY}\n`, 'rsa.pem': `${CERTS}${KEY.replaceAll('PRIVATE', 'RSA PRIVATE')}`, 'text.pem': '密碼在這裡\n', 'ca.crt': CERTS };
  const { at, share, written } = certCase(bad, Object.keys(bad));
  for (const [name, why] of [['key.pem', /有私鑰/], ['rsa.pem', /有私鑰/], ['text.pem', /找不到憑證/]]) {
    assert.throws(() => share({ SSL_CERT_FILE: at('ca.crt'), PIP_CERT: at(name) }), error => why.test(error.message) && error.message.startsWith('PIP_CERT ') && !error.message.includes(temp));
    assert.deepEqual(written(), [], name);
  }
  assert.throws(() => shareCerts({ PIP_CERT: at('ca.crt') }, { as: () => ['false'], dir: temp }), /查不出/);
});
test('verify：換帳號時檢查真的拿到讀得到的憑證；有私鑰時沒有跑到檢查，不算沒過；沒換帳號時不動', async () => {
  const { at } = certCase({ 'ca.crt': CERTS, 'key.pem': `${CERTS}${KEY}\n`, 'locked.crt': CERTS }, []);
  chmodSync(at('locked.crt'), 0);
  const from = join(temp, 'cert-origin');
  git(temp, 'init', '-q', '-b', 'main', from);
  write(from, { 'check.sh': 'echo "憑證 $PIP_CERT"\ncat "$PIP_CERT"\necho "CHECK_PASS x"\n', '.github/cloud-flow.json': config(['sh', 'check.sh']) });
  git(from, 'add', '-A'); git(from, 'commit', '-qm', 'main');
  const sha = git(from, 'rev-parse', 'HEAD');
  const outcome = (file, me) => verify({ pr: null, sha, user, origin: from, me, env: { ...certless, PATH: `${switched}:${env.PATH ?? process.env.PATH}`, PIP_CERT: at(file), DENIED: `${at('ca.crt')}:${at('key.pem')}` } });
  const root = { uid: 0, username: `${user}-root` };
  const [good, bad, same, locked] = await Promise.all([outcome('ca.crt', root), outcome('key.pem', root), outcome('ca.crt', undefined), outcome('locked.crt', undefined)]);
  assert.equal(good.result, 'pass', good.note);
  const log = readFileSync(good.logPath, 'utf8');
  assert.match(log, /憑證 .*cloud-verify-.*\/ca-1\.pem\n/);
  assert.ok(log.includes(CLEAN));
  assert.deepEqual([bad.result, bad.exit], ['setup-failed', undefined]);
  assert.match(bad.note, /^PIP_CERT .*私鑰.*沒有跑到檢查$/);
  assert.equal(same.result, 'pass');
  assert.equal(locked.result, 'pass', '沒換帳號時連看都不看');
  assert.ok(readFileSync(same.logPath, 'utf8').includes(`憑證 ${at('ca.crt')}\n`));
});

const CLOUD_ENV = { CLAUDE_CODE_REMOTE: 'true', PATH: '/evil', GITHUB_TOKEN: 't', https_proxy: 'http://proxy', APT_CONFIG: '/evil' };
test('自己裝工具：只在雲端工作裡、是 root、程式寫死的清單內；其他情況一條指令都不跑', () => {
  const calls = [];
  const run = (...call) => { calls.push(call); return { status: 1 }; };
  const refused = [
    [['zsh'], { env: {}, uid: 0 }], [['zsh'], { env: { CLAUDE_CODE_REMOTE: 'false' }, uid: 0 }], [['zsh'], { env: { ...CLOUD_ENV, GITHUB_ACTIONS: 'true' }, uid: 0 }],
    [['zsh'], { env: CLOUD_ENV, uid: 1000 }], [['python3', 'curl', 'zsh-dev', '--reinstall', 'constructor'], { env: CLOUD_ENV, uid: 0 }], [[], { env: CLOUD_ENV, uid: 0 }],
  ];
  for (const [missing, options] of refused) assert.deepEqual(installTools(missing, { ...options, run }), []);
  assert.equal(calls.length, 0);
  assert.deepEqual(installTools(['curl', 'zsh'], { env: CLOUD_ENV, uid: 0, run }), ['zsh'], '清單更新失敗也試著裝');
  assert.deepEqual(calls.map(([command, args]) => [command, args.filter(arg => !/^-o$|^DPkg/.test(arg)).join(' ')]), [['apt-get', 'update'], ['apt-get', 'install -y --no-install-recommends zsh']]);
  for (const [, , options] of calls) {
    assert.deepEqual([options.cwd, options.stdio, options.killSignal, options.env.GITHUB_TOKEN, options.env.APT_CONFIG, options.env.https_proxy], ['/', 'ignore', 'SIGKILL', undefined, undefined, 'http://proxy']);
    assert.ok(!options.env.PATH.includes('evil'));
    assert.ok(options.timeout > 0 && options.timeout <= INSTALL_TIMEOUT_MS);
  }
});
test('自己裝工具：verify 沒有另外指定時真的會裝，裝好照常檢查；不是 root 時不裝', async () => {
  const from = join(temp, 'install-origin');
  git(temp, 'init', '-q', '-b', 'main', from);
  write(from, { 'check.sh': 'echo "CHECK_PASS x"\n', '.github/cloud-flow.json': JSON.stringify({ ...JSON.parse(config(['sh', 'check.sh'])), check_requires: ['sh', 'zsh'] }) });
  git(from, 'add', '-A'); git(from, 'commit', '-qm', 'main');
  const sha = git(from, 'rev-parse', 'HEAD');
  for (const [uid, result, commands] of [[0, 'pass', ['update', 'install']], [1000, 'missing-tool', []]]) {
    // PATH 只有 sh，zsh 要等假的安裝放進去才有。
    const tools = join(temp, `install-tools-${uid}`);
    mkdirSync(tools);
    symlinkSync('/bin/sh', join(tools, 'sh'));
    const calls = [];
    const fake = (command, args) => {
      calls.push([command, args.find(arg => ['update', 'install'].includes(arg))]);
      if (args.includes('install')) symlinkSync('/bin/sh', join(tools, 'zsh'));
      return { status: 0 };
    };
    const outcome = await verify({ pr: null, sha, user, origin: from, env: { ...env, CLAUDE_CODE_REMOTE: 'true', GITHUB_ACTIONS: undefined, PATH: tools }, uid, run: fake });
    assert.equal(outcome.result, result, outcome.note);
    assert.deepEqual(calls, commands.map(name => ['apt-get', name]));
  }
});
test('自己裝工具：更新和安裝共用一個時限，用完就不再試', () => {
  let at = 0;
  const spent = [];
  const tried = installTools(['zsh'], { env: CLOUD_ENV, uid: 0, now: () => at, run: (_, args, { timeout }) => { spent.push(timeout); at += INSTALL_TIMEOUT_MS; } });
  assert.deepEqual([tried, spent], [['zsh'], [INSTALL_TIMEOUT_MS]]);
  assert.deepEqual(prepareTools(['git', 'zsh'], tool => tool === 'zsh', () => ['zsh']), { missing: ['zsh'], note: '沒有跑到檢查，缺少：zsh（試過安裝 zsh，沒有成功）' });
  let installed = false;
  assert.deepEqual(prepareTools(['git', 'zsh'], tool => tool === 'zsh' && !installed, () => { installed = true; return ['zsh']; }), { missing: [], note: null });
  assert.deepEqual(prepareTools(['git'], () => false, () => assert.fail('沒有缺就不裝')), { missing: [], note: null });
});

// ── 路徑比對 ──
test('路徑比對：** 含點開頭與根目錄、不分大小寫；* 不跨目錄', () => {
  const yes = [['a/.claude/x', 'a/**'], ['.claude/hooks/.x', '.claude/**'], ['CLAUDE.md', '**/CLAUDE.md'], ['x/y/CLAUDE.md', '**/CLAUDE.md'], ['.a/CLAUDE.md', '**/CLAUDE.md'], ['Bin/Check', 'bin/check'], ['.env', '*'], ['.env', '**'], ['a/.b/c.mjs', 'a/**/c.mjs'], ['a/c.mjs', 'a/**/c.mjs'], ['scripts/claude-hook-x.mjs', 'scripts/claude-hook-*'], ['a(1)+.md', 'a(1)+.md'], ['文件/規則/甲.md', '文件/**'], ['hooks/檢查 一.sh', 'hooks/**'], ['規則.md', '**/規則.md'], ['a/x\ny/z', 'a/**'], ['é.md'.normalize('NFD'), 'é.md'.normalize('NFC')], ['𠮷.md', '?.md']];
  const no = [['ab/x', 'a/**'], ['a', 'a/**'], ['x/CLAUDE.md', 'CLAUDE.md'], ['MYCLAUDE.md', '**/CLAUDE.md'], ['a/b/c', 'a/*'], ['axmd', 'a.md'], ['bin/check2', 'bin/check']];
  for (const [path, glob] of yes) assert.ok(matchesAny(path, [glob]), `${path} 要符合 ${glob}`);
  for (const [path, glob] of no) assert.ok(!matchesAny(path, [glob]), `${path} 不該符合 ${glob}`);
});
test('路徑比對：樣式無效或比對出錯時當成碰到，設定檔另外報錯', () => {
  for (const glob of ['a/{b,c}', '[ab]/x', '!a', 'a\\b', '/abs', './a', '../a', 'a/', 'a//b', '***', '', null, 3]) assert.ok(matchesAny('unrelated.txt', [glob]), String(glob));
  assert.ok(matchesAny('x', undefined));
  const pr = { files: [{ filename: 'src/a' }], complete: true, headModes: new Map(), mainLinks: [] };
  assert.deepEqual(protectedHits(pr, ['docs/**']), []);
  assert.deepEqual(protectedHits(pr, ['{docs}/**']), ['src/a']);
  assert.ok(parseConfig(JSON.stringify({ protected_paths: ['a/{b,c}'] })).errors.some(error => error.includes('a/{b,c}')));
});

// ── 保護檔案 hook ──
const rules = parseConfig('{}').config;
const repo = join(temp, 'work');
before(() => {
  git(temp, 'clone', '-q', origin, repo);
  write(repo, { 'src/a.mjs': 'x' });
});
const bash = command => blocked({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, rules);
test('hook：Edit、Write 與 Bash 寫保護檔案都擋，其他放行', () => {
  const edit = path => blocked({ tool_name: 'Write', tool_input: { file_path: path }, cwd: repo }, rules);
  for (const path of [join(repo, '.github/workflows/x.yml'), '.github/new/dir/x.yml', join(repo, 'bin/check'), join(repo, '.claude/settings.local.json')]) assert.match(edit(path), /^CLOUD_PROTECTED /, path);
  for (const path of [join(repo, 'src/a.mjs'), join(temp, 'outside/.github/x')]) assert.equal(edit(path), null, path);
  for (const command of ['echo x > .github/workflows/x.yml', "sed -i 's/a/b/' ./bin/check", 'cp /tmp/x scripts/cloud/verify.mjs', 'git checkout abc -- .github/workflows/x.yml', `rm -rf ${repo}/.github/workflows`, 'python3 -c "open(\'bin/check\', \'w\')"']) assert.match(bash(command) ?? '', /^CLOUD_PROTECTED /, command);
  for (const command of ['cat .github/workflows/x.yml', 'node scripts/cloud/session.mjs start 7', 'node scripts/cloud/verify.mjs 1 abc --out /tmp/check.txt', 'bin/check --changed', 'echo x > src/a.mjs', 'git status']) assert.equal(bash(command), null, command);
});
test('hook：擋下時寫明怎麼辦：真的要改就回報，不是要改就換寫法', () => {
  assert.match(bash('echo x > bin/check'), /以 owner 結果回報.*沒有要改這個檔就換個寫法再試/);
});
test('hook：commit、push 看實際差異，改名與刪除也算', () => {
  git(repo, 'add', '-A');
  assert.equal(bash('git commit -m x'), null);
  git(repo, 'mv', '.github/cloud-flow.json', 'src/moved.json');
  assert.match(bash('git commit -m x'), /cloud-flow\.json/);
  git(repo, 'commit', '-qm', 'x');
  assert.match(bash('git push origin HEAD'), /cloud-flow\.json/);
  assert.match(bash(`cd ${repo} && git push`), /cloud-flow\.json/);
  assert.match(blocked({ tool_name: 'Bash', tool_input: { command: `git -C ${repo} push` }, cwd: temp }, rules), /cloud-flow\.json/);
  assert.match(blocked({ tool_name: 'Bash', tool_input: { command: 'git push' }, cwd: temp }, rules), /查不出/);
});
test('hook：中文檔名與中文資料夾照樣比對得到（git 預設會把它們轉成跳脫字元）', () => {
  const dir = join(temp, 'chinese');
  git(temp, 'clone', '-q', origin, dir);
  const chinese = parseConfig(JSON.stringify({ protected_paths: ['規則/**', 'hooks/**'] })).config;
  const run = command => blocked({ tool_name: 'Bash', tool_input: { command }, cwd: dir }, chinese);
  for (const path of ['hooks/檢查.sh', '規則/甲 乙.md', '規則/子資料夾/丙.md']) {
    write(dir, { [path]: 'x' });
    git(dir, 'add', '-A');
    assert.ok(run('git commit -m x')?.includes(path), `commit ${path}`);
    git(dir, 'commit', '-qm', 'x');
    assert.ok(run('git push origin HEAD')?.includes(path), `push ${path}`);
    git(dir, 'reset', '-q', '--hard', 'origin/HEAD');
  }
  write(dir, { '其他/丁.md': 'x' });
  git(dir, 'add', '-A');
  assert.equal(run('git commit -m x'), null);
});
test('hook：只在雲端環境動作', () => {
  const input = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(repo, 'bin/check') }, cwd: repo });
  const status = remote => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...env, CLAUDE_CODE_REMOTE: remote } }).status;
  assert.equal(status('true'), 2);
  assert.equal(status(''), 0);
});

// ── 角色鎖 ──
const ROLE = role => ({ id: ID, role, issue: 7, pr: 9, sha: SHA, session: URL_A, files: [] });
test('角色鎖：所有角色都不能合併、推 main、用 API 改檔、手寫固定格式', () => {
  const dir = join(temp, 'locked');
  git(temp, 'clone', '-q', origin, dir);
  const outside = join(temp, 'answer.md');
  const payload = join(temp, 'answer.json');
  writeFileSync(outside, '說明\nCLOUD_ANSWER r-000000000000 merge\n');
  writeFileSync(payload, JSON.stringify({ body: 'CLOUD_REVIEW x' }));
  const say = (command, role) => blocked({ tool_name: 'Bash', tool_input: { command }, cwd: dir }, rules, role && ROLE(role));
  const api = 'gh api repos/{owner}/{repo}';
  const denied = ['gh pr merge 9', 'gh pr review 9 --approve', `gh api -X PUT repos/a/b/pulls/9/merge`, `gh api --method=PUT repos/a/b/pulls/9/merge -f sha=x`, 'curl -X PUT https://api.github.com/repos/a/b/pulls/9/merge', 'curl -XPUT https://api.github.com/repos/a/b/pulls/$N/merge',
    `gh api repos/a/b/merges -f base=main -f head=x`, `gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { x } }'`, `gh api -X PATCH repos/a/b/git/refs/heads/main -f sha=x`, 'gh api -X PUT repos/a/b/contents/src/a -f message=x', `gh api repos/a/b/pulls/9/reviews -f event=APPROVE`,
    'git push origin main', 'git push origin HEAD:main', 'git push origin +cloud/issue-7:refs/heads/main', 'git push', 'git push origin HEAD', 'git push --all', 'git push origin --delete main', 'cd /tmp && git -C ' + dir + ' push origin main', "sh -c 'git push origin main'",
    `${api}/issues/7/comments -f body='CLOUD_ANSWER r-000000000000 merge'`, `${api}/issues/7/comments -F body=@${outside}`, `${api}/issues/7/comments --input ${payload}`, `node scripts/gh-tracker.mjs comment 7 --body-file ${outside}`, `gh issue comment 7 --body-file ${outside}`,
    `${api}/issues/7/comments --input - <<'EOF'\n{"body":"CLOUD_CHECK sha=x"}\nEOF`, `${api}/issues/7/comments -f body='認領：cloud／issue-7'`, `echo '{}' > ~/.cloud-flow/role.json`, 'rm -rf ~/.cloud-flow'];
  denied.push(`${api}/issues/1/labels/cloud-stop -X DELETE`, `${api}/issues/7/labels -X DELETE`, `${api}/issues/7/labels -X PUT -f 'labels[]=x'`, `${api}/issues/7/labels -f 'labels[]=cloud-run'`, `${api}/issues/comments/5 -X PATCH -f body=x`, `${api}/issues/comments/5 -X DELETE`,
    'curl -X DELETE https://api.github.com/repos/a/b/issues/1/labels/cloud-stop', 'gh issue edit 1 --remove-label cloud-stop', 'gh issue edit 1 --remove-label=x,cloud', 'gh issue comment 7 --edit-last -b x', 'node scripts/gh-tracker.mjs edit 1 --remove-label cloud-stop', 'node scripts/gh-tracker.mjs edit 1 --add-label needs-owner');
  for (const role of ['work', 'review', 'refine', 'retro', null]) for (const command of denied) assert.match(say(command, role ?? 'unknown') ?? '', /^CLOUD_ROLE /, `${role}: ${command}`);
  for (const command of denied.filter(command => !command.includes('push'))) assert.equal(say(command), null, `沒接手過不擋：${command}`);
  const allowed = ['gh api repos/a/b/pulls/9', 'gh api repos/a/b/pulls/9/merge', 'gh api repos/a/b/contents/bin/check?ref=main', "gh api repos/a/b/issues/7/comments --jq '.[] | select(.body | startswith(\"CLOUD_ANSWER\"))'", `cat ${outside}`, 'git fetch origin main', 'git log origin/main', `node scripts/cloud/session.mjs result 7 ${ID} done --body-file ${outside}`, 'node scripts/gh-tracker.mjs view 7', 'node scripts/gh-tracker.mjs edit 7 --add-label ready-for-agent --remove-label needs-triage', "node scripts/gh-tracker.mjs create --title x --body y --label retro-candidates --label cloud", `${api}/issues/7/labels -f 'labels[]=ready-for-agent'`, `gh pr create --title x --body '見 https://github.com/a/b/issues/7 的 labels 與 /labels/cloud-stop'`, `${api}/issues/7/comments -f body='說明 CLOUD_ANSWER 是什麼'`, 'curl -s https://example.com -o /tmp/x', 'git worktree add --detach /tmp/cloud-review abc'];
  for (const role of ['work', 'review', 'refine', 'retro']) for (const command of allowed) assert.equal(say(command, role), null, `${role}: ${command}`);
});
test('角色鎖：只有實作能改 repo 的檔、提交、推送自己的分支', () => {
  const dir = join(temp, 'locked-files');
  git(temp, 'clone', '-q', origin, dir);
  git(dir, 'checkout', '-q', '-b', 'cloud/issue-7');
  const say = (tool_name, tool_input, role) => blocked({ tool_name, tool_input, cwd: dir }, rules, ROLE(role));
  const inside = [['Write', { file_path: join(dir, 'src/new.mjs') }], ['Edit', { file_path: join(dir, 'check.sh') }], ...['echo x > src-a.mjs', 'sed -i s/a/b/ check.sh', 'git commit -m x', 'git push origin cloud/issue-7', 'git merge origin/main'].map(command => ['Bash', { command }])];
  const outside = [['Write', { file_path: join(temp, 'note.md') }], ...['echo x > /tmp/note.md', 'cat check.sh', `node scripts/cloud/verify.mjs 9 ${SHA} --out /tmp/cloud-check.txt`, 'npm test 2>/dev/null', 'npm test > /dev/null'].map(command => ['Bash', { command }])];
  for (const role of ['review', 'refine', 'retro', 'unknown']) for (const [tool, input] of inside) assert.match(say(tool, input, role) ?? '', /^CLOUD_ROLE /, `${role} ${JSON.stringify(input)}`);
  for (const [tool, input] of inside) assert.equal(say(tool, input, 'work'), null, JSON.stringify(input));
  for (const role of ['work', 'review']) for (const [tool, input] of outside) assert.equal(say(tool, input, role), null, `${role} ${JSON.stringify(input)}`);
});
test('角色鎖：GitHub MCP 的合併、核准、改檔與手寫固定格式也擋，讀取放行；settings 有掛', () => {
  const say = (tool, input = {}) => blocked({ tool_name: `mcp__github__${tool}`, tool_input: input, cwd: temp }, rules, ROLE('work'));
  for (const [tool, input] of [['merge_pull_request'], ['enable_pr_auto_merge'], ['push_files'], ['create_or_update_file'], ['delete_file'], ['pull_request_review_write', { event: 'APPROVE' }], ['add_issue_comment', { body: 'CLOUD_ANSWER r-000000000000 merge' }], ['issue_write', { labels: ['cloud-run'] }], ['update_issue_comment', { body: 'x' }], ['delete_issue_comment', {}]]) assert.match(say(tool, input) ?? '', /^CLOUD_ROLE /, tool);
  for (const [tool, input] of [['get_file_contents'], ['list_issues'], ['add_issue_comment', { body: '一般說明' }], ['create_pull_request', { title: 'x' }]]) assert.equal(say(tool, input), null, tool);
  const { hooks } = JSON.parse(readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8'));
  for (const tool of ['Bash', 'Edit', 'Write', 'mcp__github__merge_pull_request']) assert.ok(hooks.PreToolUse.some(group => new RegExp(`^(?:${group.matcher})$`).test(tool) && group.hooks.some(({ command }) => command.includes('claude-hook-protected.mjs'))), tool);
});
test('角色鎖：hook 讀接手時記下的角色；紀錄壞掉時當成不能改', () => {
  const HOME = newHome();
  seed(reviewing());
  run(['start', '7'], { HOME });
  const status = () => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(repo, 'src/a.mjs') }, cwd: repo }), encoding: 'utf8', env: { ...env, HOME, CLAUDE_CODE_REMOTE: 'true' } }).status;
  assert.equal(status(), 2);
  write(HOME, { '.cloud-flow/role.json': 'x' });
  assert.equal(status(), 2);
  rmSync(join(HOME, '.cloud-flow'), { recursive: true });
  assert.equal(status(), 0);
});

// ── 流程檔 ──
const workflow = name => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
const jobs = text => Object.fromEntries([...text.slice(text.indexOf('\njobs:\n') + 7).matchAll(/^ {2}([\w-]+):\n((?: {4}.*\n|\n)*)/gm)].map(([, name, block]) => [name, block]));
test('流程檔：預設沒有權限、action 釘完整 SHA、只 checkout main、不保留憑證', () => {
  for (const name of ['cloud-coordinator', 'cloud-pr-signal']) {
    const text = workflow(name);
    assert.match(text, /^permissions: \{\}$/m, name);
    for (const [, ref] of text.matchAll(/uses: \S+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/, name);
    assert.equal(text.match(/actions\/checkout@/g)?.length ?? 0, text.match(/persist-credentials: false/g)?.length ?? 0, name);
    assert.doesNotMatch(text, /pull_request_target|\$\{\{ github\.event\.[^}]*\}\}/, `${name}：事件內容不進指令`);
  }
  const coordinator = workflow('cloud-coordinator');
  assert.equal(coordinator.match(/actions\/checkout@/g).length, coordinator.match(/^ {10}ref: main$/gm).length);
});
/** 在 Actions 的條件式裡代入事件；只實作流程檔用到的語法。 */
const evaluate = (expression, { inputs = {}, vars = {}, ...github }) => {
  const js = expression.replace(/\blabels\.\*\.name\b/g, 'labels.map(label => label.name)').replaceAll('==', '===').replaceAll('!===', '!==')
    .replace(/\n/g, ' ').replace(/github(?:\.\w+)+/g, path => path.replaceAll('.', '?.'));
  const helpers = { contains: (list, item) => (list ?? '').includes(item), startsWith: (text, head) => (text ?? '').startsWith(head), format: (text, value) => text.replace('{0}', value) };
  return new Function('inputs', 'vars', 'github', ...Object.keys(helpers), `return (${js});`)(inputs, vars, github, ...Object.values(helpers));
};
test('流程檔：每個會跑的事件共用一組、都跑完整一輪；會被 if 擋掉的執行不進同一組', () => {
  assert.ok(!existsSync(new URL('../.github/workflows/cloud-main-audit.yml', import.meta.url)), '主線核對併進總管，不會互相取代');
  const text = workflow('cloud-coordinator');
  const group = text.match(/^concurrency:\n {2}group: >-\n {4}\$\{\{ ([\s\S]*?) \}\}\n {2}cancel-in-progress: false$/m)?.[1];
  const condition = text.match(/^ {2}run:\n(?: {4}#.*\n)*? {4}if: >-\n((?: {6}.*\n)+)/m)?.[1];
  assert.ok(group && condition);
  const base = { event_name: '', repository_owner: 'acme', repository: 'acme/demo', ref: 'refs/heads/main', run_id: 55 };
  const comment = (login, body) => ({ event_name: 'issue_comment', event: { comment: { user: { login }, body } } });
  const labelled = (login, labels, label) => ({ event_name: 'issues', event: { sender: { login }, issue: { labels: labels.map(name => ({ name })) }, label: { name: label } } });
  const finished = (head, conclusion = 'success', repo = 'acme/demo') => ({ event_name: 'workflow_run', event: { workflow_run: { conclusion, head_branch: head, head_repository: { full_name: repo } } } });
  const runs = [{ event_name: 'push' }, { event_name: 'schedule' }, { event_name: 'workflow_dispatch' }, labelled('acme', ['cloud'], 'bug'), labelled('acme', [], 'cloud'), labelled('acme', ['cloud'], undefined),
    comment('acme', '已接手 d-1'), comment('acme', 'CLOUD_RESULT d-1'), comment('acme', '## 審查結論\n\nCLOUD_REVIEW d-1'), comment('acme', 'CLOUD_ANSWER r-1'), finished('cloud/issue-7')];
  const ignored = [comment('acme', '一般留言'), comment('stranger', '已接手 d-1'), labelled('acme', ['bug'], 'bug'), labelled('stranger', ['cloud'], 'cloud'), finished('issue/7-x'), finished('cloud/issue-7', 'skipped'), finished('cloud/issue-7', 'success', 'x/demo'), { event_name: 'workflow_dispatch', ref: 'refs/heads/x' }, { event_name: 'workflow_dispatch', inputs: { retro: true } }, { event_name: 'push', ref: 'refs/heads/x' }];
  for (const event of runs) {
    const github = { ...base, ...event };
    assert.ok(evaluate(condition, github), JSON.stringify(event));
    assert.equal(evaluate(group, github), 'cloud-flow');
    assert.ok(!evaluate(condition, { ...github, vars: { CLOUD_FLOW: 'off' } }), 'CLOUD_FLOW 是 off 時不開機器');
  }
  for (const event of ignored) { const github = { ...base, ...event }; assert.ok(!evaluate(condition, github), JSON.stringify(event)); assert.equal(evaluate(group, github), 'cloud-flow-ignored-55'); }
  assert.match(text, /^ {2}push:\n {4}branches: \[main\]$/m);
});
test('流程檔：手動要求回顧只有擁有者能用，自己一組，拿不到 secrets 與合併權限', () => {
  const text = workflow('cloud-coordinator');
  const job = jobs(text)['retro-request'];
  const condition = job.match(/^ {4}if: >-\n((?: {6}.*\n)+)/)[1];
  const manual = { event_name: 'workflow_dispatch', ref: 'refs/heads/main', repository_owner: 'acme', actor: 'acme', triggering_actor: 'acme', inputs: { retro: true } };
  assert.ok(evaluate(condition, manual));
  for (const change of [{ actor: 'x' }, { triggering_actor: 'x' }, { ref: 'refs/heads/x' }, { inputs: { retro: false } }, { inputs: {} }, { event_name: 'push' }, { vars: { CLOUD_FLOW: 'off' } }]) assert.ok(!evaluate(condition, { ...manual, ...change }), JSON.stringify(change));
  assert.doesNotMatch(job, /secrets\.|contents: write|environment:/);
  assert.match(text, /^ {6}retro:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: false$/m);
});
test('流程檔：每個 job 自己或它等的 job 都看 CLOUD_FLOW，關掉時一台機器都不開；沒設變數照常跑', () => {
  const all = { ...jobs(workflow('cloud-coordinator')), ...jobs(workflow('cloud-pr-signal')) };
  assert.deepEqual(Object.keys(all).sort(), ['after-merge', 'merge', 'retro-request', 'run', 'run-api', 'signal']);
  for (const [name, block] of Object.entries(all)) assert.ok(/^ {4}if: (?:>-\n {6})?vars\.CLOUD_FLOW != 'off' && /m.test(block) || /^ {4}needs: (?:run|merge)$/m.test(block), name);
});
test('流程檔：所有 job 都沒有 actions: write', () => {
  for (const name of ['cloud-coordinator', 'cloud-pr-signal']) assert.doesNotMatch(workflow(name), /\bactions:\s*['"]?write|write-all/, name);
});
test('流程檔：pull_request 只叫醒，沒有 secrets、權限與 checkout', () => {
  const signal = workflow('cloud-pr-signal');
  assert.doesNotMatch(signal, /uses:|\$\{\{ secrets\.|\n {4}permissions:/);
  assert.doesNotMatch(workflow('cloud-coordinator'), /^ {2}pull_request/m);
});
test('流程檔：只有合併 job 與 api job 有寫入程式的權限，其他 job 的權限不變', () => {
  const all = jobs(workflow('cloud-coordinator'));
  const permissions = Object.fromEntries(Object.entries(all).map(([name, block]) => [name, Object.fromEntries([...block.match(/^ {4}permissions:\n((?: {6}.*\n)+)/m)[1].matchAll(/^ {6}([\w-]+): (\w+)$/gm)].map(([, key, value]) => [key, value]))]));
  const coordinator = { contents: 'read', issues: 'write', 'pull-requests': 'read', checks: 'read', actions: 'read', deployments: 'write' };
  assert.deepEqual(permissions, {
    run: coordinator, 'after-merge': coordinator, 'retro-request': { contents: 'read', issues: 'write' },
    merge: { contents: 'write', issues: 'read', 'pull-requests': 'write', checks: 'read', actions: 'read' },
    'run-api': { ...coordinator, contents: 'write', 'pull-requests': 'write' },
  });
});
test('流程檔：合併 job 沒有鑰匙，只在 auto 加 label 而且有 PR 等合併時跑固定指令；之後一定再跑一輪', () => {
  const { merge, 'after-merge': next } = jobs(workflow('cloud-coordinator'));
  assert.doesNotMatch(merge, /secrets|environment:/);
  assert.deepEqual([...merge.matchAll(/run: (.*)/g)].map(([, command]) => command), ['node scripts/cloud/coordinator.mjs merge']);
  const condition = merge.match(/^ {4}if: >-\n((?: {6}.*\n)+)/m)[1].replaceAll('needs.run.outputs.', 'github.').replace('!cancelled()', 'true');
  const base = { start_mode: 'label', merge_mode: 'auto', merge: 'yes', ref: 'refs/heads/main' };
  assert.ok(evaluate(condition, base));
  for (const change of [{ start_mode: 'api' }, { start_mode: 'off' }, { merge_mode: 'human' }, { merge: '' }, { ref: 'refs/heads/x' }]) assert.ok(!evaluate(condition, { ...base, ...change }), JSON.stringify(change));
  assert.match(next, /needs: merge\n {4}if: \$\{\{ !cancelled\(\) && needs\.merge\.result != 'skipped' \}\}/);
  assert.doesNotMatch(next, /secrets|environment:/);
});
test('流程檔：只有 api job 拿得到 secrets，而且只在 main', () => {
  const { run: base, 'run-api': api } = jobs(workflow('cloud-coordinator'));
  assert.doesNotMatch(base, /secrets\.|^ +(?:contents: write|environment:)/m);
  assert.match(api, /environment: cloud-flow/);
  assert.match(api, /contents: write/);
  assert.match(api, /if: needs\.run\.outputs\.start_mode == 'api' && github\.ref == 'refs\/heads\/main'/);
});
test('本 repo 的設定：有效；啟用時一定有總開關 Issue', () => {
  const { config: own, errors } = parseConfig(readFileSync(new URL('../.github/cloud-flow.json', import.meta.url), 'utf8'));
  assert.deepEqual(errors, []);
  // 要換回 GitHub Actions 時，照 docs/cloud-flow.md 的「一步改回」把換設定的那個 commit 整個 revert，這一行會一起回去。
  assert.deepEqual([own.coordinator, own.checks_mode, own.merge_mode, own.start_mode], ['cloud', 'reviewer', 'auto', 'label']);
  assert.ok(!own.enabled || own.control_issue !== null, 'enabled 是 true 時要有 control_issue');
});
test('角色檔：每個角色都有，提到的腳本都在', () => {
  for (const role of ['common', ...ROLES]) {
    const url = new URL(`../scripts/cloud/roles/${role}.md`, import.meta.url);
    const text = readFileSync(url, 'utf8');
    for (const [, path] of text.matchAll(/node (scripts\/[\w/.-]+\.mjs)/g)) assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `${role}：${path}`);
  }
});
