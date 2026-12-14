// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// #929：從 git hook 呼叫、又要對某個 repo 下 git 指令時用的環境。git 給 pre-commit 的環境（#925 實測）：
// 一般 repo 只有相對 cwd 的 GIT_INDEX_FILE；linked worktree 另設絕對的 GIT_DIR，不設 GIT_WORK_TREE。
// 四種情況：兩種形狀 × 目標是自己／別的 repo；再以真的 pre-commit hook 重現 #924 的 `"commit":""`。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { git, run } from './test/repo-fixture.mjs';
import { gitEnv } from './git-env.mjs';

const helper = fileURLToPath(new URL('./git-env.mjs', import.meta.url));

/** 兩個各有一個 commit（a.txt）的 repo（self、other），self 另有 linked worktree `wt`。 */
function fixture(t) {
  const temp = mkdtempSync(join(realTmpdir(), 'git-env-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const make = name => {
    const repo = join(temp, name); mkdirSync(repo);
    git(repo, 'init', '-q', '--initial-branch=main');
    git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(repo, 'a.txt'), name); git(repo, 'add', '.'); git(repo, 'commit', '-qm', name);
    return repo;
  };
  const self = make('self'); const other = make('other');
  const wt = join(temp, 'wt'); git(self, 'worktree', 'add', '-q', '-b', 'wt', wt);
  return { temp, self, other, wt, otherHead: git(other, 'rev-parse', 'HEAD') };
}

const gitKeys = env => Object.keys(env).filter(key => key.startsWith('GIT_')).sort();
const base = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

test('一般 repo 的 hook 形狀（相對 GIT_INDEX_FILE）：目標是自己時帶回絕對化的 index，目標是別的 repo 時清光', t => {
  const { self, other, otherHead } = fixture(t);
  const env = { ...base, GIT_INDEX_FILE: '.git/index' };
  const own = gitEnv(self, { env, cwd: self });
  assert.deepEqual(gitKeys(own), ['GIT_INDEX_FILE']);
  assert.equal(own.GIT_INDEX_FILE, join(self, '.git/index'));
  assert.equal(own.PATH, env.PATH);
  const sub = join(self, 'sub'); mkdirSync(sub);
  assert.equal(gitEnv(sub, { env, cwd: self }).GIT_INDEX_FILE, join(self, '.git/index'), '目標是自己的子目錄也算自己');
  const foreign = gitEnv(other, { env, cwd: self });
  assert.deepEqual(gitKeys(foreign), []);
  assert.equal(run(other, ['git', 'rev-parse', 'HEAD'], { env: foreign }).stdout.trim(), otherHead);
});

test('linked worktree 的 hook 形狀（絕對 GIT_DIR、不設 GIT_WORK_TREE）：目標是自己時只帶回 index，目標是別的 repo 時清光', t => {
  const { self, other, wt, otherHead } = fixture(t);
  const gitDir = git(wt, 'rev-parse', '--absolute-git-dir');
  const env = { ...base, GIT_DIR: gitDir, GIT_INDEX_FILE: join(gitDir, 'index') };
  const own = gitEnv(wt, { env, cwd: wt });
  assert.deepEqual(gitKeys(own), ['GIT_INDEX_FILE']);
  assert.equal(own.GIT_INDEX_FILE, join(gitDir, 'index'));
  for (const target of [other, self]) assert.deepEqual(gitKeys(gitEnv(target, { env, cwd: wt })), [], `${target} 不是這個 worktree`);
  // 原樣繼承 GIT_DIR 就是 #924 的錯：-C 別的 repo 仍查到這個 worktree。
  assert.notEqual(run(other, ['git', 'rev-parse', 'HEAD'], { env }).stdout.trim(), otherHead);
  assert.equal(run(other, ['git', 'rev-parse', 'HEAD'], { env: gitEnv(other, { env, cwd: wt }) }).stdout.trim(), otherHead);
});

test('沒有 GIT_* 時原樣回傳複本；目標不是 git repo 時清光', t => {
  const { temp, self } = fixture(t);
  const env = { ...base };
  delete env.GIT_CONFIG_NOSYSTEM; delete env.GIT_CONFIG_GLOBAL;
  const out = gitEnv(self, { env, cwd: self });
  assert.deepEqual(out, env); assert.notEqual(out, env);
  const plain = join(temp, 'plain'); mkdirSync(plain);
  assert.deepEqual(gitKeys(gitEnv(plain, { env: { ...base, GIT_INDEX_FILE: '.git/index' }, cwd: self })), []);
});

test('git-dir 只差在結尾空白的兩個 repo 不算同一個：index 不帶給另一個', t => {
  const { temp } = fixture(t);
  const make = name => {
    const repo = join(temp, `sep-${name.length}`); mkdirSync(repo);
    git(repo, 'init', '-q', '--initial-branch=main', `--separate-git-dir=${join(temp, name)}`);
    return repo;
  };
  const spaced = make('meta '); const plain = make('meta');
  const env = { ...base, GIT_INDEX_FILE: join(temp, 'meta ', 'index') };
  assert.equal(gitEnv(spaced, { env, cwd: spaced }).GIT_INDEX_FILE, join(temp, 'meta ', 'index'));
  assert.deepEqual(gitKeys(gitEnv(plain, { env, cwd: spaced })), []);
});

test('目標經 symlink 再 `..` 走到別的 repo 時照 git 的解析，不以字串消去：index 不帶過去', t => {
  const { self, other } = fixture(t);
  mkdirSync(join(other, 'sub')); symlinkSync(join(other, 'sub'), join(self, 'link'));
  const env = { ...base, GIT_INDEX_FILE: '.git/index' };
  assert.deepEqual(gitKeys(gitEnv('link/..', { env, cwd: self })), []);
});

/** 在 repo 裝一支 pre-commit：以 helper 對 self（hook 所在）列 staged 檔、對 other 取 HEAD，寫進 out。 */
function hook(repo, other, out) {
  const script = join(repo, 'probe.mjs');
  writeFileSync(script, `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { gitEnv } from ${JSON.stringify(helper)};
const q = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv(dir) }).stdout.trim();
writeFileSync(${JSON.stringify(out)}, JSON.stringify({ staged: q(process.cwd(), 'diff', '--cached', '--name-only'), other: q(${JSON.stringify(other)}, 'rev-parse', 'HEAD') }));
`);
  const hooks = join(repo, '.hooks'); mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\nexec node ${JSON.stringify(script)}\n`); chmodSync(join(hooks, 'pre-commit'), 0o755);
  git(repo, 'config', 'core.hooksPath', hooks);
}

for (const shape of ['一般 repo', 'linked worktree']) {
  // `commit -a` 時 git 把這次的 index 放在 index.lock（GIT_INDEX_FILE 指向它），預設的 index 還沒有這次的改動：沒帶回 index 就讀不到。
  test(`真的 pre-commit（${shape}，commit -a）：對自己讀到這次 commit 的 index，對別的 repo 取到它的 HEAD（#924 的 "commit":""）`, t => {
    const { temp, self, other, wt, otherHead } = fixture(t);
    const repo = shape === '一般 repo' ? self : wt;
    const out = join(temp, `${shape === '一般 repo' ? 'self' : 'wt'}.json`);
    hook(repo, other, out);
    writeFileSync(join(repo, 'a.txt'), 'changed');
    git(repo, 'commit', '-qam', 'hooked');
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { staged: 'a.txt', other: otherHead });
  });
}
