// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mergeSample } from './test/fake-orca.mjs';
import { GH_SAMPLES } from './test/gh-samples.mjs';
import { checkResultLine, checksTimeoutReason, checksVerdict, failedLogLines, firstSentence, runsOnEveryPr, pickMergedPr, pickPr, rollupBucket, rollupChecks } from './land.mjs';
import { gateLoop, killGroup } from './test/gate-loop.mjs';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = new URL('./land.mjs', import.meta.url).pathname;
// 同 pilot-unbare.test.mjs：清掉 pre-commit 匯出的 GIT_*，否則 fixture 的 git 指令會寫進本 repo。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

// 假 gh 的輸出一律從真實樣本長出來（test/gh-samples.mjs；statusCheckRollup 取自真實 PR），替身不能自創 gh 沒有的欄位。

// statusCheckRollup 的 CheckRun 項目；`{ head, checks }` 是 PR 的 head 還停在別的 SHA 時那次查詢看到的結果。
const PASS = [{ status: 'COMPLETED', conclusion: 'SUCCESS' }];
const PENDING = [{ status: 'IN_PROGRESS', conclusion: '' }];
const FAIL = [{ status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/2/job/2' }];
const OLD_HEAD = 'cdaebee0000000000000000000000000000000000';
const CHECK_POLL = /^gh pr view \S+ --json headRefOid,statusCheckRollup/gm;

/**
 * bare remote、主 checkout（在 main）、feature 分支的 worktree，以及 PATH 上的假 gh、假 Orca。
 * 假 gh 的狀態存在 gh-state.json：`checks` 依序回應每次 `pr view --json headRefOid,statusCheckRollup`（`'none'` 是 CI 還沒登記，
 * `{ head, checks }` 是 PR 的 head 還沒更新到剛 push 的 SHA），最後一筆重複使用。
 * 假 gh 的 `pr merge` 真的在 remote 上做 --no-ff 合併；假 Orca 的 `worktree rm` 照真實行為把主 checkout 設成 bare、一起刪掉本機分支。
 * branchSelectorMissing：照 `orca-ide worktree create --branch` 開的 worktree，`branch:` 選擇器回 selector_not_found，只認 `path:`（#49）。
 * notOrcaWorktree：worktree 是 `git worktree add` 開的，Orca 不認得，任何選擇器都回 selector_not_found；`'dirty'` 時回之前先在 worktree 留一個未追蹤檔。
 * unstartedJobs：0 個 step 的 job id（帳務擋下，#132，樣本是 run 41164091250 的 job），missingJobs：jobs API 讀不到的 job id，
 * 其他 job 照有 step 的樣本；annotations 是那個 check run 的 annotations
 * （預設是 run 41164091250 的真實樣本，`'error'` 是讀不到）；visibility 是 `gh repo view --json visibility` 的值。
 * conflictStderr：合併因衝突被拒時假 gh 印的 stderr（預設是 PR #168 的舊訊息；gh 2.101.0 改了字樣，#899）；mergeRefusal：`pr merge` 一律先印這段 stderr 並 exit 1，不合併（非衝突的拒絕：分支保護、必要檢查沒過）。
 * required：目標分支 branch protection 的必要檢查名稱（#988），`[]` 是沒有保護，`'error'` 是讀不到，`'malformed'` 是回應沒有 protection，`'hang'` 是 30 秒才回應，物件是分支名稱 → 上述的值；prBase：PR 的 baseRefName（預設是 base），`checks` 的 `{ base, checks }` 只改那次查詢。
 * runInfo：run id → 那個 run 另外的欄位（event、path；預設是樣本的 pull_request）。
 * jobLogs：job id → `gh api …/actions/jobs/<id>/logs` 的全文（#859），沒列的 job 讀不到 log；prDiff：`gh pr diff <pr> --name-only` 印的檔，`'error'` 是查不到。
 */
function fixture(t, { seed = {}, mainMovesAtMerge = null, checks = [PASS], orcaFails = false, selfHosted = false, branchSelectorMissing = false, notOrcaWorktree = false, localCheckExit = 0, unstartedJobs = [], jobAttempts = {}, runStatuses = ['completed'], missingJobs = [], annotations = GH_SAMPLES['check-run-annotations'], visibility = 'PUBLIC', base = 'main', jobLogs = {}, runJobs = {}, prDiff = [], conflictStderr = 'GraphQL: Pull Request has merge conflicts', mergeRefusal = null, required = [], prBase = null, runInfo = {} } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'land-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const sh = (cwd, ...args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...env, ...IDENTITY } });
    assert.equal(result.status, 0, `git ${args.join(' ')}：${result.stderr}`);
    return result.stdout.trim();
  };
  const origin = join(temp, 'origin.git');
  const main = join(temp, 'main');
  const merger = join(temp, 'merger');
  const wt = join(temp, 'wt');
  sh(temp, 'init', '-q', '--bare', '-b', base, origin);
  sh(temp, 'clone', '-q', origin, main);
  writeFileSync(join(main, '.gitignore'), '.scratch/\n');
  sh(main, 'add', '.gitignore');
  // seed：init commit 一起帶的檔案（例如 repo 的 scripts/restamp.mjs 與戳記檔）。
  for (const [path, content] of Object.entries(seed)) {
    mkdirSync(join(main, path, '..'), { recursive: true });
    writeFileSync(join(main, path), content);
    sh(main, 'add', path);
  }
  // selfHosted：repo 自己帶 land.mjs 等腳本，從要被移除的 worktree 裡執行（land 合入自己的分支就是這樣）。
  if (selfHosted) {
    mkdirSync(join(main, 'scripts'));
    for (const name of ['land.mjs', 'heavy-slot.mjs', 'orca-session-send.mjs', 'lib/protected-paths.mjs']) cpSync(new URL(`./${name}`, import.meta.url).pathname, join(main, 'scripts', name));
    sh(main, 'add', 'scripts');
  }
  // 假 bin/check：記下參數、所在 SHA 與工作樹是否乾淨，印 CHECK_PASS 行後以 localCheckExit 結束（--local-checks 用）。
  const log = join(temp, 'calls.log');
  mkdirSync(join(main, 'bin'), { recursive: true });
  writeFileSync(join(main, 'bin/check'), `#!/usr/bin/env bash
echo "check $* $(git rev-parse HEAD) dirty=[$(git status --porcelain)]" >> ${JSON.stringify(log)}
echo 'ℹ tests 7'
[ ${localCheckExit} = 0 ] && echo 'CHECK_PASS tests 7+2+1'
exit ${localCheckExit}
`);
  chmodSync(join(main, 'bin/check'), 0o755);
  sh(main, 'add', 'bin');
  sh(main, 'commit', '-q', '-m', 'init');
  sh(main, 'push', '-q', 'origin', base);
  sh(temp, 'clone', '-q', origin, merger);
  sh(main, 'worktree', 'add', '-q', wt, '-b', 'feature');
  writeFileSync(join(wt, 'a.txt'), 'a\n');
  sh(wt, 'add', 'a.txt');
  sh(wt, 'commit', '-q', '-m', 'feature: a');

  const bin = join(temp, 'bin');
  mkdirSync(bin);
  const state = join(temp, 'gh-state.json');
  writeFileSync(state, JSON.stringify({ prs: [], checks, comments: [], runStatuses, reran: 0, justReran: false }));
  writeFileSync(log, '');
  const jobLogFiles = Object.fromEntries(Object.entries(jobLogs).map(([id, text]) => {
    writeFileSync(join(temp, `job-${id}.log`), text);
    return [id, join(temp, `job-${id}.log`)];
  }));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs'); const { execFileSync } = require('child_process');
const SAMPLES = ${JSON.stringify(GH_SAMPLES)};
const mergeSample = ${mergeSample.toString()};
const args = process.argv.slice(2); const arg = k => args[args.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(log)}, 'gh ' + args.join(' ') + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s));
const out = pr => { const { head, base, ...fields } = pr; return mergeSample(SAMPLES['pr-view'], fields, 'pr'); };
const git = (...a) => execFileSync('git', ['-C', ${JSON.stringify(merger)}, ...a], { encoding: 'utf8' }).trim();
// 開著的 PR，head 跟著 origin 上的分支走（push 新 commit 後 GitHub 會更新 headRefOid）。
const find = ref => {
  const pr = s.prs.find(pr => pr.number === Number(String(ref).split('/').pop()));
  if (pr?.state === 'OPEN') { git('fetch', '-q', 'origin'); pr.headRefOid = git('rev-parse', 'origin/' + pr.head); save(); }
  return pr;
};
const [cmd, sub] = args;
// 失敗 job 的 log（#859）。gh 2.101.0 實測：回應含色碼而沒帶 --allow-escape-sequences 時不輸出、exit 1；沒啟動的 job（124427771624）回 BlobNotFound 的 XML 與 HTTP 404。
if (cmd === 'api' && args.at(-1).endsWith('/logs')) {
  const file = ${JSON.stringify(jobLogFiles)}[args.at(-1).split('/').at(-2)];
  if (!file) { console.log('<?xml version="1.0" encoding="utf-8"?><Error><Code>BlobNotFound</Code><Message>The specified blob does not exist.</Message></Error>'); console.error('gh: HTTP 404'); process.exit(1); }
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes('\\x1b') && !args.includes('--allow-escape-sequences')) { console.error('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway'); process.exit(1); }
  process.stdout.write(text);
}
// 目標分支的必要檢查（#988）；沒有保護的形狀取自 ron-skills 的 pilot/integration。
else if (cmd === 'api' && sub.includes('/branches/')) {
  const all = ${JSON.stringify(required)};
  const name = decodeURIComponent(sub.split('/branches/')[1]);
  const required = Array.isArray(all) || typeof all === 'string' ? all : all[name];
  if (required === 'error') { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
  if (required === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  const on = required.length > 0;
  const branch = mergeSample(SAMPLES.branch, { name, protected: on, protection: { enabled: on, required_status_checks: { enforcement_level: on ? 'everyone' : 'off', contexts: required === 'malformed' ? [] : required, checks: [] } } }, 'branch');
  if (required === 'malformed') delete branch.protection;
  console.log(JSON.stringify(branch));
}
// 失敗 job 的 step 與 annotations（#132）。
else if (cmd === 'api' && sub.includes('/actions/jobs/')) {
  const id = Number(sub.split('/').pop());
  if (${JSON.stringify(missingJobs)}.includes(id)) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
  console.log(JSON.stringify(mergeSample(SAMPLES[${JSON.stringify(unstartedJobs)}.includes(id) ? 'actions-job-not-started' : 'actions-job'], { run_attempt: ${JSON.stringify(jobAttempts)}[id] ?? 1 }, 'job')));
}
// #973：重跑過的 run 最新 attempt 的 job；runJobs 沒指定時取最近一次 rollup 裡屬於這個 run 的 job。
else if (cmd === 'api' && /\\/actions\\/runs\\/\\d+\\/jobs$/.test(sub)) {
  const run = sub.split('/').at(-2);
  const ids = ${JSON.stringify(runJobs)}[run] ?? (s.lastChecks ?? []).map(item => (item.detailsUrl ?? '').split('/actions/runs/' + run + '/job/')[1]).filter(Boolean).map(Number);
  console.log(JSON.stringify(mergeSample(SAMPLES['actions-run-jobs'], { total_count: ids.length, jobs: ids.map(id => ({ id, run_id: Number(run) })) }, 'jobs')));
}
else if (cmd === 'api' && sub.includes('/actions/runs/')) {
  const status = s.justReran ? 'in_progress' : s.runStatuses.length > 1 ? s.runStatuses.shift() : s.runStatuses[0]; s.justReran = false; save();
  console.log(JSON.stringify(mergeSample(SAMPLES['actions-run'], { status, run_attempt: 1 + s.reran, ...${JSON.stringify(runInfo)}[sub.split('/').at(-1)] }, 'run')));
}
else if (cmd === 'api' && sub.endsWith('/annotations')) {
  const annotations = ${JSON.stringify(annotations)};
  if (annotations === 'error') { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
  console.log(JSON.stringify(mergeSample(SAMPLES['check-run-annotations'], annotations, 'annotations')));
}
else if (cmd === 'run' && sub === 'rerun') { if (process.env.FAKE_GH_RERUN_FAILS) { console.error('run 2 cannot be rerun; its workflow file may be broken'); process.exit(1); } s.reran += 1; s.justReran = true; save(); }
else if (cmd === 'repo' && sub === 'view') console.log(JSON.stringify(mergeSample(SAMPLES['repo-view'], { visibility: ${JSON.stringify(visibility)} }, 'repo')));
// 真實 gh pr diff --name-only 每個檔一行；查不到 PR 時的訊息取自 gh 2.101.0 對不存在的 PR 編號的回應。
else if (cmd === 'pr' && sub === 'diff') {
  const files = ${JSON.stringify(prDiff)};
  if (files === 'error') { console.error('GraphQL: Could not resolve to a PullRequest with the number of ' + args[2] + '. (repository.pullRequest)'); process.exit(1); }
  process.stdout.write(files.map(file => file + '\\n').join(''));
}
else if (sub === 'list') console.log(JSON.stringify(s.prs.filter(pr => pr.head === arg('--head')).map(out)));
else if (sub === 'create') {
  const head = arg('--head'); git('fetch', '-q', 'origin');
  const pr = { head, base: arg('--base'), number: 40 + s.prs.length, state: 'OPEN', url: 'https://github.com/o/r/pull/' + (40 + s.prs.length), headRefOid: git('rev-parse', 'origin/' + head), mergeCommit: null };
  s.prs.push(pr); save(); console.log(pr.url);
}
else if (sub === 'edit') {
  if (process.env.FAKE_GH_EDIT_FAILS) { console.error('GraphQL: edit refused'); process.exit(1); }
  console.log(find(args[2]).url);
}
else if (sub === 'view' && arg('--json').includes('statusCheckRollup')) {
  const pr = find(args[2]);
  const next = s.checks.length > 1 ? s.checks.shift() : s.checks[0]; save();
  const entry = next === 'none' ? { checks: [] } : Array.isArray(next) ? { checks: next } : next;
  const { head = pr.headRefOid, base = ${JSON.stringify(prBase)} ?? pr.base, checks } = entry;
  s.lastChecks = checks; save();
  // rollup 混著兩種形狀：Actions 的 CheckRun 與別人寫的 StatusContext（樣本取自一個公開 repo 的 PR）。
  const rollup = checks.map(item => (item.context ? mergeSample(SAMPLES['pr-status-context'], item, 'pr.status') : mergeSample(SAMPLES['pr-view-checks'].statusCheckRollup, [item], 'pr.statusCheckRollup')[0]));
  console.log(JSON.stringify({ ...mergeSample(SAMPLES['pr-view-checks'], { baseRefName: base, headRefOid: head }, 'pr'), statusCheckRollup: rollup }));
}
else if (sub === 'view') console.log(JSON.stringify(out(find(args[2]))));
// 真實 gh pr comment 只印新留言的網址（純文字，land.mjs 不解析）。
else if (sub === 'comment') { s.comments.push({ number: Number(args[2]), body: arg('--body') }); save(); console.log(find(args[2]).url + '#issuecomment-1'); }
else if (sub === 'merge') {
  const pr = find(args[2]);
  const refusal = ${JSON.stringify(mergeRefusal)};
  if (refusal) { console.error(refusal); process.exit(1); }
  git('fetch', '-q', 'origin'); git('checkout', '-q', '-B', ${JSON.stringify(base)}, 'origin/' + ${JSON.stringify(base)});
  // mainMovesAtMerge：等 CI 的期間別的 PR 先合入 main（只發生一次）。
  const moves = ${JSON.stringify(mainMovesAtMerge)};
  if (moves && !s.moved) {
    for (const [path, content] of Object.entries(moves)) fs.writeFileSync(${JSON.stringify(merger)} + '/' + path, content);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'main moves during CI');
    git('push', '-q', 'origin', ${JSON.stringify(base)});
    s.moved = true; save();
  }
  // 和 main 衝突時 GitHub 拒絕合併（retro 1031b，PR #168 的真實訊息）。
  try { git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', '-m', 'Merge pull request #' + pr.number, 'origin/' + pr.head); }
  catch { git('merge', '--abort'); console.error(${JSON.stringify(conflictStderr)}); process.exit(1); }
  git('push', '-q', 'origin', ${JSON.stringify(base)});
  Object.assign(pr, { state: 'MERGED', mergeCommit: { oid: git('rev-parse', 'HEAD') } }); save();
}
else { console.error('fake gh：未支援 ' + args.join(' ')); process.exit(1); }
`);
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env node
const fs = require('fs'); const { execFileSync } = require('child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, 'orca ' + args.join(' ') + '\\n');
if (${orcaFails}) { console.log(JSON.stringify({ ok: false, error: { code: 'runtime_unavailable' } })); process.exit(0); }
const selector = args[args.indexOf('--worktree') + 1];
if (${JSON.stringify(notOrcaWorktree)} === 'dirty') fs.writeFileSync(${JSON.stringify(wt)} + '/stray.txt', 'x\\n');
if (${JSON.stringify(notOrcaWorktree)}) { console.log(JSON.stringify({ ok: false, error: { code: 'selector_not_found' } })); process.exit(0); }
const list = execFileSync('git', ['-C', ${JSON.stringify(main)}, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
const block = list.split('\\n\\n').find(b => selector.startsWith('path:') ? b.split('\\n').includes('worktree ' + selector.slice(5))
  : !${branchSelectorMissing} && b.split('\\n').includes('branch refs/heads/' + selector.replace(/^branch:/, '')));
if (!block) { console.log(JSON.stringify({ ok: false, error: { code: 'selector_not_found' } })); process.exit(0); }
const branch = block.match(/^branch refs\\/heads\\/(.+)$/m)[1];
execFileSync('git', ['-C', ${JSON.stringify(main)}, 'worktree', 'remove', block.match(/^worktree (.+)$/m)[1]]);
execFileSync('git', ['-C', ${JSON.stringify(main)}, 'branch', '-D', branch]);
execFileSync('git', ['-C', ${JSON.stringify(main)}, 'config', 'core.bare', 'true']);
console.log(JSON.stringify({ ok: true, result: {} }));
`);
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'orca'), 0o755);
  const body = join(temp, 'body.md');
  writeFileSync(body, '## Summary\n');

  // 預設逾時 10 秒：測試忘了覆寫時最多等 10 秒就失敗（曾經因預設 60 秒讓一個測試跑到 71 秒才失敗）。目前沒有測試需要等超過 10 秒才轉綠；若新測試要輪詢很多次，才明確帶較長的 LAND_CHECKS_TIMEOUT_MS 並註明原因。高負載下輪詢次數不變，只是每次變慢（#297：load 62 時 2 秒不夠，所以不能太短）。逾時案例各自帶更短期限。
  const land = (args, cwd = wt, extraEnv = {}) => spawnSync('node', [selfHosted ? join(wt, 'scripts/land.mjs') : script, ...args], {
    cwd, encoding: 'utf8', timeout: 120000,
    env: { ...env, ...IDENTITY, PATH: `${bin}:${env.PATH}`, ORCA_CLI_COMMAND: join(bin, 'orca'), LAND_CHECKS_POLL_MS: '1', LAND_CHECKS_TIMEOUT_MS: '10000', ...extraEnv },
  });
  const calls = () => readFileSync(log, 'utf8');
  const prs = () => JSON.parse(readFileSync(state, 'utf8')).prs;
  const comments = () => JSON.parse(readFileSync(state, 'utf8')).comments;
  const remoteHas = branch => spawnSync('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
  const last = result => result.stdout.trim().split('\n').pop();
  /** 在 origin/main 上直接 commit 這些檔案（別的 PR 先合入了）。 */
  const pushMain = files => {
    sh(merger, 'fetch', '-q', 'origin');
    sh(merger, 'checkout', '-q', '-B', base, `origin/${base}`);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(merger, path, '..'), { recursive: true });
      writeFileSync(join(merger, path), content);
      sh(merger, 'add', path);
    }
    sh(merger, 'commit', '-q', '-m', 'main moves on');
    sh(merger, 'push', '-q', 'origin', base);
  };
  /** 在 feature worktree commit 這些檔案。 */
  const commitFeature = files => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(wt, path, '..'), { recursive: true });
      writeFileSync(join(wt, path), content);
      sh(wt, 'add', path);
    }
    sh(wt, 'commit', '-q', '-m', 'feature moves on');
  };
  return { temp, main, wt, origin, body, sh, land, calls, prs, comments, remoteHas, last, pushMain, commitFeature };
}

test('checkResultLine：光一個 CHECK_PASS、後面還有警告時也取它（#1061）；近似的行不算，取最後一行', () => {
  assert.equal(checkResultLine('ok\nCHECK_PASS\nwarning: slow\n'), 'CHECK_PASS');
  assert.equal(checkResultLine('CHECK_PASS tests 7+2+1\nwarning\n'), 'CHECK_PASS tests 7+2+1');
  for (const near of ['CHECK_PASSED', 'CHECK_PASS_FAST ok', 'got CHECK_PASS', '  CHECK_PASS']) assert.equal(checkResultLine(`${near}\nlast\n`), 'last', near);
  assert.equal(checkResultLine(''), '');
});

test('手動分支：push、開 PR、等 CI 登記並通過、合併、收尾、main 跟上', t => {
  const { main, wt, body, sh, land, calls, prs, remoteHas, last } = fixture(t, { checks: ['none', PENDING, PASS] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = prs();
  assert.equal(pr.state, 'MERGED');
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  assert.equal((calls().match(CHECK_POLL) || []).length, 3);
  assert.equal(existsSync(wt), false);
  assert.equal(sh(main, 'branch', '--list', 'feature'), '');
  assert.equal(remoteHas('feature'), false);
  assert.equal(sh(main, 'rev-parse', 'HEAD'), pr.mergeCommit.oid);
});

// #137（G4）：Actions 帳務停擺時 CI 不會啟動，改以本機 bin/check --upstream 當 CI。
test('--local-checks：tip 等於 SHA、本機 bin/check 通過時不讀 checks，留言註明取代 CI 後合併', t => {
  const { wt, body, sh, land, calls, prs, comments, last } = fixture(t, { checks: [FAIL] });
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const result = land(['feature', '--body-file', body, '--local-checks', tip, '--check-command', 'bin/check --upstream']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(calls(), CHECK_POLL);
  assert.doesNotMatch(calls(), /^gh pr checks /m);
  assert.match(calls(), new RegExp(`^check --upstream ${tip} dirty=\\[\\]$`, 'm'));
  const [pr] = prs();
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  assert.equal(comments().length, 1);
  assert.equal(comments()[0].number, pr.number);
  assert.match(comments()[0].body, new RegExp(tip));
  assert.match(comments()[0].body, /bin\/check --upstream/);
  assert.match(comments()[0].body, /CHECK_PASS tests 7\+2\+1/);
});

test('--local-checks：分支 tip 不是指定的 SHA 時 STOP local-checks-sha，不跑 bin/check、不 push、不合併', t => {
  const { wt, body, sh, land, calls, prs, remoteHas, last } = fixture(t);
  const stale = sh(wt, 'rev-parse', 'HEAD~1');

  const result = land(['feature', '--body-file', body, '--local-checks', stale]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), new RegExp(`^STOP local-checks-sha feature .* ${stale}$`));
  // 傳 ref 而不是 SHA：ref 一定等於 tip，比對沒有作用，同樣 STOP。
  const byRef = land(['feature', '--body-file', body, '--local-checks', 'feature']);
  assert.equal(byRef.status, 4, byRef.stdout + byRef.stderr);
  assert.match(last(byRef), /^STOP local-checks-sha feature 不是 SHA/);
  assert.doesNotMatch(calls(), /^check /m);
  assert.equal(remoteHas('feature'), false);
  assert.equal(prs().length, 0);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
});

test('--local-checks：本機 bin/check 失敗時 STOP local-checks-failed，不 push、不合併，暫時 worktree 不留下', t => {
  const { main, wt, body, sh, land, calls, prs, remoteHas, last } = fixture(t, { localCheckExit: 1 });
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const result = land(['feature', '--body-file', body, '--local-checks', tip]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), new RegExp(`^STOP local-checks-failed ${tip} exit 1 `));
  // 沒帶 --check-command 時跑 bin/check（目標專案常見的單一檢查入口），不帶參數。
  assert.match(calls(), new RegExp(`^check +${tip} dirty=\\[\\]$`, 'm'));
  assert.equal(remoteHas('feature'), false);
  assert.equal(prs().length, 0);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.equal(sh(main, 'worktree', 'list').split('\n').length, 2);
});

// 真實發生過的錯：Orca 從 WSL 移除 worktree 後主 checkout 變成 bare，之後的 git 全部失敗（memory、#20、retro 2026-10-30）。
test('Orca 移除 worktree 把主 checkout 設成 bare：收尾後還原，main 照樣跟上', t => {
  const { main, body, sh, land } = fixture(t);

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^UNBARE /m);
  assert.equal(sh(main, 'rev-parse', '--is-bare-repository'), 'false');
  assert.match(result.stdout, /^MAIN /m);
});

// 真實發生過的錯：Orca 開的 worktree 用 branch: 選擇器找不到，收尾 STOP worktree-rm selector_not_found（#49，PR #48 收尾）。
test('Orca 的 branch: 選擇器找不到 worktree：改用 path: 移除並 LANDED', t => {
  const { main, wt, body, sh, land, prs, remoteHas, last } = fixture(t, { branchSelectorMissing: true });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
  assert.match(result.stdout, new RegExp(`^WORKTREE_REMOVED ${wt}$`, 'm'));
  assert.equal(existsSync(wt), false);
  assert.equal(remoteHas('feature'), false);
  assert.equal(sh(main, 'rev-parse', 'HEAD'), prs()[0].mergeCommit.oid);
});

// 真實發生過的錯：worktree 是 `git worktree add` 開的、不是 Orca 開的，PR 已合併後收尾 STOP worktree-rm selector_not_found（retro spay2 1bb1d94c#4，PR #317）。
test('Orca 不認得的 worktree（selector_not_found）：乾淨時改用 git worktree remove，接著刪分支並 LANDED', t => {
  const { main, wt, body, sh, land, prs, remoteHas, last } = fixture(t, { notOrcaWorktree: true });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`^WORKTREE_RM_FALLBACK selector_not_found ${wt}$`, 'm'));
  assert.match(result.stdout, new RegExp(`^WORKTREE_REMOVED ${wt}$`, 'm'));
  assert.match(result.stdout, /^BRANCH_DELETED local feature$/m);
  assert.equal(last(result), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
  assert.equal(existsSync(wt), false);
  assert.equal(remoteHas('feature'), false);
  assert.equal(sh(main, 'rev-parse', 'HEAD'), prs()[0].mergeCommit.oid);
});

test('Orca 不認得的 worktree 有未提交改動：不退回 git worktree remove，STOP worktree-rm selector_not_found、worktree 留著', t => {
  const { wt, body, land, prs, last } = fixture(t, { notOrcaWorktree: 'dirty' });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(last(result), 'STOP worktree-rm selector_not_found');
  assert.doesNotMatch(result.stdout, /^WORKTREE_RM_FALLBACK /m);
  assert.equal(prs()[0].state, 'MERGED');
  assert.equal(existsSync(join(wt, 'stray.txt')), true);
});

// 真實發生過的錯：land 合入自己的分支時，收尾移除了腳本所在的 worktree，之後才去跑同目錄的 pilot-unbare.sh（#40 實作時發現）。
test('從要被移除的 worktree 執行：收尾仍能還原 bare 並 LANDED', t => {
  const { main, wt, body, sh, land, prs, last } = fixture(t, { selfHosted: true });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
  assert.equal(existsSync(wt), false);
  assert.equal(sh(main, 'rev-parse', '--is-bare-repository'), 'false');
});

// retro spay2 4f50b4e0#1：從要被移除的 worktree 內執行，收尾後呼叫端 shell 的 cwd 消失（後續 pwd／tail 印 getcwd 失敗、背景任務 exit 1 被報 failed）。
test('在要被移除的 worktree 內執行：WORKTREE_REMOVED 之後、LANDED 之前印 CWD_REMOVED，LANDED 仍是最後一行', t => {
  const { wt, body, land, prs, last } = fixture(t, { notOrcaWorktree: true });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = result.stdout.trim().split('\n');
  const index = lines.findIndex(line => line.startsWith('CWD_REMOVED '));
  assert.ok(index > lines.indexOf(`WORKTREE_REMOVED ${wt}`), result.stdout);
  assert.ok(lines[index].startsWith(`CWD_REMOVED ${wt} → `), lines[index]);
  assert.match(lines[index], /從主 checkout 執行 node <worktree>\/scripts\/land\.mjs/);
  assert.equal(last(result), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
});

test('在要被移除的 worktree 的子目錄執行：一樣印 CWD_REMOVED', t => {
  const { wt, body, land } = fixture(t, { notOrcaWorktree: true });
  mkdirSync(join(wt, 'sub'));

  const result = land(['feature', '--body-file', body], join(wt, 'sub'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`^CWD_REMOVED ${wt} → `, 'm'));
});

test('從主 checkout 執行：不印 CWD_REMOVED', t => {
  const { main, wt, body, land, prs, last } = fixture(t, { notOrcaWorktree: true });

  const result = land(['feature', '--body-file', body], main);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`^WORKTREE_REMOVED ${wt}$`, 'm'));
  assert.doesNotMatch(result.stdout, /CWD_REMOVED/);
  assert.equal(last(result), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
});

test('CI 紅燈：STOP ci-failed，附新 head 的 run 網址，不合併、不收尾', t => {
  const { wt, body, land, calls, prs, remoteHas, last } = fixture(t, { checks: [PENDING, FAIL] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-failed 40 ${FAIL[0].detailsUrl}`);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.equal(prs()[0].state, 'OPEN');
  assert.equal(existsSync(wt), true);
  assert.equal(remoteHas('feature'), true);
});

// G4（#132）：帳務或 spending limit 擋下的 job 是 0 個 step 的 failure，log 讀不到，原因只在 check-run annotations。
const BILLING = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
const PRIVATE_HINT = /帳號下所有 private repo 共用 Actions 額度.*Billing & plans → Usage/;

test('CI 沒啟動（0 個 step）：STOP ci-not-started 帶 annotation 第一句與 repo 可見性，不合併', t => {
  const { wt, body, land, calls, prs, last } = fixture(t, { checks: [FAIL], unstartedJobs: [2] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-not-started 40 ${BILLING} repo public ${FAIL[0].detailsUrl}`);
  assert.doesNotMatch(result.stdout, PRIVATE_HINT);
  assert.match(calls(), /^gh api repos\/\{owner\}\/\{repo\}\/check-runs\/2\/annotations/m);
  // #859 的失敗行只在 ci-failed 印：沒啟動的 job 沒有 log，不去讀。
  assert.doesNotMatch(calls(), /\/logs$/m);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.equal(prs()[0].state, 'OPEN');
  assert.equal(existsSync(wt), true);
});

test('CI 沒啟動、repo 是 private：提示帳號下 private repo 共用 Actions 額度', t => {
  const { body, land, last } = fixture(t, { checks: [FAIL], unstartedJobs: [2], visibility: 'PRIVATE' });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.match(last(result), new RegExp(`^STOP ci-not-started 40 ${BILLING.replace(/\./g, '\\.')} repo private`));
  assert.match(last(result), PRIVATE_HINT);
});

test('CI 沒啟動、讀不到 annotations：仍是 ci-not-started，原因寫 unknown', t => {
  const { body, land, last } = fixture(t, { checks: [FAIL], unstartedJobs: [2], annotations: 'error' });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-not-started 40 unknown repo public ${FAIL[0].detailsUrl}`);
});

test('一個 job 沒啟動、另一個有 step 而失敗：照 ci-failed，不能改用本機結果', t => {
  const started = { ...FAIL[0], detailsUrl: 'https://github.com/o/r/actions/runs/3/job/3' };
  const { body, land, last } = fixture(t, { checks: [[FAIL[0], started]], unstartedJobs: [2] });
  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-failed 40 ${FAIL[0].detailsUrl} ${started.detailsUrl}`);
});

test('讀不到失敗 job 的 step：不能確認沒啟動，照 ci-failed', t => {
  const { body, land, last } = fixture(t, { checks: [FAIL], missingJobs: [2] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-failed 40 ${FAIL[0].detailsUrl}`);
});

// #859：STOP ci-failed 之前印失敗 job 的 log 裡的失敗行。樣本是 PR #858 的 checks-macos（job 147234638048）用
// `gh api --allow-escape-sequences …/actions/jobs/<id>/logs` 讀到的真實 log，1274 行裁成 45 行：留檔頭的 BOM、一行色碼、
// 名稱裡有 ✖ 或 CHECK_FAIL 的通過測試（✔ 開頭，不能算）、完整一輪與單獨重跑各兩次的 ✖ 行（耗時不同）、`✖ failing tests:` 小節標題。
const jobLog = name => readFileSync(new URL(`./test/fixtures/land/land-job-${name}.txt`, import.meta.url), 'utf8');
const JOB_LOG = jobLog('147234638048');
const FAILED_TEST = '與真的 copy-templates.mjs --all --dry-run --no-tests 的 UPDATE 集合一致（本 repo 的正本與副本清單）';
const RERUN_FILE = 'tests/pilot-probe-templates.test.mjs';
const STAMP = '2026-12-08T05:32:26.9386680Z ';
/** PR 行（PR_CREATED）之後的 stdout 各行：等 CI 這一步印的全部。 */
const afterPr = result => { const lines = result.stdout.trim().split('\n'); return lines.slice(lines.findIndex(line => line.startsWith('PR_CREATED ')) + 1); };

test('CI 紅燈、讀得到失敗 job 的 log：STOP ci-failed 之前印 ✖（去重、去耗時）、NODE_TEST_RERUN FAIL（標出在不在 PR 的 diff）、CHECK_FAIL', t => {
  const { body, land, calls } = fixture(t, { checks: [PENDING, FAIL], jobLogs: { 2: JOB_LOG }, prDiff: ['bin/check', RERUN_FILE] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.deepEqual(afterPr(result), [
    `CI_FAILED_JOB 40 ${FAIL[0].detailsUrl}`,
    `✖ ${FAILED_TEST}`,
    `NODE_TEST_RERUN ${RERUN_FILE} FAIL pr-diff=yes`,
    `CHECK_FAIL tests ${FAILED_TEST}`,
    `STOP ci-failed 40 ${FAIL[0].detailsUrl}`,
  ]);
  assert.match(calls(), /^gh api --allow-escape-sequences repos\/\{owner\}\/\{repo\}\/actions\/jobs\/2\/logs$/m);
  assert.equal(calls().match(/^gh pr diff 40 --name-only$/gm).length, 1);
});

test('讀不到失敗 job 的 log：只印 STOP ci-failed，不查 PR 的 diff', t => {
  const { body, land, calls } = fixture(t, { checks: [FAIL], prDiff: [RERUN_FILE] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.deepEqual(afterPr(result), [`STOP ci-failed 40 ${FAIL[0].detailsUrl}`]);
  assert.match(calls(), /^gh api --allow-escape-sequences \S+\/actions\/jobs\/2\/logs$/m);
  assert.doesNotMatch(calls(), /^gh pr diff /m);
});

test('log 裡沒有三種行首：只印 STOP ci-failed', t => {
  const quiet = JOB_LOG.split('\n').filter(line => !/Z (✖|NODE_TEST_RERUN|CHECK_FAIL)/.test(line)).join('\n');
  const { body, land } = fixture(t, { checks: [FAIL], jobLogs: { 2: quiet } });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.deepEqual(afterPr(result), [`STOP ci-failed 40 ${FAIL[0].detailsUrl}`]);
});

test('NODE_TEST_RERUN FAIL 的檔：在 PR 的 diff 裡標 pr-diff=yes，不在標 pr-diff=no', t => {
  const log = `${JOB_LOG}${STAMP}NODE_TEST_RERUN tests/other.test.mjs FAIL\n${STAMP}NODE_TEST_RERUN tests/passes.test.mjs PASS\n`;
  const { body, land, calls } = fixture(t, { checks: [FAIL], jobLogs: { 2: log }, prDiff: [RERUN_FILE, 'tests/other.test.mjs.bak'] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.deepEqual(afterPr(result).filter(line => line.startsWith('NODE_TEST_RERUN ')), [
    `NODE_TEST_RERUN ${RERUN_FILE} FAIL pr-diff=yes`,
    'NODE_TEST_RERUN tests/other.test.mjs FAIL pr-diff=no',
  ]);
  assert.equal(calls().match(/^gh pr diff 40 --name-only$/gm).length, 1);
});

test('查不到 PR 的 diff：NODE_TEST_RERUN FAIL 行標 pr-diff=unknown，其餘照印、exit 不變', t => {
  const { body, land } = fixture(t, { checks: [FAIL], jobLogs: { 2: JOB_LOG }, prDiff: 'error' });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.deepEqual(afterPr(result), [
    `CI_FAILED_JOB 40 ${FAIL[0].detailsUrl}`,
    `✖ ${FAILED_TEST}`,
    `NODE_TEST_RERUN ${RERUN_FILE} FAIL pr-diff=unknown`,
    `CHECK_FAIL tests ${FAILED_TEST}`,
    `STOP ci-failed 40 ${FAIL[0].detailsUrl}`,
  ]);
});

test('兩個失敗的 job、一個沒啟動讀不到 log：只印讀得到的那個 job，STOP 行照舊帶兩個網址', t => {
  const started = { ...FAIL[0], detailsUrl: 'https://github.com/o/r/actions/runs/3/job/3' };
  const { body, land } = fixture(t, { checks: [[FAIL[0], started]], unstartedJobs: [2], jobLogs: { 3: JOB_LOG } });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.deepEqual(afterPr(result), [
    `CI_FAILED_JOB 40 ${started.detailsUrl}`,
    `✖ ${FAILED_TEST}`,
    `NODE_TEST_RERUN ${RERUN_FILE} FAIL pr-diff=no`,
    `CHECK_FAIL tests ${FAILED_TEST}`,
    `STOP ci-failed 40 ${FAIL[0].detailsUrl} ${started.detailsUrl}`,
  ]);
});

// spawnSync 的 maxBuffer 預設 1 MiB，超過會丟 ENOBUFS：真實 log 158 KB，測試多的 repo 會超過。
test('失敗 job 的 log 超過 1 MiB：照樣讀得到', t => {
  const filler = `${STAMP}✔ 通過的測試 (1.5ms)\n`.repeat(40000);
  assert.ok(Buffer.byteLength(filler) > 1024 * 1024);
  const { body, land } = fixture(t, { checks: [FAIL], jobLogs: { 2: filler + JOB_LOG } });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.deepEqual(afterPr(result).slice(0, 2), [`CI_FAILED_JOB 40 ${FAIL[0].detailsUrl}`, `✖ ${FAILED_TEST}`]);
  assert.equal(afterPr(result).at(-1), `STOP ci-failed 40 ${FAIL[0].detailsUrl}`);
});

test('failedLogLines：真實 log 只取行首是三種之一的行，✔ 開頭而名稱含 ✖／CHECK_FAIL 的不算，`✖ failing tests:` 不印', () => {
  assert.deepEqual(failedLogLines(JOB_LOG, () => 'yes'), [
    `✖ ${FAILED_TEST}`,
    `NODE_TEST_RERUN ${RERUN_FILE} FAIL pr-diff=yes`,
    `CHECK_FAIL tests ${FAILED_TEST}`,
  ]);
  // 縮排的 ✖ 是巢狀測試的進度行（結尾的 failing tests 小節會在行首再印一次）或 assertion 的內容，不算；色碼去掉後再比。
  const nested = ['  ✖ 巢狀 (1.2ms)', '✖ 外層 (3ms)', '\x1b[31m✖ 上色的 \x1b[90m(2.5ms)\x1b[39m', "  + '✖ diff 裡的字'", 'CHECK_FAILED 不是結果行', 'NODE_TEST_RERUN_TIMEOUT a.test.mjs 900000']
    .map(line => `${STAMP}${line}\r\n`).join('');
  assert.deepEqual(failedLogLines(nested), ['✖ 外層', '✖ 上色的']);
  assert.deepEqual(failedLogLines(''), []);
  assert.deepEqual(failedLogLines(undefined), []);
});

test('failedLogLines：每種行首最多 20 行、每行最多 300 字，超過的只印數量，CHECK_FAIL 不被幾百個 ✖ 擠掉', () => {
  const names = Array.from({ length: 300 }, (_, i) => `失敗的測試 ${i}`);
  const log = [
    ...names.map(name => `✖ ${name} (12.5ms)`),
    '✖ failing tests:',
    ...names.map(name => `✖ ${name} (12.5ms)`),
    ...Array.from({ length: 25 }, (_, i) => `NODE_TEST_RERUN tests/f${i}.test.mjs FAIL`),
    `CHECK_FAIL tests ${names.join('｜')}`,
  ].map(line => `${STAMP}${line}\n`).join('');

  const lines = failedLogLines(log, file => (file === 'tests/f0.test.mjs' ? 'yes' : 'no'));
  assert.deepEqual(lines.filter(line => line.startsWith('✖ ')), names.slice(0, 20).map(name => `✖ ${name}`));
  assert.equal(lines.filter(line => line.startsWith('NODE_TEST_RERUN ')).length, 20);
  assert.equal(lines[20], 'NODE_TEST_RERUN tests/f0.test.mjs FAIL pr-diff=yes');
  const checkFail = lines.find(line => line.startsWith('CHECK_FAIL '));
  const total = `CHECK_FAIL tests ${names.join('｜')}`.length;
  assert.equal(checkFail, `${`CHECK_FAIL tests ${names.join('｜')}`.slice(0, 300)}…（另有 ${total - 300} 字未印）`);
  assert.deepEqual(lines.slice(-2), ['CI_FAILED_OMITTED ✖ 280', 'CI_FAILED_OMITTED NODE_TEST_RERUN 5']);
  assert.equal(lines.length, 20 + 20 + 1 + 2);
});

// runner 未取得（PR #738、#761；run 46896815489 job 143515337120 的真實 annotations）：job 是 cancelled、0 個 step，annotation 是 failure 級。
const NOT_ACQUIRED = [
  { path: '.github', blob_href: 'https://github.com/ron03wlb/ron-skills/blob/502d40f2eae31fd919661ec37369dac95633329c/.github', start_line: 1, start_column: null, end_line: 1, end_column: null, annotation_level: 'failure', title: '', message: 'The job was not acquired by Runner of type hosted even after multiple attempts', raw_details: '' },
  { path: '.github', blob_href: 'https://github.com/ron03wlb/ron-skills/blob/502d40f2eae31fd919661ec37369dac95633329c/.github', start_line: 1, start_column: null, end_line: 1, end_column: null, annotation_level: 'notice', title: '', message: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.', raw_details: '' },
];
// 沒有容量說明的 runner 未取得（帳務以外、非 GitHub 容量）：只自動重跑一次。
const NOT_ACQUIRED_PLAIN = [NOT_ACQUIRED[0]];
const CANCELLED = [{ status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: FAIL[0].detailsUrl }];
const RERUN_PASS = [{ status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/2/job/9' }];

test('runner 未取得的 job：自動重跑一次，重跑前後 rollup 還是舊結果時當 pending，重跑通過就合併', t => {
  const { body, land, calls, prs, last } = fixture(t, { checks: [CANCELLED, CANCELLED, RERUN_PASS], unstartedJobs: [2], annotations: NOT_ACQUIRED_PLAIN });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.match(result.stdout, /^CHECKS_RERUN 40 runner-not-acquired 2$/m);
  assert.equal(calls().match(/^gh run rerun 2 --failed$/gm).length, 1);
});

test('runner 未取得、重跑後的新 job 又沒拿到：STOP ci-not-started runner-not-acquired，不再重跑', t => {
  const again = [{ status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: 'https://github.com/o/r/actions/runs/2/job/9' }];
  const { body, land, calls, last } = fixture(t, { checks: [CANCELLED, again], unstartedJobs: [2, 9], jobAttempts: { 9: 2 }, annotations: NOT_ACQUIRED_PLAIN });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-not-started 40 runner-not-acquired（已自動重跑一次） ${again[0].detailsUrl}`);
  assert.equal(calls().match(/^gh run rerun /gm).length, 1);
});

test('runner 未取得、那個 run 還在跑：等它結束才重跑', t => {
  const { body, land, calls, prs, last } = fixture(t, { checks: [CANCELLED, CANCELLED, CANCELLED, RERUN_PASS], unstartedJobs: [2], runStatuses: ['in_progress', 'in_progress', 'completed'], annotations: NOT_ACQUIRED_PLAIN });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  const before = calls().split(/^gh run rerun 2 --failed$/m);
  assert.equal(before.length, 2);
  assert.equal(before[0].match(/^gh api \S+\/actions\/runs\/2$/gm).length, 3);
});

test('runner 未取得、重跑後 rollup 暫時沒有重跑 run 的 job（另一個 run 的 checks-macos skipping）：等它出現並通過才 CHECKS_PASSED（#973，PR #968）', t => {
  const url = (run, job) => `https://github.com/o/r/actions/runs/${run}/job/${job}`;
  const macosFail = { status: 'COMPLETED', conclusion: 'CANCELLED', name: 'checks-macos', detailsUrl: url(2, 2) };
  // run 2 自己的 `checks` 先通過（真實的 run 50093938755 兩個 job 同屬一個 run）：只比 run id 會被它騙過（#973 review）。
  const others = [
    { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'checks', detailsUrl: url(2, 21) },
    { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'checks', detailsUrl: url(8, 81) },
    { status: 'COMPLETED', conclusion: 'SKIPPED', name: 'checks-macos', detailsUrl: url(5, 51) },
  ];
  const macosPass = { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'checks-macos', detailsUrl: url(2, 9) };
  // 第 1 輪：失敗；重跑後 2、3 輪 rollup 沒有 run 2 的 checks-macos；第 4 輪才出現並通過。
  const { body, land, prs, last } = fixture(t, { checks: [[macosFail, ...others], others, others, [macosPass, ...others]], unstartedJobs: [2], runJobs: { 2: [21, 9] }, annotations: NOT_ACQUIRED_PLAIN });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.match(result.stdout, /^CHECKS_RERUN 40 runner-not-acquired 2$/m);
  assert.match(result.stdout, /^CHECKS_PASSED 40 4$/m);
});

test('runner 未取得、別的 run 還在跑：照樣重跑已結束的 run', t => {
  const other = { status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/5', name: 'unrelated' };
  const { body, land, calls, prs, last } = fixture(t, { checks: [[...CANCELLED, other], RERUN_PASS], unstartedJobs: [2], annotations: NOT_ACQUIRED_PLAIN });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.equal(calls().match(/^gh run rerun 2 --failed$/gm).length, 1);
});

test('逾時後接續、重跑的 job 又沒拿到 runner：不再重跑', t => {
  const { body, land, calls, last } = fixture(t, { checks: [CANCELLED], unstartedJobs: [2], jobAttempts: { 2: 2 }, annotations: NOT_ACQUIRED_PLAIN });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-not-started 40 runner-not-acquired（已自動重跑一次） ${FAIL[0].detailsUrl}`);
  assert.doesNotMatch(calls(), /^gh run rerun /m);
});

test('runner 未取得但自動重跑失敗：STOP ci-not-started 帶原因', t => {
  const { body, land, last } = fixture(t, { checks: [CANCELLED], unstartedJobs: [2], annotations: NOT_ACQUIRED_PLAIN });

  const result = land(['feature', '--body-file', body], undefined, { FAKE_GH_RERUN_FAILS: '1' });
  assert.equal(result.status, 4);
  assert.match(last(result), /^STOP ci-not-started 40 runner-not-acquired（自動重跑失敗：run 2 cannot be rerun/);
});

test('GitHub 容量不足（annotation 含 capacity constraints）：第二次也沒拿到 runner 時再重跑，共 3 次 attempt，第三次通過就合併', t => {
  const again = [{ status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: 'https://github.com/o/r/actions/runs/2/job/9' }];
  const { body, land, calls, prs, last } = fixture(t, { checks: [CANCELLED, again, again, RERUN_PASS], unstartedJobs: [2, 9], jobAttempts: { 9: 2 }, annotations: NOT_ACQUIRED });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.equal(result.stdout.match(/^CHECKS_RERUN 40 runner-not-acquired 2$/gm).length, 2);
  assert.equal(calls().match(/^gh run rerun 2 --failed$/gm).length, 2);
});

test('GitHub 容量不足：第三次 attempt 還是沒拿到 runner 才 STOP，原因寫明重跑 2 次與容量', t => {
  const third = [{ status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: 'https://github.com/o/r/actions/runs/2/job/9' }];
  const { body, land, calls, last } = fixture(t, { checks: [CANCELLED, third], unstartedJobs: [2, 9], jobAttempts: { 9: 3 }, annotations: NOT_ACQUIRED });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-not-started 40 runner-not-acquired（GitHub 容量不足 capacity constraints，已自動重跑 2 次） ${third[0].detailsUrl}`);
  assert.equal(calls().match(/^gh run rerun /gm).length, 1);
});

test('手動取消（沒有 not acquired annotation）照舊 ci-failed，不重跑', t => {
  const { body, land, calls, last } = fixture(t, { checks: [CANCELLED], unstartedJobs: [2] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP ci-failed 40 ${FAIL[0].detailsUrl}`);
  assert.doesNotMatch(calls(), /^gh run rerun /m);
});

test('firstSentence：取到第一個句點（後面接空白或結尾）；沒有內容回 null', () => {
  assert.equal(firstSentence(`${BILLING} Please check the 'Billing & plans' section in your settings`), BILLING);
  assert.equal(firstSentence('no period here'), 'no period here');
  assert.equal(firstSentence('see ubuntu-latest v1.2 now. next'), 'see ubuntu-latest v1.2 now.');
  assert.equal(firstSentence('  '), null);
});

// 真實發生過的錯（#128，PR #125）：push 後 PR 的 head 還停在前一個 SHA，讀到它失敗的 run 就 STOP ci-failed；重跑才 LANDED。
test('PR 的 head 還是前一個 SHA 時不採計它的 checks：等到新 head 通過才合併', t => {
  const { body, land, calls, prs, last } = fixture(t, { checks: [{ head: OLD_HEAD, checks: FAIL }, { head: OLD_HEAD, checks: PASS }, PENDING, PASS] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /STOP ci-failed/);
  assert.match(result.stdout, /^CHECKS_PASSED 40 1$/m);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.equal((calls().match(CHECK_POLL) || []).length, 4);
});

test('PR 的 head 一直沒更新到 push 的 SHA：STOP checks-timeout，不合併', t => {
  const { body, land, calls, prs, last } = fixture(t, { checks: [{ head: OLD_HEAD, checks: PASS }] });

  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4);
  assert.equal(last(result), `STOP checks-timeout 40 → 重跑同一指令接著等（pending：尚無 checks）：LAND_CHECKS_TIMEOUT_MS=500 node ${script} feature --body-file ${body}`);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.equal(prs()[0].state, 'OPEN');
});

// retro spay2 1dce1925#2：#1171 的 land 在 `checks` 已 pass、只剩 `checks-macos` pending 時印 `STOP checks-timeout 682`、exit 4，
// 沒有接續指令，要另查 `gh pr checks 682` 才知道在等什麼；STOP 行要帶 pending 的 check 名與重跑的原指令（相對 cwd、引號照 shell）。
test('checks pass、checks-macos 還在跑時逾時：STOP checks-timeout 帶 pending 的 check 名與重跑指令', t => {
  const checks = [[{ name: 'checks', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'checks-macos', status: 'IN_PROGRESS', conclusion: '' }]];
  const { wt, body, land, calls, prs, last } = fixture(t, { selfHosted: true, checks });

  const result = land(['feature', '--body-file', body, '--check-command', 'bin/check --upstream'], wt, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(last(result), `STOP checks-timeout 40 → 重跑同一指令接著等（pending：checks-macos）：LAND_CHECKS_TIMEOUT_MS=500 node scripts/land.mjs feature --body-file ${body} --check-command 'bin/check --upstream'`);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.equal(prs()[0].state, 'OPEN');
});

// #988：`ci-run.mjs` 推 `ci/<sha>` 留下的 push run（`checks` 通過、`checks-macos` 略過，取自 PR #987 的 run 51087995951），PR 自己的 run 還沒登記。
const PUSH_RUN = [
  { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'checks', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/51' },
  { status: 'COMPLETED', conclusion: 'SKIPPED', name: 'checks-macos', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/52' },
];
const PR_RUN = [
  { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'checks', detailsUrl: 'https://github.com/o/r/actions/runs/6/job/61' },
  { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'checks-macos', detailsUrl: 'https://github.com/o/r/actions/runs/6/job/62' },
];
const REQUIRED = ['checks', 'checks-macos'];
const BRANCH_QUERY = /^gh api repos\/\{owner\}\/\{repo\}\/branches\/(\S+)$/gm;

for (const [name, required] of [['必要檢查只有 skipping', REQUIRED], ['讀不到必要檢查清單', 'error'], ['回應沒有 protection', 'malformed']]) {
  test(`${name}：等到期限 STOP checks-timeout 列出 checks-macos，不合併（#988）`, t => {
    const { body, land, calls, prs, last } = fixture(t, { checks: [PUSH_RUN], required });

    const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
    assert.equal(result.status, 4, result.stdout + result.stderr);
    assert.match(last(result), /^STOP checks-timeout 40 → 重跑同一指令接著等（pending：checks-macos）：/);
    assert.doesNotMatch(calls(), /^gh pr merge /m);
    assert.equal(prs()[0].state, 'OPEN');
  });
}

test('必要檢查只有 skipping，之後 PR run 的 checks-macos 通過：CHECKS_PASSED 並合併，必要檢查清單只讀一次（#988）', t => {
  const { body, land, calls, prs, last } = fixture(t, { checks: [PUSH_RUN, PUSH_RUN, [...PUSH_RUN, ...PR_RUN]], required: REQUIRED });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^CHECKS_PASSED 40 4$/m);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.equal(calls().match(CHECK_POLL).length, 3);
  assert.deepEqual([...calls().matchAll(BRANCH_QUERY)].map(match => match[1]), ['main']);
});

for (const [name, required] of [['非必要檢查只有 skipping', ['checks']], ['目標分支沒有必要檢查', []]]) {
  test(`${name}：照舊通過並合併（#988）`, t => {
    const { body, land, calls, prs, last } = fixture(t, { checks: [PUSH_RUN], required });

    const result = land(['feature', '--body-file', body]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
    assert.equal(calls().match(CHECK_POLL).length, 2);
  });
}

// 合入前不跑 macOS 的 repo（必要檢查只有 checks）：PR 的 run 一定帶一筆 skipped 的 checks-macos，它可能比 checks 早登記。
test('只登記了略過的非必要檢查、必要檢查 checks 還沒登記：不判通過，等它通過才合併', t => {
  const skipped = [PUSH_RUN[1]];
  const { body, land, calls, prs, last } = fixture(t, { checks: [skipped, skipped, PUSH_RUN], required: ['checks'] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^CHECKS_PASSED 40 2$/m);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.equal(calls().match(CHECK_POLL).length, 3);
});

// ── 雲端完整檢查 cloud-check ──
const PRIVACY = { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'privacy' };
const cloudStatus = state => ({ __typename: 'StatusContext', context: 'cloud-check', state, targetUrl: 'https://github.com/o/r/pull/40#issuecomment-1' });
/** 假的申請程式：記下參數，印指定的一行並以指定的 exit code 結束。 */
const requester = (line, code = 0) => ({ 'scripts/cloud/request-check.mjs': `import { appendFileSync } from 'node:fs';\nappendFileSync('.scratch-requests', process.argv.slice(2).join(' ') + '\\n');\n${line ? `console.log(${JSON.stringify(line)});` : "console.error('boom');"}\nprocess.exitCode = ${code};\n`, '.scratch-requests': '' });
const requestsOf = main => readFileSync(join(main, '.scratch-requests'), 'utf8').trim().split('\n').filter(Boolean);
const CLOUD_REQUIRED = ['cloud-check', 'privacy'];
/** 預設一次申請要留 120 秒，比測試等檢查的期限長，不縮短就不會開始申請。 */
const QUICK = { LAND_CLOUD_REQUEST_TIMEOUT_MS: '2000' };

test('cloud-check 是 pending（先前的結果失效）：也會重新申請', t => {
  const { main, body, land, last, prs } = fixture(t, { seed: requester('CHECK_REQUESTED 40 x d-1'), checks: [[PRIVACY, cloudStatus('PENDING')], [PRIVACY, cloudStatus('PENDING')], [PRIVACY, cloudStatus('SUCCESS')]], required: CLOUD_REQUIRED });
  const result = land(['feature', '--keep-branch', '--body-file', body], undefined, QUICK);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.deepEqual(requestsOf(main), ['40']);
});
test('同名的 check run 不能頂替 cloud-check 狀態：照樣申請、不合併；它沒過時停下', t => {
  const twin = conclusion => ({ status: 'COMPLETED', conclusion, name: 'cloud-check' });
  const passed = fixture(t, { seed: requester('CHECK_RUNNING d-1'), checks: [[PRIVACY, twin('SUCCESS')]], required: CLOUD_REQUIRED });
  assert.match(passed.last(passed.land(['feature', '--body-file', passed.body], undefined, { ...QUICK, LAND_CHECKS_TIMEOUT_MS: '3000' })), /^STOP checks-timeout 40 .*（pending：cloud-check）/);
  assert.deepEqual(requestsOf(passed.main), ['40']);
  assert.doesNotMatch(passed.calls(), /^gh pr merge /m);
  const failed = fixture(t, { seed: requester('CHECK_RUNNING d-1'), checks: [[PRIVACY, twin('FAILURE'), cloudStatus('SUCCESS')]], required: CLOUD_REQUIRED });
  assert.match(failed.last(failed.land(['feature', '--body-file', failed.body])), /^STOP ci-failed 40 /);
});
test('讀不到必要檢查清單：用雲端檢查的 repo 一直等、不合併；沒打開、總管不在雲端、沒有設定檔的照舊', t => {
  const flow = config => ({ '.github/cloud-flow.json': config });
  for (const config of [JSON.stringify({ enabled: true, coordinator: 'cloud' }), '{ 壞掉']) {
    const { body, land, calls, last } = fixture(t, { seed: { ...requester('CHECK_RUNNING d-1'), ...flow(config) }, checks: [[PRIVACY]], required: 'error' });
    assert.match(last(land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' })), /^STOP checks-timeout 40 .*（pending：讀不到必要檢查清單）/);
    assert.doesNotMatch(calls(), /^gh pr merge /m);
  }
  // 目標分支在本機讀不到：不知道是不是，照樣等。
  const unknown = fixture(t, { seed: requester('CHECK_RUNNING d-1'), checks: [[PRIVACY]], required: 'error', prBase: 'release/1' });
  assert.match(unknown.last(unknown.land(['feature', '--body-file', unknown.body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' })), /^STOP checks-timeout 40 .*（pending：讀不到必要檢查清單）/);
  for (const seed of [{}, flow(JSON.stringify({ enabled: false, coordinator: 'cloud' })), flow(JSON.stringify({ enabled: true, coordinator: 'actions' }))]) {
    const { body, land } = fixture(t, { seed: { ...requester('CHECK_RUNNING d-1'), ...seed }, checks: [[PRIVACY]], required: 'error' });
    const result = land(['feature', '--body-file', body]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
});
test('離期限太近：不開始申請，印 WARN，等到期限', t => {
  const { main, body, land, last } = fixture(t, { seed: requester('CHECK_REQUESTED 40 x d-1'), checks: [[PRIVACY]], required: CLOUD_REQUIRED });
  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500', LAND_CLOUD_REQUEST_TIMEOUT_MS: '60000' });
  assert.deepEqual(result.stdout.match(/^CLOUD_CHECK .*$/gm), ['CLOUD_CHECK 40 WARN 離期限不到 60 秒，不再申請']);
  assert.match(last(result), /^STOP checks-timeout 40 /);
  assert.deepEqual(requestsOf(main), []);
});
test('申請程式卡住：到時限就中止、印 WARN，不會一直等下去', t => {
  const { body, land, last } = fixture(t, { seed: { 'scripts/cloud/request-check.mjs': 'setInterval(() => {}, 1000);\n' }, checks: [[PRIVACY]], required: CLOUD_REQUIRED });
  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '1500', LAND_CLOUD_REQUEST_TIMEOUT_MS: '300' });
  assert.match(result.stdout, /^CLOUD_CHECK 40 WARN 申請超過 \d+ 秒沒有結束，已中止$/m);
  assert.match(last(result), /^STOP checks-timeout 40 /);
});
test('必要檢查有 cloud-check 而還沒有狀態：申請一次、等它通過才合併', t => {
  const { main, body, land, calls, prs, last } = fixture(t, { seed: requester('CHECK_REQUESTED 40 x d-1'), checks: [[PRIVACY], [PRIVACY], [PRIVACY], [PRIVACY, cloudStatus('PENDING')], [PRIVACY, cloudStatus('SUCCESS')]], required: CLOUD_REQUIRED });
  const result = land(['feature', '--keep-branch', '--body-file', body], undefined, QUICK);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^CLOUD_CHECK 40 CHECK_REQUESTED 40 x d-1$/m);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
  assert.deepEqual(requestsOf(main), ['40'], '隔一段時間才再申請');
  assert.equal(calls().match(CHECK_POLL).length, 5);
});
for (const [name, required, checks, pattern] of [
  ['一直沒有狀態', CLOUD_REQUIRED, [PRIVACY], /^STOP checks-timeout 40 .*（pending：cloud-check）/],
  ['狀態還在 pending', CLOUD_REQUIRED, [PRIVACY, cloudStatus('PENDING')], /^STOP checks-timeout 40 .*（pending：cloud-check）/],
  ['狀態是 failure', CLOUD_REQUIRED, [PRIVACY, cloudStatus('FAILURE')], /^STOP ci-failed 40 https:\/\/github\.com\/o\/r\/pull\/40#issuecomment-1$/],
]) test(`cloud-check ${name}：不合併`, t => {
  const { body, land, calls, last } = fixture(t, { seed: requester('CHECK_RUNNING d-1'), checks: [checks], required });
  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), pattern);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
});
test('申請不了雲端檢查：STOP 帶原因，不合併；申請程式暫時失敗時只印出來，到期限才停', t => {
  const stopped = fixture(t, { seed: requester('CHECK_STOPPED cloud-stop', 3), checks: [[PRIVACY]], required: CLOUD_REQUIRED });
  const result = stopped.land(['feature', '--body-file', stopped.body], undefined, QUICK);
  assert.equal(result.status, 4);
  assert.equal(stopped.last(result), 'STOP cloud-check 40 CHECK_STOPPED cloud-stop');
  assert.doesNotMatch(stopped.calls(), /^gh pr merge /m);
  const broken = fixture(t, { seed: requester('', 1), checks: [[PRIVACY]], required: CLOUD_REQUIRED });
  const waited = broken.land(['feature', '--body-file', broken.body], undefined, { ...QUICK, LAND_CHECKS_TIMEOUT_MS: '3000', LAND_CLOUD_REQUEST_MS: '100' });
  assert.match(waited.stdout, /^CLOUD_CHECK 40 WARN boom$/m);
  assert.match(broken.last(waited), /^STOP checks-timeout 40 /);
  assert.ok(requestsOf(broken.main).length > 1, '隔一段時間再申請');
});
test('必要檢查沒有 cloud-check，或 PR 的 head 還是舊的：不申請雲端檢查', t => {
  const none = fixture(t, { seed: requester('CHECK_REQUESTED x'), checks: [PENDING, PENDING, PASS], required: ['checks'] });
  assert.equal(none.land(['feature', '--body-file', none.body], undefined, QUICK).status, 0);
  assert.deepEqual(requestsOf(none.main), []);
  const stale = fixture(t, { seed: requester('CHECK_REQUESTED x'), checks: [{ head: 'e'.repeat(40), checks: [PRIVACY] }], required: CLOUD_REQUIRED });
  assert.equal(stale.land(['feature', '--body-file', stale.body], undefined, { ...QUICK, LAND_CHECKS_TIMEOUT_MS: '3000' }).status, 4);
  assert.deepEqual(requestsOf(stale.main), []);
});

test('必要檢查 checks 一直沒登記：期限到 STOP checks-timeout 列出 checks，不合併', t => {
  const { body, land, calls, last } = fixture(t, { checks: [[PUSH_RUN[1]]], required: ['checks'] });

  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP checks-timeout 40 .*（pending：checks）/);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
});

// ci-run 先在 ci/<sha> 驗過同一個 SHA 時，PR 一開 rollup 就有那筆舊的 checks 通過；macOS 不是必要檢查後不能只憑它合併。
const CHECKS_YML = '.github/workflows/checks.yml';
const PUSH_INFO = { event: 'push', path: CHECKS_YML };
const EVERY_PR = 'on:\n  push:\n  pull_request:\n  schedule:\n';
const PR_LINUX = [PR_RUN[0], { ...PR_RUN[1], conclusion: 'SKIPPED' }];

test('只有 push run 的 checks 通過、PR 自己的 run 還沒登記 checks：等它通過才合併', t => {
  const { body, land, prs, last } = fixture(t, { seed: { [CHECKS_YML]: EVERY_PR }, checks: [PUSH_RUN, PUSH_RUN, [...PUSH_RUN, PR_LINUX[1]], [...PUSH_RUN, ...PR_LINUX]], required: ['checks'], runInfo: { 5: PUSH_INFO } });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^CHECKS_PASSED 40 4$/m);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
});

test('PR 自己的 run 一直沒登記：期限到 STOP checks-timeout 寫明在等它，不合併', t => {
  const { body, land, calls, last } = fixture(t, { seed: { [CHECKS_YML]: EVERY_PR }, checks: [PUSH_RUN], required: ['checks'], runInfo: { 5: PUSH_INFO } });

  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP checks-timeout 40 .*（pending：checks（PR 自己的 run））/);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
});

test('workflow 的 pull_request 觸發有條件（PR 可能沒有 run）：不等，push run 通過就合併', t => {
  const { body, land, prs, last } = fixture(t, { seed: { [CHECKS_YML]: 'on:\n  push:\n  pull_request:\n    paths: [src/**]\n' }, checks: [PUSH_RUN], required: ['checks'], runInfo: { 5: PUSH_INFO } });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
});

test('runsOnEveryPr：只認不帶條件的 pull_request；本 repo 的 checks.yml 這類寫法是 true', () => {
  assert.equal(runsOnEveryPr(EVERY_PR), true);
  assert.equal(runsOnEveryPr('on:\n  pull_request:\n    # 註解\n  push:\n'), true);
  assert.equal(runsOnEveryPr('on:\n  pull_request:\n    branches: [main]\n'), false);
  assert.equal(runsOnEveryPr('on:\n  push:\n'), false);
  assert.equal(runsOnEveryPr(''), false);
});

test('PR 上只有 checks、沒有 checks-macos：通過就合併', t => {
  const { body, land, prs, last } = fixture(t, { checks: [[PUSH_RUN[0]]], required: ['checks'] });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
});

test('必要檢查讀的是 PR 的目標分支（名稱含 / 時編碼），不是 repo 的預設分支（#988）', t => {
  const { body, land, calls } = fixture(t, { checks: [PUSH_RUN], required: REQUIRED, prBase: 'release/1' });

  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual([...calls().matchAll(BRANCH_QUERY)].map(match => match[1]), ['release%2F1']);
});

for (const [name, timeout] of [['剩餘時間不到查詢時限', '500'], ['剩餘時間很長', '60000']]) {
  test(`讀必要檢查卡住（${name}）：查詢有固定的短時限，之後以重讀的 rollup 判定，期間通過就合併（#988 review）`, t => {
    const { body, land, prs, last } = fixture(t, { checks: [PUSH_RUN, [...PUSH_RUN, ...PR_RUN]], required: 'hang' });

    const started = Date.now();
    const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: timeout });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^CHECKS_PASSED 40 4$/m);
    assert.equal(last(result), `LANDED 40 ${prs()[0].mergeCommit.oid}`);
    assert.ok(Date.now() - started < 25000);
  });
}

test('讀必要檢查卡住，重讀後仍只有 skipping：期限到 STOP checks-timeout，不合併（#988 review）', t => {
  const { body, land, calls, last } = fixture(t, { checks: [PUSH_RUN], required: 'hang' });

  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP checks-timeout 40 .*（pending：checks-macos）/);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.equal(calls().match(CHECK_POLL).length, 2);
});

// 每列的 checks 依序是每次讀 PR 看到的結果；main 沒有必要檢查，release 要求 checks-macos，所以沿用 main 的清單會太早合併（CHECKS_PASSED 的數字不是 4）。
const ON_RELEASE = { base: 'release', checks: PUSH_RUN };
const RELEASE_PASSED = { base: 'release', checks: [...PUSH_RUN, ...PR_RUN] };
for (const [name, checks] of [
  ['查必要檢查的期間', [PUSH_RUN, ON_RELEASE, ON_RELEASE, ON_RELEASE, RELEASE_PASSED]],
  ['讀到清單之後的輪次', [[...PUSH_RUN, ...PENDING], [...PUSH_RUN, ...PENDING], ON_RELEASE, ON_RELEASE, RELEASE_PASSED]],
]) {
  test(`${name} PR 改了目標分支：重讀新分支的必要檢查，不沿用舊的（#988 review）`, t => {
    const { body, land, calls } = fixture(t, { checks, required: { main: [], release: REQUIRED } });

    const result = land(['feature', '--body-file', body]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^CHECKS_PASSED 40 4$/m);
    assert.deepEqual([...calls().matchAll(BRANCH_QUERY)].map(match => match[1]), ['main', 'release']);
  });
}

test('查必要檢查的期間 PR 改了目標分支，重讀時已全部通過：這一輪不判通過，再讀一次才合併（#988 review）', t => {
  const { body, land, calls } = fixture(t, { checks: [PUSH_RUN, RELEASE_PASSED], required: { main: [], release: REQUIRED } });

  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '1' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^CHECKS_PASSED 40 4$/m);
  assert.equal(calls().match(CHECK_POLL).length, 3);
});

test('已有失敗的檢查：不查必要檢查，直接 STOP ci-failed（#988 review）', t => {
  const { body, land, calls, last } = fixture(t, { checks: [[...PUSH_RUN, ...FAIL]], required: REQUIRED });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP ci-failed 40 /);
  assert.doesNotMatch(calls(), BRANCH_QUERY);
});

test('沒有只被略過的檢查：不查必要檢查，讀一次就合併（#988）', t => {
  const { body, land, calls } = fixture(t, { checks: [[...PUSH_RUN, ...PR_RUN]], required: 'error' });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(calls(), BRANCH_QUERY);
  assert.equal(calls().match(CHECK_POLL).length, 1);
});

// #991 第 1 項（#702 再犯）：箭頭後的指令沒帶期限時，照著重跑會一直停在預設 480 秒。上面的整合測試涵蓋「呼叫端有設」；
// 「沒設」要等 480 秒才走得到，直接測匯出的函式。
const reasonWith = env => checksTimeoutReason(40, [{ name: 'checks-macos', bucket: 'pending' }], 'node scripts/land.mjs feature', [], env);

test('STOP checks-timeout：沒設 LAND_CHECKS_TIMEOUT_MS 時指令帶 1800000，並註明要在背景跑（#991）', () => {
  // 空字串照 CHECKS_TIMEOUT_MS 的讀法等於沒設；不是數字的值不能原樣貼回 shell，也當沒設。
  for (const env of [{}, { LAND_CHECKS_TIMEOUT_MS: '' }, { LAND_CHECKS_TIMEOUT_MS: '  ' }, { LAND_CHECKS_TIMEOUT_MS: '8m; true' }]) {
    assert.equal(reasonWith(env), 'checks-timeout 40 → 重跑同一指令接著等，須用 Bash run_in_background 在背景跑（前景呼叫 600 秒就被中斷）（pending：checks-macos）：LAND_CHECKS_TIMEOUT_MS=1800000 node scripts/land.mjs feature', JSON.stringify(env));
  }
});

test('STOP checks-timeout：設了 LAND_CHECKS_TIMEOUT_MS 時指令沿用該值，前後空白不帶進那一行（#991）', () => {
  assert.equal(reasonWith({ LAND_CHECKS_TIMEOUT_MS: ' 900000\n' }), 'checks-timeout 40 → 重跑同一指令接著等（pending：checks-macos）：LAND_CHECKS_TIMEOUT_MS=900000 node scripts/land.mjs feature');
});

test('STOP checks-timeout：有 LAND_RERUN_COMMAND 時那一行不加期限也不加註記（#991）', () => {
  for (const extra of [{}, { LAND_CHECKS_TIMEOUT_MS: '500' }]) {
    assert.equal(reasonWith({ LAND_RERUN_COMMAND: 'node scripts/land.mjs feature', ...extra }), 'checks-timeout 40 → 重跑同一指令接著等（pending：checks-macos）：node scripts/land.mjs feature');
  }
});

test('LAND_RERUN_COMMAND：呼叫端指定的重跑指令取代 land 自己的指令（pilot-land.mjs push）', t => {
  const { body, land, last } = fixture(t, { checks: [PENDING] });
  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500', LAND_RERUN_COMMAND: "node scripts/pilot-land.mjs push --title 'batch 1'" });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP checks-timeout 40 → 重跑同一指令接著等（pending：\S+）：node scripts\/pilot-land\.mjs push --title 'batch 1'$/);
});

// 真實發生過的錯：Push gate 中途斷掉，重跑時重開 PR 或重複合併（#27 commit d347010「Push gate 中斷可接回」）。
test('合併後收尾中斷，重跑：不重開 PR、不重複合併，只補完收尾', t => {
  const { main, wt, body, sh, land, calls, prs, temp, last } = fixture(t, { orcaFails: true });

  const first = land(['feature', '--body-file', body]);
  assert.equal(first.status, 4);
  assert.match(last(first), /^STOP worktree-rm /);
  assert.equal(prs()[0].state, 'MERGED');
  assert.equal(existsSync(wt), true);

  // Orca 恢復：換回會成功的假 Orca。
  const orca = join(temp, 'bin/orca');
  writeFileSync(orca, readFileSync(orca, 'utf8').replace('if (true)', 'if (false)'));
  const second = land(['feature', '--body-file', body], main);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(last(second), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
  assert.equal(prs().length, 1);
  assert.equal((calls().match(/^gh pr merge /gm) || []).length, 1);
  assert.equal((calls().match(/^gh pr create /gm) || []).length, 1);
  assert.equal(existsSync(wt), false);
  assert.equal(sh(main, 'rev-parse', 'HEAD'), prs()[0].mergeCommit.oid);
});

// 真實發生過的錯：收尾 STOP 後人手動用 Orca 移除 worktree，Orca 一起刪掉本機分支，重跑在 rev-parse refs/heads/<branch> 失敗（#49）。
test('本機分支已被刪、PR 已合入，重跑：接著刪 origin 分支、main 跟上，LANDED', t => {
  const { main, wt, body, sh, land, calls, prs, remoteHas, temp, last } = fixture(t, { orcaFails: true });

  const first = land(['feature', '--body-file', body]);
  assert.equal(first.status, 4);
  assert.match(last(first), /^STOP worktree-rm /);
  // 人手動移除：Orca 刪掉 worktree 與本機分支，並把主 checkout 設成 bare，再自己還原。
  const orca = join(temp, 'bin/orca');
  writeFileSync(orca, readFileSync(orca, 'utf8').replace('if (true)', 'if (false)'));
  assert.equal(spawnSync(orca, ['worktree', 'rm', '--worktree', `path:${wt}`], { env: { ...env, ...IDENTITY } }).status, 0);
  sh(main, 'config', 'core.bare', 'false');
  assert.equal(sh(main, 'branch', '--list', 'feature'), '');
  assert.equal(remoteHas('feature'), true);

  const second = land(['feature', '--body-file', body], main);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(last(second), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
  assert.equal(prs().length, 1);
  assert.equal((calls().match(/^gh pr merge /gm) || []).length, 1);
  assert.equal(remoteHas('feature'), false);
  assert.equal(sh(main, 'rev-parse', 'HEAD'), prs()[0].mergeCommit.oid);
});

test('本機分支不在、也沒有已合入的 PR：STOP no-branch，不開 PR', t => {
  const { main, wt, body, sh, land, calls, last } = fixture(t);
  sh(main, 'worktree', 'remove', wt);
  sh(main, 'branch', '-D', 'feature');

  const result = land(['feature', '--body-file', body], main);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP no-branch feature/);
  assert.doesNotMatch(calls(), /^gh pr create /m);
});

// #37：pilot 的 batch 已 push、PR 還開著就中斷（如 CI 等到逾時），checkpoint 還是 `merged <sha>`（LANDED 之後才設 pushed），
// Probe 印 RESUME_PUSH 後重跑 Push gate：沿用開著的 PR 從等 CI、合併那步接著做，不重開 PR。
// #430：`arg in VALUE_FLAGS` 會讓 constructor、toString 命中 Object.prototype，被當成帶值旗標吃掉下一個引數。
test('未知旗標（含 constructor、toString）：用法錯誤 exit 2', () => {
  const cwd = mkdtempSync(join(realTmpdir(), 'land-usage-'));
  try {
    for (const flag of ['constructor', 'toString']) {
      const result = spawnSync('node', [script, 'integration', flag, 'x'], { cwd, encoding: 'utf8' });
      assert.equal(result.status, 2, `${flag}：${result.stdout}${result.stderr}`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('--keep-branch：PR 開著時中斷，重跑沿用同一個 PR 接著合併', t => {
  const { main, wt, body, sh, land, calls, prs, last, temp } = fixture(t, { checks: [PENDING] });
  sh(main, 'worktree', 'remove', wt);
  sh(main, 'branch', '-m', 'feature', 'integration');

  const first = land(['integration', '--keep-branch', '--body-file', body], main, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(first.status, 4);
  assert.match(last(first), /^STOP checks-timeout/);
  assert.equal(prs()[0].state, 'OPEN');

  const state = join(temp, 'gh-state.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), checks: [PASS] }));
  const second = land(['integration', '--keep-branch', '--body-file', body], main);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(prs().length, 1);
  assert.equal(last(second), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
  assert.equal((calls().match(/^gh pr create /gm) || []).length, 1);
});

// pilot/integration 每批都開新 PR，舊的已合入 PR 不能被誤認成「已經合過」；upstream 不能被改成 origin/main（#27）。
test('--keep-branch：保留分支並跟上 origin/main；下一批有新 commit 時開新 PR', t => {
  const { main, wt, body, sh, land, calls, prs, remoteHas, last } = fixture(t);
  sh(main, 'worktree', 'remove', wt);
  sh(main, 'branch', '-m', 'feature', 'integration');

  const first = land(['integration', '--keep-branch', '--body-file', body], main);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.doesNotMatch(calls(), /^orca /m);
  assert.equal(remoteHas('integration'), true);
  assert.equal(sh(main, 'rev-parse', 'integration'), prs()[0].mergeCommit.oid);
  assert.equal(sh(main, 'rev-parse', 'origin/integration'), prs()[0].mergeCommit.oid);
  assert.equal(sh(main, 'rev-parse', '--abbrev-ref', 'integration@{upstream}'), 'origin/integration');

  sh(main, 'worktree', 'add', '-q', wt, 'integration');
  writeFileSync(join(wt, 'b.txt'), 'b\n');
  sh(wt, 'add', 'b.txt');
  sh(wt, 'commit', '-q', '-m', 'batch 2');
  const second = land(['integration', '--keep-branch', '--body-file', body], main);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(prs().length, 2);
  assert.equal(last(second), `LANDED ${prs()[1].number} ${prs()[1].mergeCommit.oid}`);
  assert.equal(existsSync(wt), true);
});

// 真實發生過的錯（PR #50）：pilot/integration 沒包含 origin/main 的 #48（CI 改 Node 24），push 事件跑舊 workflow 紅燈。
test('--keep-branch：分支沒包含 origin/main 時 STOP behind-main，不 push、不開 PR', t => {
  const { main, wt, body, sh, land, calls, remoteHas, last, temp } = fixture(t);
  sh(main, 'worktree', 'remove', wt);
  sh(main, 'branch', '-m', 'feature', 'integration');
  const other = join(temp, 'other');
  sh(temp, 'clone', '-q', join(temp, 'origin.git'), other);
  writeFileSync(join(other, 'ci.txt'), 'node 24\n');
  sh(other, 'add', 'ci.txt');
  sh(other, 'commit', '-q', '-m', 'ci: node 24');
  sh(other, 'push', '-q', 'origin', 'main');

  const result = land(['integration', '--keep-branch', '--body-file', body], main);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP behind-main integration/);
  assert.equal(remoteHas('integration'), false);
  assert.doesNotMatch(calls(), /^gh pr create /m);
});

// 真實發生過的錯（retro 2026-10-30）：開分支後主 checkout 被別的 session 切走，commit 落在別條分支，推出去的分支停在 main。
test('分支沒有 origin/main 以外的 commit：STOP no-commits，不 push、不開 PR', t => {
  const { main, body, sh, land, calls, remoteHas, last } = fixture(t);
  sh(main, 'branch', 'empty', 'origin/main');

  const result = land(['empty', '--body-file', body], main);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP no-commits empty/);
  assert.equal(remoteHas('empty'), false);
  assert.doesNotMatch(calls(), /^gh pr create /m);
});

test('沒有 PR 也沒給 --body-file：STOP no-body，不開 PR', t => {
  const { land, calls, last } = fixture(t);

  const result = land(['feature']);
  assert.equal(result.status, 4);
  assert.match(last(result), /^STOP no-body/);
  assert.doesNotMatch(calls(), /^gh pr create /m);
});

test('worktree 有未提交的改動：STOP dirty-worktree，連 push 都不做', t => {
  const { wt, body, land, remoteHas, last } = fixture(t);
  writeFileSync(join(wt, 'a.txt'), 'changed\n');

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4);
  assert.match(last(result), /^STOP dirty-worktree /);
  assert.equal(remoteHas('feature'), false);
});

// #173：retro 1031b（PR #168）兩次 STOP merge，衝突都只在戳記檔，手動 checkout --theirs、restamp、重跑檢查。
// repo 的 scripts/restamp.mjs（選配，同 pilot-unbare.sh）宣告戳記檔並負責重算；這裡的替身把 src/ 底下每個檔的內容記成一行。
const STAMP_HOOK = `import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
export const STAMP_FILES = ['stamp.json'];
export function restamp(tree, files) {
  const sources = Object.fromEntries(readdirSync(join(tree, 'src')).sort().map(name => [name, readFileSync(join(tree, 'src', name), 'utf8')]));
  writeFileSync(join(tree, 'stamp.json'), JSON.stringify({ files, sources }, null, 2) + '\\n');
  return spawnSync('git', ['-C', tree, 'add', 'stamp.json']).status === 0;
}
`;
const stamp = (sources, files = ['stamp.json']) => `${JSON.stringify({ files, sources }, null, 2)}\n`;
const STAMP_SEED = { 'scripts/restamp.mjs': STAMP_HOOK, 'src/a.txt': 'a0\n', 'src/b.txt': 'b0\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' }) };

test('PR 只有戳記檔和 main 衝突：合入 origin/main、restamp、跑檢查入口、push，印 RESTAMPED 後等 CI 並合併', t => {
  const { main, wt, origin, body, sh, land, calls, prs, last, pushMain, commitFeature } = fixture(t, { seed: STAMP_SEED });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  pushMain({ 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) });

  const result = land(['feature', '--body-file', body, '--check-command', 'bin/check --upstream']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = prs();
  const restamped = result.stdout.match(/^RESTAMPED (\d+) ([0-9a-f]{40})$/m);
  assert.ok(restamped, result.stdout);
  assert.equal(Number(restamped[1]), pr.number);
  // 檢查入口在 restamp 之後的 tip、工作樹乾淨時跑；CI 等的是那個 tip。
  assert.match(calls(), new RegExp(`^check --upstream ${restamped[2]} dirty=\\[\\]$`, 'm'));
  // 在等 CI 之前就先合入 main：只等一輪 CI（Bash 600 秒內放得下）、只送一次合併。
  const checkAt = calls().indexOf(`check --upstream ${restamped[2]}`);
  assert.ok(checkAt < calls().search(CHECK_POLL), calls());
  assert.equal((calls().match(/^gh pr merge /gm) || []).length, 1);
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  // 合併後 main 的戳記是 restamp 以合併後的來源重算的，不是任何一邊的舊戳記。
  assert.equal(sh(origin, 'show', 'main:stamp.json') + '\n', stamp({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }));
  assert.equal(sh(main, 'rev-parse', 'HEAD'), pr.mergeCommit.oid);
  assert.equal(existsSync(wt), false);
});

// #297：d0c762d 的 bin/check 跑超過 420 秒被中止，land 印 restamp-checks-failed … exit ETIMEDOUT，而同一個 SHA 獨立跑是綠的；失敗與逾時的處理不同。
test('restamp 後的檢查逾時：STOP restamp-checks-timeout，不 push、不合併', t => {
  const { wt, origin, body, sh, land, calls, last, pushMain, commitFeature } = fixture(t, { seed: STAMP_SEED });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  pushMain({ 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) });

  const result = land(['feature', '--body-file', body, '--check-command', 'exec sleep 60'], undefined, { LAND_LOCAL_CHECKS_TIMEOUT_MS: '1000' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const tip = sh(wt, 'rev-parse', 'HEAD');
  assert.match(last(result), new RegExp(`^STOP restamp-checks-timeout ${tip} `));
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.notEqual(sh(origin, 'rev-parse', 'feature'), tip);
});

test('restamp 後的檢查沒過：仍是 STOP restamp-checks-failed', t => {
  const { wt, body, sh, land, last, pushMain, commitFeature } = fixture(t, { seed: STAMP_SEED });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  pushMain({ 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) });

  const result = land(['feature', '--body-file', body, '--check-command', 'exit 3']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), new RegExp(`^STOP restamp-checks-failed ${sh(wt, 'rev-parse', 'HEAD')} exit 3 `));
});

// CoS item 67：heavy-slot 給這個 repo 0 個名額（fixture 的主 checkout 目錄名是 main）時，restamp 後的檢查交給 PR 的 checks；
// `--local-checks` 是 CI 不可用時的退路，維持在本機跑（帶 --fallback）；名額大於 0 時和以前一樣在本機檢查。
const QUOTA_ZERO = { HEAVY_CHECK_REPO_SLOTS: 'main=0' };

test('名額 0：restamp 後不在本機檢查，印 RESTAMP_CHECKS_DELEGATED、push，等 PR 的 checks 通過後合併', t => {
  const { body, land, calls, prs, last, pushMain, commitFeature } = fixture(t, { seed: STAMP_SEED, checks: [PENDING, PASS] });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  pushMain({ 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) });

  const result = land(['feature', '--body-file', body, '--check-command', 'bin/check --upstream'], undefined, QUOTA_ZERO);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = prs();
  const restamped = result.stdout.match(/^RESTAMPED (\d+) ([0-9a-f]{40})$/m);
  assert.ok(restamped, result.stdout);
  assert.match(result.stdout, new RegExp(`^RESTAMP_CHECKS_DELEGATED ${pr.number} ${restamped[2]}$`, 'm'));
  assert.doesNotMatch(calls(), /^check /m, '名額 0：本機不跑檢查入口');
  assert.equal(pr.headRefOid, restamped[2], '新 tip 已 push，PR 的 checks 驗的是它');
  assert.match(result.stdout, new RegExp(`^CHECKS_PASSED ${pr.number} `, 'm'));
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
});

test('名額 0、restamp 後 PR 的 checks 失敗：STOP ci-failed，不合併', t => {
  const { body, land, calls, prs, last, pushMain, commitFeature } = fixture(t, { seed: STAMP_SEED, checks: [FAIL] });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  pushMain({ 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) });

  const result = land(['feature', '--body-file', body], undefined, QUOTA_ZERO);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /^RESTAMP_CHECKS_DELEGATED /m);
  assert.match(last(result), /^STOP ci-failed /);
  assert.doesNotMatch(calls(), /^gh pr merge /m);
  assert.equal(prs()[0].state, 'OPEN');
});

test('名額 0 加 --local-checks（CI 不可用的退路）：push 前與 restamp 後的檢查都帶 --fallback 在本機跑', t => {
  const { wt, body, sh, land, calls, prs, comments, last, commitFeature } = fixture(t, {
    seed: STAMP_SEED, checks: [FAIL], mainMovesAtMerge: { 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) },
  });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  const tip = sh(wt, 'rev-parse', 'HEAD');
  const slots = mkdtempSync(join(realTmpdir(), 'land-quota-'));
  t.after(() => rmSync(slots, { recursive: true, force: true }));

  const result = land(['feature', '--body-file', body, '--local-checks', tip], undefined, { ...QUOTA_ZERO, HEAVY_CHECK_DIR: slots });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const restamped = result.stdout.match(/^RESTAMPED (\d+) ([0-9a-f]{40})$/m);
  assert.ok(restamped, result.stdout);
  assert.doesNotMatch(result.stdout, /^RESTAMP_CHECKS_DELEGATED /m);
  assert.match(calls(), new RegExp(`^check  ${tip} dirty=\\[\\]$`, 'm'));
  assert.match(calls(), new RegExp(`^check  ${restamped[2]} dirty=\\[\\]$`, 'm'));
  assert.doesNotMatch(calls(), CHECK_POLL);
  assert.equal(comments().length, 2);
  const records = readFileSync(join(slots, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => [r.label, r.fallback, r.exit]), [['main:land-checks', true, 0], ['main:land-checks', true, 0]], '經 --fallback 排隊，不是交給 CI');
  const [pr] = prs();
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
});

test('名額大於 0：restamp 後照舊在本機檢查，不印 RESTAMP_CHECKS_DELEGATED', t => {
  const { body, land, calls, prs, last, pushMain, commitFeature } = fixture(t, { seed: STAMP_SEED });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  pushMain({ 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) });

  const result = land(['feature', '--body-file', body], undefined, { HEAVY_CHECK_REPO_SLOTS: 'main=2' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const restamped = result.stdout.match(/^RESTAMPED (\d+) ([0-9a-f]{40})$/m);
  assert.ok(restamped, result.stdout);
  assert.doesNotMatch(result.stdout, /^RESTAMP_CHECKS_DELEGATED /m);
  assert.match(calls(), new RegExp(`^check  ${restamped[2]} dirty=\\[\\]$`, 'm'));
  assert.equal(last(result), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
});

test('--local-checks 逾時：STOP local-checks-timeout，不合併', t => {
  const { wt, body, sh, land, calls, last } = fixture(t, { checks: [FAIL] });
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const result = land(['feature', '--body-file', body, '--local-checks', tip, '--check-command', 'exec sleep 60'], undefined, { LAND_LOCAL_CHECKS_TIMEOUT_MS: '1000' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), new RegExp(`^STOP local-checks-timeout ${tip} `));
  assert.doesNotMatch(calls(), /^gh pr merge /m);
});

// CoS item 67：--check-command 經全機 heavy-slot 執行；slot 都被佔住而等到上限時 STOP slot-timeout（負載關卡），不跑檢查、不 push。
test('--local-checks 等 heavy-slot 逾時：STOP slot-timeout <sha> <秒數>s，不跑檢查、不 push、不合併', async t => {
  const { wt, body, sh, land, calls, remoteHas, last } = fixture(t, { checks: [FAIL] });
  const tip = sh(wt, 'rev-parse', 'HEAD');
  const slots = mkdtempSync(join(realTmpdir(), 'land-slots-'));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  const slotEnv = { HEAVY_CHECK_DIR: slots, HEAVY_CHECK_SLOTS: '1', LAND_SLOT_TIMEOUT_S: '0.5' };
  // 另一個 repo 的重型檢查佔住唯一的 slot，直到 gate 檔出現。
  const gate = join(slots, 'release');
  const other = spawn(...noDesktop(process.execPath, [new URL('./heavy-slot.mjs', import.meta.url).pathname, 'run', '--label', 'other:check', '--',
    'sh', '-c', gateLoop(gate, slots)]), { env: { ...env, ...slotEnv }, stdio: 'ignore', detached: true });
  t.after(() => killGroup(other));
  const lock = join(slots, 'slot-1.lock');
  for (let i = 0; i < 200 && !(existsSync(lock) && readFileSync(lock, 'utf8').includes('other:check')); i++) await sleep(25);

  const result = land(['feature', '--body-file', body, '--local-checks', tip], undefined, slotEnv);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), new RegExp(`^STOP slot-timeout ${tip} \\d+s$`));
  assert.doesNotMatch(calls(), /^check /m);
  assert.equal(remoteHas('feature'), false);
  writeFileSync(gate, '');
});

// #297：PR #296 合入時主 checkout 有未提交的改動，輸出 WARN main-not-synced、SYNC_SKILLS ok，已安裝的 retro 其實還是舊版。
test('main 沒跟上時不跑 sync-skills：WARN skills-not-updated <merge sha>，不印 SYNC_SKILLS', t => {
  const { main, body, land, prs, last } = fixture(t, { seed: { 'bin/sync-skills': '#!/bin/sh\necho ran\n' } });
  writeFileSync(join(main, 'dirty.txt'), 'x\n');

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = prs();
  assert.match(result.stdout, /^WARN main-not-synced /m);
  assert.match(result.stdout, new RegExp(`^WARN skills-not-updated ${pr.mergeCommit.oid}$`, 'm'));
  assert.doesNotMatch(result.stdout, /SYNC_SKILLS|WARN sync-skills/);
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
});

// #303：syncMain 的 --ff-only 只看分支與工作樹乾淨，快轉會刪掉只在主 checkout 有工作副本的私人檔（#286 在 pilot-close 補的同一個洞）。
const PROTECTED_SEED = { 'docs/agents/issue-run.md': '# adapter\n\nProtected paths: `private`\n', 'private/a.txt': 'only copy\n', 'bin/sync-skills': '#!/bin/sh\necho ran\n' };

/** adapter 宣告 private、feature 用 change 讓 private/a.txt 消失：PR 照常合入，主 checkout 不快轉、檔案還在，WARN 說明是哪個路徑。 */
function assertLandProtected(t, change) {
  const f = fixture(t, { seed: PROTECTED_SEED });
  const before = f.sh(f.main, 'rev-parse', 'HEAD');
  change(f);
  f.sh(f.wt, 'commit', '-q', '-m', 'feature: private 消失');
  const result = f.land(['feature', '--body-file', f.body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = f.prs();
  assert.equal(f.last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  assert.match(result.stdout, /^WARN main-not-synced 快轉會刪掉被保護的路徑 private\/a\.txt/m);
  assert.match(result.stdout, new RegExp(`^WARN skills-not-updated ${pr.mergeCommit.oid}$`, 'm'));
  assert.doesNotMatch(result.stdout, /^MAIN |SYNC_SKILLS/m);
  assert.equal(f.sh(f.main, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(f.main, 'private/a.txt'), 'utf8'), 'only copy\n');
}

test('adapter 宣告 Protected paths、快轉會刪掉它底下的追蹤檔：已合入照樣 LANDED，主 checkout 不快轉，WARN 說明路徑', t => {
  assertLandProtected(t, f => f.sh(f.wt, 'rm', '-q', 'private/a.txt'));
});

test('adapter 宣告的路徑被改名或換成 symlink：一樣算消失，不快轉', t => {
  assertLandProtected(t, f => f.sh(f.wt, 'mv', 'private/a.txt', 'private/b.txt'));
  assertLandProtected(t, f => {
    rmSync(join(f.wt, 'private/a.txt'));
    symlinkSync('../a.txt', join(f.wt, 'private/a.txt'));
    f.sh(f.wt, 'add', 'private/a.txt');
  });
});

test('adapter 的 Protected paths: 行沒有路徑：不快轉，WARN 說明宣告寫錯，照樣 LANDED', t => {
  const f = fixture(t, { seed: { 'docs/agents/issue-run.md': 'Protected paths: private\n' } });
  const before = f.sh(f.main, 'rev-parse', 'HEAD');
  const result = f.land(['feature', '--body-file', f.body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = f.prs();
  assert.equal(f.last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  assert.match(result.stdout, /^WARN main-not-synced .*Protected paths: 行沒有路徑/m);
  assert.equal(f.sh(f.main, 'rev-parse', 'HEAD'), before);
});

test('adapter 沒宣告 Protected paths：刪掉私人檔照舊快轉，輸出與現在相同', t => {
  const f = fixture(t, { seed: { 'docs/agents/issue-run.md': '# adapter\n\n見 `Protected paths:`。\n', 'private/a.txt': 'only copy\n' } });
  f.sh(f.wt, 'rm', '-q', 'private/a.txt');
  f.sh(f.wt, 'commit', '-q', '-m', 'feature: 刪 private');
  const result = f.land(['feature', '--body-file', f.body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = f.prs();
  assert.match(result.stdout, new RegExp(`^MAIN ${pr.mergeCommit.oid}$`, 'm'));
  assert.doesNotMatch(result.stdout, /WARN/);
  assert.equal(existsSync(join(f.main, 'private/a.txt')), false);
});

test('等 CI 期間 main 前進而合併被拒（--local-checks）：合入、restamp，改附新 tip 的本機檢查結果，不等 CI', t => {
  const { wt, origin, body, sh, land, calls, prs, comments, last, commitFeature } = fixture(t, {
    seed: STAMP_SEED, checks: [FAIL], mainMovesAtMerge: { 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) },
  });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const result = land(['feature', '--body-file', body, '--local-checks', tip]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const restamped = result.stdout.match(/^RESTAMPED (\d+) ([0-9a-f]{40})$/m);
  assert.ok(restamped, result.stdout);
  // CI 沒啟動（FAIL 只會被 waitChecks 讀到）：兩次都改用本機檢查，第二則留言附 restamp 後的 tip。
  assert.doesNotMatch(calls(), CHECK_POLL);
  assert.equal(comments().length, 2);
  assert.match(comments()[1].body, new RegExp(restamped[2]));
  assert.match(result.stdout, new RegExp(`^LOCAL_CHECKS ${restamped[1]} ${restamped[2]} CHECK_PASS`, 'm'));
  const [pr] = prs();
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  assert.equal(sh(origin, 'show', 'main:stamp.json') + '\n', stamp({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }));
});

// #899：gh 2.101.0 對衝突的 PR 不再印 `Pull Request has merge conflicts`，最後一行是 `gh pr checkout … && git merge origin/main`；不能靠 gh 的字樣判斷衝突。
const GH_2101_CONFLICT = [
  'X Pull request o/r#1 is not mergeable: the merge commit cannot be cleanly created.',
  'To have the pull request merged after all the requirements have been met, add the `--auto` flag.',
  'Run the following to resolve the merge conflicts locally:',
  '  gh pr checkout 1 && git fetch origin main && git merge origin/main',
].join('\n');

test('等 CI 期間 main 前進、gh 2.101.0 的新拒絕訊息（沒有 merge conflicts 字樣）：改問 git，仍合入、restamp 後合併（#899）', t => {
  const { origin, body, sh, land, prs, last, commitFeature } = fixture(t, {
    seed: STAMP_SEED, conflictStderr: GH_2101_CONFLICT,
    mainMovesAtMerge: { 'src/b.txt': 'b1\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) },
  });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^RESTAMPED \d+ [0-9a-f]{40}$/m);
  const [pr] = prs();
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  assert.equal(sh(origin, 'show', 'main:stamp.json') + '\n', stamp({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }));
});

test('合併被拒但不是衝突（分支保護、必要檢查沒過）：STOP merge 帶 gh 的最後一行，不合入 main、不重試', t => {
  const { wt, body, sh, land, calls, prs, last, commitFeature } = fixture(t, {
    seed: STAMP_SEED, mergeRefusal: 'X Pull request o/r#1 is not mergeable: required status check "ci" is expected.\nRun with --admin to bypass.',
  });
  commitFeature({ 'src/a.txt': 'a1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const [pr] = prs();
  assert.equal(last(result), `STOP merge ${pr.number} Run with --admin to bypass.`);
  assert.equal((calls().match(/^gh pr merge /gm) || []).length, 1);
  assert.doesNotMatch(result.stdout, /^RESTAMPED |^MAIN_MERGED /m);
  assert.equal(sh(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal(pr.state, 'OPEN');
});

test('戳記檔和其他檔一起衝突：merge --abort，STOP merge 列出衝突檔，分支不留合併中途狀態、不 push', t => {
  const { wt, origin, body, sh, land, prs, last, pushMain, commitFeature } = fixture(t, { seed: { ...STAMP_SEED, 'other.txt': 'o0\n' } });
  commitFeature({ 'other.txt': 'o1\n', 'stamp.json': stamp({ 'a.txt': 'a1\n', 'b.txt': 'b0\n' }) });
  pushMain({ 'other.txt': 'o2\n', 'stamp.json': stamp({ 'a.txt': 'a0\n', 'b.txt': 'b1\n' }) });
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const [pr] = prs();
  assert.equal(last(result), `STOP merge ${pr.number} conflict other.txt stamp.json`);
  assert.doesNotMatch(result.stdout, /^RESTAMPED /m);
  assert.equal(pr.state, 'OPEN');
  assert.equal(sh(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal(sh(wt, 'status', '--porcelain'), '');
  assert.equal(spawnSync('git', ['-C', wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 1);
  assert.equal(sh(origin, 'rev-parse', 'feature'), tip);
});

test('repo 沒有 scripts/restamp.mjs：衝突照舊 STOP merge，分支不留合併中途狀態', t => {
  const { wt, body, sh, land, prs, last, pushMain, commitFeature } = fixture(t, { seed: { 'stamp.json': 'x\n' } });
  commitFeature({ 'stamp.json': 'feature\n' });
  pushMain({ 'stamp.json': 'main\n' });
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(last(result), `STOP merge ${prs()[0].number} conflict stamp.json`);
  assert.equal(sh(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal(sh(wt, 'status', '--porcelain'), '');
});

// #281：mec-wiki 的預設分支是 master，land.mjs 寫死 main 逼得 setup 改名預設分支。
test('預設分支是 master：讀 origin/HEAD，PR 開向 master、合併後主 checkout 的 master 跟上', t => {
  const { main, body, sh, land, prs, last } = fixture(t, { base: 'master' });
  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pr] = prs();
  assert.equal(pr.base, 'master');
  assert.equal(last(result), `LANDED ${pr.number} ${pr.mergeCommit.oid}`);
  assert.equal(sh(main, 'symbolic-ref', '--short', 'HEAD'), 'master');
  assert.equal(sh(main, 'rev-parse', 'HEAD'), pr.mergeCommit.oid);
});

test('--main <branch> 優先於 origin/HEAD', t => {
  const { body, sh, land, prs, main } = fixture(t, { base: 'master' });
  sh(main, 'remote', 'set-head', 'origin', '--delete');
  const result = land(['feature', '--body-file', body, '--main', 'master']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(prs()[0].base, 'master');
});

test('pickPr：開著的優先；已合入只在 head 等於 tip 時沿用', () => {
  const merged = { state: 'MERGED', headRefOid: 'old' };
  assert.equal(pickPr([merged, { state: 'OPEN', number: 2 }], 'new').number, 2);
  assert.equal(pickPr([merged], 'old'), merged);
  assert.equal(pickPr([merged], 'new'), null);
});

test('pickMergedPr：只接 head 等於 tip 的已合入 PR；沒有 tip（origin 也沒有分支）回 null，不取最新的', () => {
  const newer = { state: 'MERGED', number: 3, headRefOid: 'b' };
  const older = { state: 'MERGED', number: 1, headRefOid: 'a' };
  assert.equal(pickMergedPr([{ state: 'OPEN', number: 4, headRefOid: 'a' }, newer, older], 'a'), older);
  assert.equal(pickMergedPr([newer, older], undefined), null);
  assert.equal(pickMergedPr([newer], 'c'), null);
});

test('checksVerdict：空的是 pending；有失敗或取消是 fail；全部通過或略過是 pass', () => {
  assert.equal(checksVerdict([]), 'pending');
  assert.equal(checksVerdict([{ bucket: 'pass' }, { bucket: 'pending' }]), 'pending');
  assert.equal(checksVerdict([{ bucket: 'pass' }, { bucket: 'cancel' }]), 'fail');
  assert.equal(checksVerdict([{ bucket: 'pass' }, { bucket: 'skipping' }]), 'pass');
});

test('checksVerdict：帶必要檢查時，只有 skipping 的必要檢查是 pending；null（讀不到清單）把每個只有 skipping 的都當成必要（#988）', () => {
  const pass = name => ({ name, bucket: 'pass' });
  const skip = name => ({ name, bucket: 'skipping' });
  const only = [pass('checks'), skip('checks-macos')];
  assert.equal(checksVerdict(only), 'pass');
  assert.equal(checksVerdict(only, []), 'pass');
  assert.equal(checksVerdict(only, ['checks']), 'pass');
  assert.equal(checksVerdict(only, ['checks', 'checks-macos']), 'pending');
  assert.equal(checksVerdict(only, null), 'pending');
  // 清單讀得到而必要檢查還沒登記：pending；沒有失敗以外的東西能蓋過它。
  assert.equal(checksVerdict([skip('checks-macos')], ['checks']), 'pending');
  assert.equal(checksVerdict([skip('checks-macos'), pass('other')], ['checks']), 'pending');
  assert.equal(checksVerdict([skip('checks-macos'), { name: 'other', bucket: 'fail' }], ['checks']), 'fail');
  for (const required of [['checks-macos'], null]) {
    assert.equal(checksVerdict([...only, pass('checks-macos')], required), 'pass');
    assert.equal(checksVerdict([...only, { name: 'checks', bucket: 'fail' }], required), 'fail');
    assert.equal(checksVerdict([...only, { name: 'checks', bucket: 'cancel' }], required), 'fail');
  }
});

test('rollupBucket：CheckRun 看 status 與 conclusion，StatusContext 看 state，分類同 gh pr checks', () => {
  assert.equal(rollupBucket({ status: 'COMPLETED', conclusion: 'SUCCESS' }), 'pass');
  assert.equal(rollupBucket({ status: 'COMPLETED', conclusion: 'NEUTRAL' }), 'skipping');
  assert.equal(rollupBucket({ status: 'COMPLETED', conclusion: 'SKIPPED' }), 'skipping');
  assert.equal(rollupBucket({ status: 'COMPLETED', conclusion: 'TIMED_OUT' }), 'fail');
  assert.equal(rollupBucket({ status: 'COMPLETED', conclusion: 'CANCELLED' }), 'cancel');
  assert.equal(rollupBucket({ status: 'QUEUED', conclusion: '' }), 'pending');
  assert.equal(rollupBucket({ state: 'ERROR' }), 'fail');
  assert.equal(rollupBucket({ state: 'PENDING' }), 'pending');
});

test('rollupChecks：head 不符回空；同一個 run 重跑只留最新一筆，push 與 pull_request 兩個 run 都留', () => {
  const run = (id, startedAt, conclusion) => ({ status: 'COMPLETED', conclusion, startedAt, name: 'checks', workflowName: 'w', detailsUrl: `https://github.com/o/r/actions/runs/${id}/job/${id}${startedAt.slice(1)}` });
  const view = statusCheckRollup => ({ headRefOid: 'new', statusCheckRollup });
  assert.deepEqual(rollupChecks({ headRefOid: 'old', statusCheckRollup: [run(1, 't1', 'FAILURE')] }, 'new'), []);
  assert.deepEqual(rollupChecks(view(null), 'new'), []);
  // 重跑：run 1 第一次失敗、第二次通過。
  assert.deepEqual(rollupChecks(view([run(1, 't1', 'FAILURE'), run(1, 't2', 'SUCCESS')]), 'new').map(check => check.bucket), ['pass']);
  // push 與 pull_request：不同 run id，晚開始的通過也不能蓋掉另一個 run 的失敗。
  assert.equal(checksVerdict(rollupChecks(view([run(1, 't1', 'FAILURE'), run(2, 't2', 'SUCCESS')]), 'new')), 'fail');
});

// #300：#286 的 PR #288 是接手前開的，land 帶新的 --title、--body-file 卻只在新開 PR 時用，舊描述（`6 個全過`）就這樣合入，沒有任何警告。
test('PR 已開著又帶 --title、--body-file：先更新 PR 再等 CI 合併', t => {
  const { body, land, calls, prs, last } = fixture(t, { checks: [PENDING] });
  assert.equal(land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '50' }).status, 4);
  const number = prs()[0].number;

  const state = join(dirname(body), 'gh-state.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), checks: [PASS] }));
  const result = land(['feature', '--title', '新標題', '--body-file', body]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(calls(), new RegExp(`^gh pr edit ${number} --title 新標題 --body-file ${body}$`, 'm'));
  assert.match(result.stdout, new RegExp(`^PR_UPDATED ${number}$`, 'm'));
  assert.equal(last(result), `LANDED ${number} ${prs()[0].mergeCommit.oid}`);
  const log = calls();
  assert.ok(log.indexOf('gh pr edit') < log.lastIndexOf('gh pr merge'), '要先更新才合併');
});

test('PR 已開著、沒帶 --title 也沒帶 --body-file：不動 PR', t => {
  const { body, land, calls, prs } = fixture(t, { checks: [PENDING] });
  assert.equal(land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '50' }).status, 4);
  const state = join(dirname(body), 'gh-state.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), checks: [PASS] }));
  assert.equal(land(['feature']).status, 0);
  assert.equal(prs()[0].state, 'MERGED');
  assert.doesNotMatch(calls(), /^gh pr edit /m);
});

test('更新既有 PR 失敗：STOP pr-edit，不合併', t => {
  const { body, land, calls, prs, last } = fixture(t, { checks: [PENDING] });
  assert.equal(land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '50' }).status, 4);
  const result = land(['feature', '--body-file', body], undefined, { FAKE_GH_EDIT_FAILS: '1' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), new RegExp(`^STOP pr-edit ${prs()[0].number} GraphQL: edit refused$`));
  assert.doesNotMatch(calls(), /^gh pr merge /m);
});

/** origin 的 pre-receive hook：前 `failures` 次 push 印 `message`（git 會加上 `remote: `）並拒絕，之後放行；attempts 回傳 hook 被呼叫的次數。 */
function rejectPushes(temp, origin, failures, message) {
  const count = join(temp, 'push-attempts');
  writeFileSync(count, '');
  const hook = join(origin, 'hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh
echo x >> ${JSON.stringify(count)}
[ "$(wc -l < ${JSON.stringify(count)})" -gt ${failures} ] && exit 0
echo ${JSON.stringify(message)} >&2
exit 1
`);
  chmodSync(hook, 0o755);
  return () => readFileSync(count, 'utf8').split('\n').filter(Boolean).length;
}
// 真實訊息：retro spay2 86eda4c4#4（jsonl 914，PR #313）。手寫重試迴圈第 3 次才成功，STOP 行也沒帶 remote: 那行。
const COMMIT_REFS = 'fatal error in commit_refs        ';

test('push 遇到 commit_refs：間隔重試，第 3 次成功就照常合入', t => {
  const { temp, origin, body, land, prs, last } = fixture(t);
  const attempts = rejectPushes(temp, origin, 2, COMMIT_REFS);
  const result = land(['feature', '--body-file', body], undefined, { LAND_PUSH_RETRY_MS: '1' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^PUSH_RETRY 1\/2 .*fatal error in commit_refs/m);
  assert.match(result.stdout, /^PUSH_RETRY 2\/2 /m);
  assert.equal(last(result), `LANDED ${prs()[0].number} ${prs()[0].mergeCommit.oid}`);
  assert.ok(attempts() >= 3);
});

test('push 連續遇到 commit_refs：重試 2 次後 STOP push，帶 remote: 內容，不開 PR', t => {
  const { temp, origin, body, land, prs, last } = fixture(t);
  const attempts = rejectPushes(temp, origin, 99, COMMIT_REFS);
  const result = land(['feature', '--body-file', body], undefined, { LAND_PUSH_RETRY_MS: '1' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP push error: failed to push some refs .*remote: fatal error in commit_refs$/);
  assert.equal(attempts(), 3);
  assert.deepEqual(prs(), []);
});

// retro spay2 7a7eb272#1：hook 的原因行後面還有 git 的 `error: failed to push some refs`，只取末行會看不到為什麼被擋
test('push 被本機 pre-push hook 擋下：STOP push 帶 hook 的 PUSH_…BLOCKED 行', t => {
  const { temp, main, origin, body, land, last } = fixture(t);
  const attempts = rejectPushes(temp, origin, 0, '');
  const hook = join(main, '.git/hooks/pre-push');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\necho 'PUSH_IDENTITY_BLOCKED refs/heads/feature 1 筆' >&2\necho 做法 >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const result = land(['feature', '--body-file', body]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(last(result), 'STOP push PUSH_IDENTITY_BLOCKED refs/heads/feature 1 筆');
  assert.equal(attempts(), 0);
});

test('push 被規則拒絕（不是伺服器端暫時失敗）：不重試，STOP push 帶 remote: 內容', t => {
  const { temp, origin, body, land, last } = fixture(t);
  const attempts = rejectPushes(temp, origin, 99, 'error: GH013: Repository rule violations found');
  const result = land(['feature', '--body-file', body], undefined, { LAND_PUSH_RETRY_MS: '1' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP push .*remote: error: GH013: Repository rule violations found$/);
  assert.doesNotMatch(result.stdout, /PUSH_RETRY/);
  assert.equal(attempts(), 1);
});

test('checksVerdict：必要檢查清單是空的時，只有略過不算通過，至少要有一筆真的通過', () => {
  const skip = { name: 'a', bucket: 'skipping' };
  assert.equal(checksVerdict([skip], []), 'pending');
  assert.equal(checksVerdict([skip]), 'pending');
  assert.equal(checksVerdict([skip, { name: 'b', bucket: 'pass' }], []), 'pass');
});

test('沒有主線保護（必要檢查清單是空的）而檢查全部略過：不合併，逾時行寫出是哪個檢查', t => {
  const { body, land, calls, last } = fixture(t, { checks: [[{ name: 'checks', status: 'COMPLETED', conclusion: 'SKIPPED' }]], required: [] });
  const result = land(['feature', '--body-file', body], undefined, { LAND_CHECKS_TIMEOUT_MS: '500' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(last(result), /^STOP checks-timeout 40 .*（pending：checks）/);
  assert.doesNotMatch(calls(), /^gh pr merge/m);
});

test('cloud/ 開頭的分支：檢查是綠的也 STOP cloud-branch，不 push、不開 PR、不合併', t => {
  const { body, land, calls, sh, main, wt, last } = fixture(t, { checks: [PASS] });
  sh(wt, 'branch', '-m', 'feature', 'cloud/issue-7');
  for (const flags of [[], ['--keep-branch'], ['--local-checks', sh(wt, 'rev-parse', 'HEAD')]]) {
    const result = land(['cloud/issue-7', '--body-file', body, ...flags]);
    assert.equal(result.status, 4, result.stdout + result.stderr);
    assert.match(last(result), /^STOP cloud-branch cloud\/issue-7 /);
  }
  assert.equal(calls(), '');
  assert.equal(sh(main, 'ls-remote', '--heads', 'origin', 'cloud/issue-7'), '');
});
