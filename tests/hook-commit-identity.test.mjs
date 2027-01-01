// .githooks/pre-push 與 pre-commit 擋身分不是 GitHub noreply 的提交（retro spay2 7a7eb272#1）。
// 真實情境：在 worktree 以機器的全域工作身分 commit，land.mjs push、開了 PR，CI 的個資檢查才以 GIT-IDENTITY 擋下；分支刪了，refs/pull 仍留著姓名與信箱。
// fixture：暫存 bare repo 當 origin，不碰 GitHub；信箱用拼的，免得本檔自己被個資檢查當成信箱。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';

// HOOKS_DIR：拿別版的 hook 跑同一份測試（先證明舊版放行）。
const hooks = process.env.HOOKS_DIR || new URL('../.githooks', import.meta.url).pathname;
// 本檔自己也會在 pre-commit hook 裡跑：先清掉繼承來的 GIT_*。
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const NOREPLY = 'fixture@users.noreply.github.com';
const GITHUB = ['noreply', 'github.com'].join('@');
const WORK = ['worker', 'corp.example.com'].join('@');
const WORK_NAME = 'Real Worker';

const identity = (author, committer = author) => ({
  GIT_AUTHOR_NAME: author === WORK ? WORK_NAME : 'fixture', GIT_AUTHOR_EMAIL: author,
  GIT_COMMITTER_NAME: committer === WORK ? WORK_NAME : 'fixture', GIT_COMMITTER_EMAIL: committer,
});

function fixture(t, hook) {
  const tmp = mkdtempSync(join(realTmpdir(), 'hook-identity-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const git = (cwd, args, extra = identity(NOREPLY)) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...env, ...extra } });
  const ok = (cwd, args, extra) => { const r = git(cwd, args, extra); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const origin = join(tmp, 'origin.git'), clone = join(tmp, 'clone');
  ok(tmp, ['init', '-q', '--bare', '-b', 'main', origin]);
  ok(tmp, ['init', '-q', '-b', 'main', clone]);
  ok(clone, ['commit', '-q', '--allow-empty', '-m', 'base']);
  ok(clone, ['remote', 'add', 'origin', origin]);
  ok(clone, ['push', '-q', 'origin', 'main']);
  ok(clone, ['switch', '-q', '-c', 'retro/x']);
  // 和 bin/sync-skills 建的一樣：hooks 目錄裡是指向正本的 symlink。
  if (hook) symlinkSync(join(hooks, hook), join(clone, '.git/hooks', hook));
  const commit = (message, who, cwd = clone) => { ok(cwd, ['commit', '-q', '--allow-empty', '-m', message], who); return ok(cwd, ['rev-parse', 'HEAD']); };
  const refs = () => ok(origin, ['for-each-ref', '--format=%(refname) %(objectname)']);
  return { tmp, origin, clone, git, ok, commit, refs };
}

const silent = result => assert.doesNotMatch(result.stdout + result.stderr, new RegExp(`${WORK}|corp\\.example|${WORK_NAME}`), '訊息不能帶出信箱或姓名');

/** push 被擋：遠端的 refs 沒變、每個 pattern 都在 stderr、沒有印出身分。 */
function assertBlocked(f, args, patterns, cwd = f.clone) {
  const before = f.refs();
  const push = f.git(cwd, ['push', ...args]);
  assert.equal(push.status, 1, push.stderr);
  for (const pattern of patterns) assert.match(push.stderr, pattern);
  silent(push);
  assert.equal(f.refs(), before);
}

test('一般網域信箱的提交推到新分支：拒絕，遠端沒有新 ref，訊息有短 SHA 與重建做法', t => {
  const f = fixture(t, 'pre-push');
  const sha = f.commit('work', identity(WORK));
  assertBlocked(f, ['-u', 'origin', 'retro/x'], [
    new RegExp(`^PUSH_IDENTITY_BLOCKED refs/heads/retro/x 1 筆：${sha.slice(0, 12)}\\(author,committer\\)`, 'm'),
    /git log -1 .*origin\/main/, /--reset-author/,
  ]);
});

test('照訊息的做法重建提交後推得上去', t => {
  const f = fixture(t, 'pre-push');
  f.commit('one', identity(WORK));
  f.commit('two', identity(NOREPLY, WORK));
  const lines = f.git(f.clone, ['push', 'origin', 'retro/x']).stderr.split('\n');
  const script = lines.filter(line => /^\s+(export|2\. git rebase) /.test(line)).map(line => line.replace(/^\s+(2\. )?/, ''));
  assert.equal(script.length, 3, lines.join('\n'));
  const rebuilt = spawnSync(...noDesktop('bash', ['-ec', script.join('\n')]), { cwd: f.clone, encoding: 'utf8', env });
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  f.ok(f.clone, ['push', 'origin', 'retro/x']);
  assert.equal(f.ok(f.clone, ['log', '--format=%s', 'origin/main..retro/x']), 'two\none');
});

test('author 是 noreply 而 committer 不是（以及反過來）：各自指出是哪一個', t => {
  const f = fixture(t, 'pre-push');
  const a = f.commit('a', identity(NOREPLY, WORK));
  const b = f.commit('b', identity(WORK, GITHUB));
  assertBlocked(f, ['origin', 'retro/x'], [/ 2 筆：/, new RegExp(`${a.slice(0, 12)}\\(committer\\)`), new RegExp(`${b.slice(0, 12)}\\(author\\)`)]);
});

test('多個提交只有中間一個不符：拒絕，只列那一個；同一次 push 的其他分支也沒推上去', t => {
  const f = fixture(t, 'pre-push');
  f.commit('one', identity(NOREPLY));
  f.ok(f.clone, ['branch', 'clean']);
  const bad = f.commit('two', identity(WORK));
  const last = f.commit('three', identity(NOREPLY));
  assertBlocked(f, ['origin', 'clean', 'retro/x'], [new RegExp(` 1 筆：${bad.slice(0, 12)}\\(`)]);
  assert.doesNotMatch(f.git(f.clone, ['push', 'origin', 'retro/x']).stderr, new RegExp(last.slice(0, 12)));
});

test('從 worktree、以網址當 remote 推：一樣擋', t => {
  const f = fixture(t, 'pre-push');
  const tree = join(f.tmp, 'tree');
  f.ok(f.clone, ['worktree', 'add', '-q', '-b', 'wt', tree]);
  f.commit('work', identity(WORK), tree);
  assertBlocked(f, ['origin', 'wt'], [/^PUSH_IDENTITY_BLOCKED refs\/heads\/wt 1 筆/m], tree);
  assertBlocked(f, [f.origin, 'wt'], [/^PUSH_IDENTITY_BLOCKED refs\/heads\/wt 1 筆/m], tree);
});

test('tag：指到不符的提交、或 tagger 不符都擋；tagger 是 noreply 時通過', t => {
  const f = fixture(t, 'pre-push');
  f.ok(f.clone, ['tag', '-a', '-m', 'v1', 'v1'], identity(WORK));
  assertBlocked(f, ['origin', 'v1'], [/^PUSH_IDENTITY_BLOCKED refs\/tags\/v1 1 筆：[0-9a-f]{12}\(tagger\)/m]);
  f.ok(f.clone, ['tag', '-a', '-m', 'v2', 'v2']);
  f.ok(f.clone, ['push', 'origin', 'v2']);
  f.commit('work', identity(WORK));
  f.ok(f.clone, ['tag', 'v3']);
  assertBlocked(f, ['origin', 'v3'], [/^PUSH_IDENTITY_BLOCKED refs\/tags\/v3 1 筆：[0-9a-f]{12}\(author,committer\)/m]);
});

test('遠端已刪、本機沒 prune 的 refs/remotes 還指著不符的提交：不算已在遠端，仍擋', t => {
  const f = fixture(t, 'pre-push');
  f.commit('work', identity(WORK));
  f.ok(f.clone, ['update-ref', 'refs/remotes/origin/gone', 'HEAD']);
  assertBlocked(f, ['origin', 'retro/x'], [/^PUSH_IDENTITY_BLOCKED /m]);
});

test('noreply 的提交通過；訊息內文提到一般信箱也通過；刪除遠端分支通過', t => {
  const f = fixture(t, 'pre-push');
  f.commit('plain', identity(NOREPLY));
  f.commit('merged on GitHub', identity(NOREPLY, GITHUB));
  f.commit(`subject\n\n聯絡 ${WORK}\ntagger x <${WORK}> 0 +0000`, identity(NOREPLY));
  f.ok(f.clone, ['push', '-u', 'origin', 'retro/x']);
  assert.match(f.refs(), /refs\/heads\/retro\/x/);
  f.ok(f.clone, ['push', 'origin', '--delete', 'retro/x']);
  assert.doesNotMatch(f.refs(), /retro\/x/);
});

test('不符的舊提交已在遠端：同分支續推、另開新分支都不擋；遠端 sha 本機沒有時也查得完', t => {
  const f = fixture(t);
  f.commit('old', identity(WORK));
  f.ok(f.clone, ['push', '-q', 'origin', 'retro/x']);
  symlinkSync(join(hooks, 'pre-push'), join(f.clone, '.git/hooks/pre-push'));
  f.commit('new', identity(NOREPLY));
  f.ok(f.clone, ['push', 'origin', 'retro/x']);
  f.ok(f.clone, ['switch', '-q', '-c', 'next']);
  f.commit('next', identity(NOREPLY));
  f.ok(f.clone, ['push', 'origin', 'next']);

  // 別的 clone 改寫了 next，本機沒 fetch：強推時 remote sha 本機沒有。
  const other = join(f.tmp, 'other');
  f.ok(f.tmp, ['clone', '-q', '-b', 'next', f.origin, other]);
  f.commit('elsewhere', identity(NOREPLY), other);
  f.ok(other, ['push', '-q', 'origin', 'next']);
  f.ok(f.clone, ['push', '--force', 'origin', 'next']);
  f.commit('elsewhere again', identity(NOREPLY), other);
  f.ok(other, ['push', '-q', '--force', 'origin', 'next']);
  f.commit('bad', identity(WORK));
  assertBlocked(f, ['--force', 'origin', 'next'], [/^PUSH_IDENTITY_BLOCKED refs\/heads\/next 1 筆/m]);
});

/** pre-commit 用：bin/check 換成假的，跑到就留下 `CHECK_PASS`。 */
function commitFixture(t) {
  const f = fixture(t, 'pre-commit');
  mkdirSync(join(f.clone, 'bin'));
  writeFileSync(join(f.clone, 'bin/check'), '#!/bin/sh\necho CHECK_PASS tests 1\n');
  chmodSync(join(f.clone, 'bin/check'), 0o755);
  f.ok(f.clone, ['add', '-A']);
  return f;
}

test('pre-commit：環境變數、git -c、--author 帶進來的一般信箱都在跑檢查前拒絕', t => {
  const f = commitFixture(t);
  const cases = [
    ['author,committer', ['commit', '-m', 'x'], identity(WORK)],
    ['author,committer', ['-c', `user.name=${WORK_NAME}`, '-c', `user.email=${WORK}`, 'commit', '-m', 'x'], {}],
    ['author', ['commit', '-m', 'x', `--author=${WORK_NAME} <${WORK}>`], identity(NOREPLY)],
    ['committer', ['commit', '-m', 'x'], identity(NOREPLY, WORK)],
  ];
  const head = f.ok(f.clone, ['rev-parse', 'HEAD']);
  for (const [roles, args, who] of cases) {
    const result = f.git(f.clone, args, who);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`^COMMIT_IDENTITY_BLOCKED ${roles}：`, 'm'));
    assert.doesNotMatch(result.stderr, /CHECK_PASS/);
    silent(result);
    assert.equal(f.ok(f.clone, ['rev-parse', 'HEAD']), head);
  }
});

test('pre-commit：noreply 身分照常跑檢查；--amend 沿用不符的 author 時擋，--reset-author 後通過', t => {
  const f = commitFixture(t);
  const passed = f.git(f.clone, ['commit', '-m', `提到 ${WORK}`]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stderr, /^CHECK_PASS tests 1$/m);

  rmSync(join(f.clone, '.git/hooks/pre-commit'));
  f.commit('old', identity(WORK));
  symlinkSync(join(hooks, 'pre-commit'), join(f.clone, '.git/hooks/pre-commit'));
  const kept = f.git(f.clone, ['commit', '--amend', '--allow-empty', '-m', 'reworded']);
  assert.equal(kept.status, 1, kept.stderr);
  assert.match(kept.stderr, /^COMMIT_IDENTITY_BLOCKED author：/m);
  f.ok(f.clone, ['commit', '--amend', '--allow-empty', '--reset-author', '-m', 'reworded']);
});
