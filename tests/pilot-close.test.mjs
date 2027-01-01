import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mergeSample, orcaReplySource } from './helpers/fake-orca.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';

const samplesDir = new URL('./helpers/fixtures/gh/', import.meta.url).pathname;
const GH_SAMPLES = Object.fromEntries(['issue-view', 'issue', 'issue-parent', 'issue-parent-404', 'sub-issues']
  .map(name => [name, JSON.parse(readFileSync(join(samplesDir, `${name}.json`), 'utf8'))]));

const script = new URL('../scripts/pilot-close.mjs', import.meta.url).pathname;
// pre-commit hook 匯出 GIT_DIR 等變數；繼承下去，腳本的 git 會指回本 repo 而不是 fixture。
// CLAUDE_CODE_REMOTE、GH_TRACKER_REST：gh-tracker.mjs 看到就改走 REST，假 gh 只認得 `gh issue …`（#1116）。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !['CLAUDE_CODE_REMOTE', 'GH_TRACKER_REST'].includes(key)));
const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const BRANCH = 'issue/76-pilot-close';
const REPO = 'ron03wlb/ron-skills';

// origin（bare）、主 checkout（main 已合入 issue 分支並 push）、Orca 建的成員 worktree，以及假 gh 與假 Orca。
// 假 gh 的狀態在 gh.json：issues 以號碼（跨 repo 用 `<owner>/<repo>#<m>`）為鍵，parent 指向母單，母單的子單由 parent 反查。
// 每次呼叫都記下參數（換行轉義成 \n，一次呼叫一行）與讀到的 stdin 位元組數；假 Orca 每次都在 stderr 印一行 WSL crashpad 錯誤和一行一般錯誤。
//   pushed     issue 分支也 push 到 origin；
//   unmerged   合入之後 issue 分支又多一個 commit（branch -d 會拒絕）；
//   body       Issue #76 的本文；
//   siblings   母單 #35 其他子單 { 號碼: 'OPEN' | 'CLOSED' }；
//   orcaDeletesBranch  Orca rm 一起刪掉已合入的本機分支（真實行為；false 時 branch 步驟由腳本 branch -d）；
//   rmFailures 前幾次 Orca worktree rm 照 #432 的實況失敗：stderr 印 WSL vsock 逾時行、回 runtime_error、exit 1，什麼都不動；lateFile 時那次另在 worktree 留下 late.txt，並把主 checkout 設成 bare。
// 假 gh 的輸出從 helpers/fixtures/gh 的真實樣本長出來（同 land.test.mjs）；Orca rm 沒有樣本，比照 land.test.mjs 回空的 result，腳本只看 ok。
function fixture(t, { pushed = false, unmerged = false, body = '', siblings = { 70: 'CLOSED' }, orcaDeletesBranch = true, request = false, rmFailures = 0, lateFile = false } = {}) {
  // request：成員是沒有 Issue 的請求分支（Issue 欄 `-`，#143），batch 是 req-10。
  const branch = request ? 'retro/hook-c-var' : BRANCH;
  const key = request ? 'req-10' : '76';
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-close-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const origin = join(temp, 'origin.git');
  const repo = join(temp, 'repo');
  const worktree = join(temp, 'workspaces/issue-76');
  git(temp, 'init', '-q', '--bare', '--initial-branch=main', origin);
  mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', branch, worktree, 'main');
  writeFileSync(join(worktree, 'close.txt'), 'close\n');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-qm', 'member');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #100', branch);
  git(repo, 'push', '-q', 'origin', 'main');
  const mergeSha = git(repo, 'rev-parse', 'HEAD');
  if (pushed) git(repo, 'push', '-q', 'origin', branch);
  if (unmerged) {
    writeFileSync(join(worktree, 'late.txt'), 'late\n');
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-qm', 'late');
  }
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(repo, `.scratch/pilot/batch-${key}.md`), `# batch ${key}
current: pushed ${mergeSha.slice(0, 7)}
integration: pilot/integration @ 629bfa9

| Issue | branch | worktree | handle | started | stuck-after | state | candidate |
|---|---|---|---|---|---|---|---|
| ${request ? '-' : 76} | ${branch} | ${worktree} | term_76 | 2026-10-31T06:38:56+08:00 | 90m | done | abc1234 |
| 77 | issue/77-other | /nowhere/issue-77 | term_77 | 2026-10-31T06:38:56+08:00 | 90m | moved batch-77 | |
regression: abc1234 exit 0 CHECK_PASS tests 300+40
`);

  const ghState = join(temp, 'gh.json');
  const issues = { 76: { state: 'OPEN', body, comments: [], parent: 35 }, 35: { state: 'OPEN', body: '', comments: [] } };
  for (const [n, state] of Object.entries(siblings)) issues[n] = { state, body: '', comments: [], parent: 35, reason: state === 'CLOSED' ? 'not_planned' : null };
  issues['acme/app#7'] = { state: 'OPEN', body: '', comments: [] };
  issues['http://192.168.200.202/spay/spay2#692'] = { state: 'OPEN', body: '', comments: [] };
  writeFileSync(ghState, JSON.stringify({ issues }));
  const log = join(temp, 'calls.log');
  writeFileSync(log, '');
  // gh-tracker.mjs 把旗標寫成 `--長名=值`、repo 寫成 `github.com/<owner>/<repo>`，兩種寫法都認。
  const record = `const fs = require('fs'); const args = process.argv.slice(2);
const arg = k => (args.includes(k) ? args[args.indexOf(k) + 1] : args.find(a => a.startsWith(k + '='))?.slice(k.length + 1));
let stdin = 0; try { stdin = fs.readFileSync(0).length; } catch {}
fs.appendFileSync(${JSON.stringify(log)}, require('path').basename(process.argv[1]) + ' ' + args.join(' ').replace(/\\n/g, '\\\\n') + ' <stdin ' + stdin + '>\\n');`;
  const gh = join(temp, 'bin/gh');
  mkdirSync(join(temp, 'bin'));
  writeFileSync(gh, `#!/usr/bin/env node
${record}
const GH_SAMPLES = ${JSON.stringify(GH_SAMPLES)};
const mergeSample = ${mergeSample.toString()};
const out = (name, patch) => console.log(JSON.stringify(mergeSample(GH_SAMPLES[name], patch, name)));
const state = JSON.parse(fs.readFileSync(${JSON.stringify(ghState)}, 'utf8')); const save = () => fs.writeFileSync(${JSON.stringify(ghState)}, JSON.stringify(state));
const repoOf = () => arg('--repo').replace(/^github\\.com\\//, '');
const key = n => (repoOf() === ${JSON.stringify(REPO)} ? n : repoOf() + '#' + n);
const [a, b, n] = args;
if (a === 'issue' && b === 'view') {
  const issue = state.issues[key(n)];
  const full = { state: issue.state, body: issue.body, comments: issue.comments.map(body => ({ body })) };
  out('issue-view', Object.fromEntries(arg('--json').split(',').map(f => [f, full[f]])));
} else if (a === 'issue' && b === 'comment') {
  if (state.issues[key(n)].deny) { console.error('HTTP 403: Resource not accessible by integration'); process.exit(1); }
  state.issues[key(n)].comments.push(arg('--body-file') ? fs.readFileSync(arg('--body-file'), 'utf8') : arg('--body')); save();
} else if (a === 'issue' && b === 'close') {
  Object.assign(state.issues[key(n)], { state: 'CLOSED', reason: 'completed' }); save();
} else if (a === 'api') {
  const [, owner, name, , m, sub] = b.replace(/\\?.*$/, '').split('/');
  if (owner + '/' + name !== ${JSON.stringify(REPO)}) { console.error('fake gh: repo ' + b); process.exit(1); }
  const children = Object.entries(state.issues).filter(([, i]) => i.parent === Number(m));
  if (sub === 'parent') {
    const parent = state.issues[m].parent;
    if (!parent) { const nf = GH_SAMPLES['issue-parent-404']; console.log(JSON.stringify(nf.stdout)); console.error(nf.stderr); process.exit(nf.exit); }
    out('issue-parent', { number: parent, state: state.issues[parent].state.toLowerCase() });
  } else if (sub === 'sub_issues') {
    out('sub-issues', children.map(([c, i]) => ({ number: Number(c), state: i.state.toLowerCase(), state_reason: i.state === 'CLOSED' ? i.reason : null })));
  } else {
    const closed = children.filter(([, i]) => i.state === 'CLOSED').length;
    out('issue', { number: Number(m), state: state.issues[m].state.toLowerCase(),
      sub_issues_summary: { total: children.length, completed: closed, percent_completed: children.length ? Math.round(100 * closed / children.length) : 0 } });
  }
} else { console.error('fake gh: unknown ' + args.join(' ')); process.exit(1); }
`);
  // 假 glab：照 `glab issue view --help`、`glab issue note --help`，-R 是專案網址，留言只有 -m；view --comments 印文字，留言內文在其中。
  // deny 的對應單留言時回 403，模擬沒有權限或被擋下的寫入。
  const glab = join(temp, 'bin/glab');
  writeFileSync(glab, `#!/usr/bin/env node
${record}
const state = JSON.parse(fs.readFileSync(${JSON.stringify(ghState)}, 'utf8')); const save = () => fs.writeFileSync(${JSON.stringify(ghState)}, JSON.stringify(state));
const [a, b, n] = args; const issue = state.issues[arg('-R') + '#' + n];
if (!issue) { console.error('glab: 404 Not Found'); process.exit(1); }
if (a === 'issue' && b === 'view' && args.includes('--comments')) console.log('title:\\tx\\nstate:\\topen\\n\\n' + issue.comments.map(c => 'ron commented\\n' + c).join('\\n'));
else if (a === 'issue' && b === 'note' && args.includes('-m')) {
  if (issue.deny) { console.error('glab: 403 Forbidden'); process.exit(1); }
  issue.comments.push(arg('-m')); save();
} else { console.error('glab: unknown ' + args.join(' ')); process.exit(1); }
`);
  chmodSync(glab, 0o755);
  const terminals = join(temp, 'terminals.json');
  writeFileSync(terminals, JSON.stringify(['term_76']));
  const cli = join(temp, 'bin/orca');
  writeFileSync(cli, `#!/usr/bin/env node
${record}
${orcaReplySource()}
const { execFileSync } = require('child_process');
console.error('[1031/064000.123:ERROR:registration_protocol_win.cc(108)] CreateFile: 系統找不到指定的檔案。 (0x2)');
console.error('orca: warn sample');
const open = JSON.parse(fs.readFileSync(${JSON.stringify(terminals)}, 'utf8'));
const [a, b] = args;
// Orca 開的 worktree 只認 path: 選擇器（#49）。
const selector = args.includes('--worktree') ? arg('--worktree') : undefined;
const block = selector && execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
  .split(/\\n\\n+/).find(block => selector.startsWith('path:') && block.split('\\n').includes('worktree ' + selector.slice(5)));
if (selector && !block) fail('selector_not_found');
else if (a === 'terminal' && b === 'list') reply('list', { terminals: open.map(handle => ({ handle, worktreePath: selector.slice(5) })), totalCount: open.length });
else if (a === 'terminal' && b === 'close') { fs.writeFileSync(${JSON.stringify(terminals)}, JSON.stringify(open.filter(h => h !== arg('--terminal')))); reply('close', { close: { handle: arg('--terminal') } }); }
else if (a === 'worktree' && b === 'rm' && (() => { const f = ${JSON.stringify(join(temp, 'rm-count'))}; const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(n + 1)); return n < ${rmFailures}; })()) {
  console.error('<3>WSL (784354 - ) ERROR: UtilAcceptVsock:281: accept4 failed 110');
  if (${lateFile}) { fs.writeFileSync(require('path').join(selector.slice(5), 'late.txt'), 'late\\n'); execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'config', 'core.bare', 'true']); }
  fail('runtime_error');
  process.exitCode = 1;
}
else if (a === 'worktree' && b === 'rm') {
  // 照 \`orca worktree rm --help\`：一起刪掉能證明已合入的本機分支；照 WSL 實況把主 checkout 設成 bare（#20）。
  execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'worktree', 'remove', '--force', selector.slice(5)]);
  if (${orcaDeletesBranch}) try { execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'branch', '-d', block.match(/^branch refs\\/heads\\/(.+)$/m)[1]], { stdio: 'ignore' }); } catch {}
  execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'config', 'core.bare', 'true']);
  console.log(JSON.stringify({ ok: true, result: {} }));
}
else fail('unknown');
`);
  chmodSync(gh, 0o755);
  chmodSync(cli, 0o755);
  const close = (args = [key, '100', mergeSha]) => spawnSync('node', [script, ...args, '--repo', REPO], {
    cwd: repo, encoding: 'utf8', input: 'leftover-line\n', timeout: 60000,
    env: { ...env, PATH: `${join(temp, 'bin')}:${env.PATH}`, ORCA_CLI_COMMAND: cli, PILOT_CLOSE_ORCA_RETRY_MS: '1' },
  });
  const ghIssues = () => JSON.parse(readFileSync(ghState, 'utf8')).issues;
  const checkpoint = () => readFileSync(join(repo, `.scratch/pilot/batch-${key}.md`), 'utf8');
  const calls = () => readFileSync(log, 'utf8');
  const branchExists = () => spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`], { env }).status === 0;
  const remoteHas = () => spawnSync('git', ['-C', origin, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`], { env }).status === 0;
  const deny = id => { const state = JSON.parse(readFileSync(ghState, 'utf8')); state.issues[id].deny = true; writeFileSync(ghState, JSON.stringify(state)); };
  return { temp, origin, repo, worktree, mergeSha, close, issues: ghIssues, deny, checkpoint, calls, branchExists, remoteHas, terminals: () => JSON.parse(readFileSync(terminals, 'utf8')) };
}

const lines = result => result.stdout.trim().split('\n');
const STEPS = ['evidence', 'counterpart', 'close', 'terminal', 'worktree', 'branch', 'remote', 'parent'];

test('照 Close 依序做完每一步，母單子單全部結束就留言關閉；重跑時每一步都 SKIP', t => {
  const f = fixture(t, { pushed: true });
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // Orca rm 把主 checkout 設成 bare 由 Bare guard 還原，也一起刪掉已合入的本機分支，所以 branch 是 SKIP。
  assert.deepEqual(lines(result), ['SKIP 76 main', 'DONE 76 evidence', 'SKIP 76 counterpart', 'DONE 76 close', 'DONE 76 terminal',
    `UNBARE ${f.repo}`, 'DONE 76 worktree', 'SKIP 76 branch', 'DONE 76 remote', 'DONE 76 parent', 'CLOSED 76']);
  assert.equal(git(f.repo, 'rev-parse', '--is-bare-repository'), 'false');
  assert.match(f.calls(), /--worktree path:/);
  assert.doesNotMatch(f.calls(), /--worktree branch:/);
  const issues = f.issues();
  assert.equal(issues[76].state, 'CLOSED');
  assert.match(issues[76].comments[0], new RegExp(`https://github.com/${REPO}/pull/100`));
  assert.ok(issues[76].comments[0].includes(f.mergeSha));
  assert.match(issues[76].comments[0], /regression: abc1234 exit 0/);
  assert.equal(issues[35].state, 'CLOSED');
  assert.match(issues[35].comments[0], /#76 completed/);
  assert.match(issues[35].comments[0], /#70 not_planned/);
  assert.deepEqual(f.terminals(), []);
  assert.equal(existsSync(f.worktree), false);
  assert.equal(f.branchExists(), false);
  assert.equal(f.remoteHas(), false);
  assert.match(f.checkpoint(), /^current: closed$/m);
  // moved 的成員不處理。
  assert.doesNotMatch(result.stdout + f.calls(), /\b77\b/);

  const again = f.close();
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(lines(again), ['SKIP 76 main', ...STEPS.map(step => `SKIP 76 ${step}`), 'CLOSED 76']);
  assert.equal(f.issues()[76].comments.length, 1);
  assert.equal(f.issues()[35].comments.length, 1);
});

// coordinator 的 retro：LANDED 之後不用先手改成 `pushed`，`current: merged` 的 batch 跑完 Close 一樣是 `closed`。
test('current 還是 merged 時 Close 照樣做完並寫成 closed', t => {
  const f = fixture(t, { pushed: true });
  const file = join(f.repo, '.scratch/pilot/batch-76.md');
  writeFileSync(file, f.checkpoint().replace(/^current: .*$/m, `current: merged ${f.mergeSha}`));
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result).at(-1), 'CLOSED 76');
  assert.match(f.checkpoint(), /^current: closed$/m);
});

// .claude/settings.json 的 tracker 寫入只放行 gh-tracker.mjs（#96）：本 repo 的留言、關單都要經過它，跨 repo 的對應單照 #79 用裸 gh。
test('本 repo 的留言與關單（成員和母單）都經 gh-tracker.mjs；對應單留言照舊直接用 gh', t => {
  const f = fixture(t, { body: '## 背景\napp 對應單：acme/app#7\n' });
  writeFileSync(join(f.repo, '.scratch/pilot/counterpart-76.md'), `成員 ron03wlb/ron-skills#76 已合入（merge ${f.mergeSha}）。\n`);
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const writes = f.calls().split('\n').filter(line => /^gh issue (comment|close) /.test(line));
  assert.deepEqual(writes.map(line => line.split(' ').slice(0, 4).join(' ')),
    ['gh issue comment 76', 'gh issue comment 7', 'gh issue close 76', 'gh issue comment 35', 'gh issue close 35']);
  for (const line of writes.filter(line => !line.startsWith('gh issue comment 7 '))) assert.match(line, new RegExp(`--repo github\\.com/${REPO}\\b`), line);
  assert.match(writes[1], /--repo acme\/app --body-file /);
  assert.equal(f.issues()[76].state, 'CLOSED');
  assert.equal(f.issues()[35].state, 'CLOSED');
});

test('分支沒合進 main：branch -d 被拒時 STOP，分支還在，current 不改', t => {
  const f = fixture(t, { unmerged: true });
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(lines(result).pop(), /^STOP 76 branch .+/);
  assert.equal(f.branchExists(), true);
  assert.match(result.stderr, /not fully merged|未完全合併/, 'git 的 stderr 照常顯示');
  assert.doesNotMatch(f.checkpoint(), /^current: closed$/m);
  assert.doesNotMatch(result.stdout, /remote|parent|CLOSED/);
});

test('遠端沒有分支（ls-remote 回 2）印 SKIP；ls-remote 回其他 exit code 印 STOP', t => {
  const f = fixture(t, { orcaDeletesBranch: false });
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // Orca rm 沒刪分支時由腳本 branch -d。
  assert.ok(lines(result).includes('DONE 76 branch'));
  assert.equal(f.branchExists(), false);
  assert.ok(lines(result).includes('SKIP 76 remote'));

  const g = fixture(t, { siblings: {} });
  spawnSync('git', ['-C', g.repo, 'remote', 'set-url', 'origin', join(g.temp, 'missing.git')], { env });
  // main 已是 origin/main 的祖先：remote-tracking ref 還在，所以 main 步驟照常 SKIP。
  const broken = g.close();
  assert.equal(broken.status, 4, broken.stdout + broken.stderr);
  assert.match(lines(broken).pop(), /^STOP 76 remote ls-remote exit \d+/);
  assert.doesNotMatch(lines(broken).pop(), /exit 2\b/);
});

test('子行程的 stdin 接 /dev/null；Orca 的 crashpad 錯誤行濾掉，其他 stderr 照常顯示', t => {
  const f = fixture(t);
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(f.calls(), /<stdin [1-9]/);
  assert.doesNotMatch(result.stderr, /registration_protocol_win\.cc/);
  assert.match(result.stderr, /orca: warn sample/);
});

test('主 checkout 的 main 落後 origin/main 就先快轉；merge SHA 不在 origin/main 就 STOP，不動任何成員', t => {
  const f = fixture(t);
  git(f.repo, 'reset', '-q', '--hard', 'HEAD~1');
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result)[0], 'DONE 76 main');
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.mergeSha);

  const g = fixture(t);
  const result2 = g.close(['76', '100', '0123456789abcdef0123456789abcdef01234567']);
  assert.equal(result2.status, 4, result2.stdout + result2.stderr);
  assert.deepEqual(lines(result2), [lines(result2)[0]]);
  assert.match(lines(result2)[0], /^STOP 76 main /);
  assert.equal(g.issues()[76].comments.length, 0);
});

test('有對應單：交接檔不在就 STOP；寫好後重跑留言，再重跑就 SKIP', t => {
  const f = fixture(t, { body: '## 背景\napp 對應單：acme/app#7\n' });
  const first = f.close();
  assert.equal(first.status, 4, first.stdout + first.stderr);
  assert.deepEqual(lines(first), ['SKIP 76 main', 'DONE 76 evidence', `STOP 76 counterpart acme/app#7 缺 ${f.repo}/.scratch/pilot/counterpart-76.md`]);

  // 交接檔要寫出 merge SHA 與成員，重跑時才認得出已經留過言。
  writeFileSync(join(f.repo, '.scratch/pilot/counterpart-76.md'), '改了 Close\n');
  const incomplete = f.close();
  assert.equal(incomplete.status, 4);
  assert.match(lines(incomplete).pop(), /^STOP 76 counterpart acme\/app#7 .*ron03wlb\/ron-skills#76/);

  writeFileSync(join(f.repo, '.scratch/pilot/counterpart-76.md'), `成員 ron03wlb/ron-skills#76 已合入（merge ${f.mergeSha}）。\n`);
  const second = f.close();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(lines(second).slice(0, 3), ['SKIP 76 main', 'SKIP 76 evidence', 'DONE 76 counterpart']);
  assert.equal(f.issues()['acme/app#7'].comments.length, 1);
  const third = f.close();
  assert.ok(lines(third).includes('SKIP 76 counterpart'));
  assert.equal(f.issues()['acme/app#7'].comments.length, 1);
});

test('母單還有開著的子單就不關母單', t => {
  const f = fixture(t, { siblings: { 70: 'OPEN' } });
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(lines(result).includes('SKIP 76 parent'));
  assert.equal(f.issues()[35].state, 'OPEN');
});

test('沒有母單：SKIP parent，gh 的 404 不轉印到 stderr（#172）', t => {
  const f = fixture(t);
  const ghState = join(f.temp, 'gh.json');
  const state = JSON.parse(readFileSync(ghState, 'utf8'));
  delete state.issues[76].parent;
  writeFileSync(ghState, JSON.stringify(state));
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(lines(result).includes('SKIP 76 parent'));
  assert.doesNotMatch(result.stderr, /No parent issue found|HTTP 404/);
});

test('任何失敗都印 STOP：checkpoint 不在、gh 回的不是 JSON', t => {
  const f = fixture(t);
  const missing = f.close(['76-85', '100', f.mergeSha]);
  assert.equal(missing.status, 4, missing.stdout + missing.stderr);
  assert.deepEqual(lines(missing), [`STOP 76-85 checkpoint 缺 ${f.repo}/.scratch/pilot/batch-76-85.md`]);

  writeFileSync(join(f.temp, 'bin/gh'), '#!/bin/sh\necho "<html>rate limited</html>"\n');
  const garbled = f.close();
  assert.equal(garbled.status, 4, garbled.stdout + garbled.stderr);
  assert.match(lines(garbled).pop(), /^STOP 76 evidence /);
});

// git 對設了 upstream 的分支只比 upstream：分支 push 過、沒合進 main，`branch -d` 也只印 warning 就刪掉（review 實測）。
test('分支有 upstream 但沒合進 main：branch 步驟 STOP，不交給 branch -d，本機與遠端分支都還在', t => {
  const f = fixture(t, { pushed: true, unmerged: true, orcaDeletesBranch: false });
  git(f.worktree, 'push', '-q', '-u', 'origin', BRANCH);
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(lines(result).pop(), /^STOP 76 branch .*main/);
  assert.equal(f.branchExists(), true);
  assert.equal(f.remoteHas(), true);
});

test('上一輪中斷在 Orca 設成 bare 之後：重跑先還原 bare，再接著做', t => {
  const f = fixture(t);
  git(f.repo, 'worktree', 'remove', '--force', f.worktree);
  git(f.repo, 'config', 'core.bare', 'true');
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result)[0], `UNBARE ${f.repo}`);
  assert.equal(git(f.repo, 'rev-parse', '--is-bare-repository'), 'false');
  assert.equal(lines(result).pop(), 'CLOSED 76');
});

// #432：WSL 上 Orca worktree rm 偶爾 vsock 逾時（accept4 failed 110，緊接著重跑回 runtime_error），手動再 rm 一次就成功。
test('Orca worktree rm 第一次暫時失敗：隔一段時間重試一次就做完；連兩次失敗才 STOP worktree', t => {
  const f = fixture(t, { pushed: true, rmFailures: 1 });
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result).slice(4, 8), ['DONE 76 terminal', `UNBARE ${f.repo}`, 'DONE 76 worktree', 'SKIP 76 branch']);
  assert.equal(lines(result).pop(), 'CLOSED 76');
  assert.equal(f.calls().match(/worktree rm/g).length, 2);
  assert.equal(existsSync(f.worktree), false);

  const twice = fixture(t, { pushed: true, rmFailures: 2 });
  const stopped = twice.close();
  assert.equal(stopped.status, 4, stopped.stdout + stopped.stderr);
  assert.equal(lines(stopped).pop(), 'STOP 76 worktree orca runtime_error');
  assert.equal(twice.calls().match(/worktree rm/g).length, 2);
  assert.equal(existsSync(twice.worktree), true);
  assert.doesNotMatch(twice.checkpoint(), /^current: closed$/m);
});

// #763：未提交變更只印 `orca runtime_error` 時看不出原因（investing batch 619：暫存的 .claude/settings.json 與主分支相同）。
test('worktree 有未提交變更：rm 之前 STOP dirty 列出檔案，內容已等同 origin/main 的標 same-as，檔案不動', t => {
  const f = fixture(t, { pushed: true, rmFailures: 2 });
  // 主分支在成員合入之後另外改了 README.md；worktree 的 README.md 已暫存成同一內容。
  writeFileSync(join(f.repo, 'README.md'), 'landed\n');
  git(f.repo, 'commit', '-qam', 'later on main');
  git(f.repo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(f.worktree, 'README.md'), 'landed\n');
  git(f.worktree, 'add', 'README.md');
  const only = f.close();
  assert.equal(only.status, 4, only.stdout + only.stderr);
  assert.equal(lines(only).pop(), 'STOP 76 dirty README.md (same-as-origin/main)');

  // 另有內容不同的檔、主分支沒有的檔：列出但不標。
  writeFileSync(join(f.worktree, 'close.txt'), 'unsaved\n');
  writeFileSync(join(f.worktree, 'new file.txt'), 'draft\n');
  const before = git(f.worktree, 'status', '--porcelain');
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'STOP 76 dirty README.md (same-as-origin/main) close.txt "new file.txt"');
  assert.equal(git(f.worktree, 'status', '--porcelain'), before);
  assert.equal(readFileSync(join(f.worktree, 'README.md'), 'utf8'), 'landed\n');
  assert.equal(readFileSync(join(f.worktree, 'close.txt'), 'utf8'), 'unsaved\n');
  assert.equal(readFileSync(join(f.worktree, 'new file.txt'), 'utf8'), 'draft\n');
  assert.doesNotMatch(f.calls(), /worktree rm/);
  assert.equal(f.branchExists(), true);
  assert.doesNotMatch(f.checkpoint(), /^current: closed$/m);
});

test('dirty 標記：暫存內容另有不同、刪除、未追蹤但相同', t => {
  const f = fixture(t, { pushed: true });
  for (const name of ['staged.txt', 'untracked.txt']) writeFileSync(join(f.repo, name), 'landed\n');
  git(f.repo, 'add', 'staged.txt', 'untracked.txt');
  git(f.repo, 'commit', '-qm', 'later on main');
  git(f.repo, 'push', '-q', 'origin', 'main');
  // 工作樹等同主分支，但暫存的是別的內容：還原會丟掉它，不標。
  writeFileSync(join(f.worktree, 'staged.txt'), 'only in the index\n');
  git(f.worktree, 'add', 'staged.txt');
  writeFileSync(join(f.worktree, 'staged.txt'), 'landed\n');
  writeFileSync(join(f.worktree, 'untracked.txt'), 'landed\n');
  rmSync(join(f.worktree, 'README.md'));
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'STOP 76 dirty README.md staged.txt untracked.txt (same-as-origin/main)');
});

test('dirty 標記看磁碟上的內容：assume-unchanged 的檔實際不同就不標；未追蹤的 symlink 目標相同就標', t => {
  const f = fixture(t, { pushed: true });
  writeFileSync(join(f.repo, 'README.md'), 'landed\n');
  symlinkSync('README.md', join(f.repo, 'link'));
  git(f.repo, 'add', '.', ':!.scratch');
  git(f.repo, 'commit', '-qm', 'later on main');
  git(f.repo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(f.worktree, 'README.md'), 'landed\n');
  git(f.worktree, 'add', 'README.md');
  git(f.worktree, 'update-index', '--assume-unchanged', 'README.md');
  writeFileSync(join(f.worktree, 'README.md'), 'only on disk\n');
  symlinkSync('README.md', join(f.worktree, 'link'));
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'STOP 76 dirty README.md link (same-as-origin/main)');
});

test('dirty 比對用磁碟上的原始 bytes 與檔案模式：filter 正規化後相同、執行位不同都不標；目錄換成檔案仍列出整份清單', t => {
  const f = fixture(t, { pushed: true });
  mkdirSync(join(f.repo, 'parent'));
  writeFileSync(join(f.repo, 'parent/child'), 'child\n');
  writeFileSync(join(f.repo, '.gitattributes'), 'draft.txt ident\n');
  writeFileSync(join(f.repo, 'draft.txt'), '$Id$\n');
  writeFileSync(join(f.repo, 'mode.sh'), 'true\n');
  git(f.repo, 'add', '.gitattributes', 'draft.txt', 'parent', 'mode.sh');
  git(f.repo, 'commit', '-qm', 'later on main');
  git(f.repo, 'push', '-q', 'origin', 'main');
  git(f.worktree, 'merge', '-q', '--ff-only', 'main');
  git(f.worktree, 'rm', '-q', '--cached', 'draft.txt');
  writeFileSync(join(f.worktree, 'draft.txt'), '$Id: uncommitted local draft $\n');
  chmodSync(join(f.worktree, 'mode.sh'), 0o755);
  rmSync(join(f.worktree, 'parent'), { recursive: true });
  writeFileSync(join(f.worktree, 'parent'), 'now a file\n');
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const stop = lines(result).pop();
  assert.match(stop, /^STOP 76 dirty /);
  assert.deepEqual([...new Set(stop.split(' ').slice(3))].sort(), ['draft.txt', 'mode.sh', 'parent', 'parent/child']);
});

test('dirty 標記：symlink 目標只差非 UTF-8 bytes 也算不同；含單引號的檔名印 JSON 字串', { skip: process.platform === 'darwin' }, t => {
  const f = fixture(t, { pushed: true });
  symlinkSync(Buffer.from([0x74, 0xef, 0xbf, 0xbd]), join(f.repo, 'link'));
  git(f.repo, 'add', 'link');
  git(f.repo, 'commit', '-qm', 'later on main');
  git(f.repo, 'push', '-q', 'origin', 'main');
  symlinkSync(Buffer.from([0x74, 0xff]), join(f.worktree, 'link'));
  writeFileSync(join(f.worktree, "pilot's.txt"), 'draft\n');
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), `STOP 76 dirty link "pilot's.txt"`);
});

test('dirty 標記：git rm --cached 後同一路徑的 D 與 ?? 合併成一筆，暫存的刪除不等同 origin/main 就不標', t => {
  const f = fixture(t, { pushed: true });
  git(f.worktree, 'rm', '-q', '--cached', 'README.md');
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'STOP 76 dirty README.md');
});

test('dirty 標記：非 UTF-8 檔名各自照列成 JSON 字串但不標，不和解碼後同名的合法檔混淆', { skip: process.platform === 'darwin' }, t => {
  const f = fixture(t, { pushed: true });
  writeFileSync(join(f.repo, 'a\ufffd'), 'landed\n');
  git(f.repo, 'add', 'a\ufffd');
  git(f.repo, 'commit', '-qm', 'later on main');
  git(f.repo, 'push', '-q', 'origin', 'main');
  // 合法檔名 a\ufffd 未追蹤、內容相同；另兩個檔名的 bytes 解碼後都是 a\ufffd。
  writeFileSync(join(f.worktree, 'a\ufffd'), 'landed\n');
  for (const byte of [0xfe, 0xff]) writeFileSync(Buffer.concat([Buffer.from(`${f.worktree}/a`), Buffer.from([byte])]), 'draft\n');
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'STOP 76 dirty a\ufffd (same-as-origin/main) "a\ufffd" "a\ufffd"');
});

test('dirty 標記：上層目錄換成 symlink 時，連結目標裡內容相同的檔不算同一路徑，不標', t => {
  const f = fixture(t, { pushed: true });
  mkdirSync(join(f.repo, 'inside'));
  writeFileSync(join(f.repo, 'inside/child'), 'landed\n');
  git(f.repo, 'add', 'inside');
  git(f.repo, 'commit', '-qm', 'later on main');
  git(f.repo, 'push', '-q', 'origin', 'main');
  git(f.worktree, 'merge', '-q', '--ff-only', 'main');
  rmSync(join(f.worktree, 'inside'), { recursive: true });
  symlinkSync(join(f.repo, 'inside'), join(f.worktree, 'inside'));
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'STOP 76 dirty inside/child inside');
});

test('第一次 rm 失敗後才出現未提交變更：不再 rm，Bare guard 照跑，STOP dirty', t => {
  const f = fixture(t, { pushed: true, rmFailures: 1, lateFile: true });
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result).slice(-2), [`UNBARE ${f.repo}`, 'STOP 76 dirty late.txt']);
  assert.equal(f.calls().match(/worktree rm/g).length, 1);
  assert.equal(readFileSync(join(f.worktree, 'late.txt'), 'utf8'), 'late\n');
});

test('checkpoint 沒有 done 成員：STOP，不把 current 寫成 closed', t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, '.scratch/pilot/batch-76.md'), f.checkpoint().replace('| done |', '| stop |'));
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(lines(result).pop(), /^STOP 76 checkpoint /);
  assert.doesNotMatch(f.checkpoint(), /^current: closed$/m);
});

// 空的或手寫錯的 branch 會讓 remote 步驟拿它跑 ls-remote（空 pattern 列出全部 heads，exit 0）再 push --delete（#120）。
// 包一層 git 記下每次呼叫，確認停在任何寫入之前，連 ls-remote 都沒跑。
for (const [title, row, value] of [
  ['branch 欄是空字串', '| 76 |  |', ''],
  ['branch 的號碼和這一列的 Issue 不同', '| 71 | issue/72-x |', 'issue/72-x'],
]) {
  test(`done 成員的 ${title}：STOP branch-malformed，不跑任何 git 寫入、不留言`, t => {
    const f = fixture(t, { pushed: true });
    const gitLog = join(f.temp, 'git.log');
    const realGit = spawnSync(...noDesktop('sh', ['-c', 'command -v git']), { encoding: 'utf8', env }).stdout.trim();
    writeFileSync(join(f.temp, 'bin/git'), `#!/bin/sh\necho "$*" >> '${gitLog}'\nexec '${realGit}' "$@"\n`);
    chmodSync(join(f.temp, 'bin/git'), 0o755);
    writeFileSync(join(f.repo, '.scratch/pilot/batch-76.md'), f.checkpoint().replace(`| 76 | ${BRANCH} |`, row));
    const result = f.close();
    assert.equal(result.status, 4, result.stdout + result.stderr);
    const n = row.match(/\d+/)[0];
    assert.deepEqual(lines(result), [`STOP branch-malformed ${n} ${JSON.stringify(value)}`]);
    const gitCalls = existsSync(gitLog) ? readFileSync(gitLog, 'utf8') : '';
    // 腳本找主 checkout 的 `git worktree list` 有記到，才證明 PATH 上的 wrapper 有被用到。
    assert.match(gitCalls, /^worktree list/m);
    assert.doesNotMatch(gitCalls, /ls-remote|push|merge --ff-only|config core\.bare|branch -d/);
    assert.doesNotMatch(f.calls(), /issue comment|issue close|worktree rm|terminal close/);
    assert.equal(f.remoteHas(), true);
    assert.equal(f.issues()[76].state, 'OPEN');
    assert.doesNotMatch(f.checkpoint(), /^current: closed$/m);
  });
}

// #143：請求分支成員沒有 Issue，Close 只清理 worktree 與分支，不留言、不關單、不碰 tracker。
test('請求分支成員（Issue 欄 -）：只做 terminal、worktree、branch、remote，不呼叫 gh 與 gh-tracker', t => {
  const f = fixture(t, { pushed: true, request: true });
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const member = 'retro/hook-c-var';
  assert.deepEqual(lines(result), ['SKIP req-10 main', `DONE ${member} terminal`, `UNBARE ${f.repo}`, `DONE ${member} worktree`,
    `SKIP ${member} branch`, `DONE ${member} remote`, 'CLOSED req-10']);
  assert.doesNotMatch(f.calls(), /^(gh|gh-tracker\.mjs) /m);
  assert.deepEqual(f.issues()[76].comments, []);
  assert.equal(f.issues()[76].state, 'OPEN');
  assert.equal(existsSync(f.worktree), false);
  assert.equal(f.branchExists(), false);
  assert.equal(f.remoteHas(), false);
  assert.match(f.checkpoint(), /^current: closed$/m);
});

test('請求分支成員的 branch 不是 retro/<x>：任何寫入之前 STOP branch-malformed', t => {
  const f = fixture(t, { request: true });
  writeFileSync(join(f.repo, '.scratch/pilot/batch-req-10.md'), f.checkpoint().replace('| retro/hook-c-var |', '| main |'));
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP branch-malformed - "main"']);
  assert.equal(f.calls(), '');
});

// #79：GitLab 對應單（spay2 在自架 GitLab）照 COMMAND 用 glab issue note -R <專案網址> -m 留言；重跑時讀 glab issue view --comments 認出已留過。
const SPAY2 = 'http://192.168.200.202/spay/spay2#692';
test('GitLab 對應單：用 glab issue note -m 留言，不用 --body-file；再重跑就 SKIP', t => {
  const f = fixture(t, { body: '## 背景\nspay2 對應單：http://192.168.200.202/spay/spay2/-/issues/692\n' });
  writeFileSync(join(f.repo, '.scratch/pilot/counterpart-76.md'), `成員 ron03wlb/ron-skills#76 已合入（merge ${f.mergeSha}）。\n`);
  const first = f.close();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.deepEqual(lines(first).slice(0, 3), ['SKIP 76 main', 'DONE 76 evidence', 'DONE 76 counterpart']);
  const note = f.calls().split('\n').find(line => line.startsWith('glab issue note '));
  assert.match(note, /^glab issue note 692 -R http:\/\/192\.168\.200\.202\/spay\/spay2 -m 成員 ron03wlb\/ron-skills#76 /);
  assert.doesNotMatch(f.calls(), /glab .*(--body-file|\s-F\s)/);
  assert.equal(f.issues()[SPAY2].comments.length, 1);
  const second = f.close();
  assert.ok(lines(second).includes('SKIP 76 counterpart'), second.stdout);
  assert.equal(f.issues()[SPAY2].comments.length, 1);
});

// 跨 repo 寫入被權限或分類器擋下時不卡住 batch：印出交接檔與一行可直接 `!` 執行的指令交給人，Close 照常往下做。
test('對應單留言失敗：印 HANDOFF 與 ! 指令、該步 MANUAL，batch 照常 Close', t => {
  const f = fixture(t, { body: '## 背景\nspay2 對應單：http://192.168.200.202/spay/spay2/-/issues/692\napp 對應單：acme/app#7\n' });
  const file = join(f.repo, '.scratch/pilot/counterpart-76.md');
  writeFileSync(file, `成員 ron03wlb/ron-skills#76 已合入（merge ${f.mergeSha}）。\n`);
  f.deny(SPAY2);
  f.deny('acme/app#7');
  const result = f.close();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result).slice(0, 5), ['SKIP 76 main', 'DONE 76 evidence',
    `HANDOFF 76 spay/spay2#692 ! glab issue note 692 -R http://192.168.200.202/spay/spay2 -m "$(cat ${file})"`,
    `HANDOFF 76 acme/app#7 ! gh issue comment 7 --repo acme/app --body-file ${file}`,
    'MANUAL 76 counterpart']);
  assert.ok(lines(result).includes('DONE 76 close'));
  assert.equal(lines(result).at(-1), 'CLOSED 76');
  assert.match(result.stderr, /403 Forbidden/);
  assert.equal(f.issues()[SPAY2].comments.length, 0);
});

// 裸的 <owner>/<repo>#<m> 是 github.com：GitLab 的 spay/spay2#692 寫成裸 ref 時 gh 讀不到，STOP 要指出改寫成 issue 網址（#79 review）。
test('裸 ref 在 GitHub 讀不到：STOP 指出 GitLab 對應單要寫成 issue 網址', t => {
  const f = fixture(t, { body: '## 背景\nspay2 對應單：spay/spay2#692\n' });
  const result = f.close();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(lines(result).pop(), /^STOP 76 counterpart spay\/spay2#692 .*issue 網址/);
});
