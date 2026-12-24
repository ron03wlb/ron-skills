// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ciRun, jobVerdict, parseArgs, reusableRun, runVerdict, upstreamDriftLines, upstreamDriftNames, CI_PENDING_EXIT, CI_UNAVAILABLE_EXIT } from './ci-run.mjs';

const SHA = 'a'.repeat(40);
const job = (status, conclusion, steps = [{ name: 'Checks on upstream main', conclusion }]) =>
  ({ name: 'checks', status, conclusion, steps, startedAt: '2026-11-26T00:00:00Z', completedAt: '2026-11-26T00:04:30Z' });

/**
 * 假的 gh／git 與時鐘：runs 是 `gh run list` 依序回的陣列（用完停在最後一個），views 是 `gh run view` 依序回的物件。
 * 每次 sleep 前進 pollMs；記下呼叫過的 git 參數。dispatch 是 `gh workflow run` 的結果；`gh run cancel` 一律成功（都不佔用 views）。
 */
function fakes({ runs = [[]], views = [], push = { status: 0, stdout: '', stderr: '' }, remote = `${SHA}\trefs/heads/ci/x\n`, ghFail = false, failedLog, logAfterDone = false, annotations, dispatch = { status: 0, stdout: '', stderr: '' } } = {}) {
  let clock = Date.parse('2026-11-26T00:00:00Z');
  const calls = { git: [], gh: [] };
  let r = 0, v = 0, lastView;
  const gh = args => {
    calls.gh.push(args.join(' '));
    if (ghFail) return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    // logAfterDone：照真的 gh，run 還沒結束（最後讀到的 view 不是 completed）時 --log-failed 只回「still in progress」。
    if (args.includes('--log-failed')) {
      if (logAfterDone && lastView?.status !== 'completed') return { status: 1, stdout: '', stderr: `run ${args[2]} is still in progress; logs will be available when it is complete` };
      return failedLog ?? { status: 1, stdout: '', stderr: 'log not found' };
    }
    if (args[0] === 'workflow') return dispatch;
    // annotations：`gh api …/check-runs/<job id>/annotations` 的回應；沒給時讀不到。
    if (args[0] === 'api') return annotations ? { status: 0, stdout: JSON.stringify(annotations), stderr: '' } : { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    if (args[1] === 'cancel') return { status: 0, stdout: '', stderr: '' };
    if (args[1] === 'list') return { status: 0, stdout: JSON.stringify(runs[Math.min(r++, runs.length - 1)]), stderr: '' };
    lastView = views[Math.min(v++, views.length - 1)];
    return { status: 0, stdout: JSON.stringify(lastView), stderr: '' };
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

// #857：macOS job（checks-macos）只在 pull_request、schedule、workflow_dispatch 跑；要求多個 job 時每一個都 success 才算過。
const macos = (status, conclusion, steps = [{ name: 'Checks on upstream main', conclusion }]) =>
  ({ ...job(status, conclusion, steps), name: 'checks-macos', completedAt: '2026-11-26T00:10:00Z' });
const BOTH = ['checks', 'checks-macos'];

test('runVerdict（#857）：要求的 job 都 success 才 pass；一個失敗就 fail 並標出 job；skipped 或缺席不算通過；單一 job 與 jobVerdict 相同', () => {
  const done = { status: 'completed', conclusion: 'success' };
  const running = { status: 'in_progress', conclusion: null };
  assert.deepEqual(runVerdict([job('completed', 'success'), macos('completed', 'success')], done, BOTH), { state: 'pass', detail: '600s' }, '秒數取最長的 job');
  assert.deepEqual(runVerdict([job('completed', 'success'), macos('completed', 'failure')], { status: 'completed', conclusion: 'failure' }, BOTH),
    { state: 'fail', detail: 'checks-macos:Checks_on_upstream_main' }, 'Linux 過、macOS 失敗');
  assert.deepEqual(runVerdict([job('completed', 'failure'), macos('in_progress', null)], running, BOTH),
    { state: 'fail', detail: 'checks:Checks_on_upstream_main' }, 'Linux 失敗時不等 macOS');
  assert.deepEqual(runVerdict([job('completed', 'success'), macos('in_progress', null)], running, BOTH), { state: 'pending', detail: 'checks-macos:in_progress' });
  assert.deepEqual(runVerdict([job('completed', 'success'), macos('completed', 'skipped', [])], done, BOTH),
    { state: 'fail', detail: 'checks-macos:skipped' }, 'push 觸發的 run：macOS job 被 if 跳過，不能當成通過');
  assert.deepEqual(runVerdict([job('in_progress', null), macos('completed', 'skipped', [])], running, BOTH).state, 'fail', 'skipped 不必等 Linux 跑完');
  assert.deepEqual(runVerdict([job('completed', 'success')], done, BOTH), { state: 'fail', detail: 'checks-macos:missing' }, 'run 結束卻沒有這個 job');
  assert.equal(runVerdict([job('completed', 'success')], running, BOTH).state, 'pending', 'run 還沒結束：job 可能還沒出現');
  assert.deepEqual(runVerdict([job('completed', 'success'), macos('completed', 'cancelled')], { status: 'completed', conclusion: 'cancelled' }, BOTH),
    { state: 'unavailable', detail: 'checks-macos:cancelled' });
  assert.deepEqual(runVerdict([], { status: 'completed', conclusion: 'startup_failure' }, BOTH), { state: 'unavailable', detail: 'checks:startup_failure' }, '一個要求的 job 都沒有：照 jobVerdict');
  // 單一 job：結果與 jobVerdict 一字不差（bin/check 的呼叫不受影響）。
  assert.deepEqual(runVerdict([job('completed', 'success'), macos('completed', 'skipped', [])], done, ['checks']), { state: 'pass', detail: '270s' });
  assert.deepEqual(runVerdict([], { status: 'completed', conclusion: 'failure' }, ['checks']), { state: 'unavailable', detail: 'no-job failure' });
  assert.deepEqual(runVerdict([macos('completed', 'skipped', [])], done, ['checks-macos']), { state: 'unavailable', detail: 'no-steps skipped' });
});

test('parseArgs（#857）：--job 可列多個（逗號分隔），--dispatch 是沒有值的旗標', () => {
  const o = parseArgs(['abc', '--job', 'checks,checks-macos', '--dispatch', '--ref', 'pilot/stage-9'], {});
  assert.equal(o.job, 'checks,checks-macos'); assert.equal(o.dispatch, true); assert.equal(o.ref, 'pilot/stage-9'); assert.equal(o.rev, 'abc');
  assert.equal(parseArgs([], {}).dispatch, undefined);
  assert.match(parseArgs(['--job', 'checks,']).error, /--job/);
  assert.match(parseArgs(['--job', ',checks']).error, /--job/);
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
  // retro spay2 7a7eb272#1：本機 pre-push hook 擋下時帶出它的原因行，不是 git 的末行
  r = await unavailable({ push: { status: 1, stdout: '', stderr: 'PUSH_IDENTITY_BLOCKED refs/heads/ci/x 1 筆\n做法\nerror: failed to push some refs' } });
  assert.match(r.line, /^CI_UNAVAILABLE \w+ push PUSH_IDENTITY_BLOCKED_refs\/heads\/ci\/x_1_筆$/);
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

// #857：Stage 的 Regression 要加跑 macOS 時，pilot-land 以 `--job checks,checks-macos --dispatch` 呼叫。
const DISPATCH = ['--ref', 'pilot/stage-9', '--job', 'checks,checks-macos', '--dispatch'];
const dispatched = (id, extra = {}) => run(id, { event: 'workflow_dispatch', headBranch: 'pilot/stage-9', ...extra });
const bothDone = (linux, mac, conclusion = 'success') => view([job('completed', linux), macos('completed', mac)], { status: 'completed', conclusion, url: 'https://x/runs/2' });

test('--dispatch（#857）：SHA 上 push 觸發的 run（checks-macos skipped）不算現成的 run；push 後以 gh workflow run 觸發，兩個 job 都過才 CI_PASS', async () => {
  // run 1 是同一個 SHA 的 push run（Linux 已過、macOS 被 if 跳過）；dispatch 之後才出現 run 2。
  const { calls, deps } = fakes({
    runs: [[run(1, { status: 'completed', conclusion: 'success' })], [run(1, { status: 'completed', conclusion: 'success' }), dispatched(2)]],
    views: [view([job('completed', 'success'), macos('in_progress', null)], { url: 'https://x/runs/2' }), bothDone('success', 'success')],
  });
  const result = await ciRun(parseArgs(DISPATCH, {}), deps);
  assert.deepEqual(result, { line: `CI_PASS ${SHA} https://x/runs/2 600s`, code: 0 });
  assert.ok(!calls.gh.some(c => c.startsWith('run view 1 ')), `push 的 run 不讀也不採用：${calls.gh.join('｜')}`);
  const order = [...calls.git.map(c => `git ${c}`), ...calls.gh.map(c => `gh ${c}`)];
  assert.ok(order.includes(`git push -q origin ${SHA}:refs/heads/pilot/stage-9`), 'dispatch 的 ref 要先在遠端');
  assert.equal(calls.gh.filter(c => c === 'workflow run checks.yml --ref pilot/stage-9').length, 1, calls.gh.join('｜'));
  assert.ok(calls.git.includes('push -q origin --delete pilot/stage-9'), '有結論後照舊刪掉一次性分支');
});

test('--job 列了 checks-macos 卻沒有 --dispatch：push 的 run 裡它是 skipped，印 CI_FAIL，不是 CI_PASS', async () => {
  const skipped = view([job('completed', 'success'), macos('completed', 'skipped', [])], { status: 'completed', conclusion: 'success' });
  const { deps } = fakes({ runs: [[run(1, { status: 'completed', conclusion: 'success' })]], views: [skipped] });
  assert.deepEqual(await ciRun(parseArgs(['--job', 'checks,checks-macos'], {}), deps), { line: `CI_FAIL ${SHA} https://x/runs/1 checks-macos:skipped`, code: 1 });
});

test('--dispatch：Linux 過、macOS 失敗印 CI_FAIL 並標出 job；dispatch 的 run 裡 macOS 仍 skipped 或缺席也是 CI_FAIL', async () => {
  const failing = async v => (await ciRun(parseArgs(DISPATCH, {}), fakes({ runs: [[dispatched(2)]], views: [v] }).deps));
  assert.deepEqual(await failing(bothDone('success', 'failure', 'failure')), { line: `CI_FAIL ${SHA} https://x/runs/2 checks-macos:Checks_on_upstream_main`, code: 1 });
  const done = { status: 'completed', conclusion: 'success', url: 'https://x/runs/2' };
  assert.deepEqual(await failing(view([job('completed', 'success'), macos('completed', 'skipped', [])], done)), { line: `CI_FAIL ${SHA} https://x/runs/2 checks-macos:skipped`, code: 1 });
  assert.deepEqual(await failing(view([job('completed', 'success')], done)), { line: `CI_FAIL ${SHA} https://x/runs/2 checks-macos:missing`, code: 1 });
});

test('--dispatch：Linux 過、macOS 還在跑到時限印 CI_PENDING；重跑找到同一個 dispatch run，不再 push 也不再觸發', async () => {
  const waiting = view([job('completed', 'success'), macos('in_progress', null)], { url: 'https://x/runs/2' });
  const first = fakes({ runs: [[dispatched(2)]], views: [waiting] });
  assert.deepEqual(await ciRun(parseArgs([...DISPATCH, '--timeout', '60'], {}), first.deps), { line: `CI_PENDING ${SHA} https://x/runs/2`, code: CI_PENDING_EXIT });
  assert.ok(!first.calls.git.some(c => c.includes('--delete')), 'pending 時留著分支');
  const again = fakes({ runs: [[run(1), dispatched(2)]], views: [bothDone('success', 'success')] });
  assert.deepEqual(await ciRun(parseArgs(DISPATCH, {}), again.deps), { line: `CI_PASS ${SHA} https://x/runs/2 600s`, code: 0 });
  assert.ok(!again.calls.git.some(c => c.startsWith('push -q origin a')), '已有 dispatch run：不 push');
  assert.ok(!again.calls.gh.some(c => c.startsWith('workflow run')), '已有 dispatch run：不再觸發（macOS 10 倍計費）');
});

test('--dispatch：Linux 失敗時不等 macOS，印 CI_FAIL 並取消還在跑的 run；沒有 --dispatch 時不取消別人的 run', async () => {
  const linuxFailed = view([job('completed', 'failure'), macos('in_progress', null)], { url: 'https://x/runs/2' });
  const mine = fakes({ runs: [[dispatched(2)]], views: [linuxFailed] });
  assert.deepEqual(await ciRun(parseArgs(DISPATCH, {}), mine.deps), { line: `CI_FAIL ${SHA} https://x/runs/2 checks:Checks_on_upstream_main`, code: 1 });
  assert.ok(mine.calls.gh.includes('run cancel 2'), mine.calls.gh.join('｜'));
  const shared = fakes({ runs: [[run(2, { event: 'pull_request' })]], views: [linuxFailed] });
  assert.equal((await ciRun(parseArgs(['--job', 'checks,checks-macos'], {}), shared.deps)).code, 1);
  assert.ok(!shared.calls.gh.some(c => c.startsWith('run cancel')), 'PR 的 run 不是 ci-run 觸發的');
});

test('--dispatch 的 CI 不可用：gh workflow run 失敗、macOS job 被取消、macOS 排隊過久都印 CI_UNAVAILABLE exit 76，不退回只看 Linux', async () => {
  let r = await ciRun(parseArgs(DISPATCH, {}), fakes({ dispatch: { status: 1, stdout: '', stderr: 'could not create workflow dispatch event: HTTP 422: Workflow does not have workflow_dispatch trigger' } }).deps);
  assert.equal(r.code, CI_UNAVAILABLE_EXIT); assert.match(r.line, new RegExp(`^CI_UNAVAILABLE ${SHA} dispatch could_not_create_workflow_dispatch_event`));
  r = await ciRun(parseArgs(DISPATCH, {}), fakes({ runs: [[dispatched(2)]], views: [bothDone('success', 'cancelled', 'cancelled')] }).deps);
  assert.deepEqual(r, { line: `CI_UNAVAILABLE ${SHA} checks-macos:cancelled https://x/runs/2`, code: CI_UNAVAILABLE_EXIT });
  const queued = fakes({ runs: [[dispatched(2)]], views: [view([job('completed', 'success'), macos('queued', null, [])], { url: 'https://x/runs/2' })] });
  r = await ciRun(parseArgs([...DISPATCH, '--timeout', '9999', '--queue-timeout', '60'], {}), queued.deps);
  assert.deepEqual(r, { line: `CI_UNAVAILABLE ${SHA} checks-macos:queued https://x/runs/2`, code: CI_UNAVAILABLE_EXIT });
  assert.ok(queued.calls.gh.includes('run cancel 2'), '放棄等待時取消，macOS job 之後才接單也不白跑');
});

// #989：真實 run 51087999006（checks success、checks-macos cancelled、0 個 step）的 job 與 annotations。
const NOT_ACQUIRED = [
  { path: '.github', annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' },
  { path: '.github', annotation_level: 'notice', message: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.' },
];
const MACOS_JOB_ID = 157750219994;
const unstarted = (conclusion = 'cancelled') => ({ ...macos('completed', conclusion, []), databaseId: MACOS_JOB_ID });
const unacquired = async (jobs, annotations, { args = DISPATCH, status = 'completed' } = {}) => {
  const { calls, deps } = fakes({ runs: [[dispatched(2)]], views: [view(jobs, { status, conclusion: status === 'completed' ? 'failure' : null, url: 'https://x/runs/2' })], annotations });
  return { calls, ...(await ciRun(parseArgs(args, {}), deps)) };
};

test('#989：checks 通過、checks-macos 沒取得 runner：原因是 checks-macos:runner-not-acquired，仍是 CI_UNAVAILABLE exit 76（pilot-land 照舊退回本機）', async () => {
  for (const conclusion of ['cancelled', 'failure']) {
    const r = await unacquired([job('completed', 'success'), unstarted(conclusion)], NOT_ACQUIRED);
    assert.equal(r.line, `CI_UNAVAILABLE ${SHA} checks-macos:runner-not-acquired https://x/runs/2`, conclusion);
    assert.equal(r.code, CI_UNAVAILABLE_EXIT);
    assert.ok(r.calls.gh.includes(`api repos/{owner}/{repo}/check-runs/${MACOS_JOB_ID}/annotations`));
  }
});

test('#989：人工取消、annotations 讀不到、取得 runner 後取消、checks 沒通過或還沒結束：原因照舊', async () => {
  const passed = job('completed', 'success');
  const NOTICE_ONLY = [{ annotation_level: 'notice', message: NOT_ACQUIRED[0].message }];
  const MANUAL = [{ annotation_level: 'failure', message: 'The run was canceled by @someone.' }];
  for (const [name, jobs, annotations, detail, options] of [
    ['排隊中被人工取消', [passed, unstarted()], MANUAL, 'checks-macos:cancelled'],
    ['沒有 annotation', [passed, unstarted()], [], 'checks-macos:cancelled'],
    ['只有 notice 級', [passed, unstarted()], NOTICE_ONLY, 'checks-macos:cancelled'],
    ['annotations 讀不到', [passed, unstarted()], undefined, 'checks-macos:cancelled'],
    ['annotations 不是陣列', [passed, unstarted()], { message: 'Not Found' }, 'checks-macos:cancelled'],
    ['取得 runner 後取消', [passed, { ...macos('completed', 'cancelled'), databaseId: MACOS_JOB_ID }], NOT_ACQUIRED, 'checks-macos:cancelled'],
    ['checks 被取消', [job('completed', 'cancelled'), unstarted()], NOT_ACQUIRED, 'checks:cancelled'],
    ['checks 還在跑', [job('in_progress', null), unstarted()], NOT_ACQUIRED, 'checks-macos:cancelled', { status: 'in_progress' }],
    ['只要求一個 job', [passed, unstarted()], NOT_ACQUIRED, 'cancelled', { args: ['--ref', 'pilot/stage-9', '--job', 'checks-macos', '--dispatch'] }],
  ]) {
    const r = await unacquired(jobs, annotations, options);
    assert.equal(r.line, `CI_UNAVAILABLE ${SHA} ${detail} https://x/runs/2`, name);
    assert.equal(r.code, CI_UNAVAILABLE_EXIT, name);
  }
  const failed = await unacquired([job('completed', 'failure'), unstarted()], NOT_ACQUIRED);
  assert.equal(failed.line, `CI_FAIL ${SHA} https://x/runs/2 checks:Checks_on_upstream_main`);
  const macosFailed = await unacquired([passed, macos('completed', 'failure')], NOT_ACQUIRED);
  assert.equal(macosFailed.line, `CI_FAIL ${SHA} https://x/runs/2 checks-macos:Checks_on_upstream_main`);
});

// #857 review：同一個 SHA 上可以有別的 workflow_dispatch run（真實例子：每天從 main 觸發的那一個）。
test('--dispatch：只認自己那條 --ref 上的 dispatch run，多個時取最早的（重跑接同一個）；別條分支的 dispatch run 不採用也不取消', async () => {
  const foreign = dispatched(11, { headBranch: 'main', createdAt: '2026-11-26T00:05:00Z' });
  const linuxFailed = view([job('completed', 'failure'), macos('in_progress', null)], { url: 'https://x/runs/10' });
  const mine = fakes({ runs: [[foreign, dispatched(10)]], views: [linuxFailed, view([job('completed', 'failure'), macos('completed', 'cancelled')], { status: 'completed', conclusion: 'cancelled', url: 'https://x/runs/10' })] });
  assert.equal((await ciRun(parseArgs(DISPATCH, {}), mine.deps)).line, `CI_FAIL ${SHA} https://x/runs/10 checks:Checks_on_upstream_main`);
  assert.ok(!mine.calls.gh.some(c => / 11( |$)/.test(c)), `別條分支的 run 11 不讀、不取消：${mine.calls.gh.join('｜')}`);
  assert.ok(mine.calls.gh.includes('run cancel 10'));
  // 只有別條分支的 dispatch run：當成沒有，照常 push 並觸發自己的。
  const none = fakes({ runs: [[foreign], [foreign, dispatched(10)]], views: [bothDone('success', 'success')] });
  assert.equal((await ciRun(parseArgs(DISPATCH, {}), none.deps)).code, 0);
  assert.ok(none.calls.gh.includes('workflow run checks.yml --ref pilot/stage-9'));
  // 自己那條分支上有兩個（第一次回報 pending 的是 10，之後才多出 11）：仍接 10。
  const later = dispatched(11, { createdAt: '2026-11-26T00:05:00Z' });
  const two = fakes({ runs: [[later, dispatched(10)]], views: [view([job('completed', 'success'), macos('in_progress', null)], { url: 'https://x/runs/10' })] });
  assert.deepEqual(await ciRun(parseArgs([...DISPATCH, '--timeout', '60'], {}), two.deps), { line: `CI_PENDING ${SHA} https://x/runs/10`, code: CI_PENDING_EXIT });
  assert.ok(!two.calls.gh.some(c => c.startsWith('run view 11 ')), two.calls.gh.join('｜'));
});

test('--dispatch 的 --ref 不是一次性分支（ci/、pilot/stage-<key>）：run 不一定是 ci-run 觸發的，不取消', async () => {
  const linuxFailed = view([job('completed', 'failure'), macos('in_progress', null)], { url: 'https://x/runs/2' });
  const { calls, deps } = fakes({ runs: [[dispatched(2, { headBranch: 'feature/x' })]], views: [linuxFailed] });
  assert.equal((await ciRun(parseArgs(['--ref', 'feature/x', '--job', 'checks,checks-macos', '--dispatch'], {}), deps)).code, 1);
  assert.ok(!calls.gh.some(c => c.startsWith('run cancel')), calls.gh.join('｜'));
});

test('--dispatch：Linux 先失敗時取消 run、等它結束才讀 --log-failed（run 沒結束時 gh 不給 log），上游漂移行照樣放進 drift；等不到結束就照舊只有 CI_FAIL', async () => {
  const linuxFailed = view([job('completed', 'failure'), macos('in_progress', null)], { url: 'https://x/runs/2' });
  const settled = view([job('completed', 'failure'), macos('completed', 'cancelled')], { status: 'completed', conclusion: 'cancelled', url: 'https://x/runs/2' });
  const log = { status: 0, stdout: UPSTREAM_DRIFT_LOG, stderr: '' };
  const ok = fakes({ runs: [[dispatched(2)]], views: [linuxFailed, linuxFailed, settled], failedLog: log, logAfterDone: true });
  assert.deepEqual(await ciRun(parseArgs(DISPATCH, {}), ok.deps), { line: `CI_FAIL ${SHA} https://x/runs/2 checks:Checks_on_upstream_main`, code: 1, drift: DRIFT_LINES });
  assert.ok(ok.calls.gh.indexOf('run cancel 2') < ok.calls.gh.indexOf('run view 2 --log-failed'), ok.calls.gh.join('｜'));
  assert.equal(ok.calls.gh.filter(c => c === 'run cancel 2').length, 1);
  // 取消後一直沒結束：等到上限就照舊印 CI_FAIL（沒有 drift），不卡住。
  const stuck = fakes({ runs: [[dispatched(2)]], views: [linuxFailed], failedLog: log, logAfterDone: true });
  assert.deepEqual(await ciRun(parseArgs(DISPATCH, {}), stuck.deps), { line: `CI_FAIL ${SHA} https://x/runs/2 checks:Checks_on_upstream_main`, code: 1 });
  assert.ok(stuck.calls.gh.filter(c => c.startsWith('run view 2 --json')).length <= 12, '等待有上限');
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

// 沿用：staged SHA 沒有自己的 run、但內容（tree）與歷史裡的某個 commit 相同，而那個 commit 的完整檢查剛通過時，不再跑一次。
// 預設情境是「全部條件成立」；每個案例只改壞一項，結果都要是不沿用（reason），不能拋錯、也不能當成通過。
const HEAD = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const TREE = 'd'.repeat(40);
const OLD = 'f'.repeat(40);
const NOW = Date.parse('2026-12-23T06:00:00Z');
const REUSE = { sha: SHA, since: TIP, base: 'origin/main', workflow: 'checks.yml', names: ['checks'], maxAgeSec: 7200 };
const apiRun = (extra = {}) => ({ id: 9, head_sha: HEAD, event: 'push', path: '.github/workflows/checks.yml', status: 'completed', conclusion: 'success', run_attempt: 1, html_url: 'https://x/runs/9',
  repository: { full_name: 'o/r' }, head_repository: { full_name: 'o/r' }, ...extra });
const apiJob = (extra = {}) => ({ name: 'checks', head_sha: HEAD, status: 'completed', conclusion: 'success', started_at: '2026-12-23T05:30:00Z', completed_at: '2026-12-23T05:38:00Z',
  steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Checks on upstream main', conclusion: 'success' }], ...extra });
const ok = stdout => ({ status: 0, stdout, stderr: '' });
function reuseDeps({ runs = [apiRun()], total, jobs = [apiJob()], headTree = TREE, seen = ['a.mjs', 'b.mjs'], seenNow = seen, origin = 'git@github.com:o/r.git', failApi, body } = {}) {
  const calls = [];
  const gh = args => {
    calls.push(args.join(' '));
    const kind = /\/jobs\?/.test(args[1]) ? 'jobs' : 'runs';
    if (failApi === kind) return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    if (body !== undefined) return ok(body);
    return ok(JSON.stringify(kind === 'jobs' ? { total_count: jobs.length, jobs } : { total_count: total ?? runs.length, workflow_runs: runs }));
  };
  const git = args => {
    if (args[0] === 'rev-parse') return ok(`${TREE}\n`);
    if (args[0] === 'log') return ok(`${SHA} ${TREE}\n${HEAD} ${headTree}\n`);
    // 主分支現在是 origin/main，檢查開始時是 OLD；merge-base 以 `<主分支>|<rev>` 表示，diff 依它回變更檔。staged SHA 的變更檔固定是 a.mjs。
    if (args[0] === 'rev-list') { assert.ok(args.includes('--before=2026-12-23T05:30:00Z')); return ok(`${OLD}\n`); }
    if (args[0] === 'merge-base') return ok(`${args[1]}|${args[2]}\n`);
    if (args[0] === 'diff') return ok(({ [`origin/main|${SHA}`]: ['a.mjs'], [`origin/main|${HEAD}`]: seenNow, [`${OLD}|${HEAD}`]: seen })[args[4]].join('\0'));
    if (args[0] === 'remote') return ok(`${origin}\n`);
    throw new Error(`沒料到的 git ${args.join(' ')}`);
  };
  return { calls, gh, git, now: () => NOW };
}

test('reusableRun：內容相同、完整檢查都 success、夠新：傳回 tree、來源 commit、run URL 與檢查開始時間', () => {
  const want = { tree: TREE, head: HEAD, url: 'https://x/runs/9', at: '2026-12-23T05:30:00Z' };
  assert.deepEqual(reusableRun(REUSE, reuseDeps()), want);
  assert.deepEqual(reusableRun(REUSE, reuseDeps({ runs: [apiRun({ event: 'workflow_dispatch' })], origin: 'https://github.com/O/R' })), want);
});

const macosJob = extra => apiJob({ name: 'checks-macos', ...extra });
for (const [reason, name, broken, options = {}] of [
  ['no-same-tree', 'tree 不同', { headTree: 'e'.repeat(40) }],
  ['base-diff-differs', '來源檢查開始時相對主分支的變更檔少了一個（依變更檔挑的步驟沒跑到）', { seen: ['b.mjs'], seenNow: ['a.mjs'] }],
  ['base-diff-differs', '來源相對現在主分支的變更檔少了一個', { seen: ['a.mjs'], seenNow: [] }],
  ['no-run', '沒有 run', { runs: [] }],
  ['run-failure', 'run 失敗', { runs: [apiRun({ conclusion: 'failure' })] }],
  ['run-cancelled', 'run 被取消', { runs: [apiRun({ conclusion: 'cancelled' })] }],
  ['run-skipped', 'run 是 skipped', { runs: [apiRun({ conclusion: 'skipped' })] }],
  ['run-neutral', 'run 是 neutral', { runs: [apiRun({ conclusion: 'neutral' })] }],
  ['run-in_progress', 'run 還在跑', { runs: [apiRun({ status: 'in_progress', conclusion: null })] }],
  ['run-retried', '重跑後才通過（前一次可能就是檢查沒過）', { runs: [apiRun({ run_attempt: 2 })] }],
  ['jobs-incomplete', 'job 沒過但 step 都是 success', { jobs: [apiJob({ conclusion: 'failure' })] }],
  ['jobs-incomplete', '同名的 job 有兩個', { jobs: [apiJob(), apiJob()] }],
  ['run-in_progress', 'run 還在跑但已有 conclusion', { runs: [apiRun({ status: 'in_progress' })] }],
  ['run-failure', '有一個成功、另一個失敗的 run', { runs: [apiRun(), apiRun({ id: 10, conclusion: 'failure' })] }],
  ['gh-incomplete', 'run 太多，一頁看不完', { total: 101 }],
  ['no-eligible-run', 'pull_request 的 run（跑的是合併 ref，tree 不一定相同）', { runs: [apiRun({ event: 'pull_request' })] }],
  ['no-eligible-run', 'schedule 的 run', { runs: [apiRun({ event: 'schedule' })] }],
  ['no-eligible-run', '別的 workflow', { runs: [apiRun({ path: '.github/workflows/light-checks.yml' })] }],
  ['no-eligible-run', 'head SHA 不是那個 commit', { runs: [apiRun({ head_sha: TIP })] }],
  ['no-eligible-run', 'fork 的 run', { runs: [apiRun({ head_repository: { full_name: 'x/r' } })] }],
  ['no-eligible-run', 'gh 解析到的不是 origin', { origin: 'git@github.com:x/r.git' }],
  ['jobs-incomplete', '要求的 job 不在', { jobs: [apiJob({ name: 'lint' })] }],
  ['jobs-incomplete', '缺一個要求的 job', {}, { names: ['checks', 'checks-macos'] }],
  ['jobs-incomplete', '一個要求的 job 是 skipped', { jobs: [apiJob(), macosJob({ conclusion: 'skipped', steps: [] })] }, { names: ['checks', 'checks-macos'] }],
  ['jobs-incomplete', 'job 是 skipped', { jobs: [apiJob({ conclusion: 'skipped', steps: [] })] }],
  ['jobs-incomplete', 'job success 但沒有 step', { jobs: [apiJob({ steps: [] })] }],
  ['jobs-incomplete', '有 step 被跳過（只跑了一部分）', { jobs: [apiJob({ steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Checks on upstream main', conclusion: 'skipped' }] })] }],
  ['jobs-incomplete', 'job 的 head SHA 不同', { jobs: [apiJob({ head_sha: TIP })] }],
  ['too-old', '超過時限（以開始時間算）', { jobs: [apiJob({ started_at: '2026-12-23T03:59:59Z' })] }],
  ['too-old', '開始時間在未來', { jobs: [apiJob({ started_at: '2026-12-23T06:00:01Z' })] }],
  ['too-old', '沒有開始時間', { jobs: [apiJob({ started_at: null })] }],
  ['gh-failed', '查 run 失敗', { failApi: 'runs' }],
  ['gh-failed', '查 job 失敗', { failApi: 'jobs' }],
  ['gh-bad-json', '回應不是 JSON', { body: '<html>' }],
  ['gh-incomplete', '回應形狀不對', { body: '{}' }],
  ['gh-incomplete', '回應是 null', { body: 'null' }],
]) {
  test(`reusableRun：${name}：不沿用`, () => {
    const result = reusableRun({ ...REUSE, ...options }, reuseDeps(broken));
    assert.deepEqual(Object.keys(result), ['reason'], JSON.stringify(result));
    assert.equal(result.reason.split(' ')[0], reason);
  });
}

test('reusableRun：要求兩個 job 都 success 時沿用，時間取較早開始的', () => {
  const jobs = [apiJob({ started_at: '2026-12-23T05:40:00Z' }), macosJob()];
  assert.equal(reusableRun({ ...REUSE, names: ['checks', 'checks-macos'] }, reuseDeps({ jobs })).at, '2026-12-23T05:30:00Z');
});

/** ciRun 用：staged SHA 自己的 run（gh run list／view）照 fakes，沿用的查詢（gh api、git log…）照 reuseDeps。 */
function combined(own, reuse) {
  const base = fakes(own);
  const from = reuseDeps(reuse);
  return { calls: base.calls, api: from.calls, deps: { ...base.deps, now: () => NOW,
    gh: args => (args[0] === 'api' ? from.gh(args) : base.deps.gh(args)),
    git: args => (['log', 'merge-base', 'remote', 'rev-list', 'diff'].includes(args[0]) || args.some(a => a.endsWith('^{tree}')) ? from.git(args) : base.deps.git(args)) } };
}
const REUSE_ARGS = ['--ref', 'pilot/stage-1', '--reuse-since', TIP, '--reuse-base', 'origin/main', '--reuse-max-age', '7200'];
const donePass = { runs: [[], [run(1)]], views: [view([job('completed', 'success')], { status: 'completed', conclusion: 'success' })] };

test('ciRun --reuse-since：可沿用時印 CI_REUSED（tree、來源 commit、run URL、時間），不 push；沒帶時不查', async () => {
  const reused = combined({}, {});
  assert.deepEqual(await ciRun(parseArgs(REUSE_ARGS, {}), reused.deps),
    { line: `CI_REUSED ${SHA} https://x/runs/9 tree ${TREE} from ${HEAD} checked 2026-12-23T05:30:00Z`, code: 0 });
  assert.ok(!reused.calls.git.some(c => c.startsWith('push')));
  const plain = combined(donePass, {});
  assert.match((await ciRun(parseArgs(['--ref', 'pilot/stage-1'], {}), plain.deps)).line, /^CI_PASS /);
  assert.deepEqual(plain.api, []);
});

test('ciRun --reuse-since：不能沿用時照舊 push、等自己的 run；staged SHA 已有 run 或查 run 失敗時不看沿用', async () => {
  const rerun = combined(donePass, { failApi: 'runs' });
  assert.match((await ciRun(parseArgs(REUSE_ARGS, {}), rerun.deps)).line, /^CI_PASS /);
  assert.ok(rerun.calls.git.includes(`push -q origin ${SHA}:refs/heads/pilot/stage-1`));
  const failed = job('completed', 'failure', [{ name: 'Checks on upstream main', conclusion: 'failure' }]);
  const own = combined({ runs: [[run(1)]], views: [view([failed], { status: 'completed', conclusion: 'failure' })] }, {});
  assert.match((await ciRun(parseArgs(REUSE_ARGS, {}), own.deps)).line, /^CI_FAIL /);
  assert.deepEqual(own.api, []);
  const blind = combined({ ghFail: true }, {});
  assert.match((await ciRun(parseArgs(REUSE_ARGS, {}), blind.deps)).line, /^CI_UNAVAILABLE /);
  assert.deepEqual(blind.api, []);
});

test('parseArgs：--reuse-since、--reuse-base、--reuse-max-age 要一起給', () => {
  const o = parseArgs(REUSE_ARGS, {});
  assert.equal(o.reuseSince, TIP); assert.equal(o.reuseBase, 'origin/main'); assert.equal(o.reuseMaxAgeSec, 7200);
  assert.match(parseArgs(['--reuse-since', TIP, '--reuse-base', 'x'], {}).error, /--reuse-max-age/);
  assert.match(parseArgs(['--reuse-max-age', '5'], {}).error, /--reuse-since/);
});
