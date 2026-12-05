// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ciRun, jobVerdict, parseArgs, upstreamDriftLines, upstreamDriftNames, CI_PENDING_EXIT, CI_UNAVAILABLE_EXIT } from './ci-run.mjs';

const SHA = 'a'.repeat(40);
const job = (status, conclusion, steps = [{ name: 'Checks on upstream main', conclusion }]) =>
  ({ name: 'checks', status, conclusion, steps, startedAt: '2026-11-26T00:00:00Z', completedAt: '2026-11-26T00:04:30Z' });

/**
 * 假的 gh／git 與時鐘：runs 是 `gh run list` 依序回的陣列（用完停在最後一個），views 是 `gh run view` 依序回的物件。
 * 每次 sleep 前進 pollMs；記下呼叫過的 git 參數。
 */
function fakes({ runs = [[]], views = [], push = { status: 0, stdout: '', stderr: '' }, remote = `${SHA}\trefs/heads/ci/x\n`, ghFail = false, failedLog } = {}) {
  let clock = Date.parse('2026-11-26T00:00:00Z');
  const calls = { git: [], gh: [] };
  let r = 0, v = 0;
  const gh = args => {
    calls.gh.push(args.join(' '));
    if (ghFail) return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    if (args.includes('--log-failed')) return failedLog ?? { status: 1, stdout: '', stderr: 'log not found' };
    if (args[1] === 'list') return { status: 0, stdout: JSON.stringify(runs[Math.min(r++, runs.length - 1)]), stderr: '' };
    return { status: 0, stdout: JSON.stringify(views[Math.min(v++, views.length - 1)]), stderr: '' };
  };
  const git = args => {
    calls.git.push(args.join(' '));
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${SHA}\n`, stderr: '' };
    if (args[0] === 'ls-remote') return { status: 0, stdout: remote, stderr: '' };
    if (args[0] === 'push' && args.includes('--delete')) return { status: 0, stdout: '', stderr: '' };
    return push;
  };
  return { calls, deps: { gh, git, now: () => clock, sleep: async ms => { clock += ms; }, log: () => {}, pollMs: 15_000 } };
}
const run = (id, extra = {}) => ({ databaseId: id, status: 'in_progress', conclusion: null, event: 'push', createdAt: '2026-11-26T00:00:00Z', url: `https://x/runs/${id}`, ...extra });
const view = (jobs, extra = {}) => ({ jobs, status: 'in_progress', conclusion: null, url: 'https://x/runs/1', ...extra });

test('jobVerdict：成功、失敗的 step、0 個 step、取消、startup_failure、還在跑', () => {
  assert.deepEqual(jobVerdict(job('completed', 'success')), { state: 'pass', detail: '270s' });
  assert.deepEqual(jobVerdict(job('completed', 'failure', [{ name: 'Set up', conclusion: 'success' }, { name: 'Checks on upstream main', conclusion: 'failure' }])), { state: 'fail', detail: 'Checks_on_upstream_main' });
  assert.deepEqual(jobVerdict(job('completed', 'failure', [])), { state: 'unavailable', detail: 'no-steps failure' });
  assert.equal(jobVerdict(job('completed', 'cancelled')).state, 'unavailable');
  assert.deepEqual(jobVerdict(undefined, { status: 'completed', conclusion: 'startup_failure' }), { state: 'unavailable', detail: 'startup_failure' });
  assert.equal(jobVerdict(job('in_progress', null)).state, 'pending');
  assert.equal(jobVerdict(undefined, { status: 'queued' }).state, 'pending');
});

test('parseArgs：預設值、選項、錯誤', () => {
  assert.deepEqual(parseArgs([], {}), { rev: 'HEAD', workflow: 'checks.yml', job: 'checks', timeoutSec: 540, startTimeoutSec: 300, queueTimeoutSec: 1200 });
  const o = parseArgs(['abc', '--ref', 'pilot/stage-x', '--timeout', '60', '--job', 'checks-macos'], { CI_RUN_TIMEOUT_S: '30' });
  assert.equal(o.rev, 'abc'); assert.equal(o.ref, 'pilot/stage-x'); assert.equal(o.timeoutSec, 60); assert.equal(o.job, 'checks-macos');
  assert.equal(parseArgs([], { CI_RUN_TIMEOUT_S: '30' }).timeoutSec, 30);
  assert.match(parseArgs(['--timeout']).error, /--timeout/);
  assert.match(parseArgs(['--timeout', '-1']).error, /--timeout/);
  assert.match(parseArgs(['--nope']).error, /--nope/);
  assert.match(parseArgs(['a', 'b']).error, /多出來/);
});

test('沒有現成的 run：push 到 ci/<sha 前 12>，等 job 通過印 CI_PASS，之後刪掉 ci 分支', async () => {
  const { calls, deps } = fakes({ runs: [[], [], [run(1)]], views: [view([job('in_progress', null)]), view([job('completed', 'success')], { status: 'completed', conclusion: 'success' })] });
  const result = await ciRun(parseArgs([], {}), deps);
  assert.deepEqual(result, { line: `CI_PASS ${SHA} https://x/runs/1 270s`, code: 0 });
  assert.ok(calls.git.includes(`push -q origin ${SHA}:refs/heads/ci/${SHA.slice(0, 12)}`));
  assert.ok(calls.git.includes(`push -q origin --delete ci/${SHA.slice(0, 12)}`), '有結論後刪掉自己推的 ci 分支');
});

test('SHA 上已有 run（例如 worker 分支的 push）：不再 push；job 失敗印 CI_FAIL exit 1', async () => {
  const failed = job('completed', 'failure', [{ name: 'Checks on upstream main', conclusion: 'failure' }]);
  const { calls, deps } = fakes({ runs: [[run(7)]], views: [view([failed], { status: 'completed', conclusion: 'failure' })] });
  const result = await ciRun(parseArgs(['--ref', 'feature/x'], {}), deps);
  assert.deepEqual(result, { line: `CI_FAIL ${SHA} https://x/runs/1 Checks_on_upstream_main`, code: 1 });
  assert.ok(!calls.git.some(c => c.startsWith('push')), '已有 run 不 push；--ref 不是 ci/ 開頭也不刪');
});

test('--ref pilot/stage-<key>（pilot-land 的 Regression）：push 到那條分支，有結論後也刪掉；同名前綴但更深的路徑不刪', async () => {
  const pass = () => fakes({ runs: [[], [run(1)]], views: [view([job('completed', 'success')], { status: 'completed', conclusion: 'success' })] });
  const stage = pass();
  assert.equal((await ciRun(parseArgs(['--ref', 'pilot/stage-646'], {}), stage.deps)).code, 0);
  assert.ok(stage.calls.git.includes(`push -q origin ${SHA}:refs/heads/pilot/stage-646`));
  assert.ok(stage.calls.git.includes('push -q origin --delete pilot/stage-646'), '一次性分支：有結論後刪掉');
  const other = pass();
  assert.equal((await ciRun(parseArgs(['--ref', 'pilot/stage-646/x'], {}), other.deps)).code, 0);
  assert.ok(!other.calls.git.some(c => c.includes('--delete')));
});

test('CI 不可用：push 失敗、沒有 run、0 個 step、排隊過久、gh 連續失敗都印 CI_UNAVAILABLE exit 76', async () => {
  const unavailable = async (opts, args = []) => (await ciRun(parseArgs(args, {}), fakes(opts).deps));
  let r = await unavailable({ push: { status: 1, stdout: '', stderr: 'remote: Permission denied\nfatal: unable to access' } });
  assert.equal(r.code, CI_UNAVAILABLE_EXIT); assert.match(r.line, /^CI_UNAVAILABLE \w+ push fatal:_unable_to_access$/);
  r = await unavailable({ runs: [[]] }, ['--timeout', '9999']);
  assert.equal(r.line, `CI_UNAVAILABLE ${SHA} no-run`);
  r = await unavailable({ runs: [[run(1)]], views: [view([job('completed', 'failure', [])], { status: 'completed', conclusion: 'failure' })] });
  assert.equal(r.line, `CI_UNAVAILABLE ${SHA} no-steps failure https://x/runs/1`);
  r = await unavailable({ runs: [[run(1)]], views: [view([job('queued', null, [])])] }, ['--timeout', '9999', '--queue-timeout', '60']);
  assert.equal(r.line, `CI_UNAVAILABLE ${SHA} queued https://x/runs/1`);
  r = await unavailable({ ghFail: true });
  assert.equal(r.line, `CI_UNAVAILABLE ${SHA} gh HTTP_502:_Bad_Gateway`);
});

test('時限內沒跑完：CI_PENDING exit 75、不刪 ci 分支；重跑時找到同一個 run 接著等', async () => {
  const { calls, deps } = fakes({ runs: [[run(3)]], views: [view([job('in_progress', null)], { url: 'https://x/runs/3' })] });
  const result = await ciRun(parseArgs(['--timeout', '60'], {}), deps);
  assert.deepEqual(result, { line: `CI_PENDING ${SHA} https://x/runs/3`, code: CI_PENDING_EXIT });
  assert.ok(!calls.git.some(c => c.includes('--delete')), 'pending 時留著 ci 分支，重跑才找得到 run');
});

// #810：真實 run 47418604414 的 `gh run view --log-failed`（上游 Matt、pstack 漂移；job／step／時間戳前綴照原樣，第一行有 BOM）。
const UPSTREAM_DRIFT_LOG = [
  'checks\tChecks on upstream main\t\uFEFF2026-12-04T20:26:39.0855367Z ##[group]Run bin/check --upstream',
  'checks\tChecks on upstream main\t2026-12-04T20:26:39.0855916Z \x1b[36;1mbin/check --upstream\x1b[0m',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5164701Z WARN Matt HEAD 72188b29f453 不是 matt-skills.txt 的 pin 58af1d77d729；驗證後更新 pin',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5286306Z error: patch failed: SKILL.md:25',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5291300Z OVERLAY_FAILED grilling：/home/runner/work/ron-skills/ron-skills/overlays/grilling.patch 無法套用在目前的 Matt 版本，請重做補丁',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5736231Z WARN pstack HEAD dc94ac8e8254 不是 pstack-skills.txt 的 pin 0bd986baf139；驗證後更新 pin',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5839195Z NEW pstack no-prose（上游新增；在 pstack-skills.txt 加入或以 -no-prose 略過）',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.6542374Z WIN_SKIP 不在 WSL 或沒有 /mnt/c，略過 Windows 目標',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.6627625Z CHECK_FAIL bin/sync-skills --check',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.6840172Z ##[error]Process completed with exit code 1.',
].join('\n');
const DRIFT_LINES = [
  'OVERLAY_FAILED grilling：/home/runner/work/ron-skills/ron-skills/overlays/grilling.patch 無法套用在目前的 Matt 版本，請重做補丁',
  'NEW pstack no-prose（上游新增；在 pstack-skills.txt 加入或以 -no-prose 略過）',
];

test('upstreamDriftLines／Names（#810）：從 gh --log-failed 取出 OVERLAY_FAILED、NEW、MISSING 行並去掉前綴；本機 log 沒有前綴也認得', () => {
  assert.deepEqual(upstreamDriftLines(UPSTREAM_DRIFT_LOG), DRIFT_LINES);
  assert.deepEqual(upstreamDriftNames(UPSTREAM_DRIFT_LOG), ['grilling.patch', 'pstack:no-prose']);
  const local = `${DRIFT_LINES.join('\n')}\nMISSING Matt engineering/old（上游已移除或改名，請更新 matt-skills.txt）\nNEW Matt engineering/new（上游新增；在 matt-skills.txt 加入或以 -engineering/new 略過）\nCHECK_FAIL bin/sync-skills --check\n`;
  assert.deepEqual(upstreamDriftNames(local), ['grilling.patch', 'pstack:no-prose', 'matt:engineering/old(removed)', 'matt:engineering/new']);
  // 不是上游漂移：本機上游不在 pin 的 OVERLAY_FAILED（先對齊 pin）、checkout 不在、一般失敗。
  assert.deepEqual(upstreamDriftLines('OVERLAY_FAILED grilling：/r/overlays/grilling.patch 無法套用在本機 Matt HEAD；本機上游不在 pin\nMISSING pstack checkout：/x（git clone 後再同步）\nCHECK_FAIL node --test x'), []);
});

test('CI_FAIL（#810）：從 gh run view --log-failed 取出上游漂移行放在 drift（main 印在 CI_FAIL 之前）；讀不到 log 或沒有漂移行時照舊', async () => {
  const failed = job('completed', 'failure', [{ name: 'Checks on upstream main', conclusion: 'failure' }]);
  const done = { status: 'completed', conclusion: 'failure' };
  const drift = fakes({ runs: [[run(47418604414)]], views: [view([failed], done)], failedLog: { status: 0, stdout: UPSTREAM_DRIFT_LOG, stderr: '' } });
  const result = await ciRun(parseArgs(['--ref', 'feature/x'], {}), drift.deps);
  assert.deepEqual(result, { line: `CI_FAIL ${SHA} https://x/runs/1 Checks_on_upstream_main`, code: 1, drift: DRIFT_LINES });
  assert.ok(drift.calls.gh.includes('run view 47418604414 --log-failed'));
  const noLog = fakes({ runs: [[run(7)]], views: [view([failed], done)] });
  assert.deepEqual(await ciRun(parseArgs(['--ref', 'feature/x'], {}), noLog.deps), { line: `CI_FAIL ${SHA} https://x/runs/1 Checks_on_upstream_main`, code: 1 });
  const plain = fakes({ runs: [[run(7)]], views: [view([failed], done)], failedLog: { status: 0, stdout: 'checks\tTests\t2026-12-04T00:00:00Z ✖ some test\n', stderr: '' } });
  assert.deepEqual(await ciRun(parseArgs(['--ref', 'feature/x'], {}), plain.deps), { line: `CI_FAIL ${SHA} https://x/runs/1 Checks_on_upstream_main`, code: 1 });
});
