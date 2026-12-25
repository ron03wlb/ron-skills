// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { copyScripts } from './test/script-deps.mjs';

// 正本的通用路徑：tracker 專案由 --repo 給（[host/]owner/repo），主分支由 --main 給；旁邊沒有 gh-tracker.mjs 時留言、關單直接用 gh。
// 經 gh-tracker、Orca 的 terminal／worktree 步驟、對應單與母單另在 ron-skills 的 tests/pilot-close.test.mjs 測。
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
// Probe 對 pilot-close 是選用檔：單獨帶入 pilot-close 時旁邊沒有它，「接著跑 Probe」的測試就 skip（#877 的做法）。
const PROBE = existsSync(new URL('./pilot-probe.mjs', import.meta.url));

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/**
 * origin（bare）＋ 主 checkout（`main` 分支已合入成員分支並 push）＋ 複製到 scripts/ 的正本（旁邊放什麼都不做的 pilot-unbare.sh）。
 * 成員 worktree 已經移除（terminal、worktree 步驟 SKIP），成員分支也 push 過。假 gh 以號碼記 Issue 狀態，每次呼叫記一行參數。
 * `protectedFile`：base 多一個 private/a.txt，成員把它刪掉；傳函式時改由它在成員分支上改動（會接著 commit）。
 * `adapter`：base 帶的 docs/agents/issue-run.md 內容（#303：保護路徑由 adapter 宣告）。
 * `header`：batch checkpoint 在 `current:` 之後多寫的表頭行（例如 `integration: <分支> @ <sha>`）。
 * 旁邊有 pilot-probe.mjs 時也複製它，傳回的 `probe()` 在同一個主 checkout 跑 Probe（假 gh 回空的池子）；沒有時 `probe` 是 undefined。
 */
function fixture(t, { main = 'main', tracker = false, protectedFile = false, adapter = null, header = '', extraEnv = {} } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-close-template-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const origin = join(temp, 'origin.git');
  const repo = join(temp, 'repo');
  git(temp, 'init', '-q', '--bare', `--initial-branch=${main}`, origin);
  mkdirSync(repo);
  git(repo, 'init', '-q', `--initial-branch=${main}`);
  writeFileSync(join(repo, '.gitignore'), '.scratch/\nscripts/\n');
  if (protectedFile) {
    mkdirSync(join(repo, 'private'));
    writeFileSync(join(repo, 'private/a.txt'), 'only copy\n');
  }
  if (adapter !== null) {
    mkdirSync(join(repo, 'docs/agents'), { recursive: true });
    writeFileSync(join(repo, 'docs/agents/issue-run.md'), adapter);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', main);
  git(repo, 'switch', '-q', '-c', 'issue/12-x');
  writeFileSync(join(repo, 'x.txt'), 'x\n');
  git(repo, 'add', 'x.txt');
  if (typeof protectedFile === 'function') protectedFile(repo);
  else if (protectedFile) git(repo, 'rm', '-q', 'private/a.txt');
  git(repo, 'commit', '-qm', 'member');
  git(repo, 'push', '-q', 'origin', 'issue/12-x');
  git(repo, 'switch', '-q', main);
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #5', 'issue/12-x');
  git(repo, 'push', '-q', 'origin', main);
  const sha = git(repo, 'rev-parse', 'HEAD');
  // 主 checkout 的 main 落後 origin/main 時 Close 要 --ff-only 跟上：讓本機退回一個 commit。
  git(repo, 'reset', '-q', '--hard', 'HEAD^');

  const scripts = join(repo, 'scripts');
  // 依 import 相依閉包複製（#473、#454-3）；pilot-unbare.sh 由下面換成替身。
  copyScripts(new URL('.', import.meta.url).pathname, scripts, ['pilot-close.mjs', ...(PROBE ? ['pilot-probe.mjs'] : [])]);
  writeFileSync(join(scripts, 'pilot-unbare.sh'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(scripts, 'pilot-unbare.sh'), 0o755);
  const log = join(temp, 'calls.log');
  writeFileSync(log, '');
  if (tracker) writeFileSync(join(scripts, 'gh-tracker.mjs'), `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(log)}, 'tracker ' + process.argv.slice(2).join(' ') + '\\n');\n`);

  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(repo, '.scratch/pilot/batch-12.md'), `# batch 12
current: pushed ${sha.slice(0, 7)}
${header}
| Issue | branch | worktree | handle | started | stuck-after | state | candidate |
|---|---|---|---|---|---|---|---|
| 12 | issue/12-x | ${temp}/gone | term_12 | 2026-11-01T07:00:00+08:00 | 90m | done | abc1234 |
regression: abc1234 exit 0 CHECK_PASS tests 1+2
`);
  const state = join(temp, 'gh.json');
  writeFileSync(state, JSON.stringify({ state: 'OPEN', comments: [] }));
  mkdirSync(join(temp, 'bin'));
  const gh = join(temp, 'bin/gh');
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, 'gh ' + args.join(' ').replace(/\\n/g, '\\\\n') + '\\n');
const issue = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(issue));
const arg = k => args[args.indexOf(k) + 1];
if (args[0] === 'issue' && args[1] === 'view') console.log(JSON.stringify({ state: issue.state, body: '', comments: issue.comments.map(body => ({ body })) }));
else if (args[0] === 'issue' && args[1] === 'comment') { issue.comments.push(arg('--body')); save(); }
else if (args[0] === 'issue' && args[1] === 'close') { issue.state = 'CLOSED'; save(); }
else if (args[0] === 'repo' && args[1] === 'view') process.stdout.write('acme/app\\n');
else if (args[0] === 'api' && args[1] === 'graphql') console.log(JSON.stringify({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }));
else if (args[0] === 'api' && args.at(-1).endsWith('/parent')) { console.error('gh: No parent issue found (HTTP 404)'); process.exit(1); }
else { console.error('fake gh: unknown ' + args.join(' ')); process.exit(1); }
`);
  chmodSync(gh, 0o755);
  const close = (...extra) => spawnSync('node', [join(scripts, 'pilot-close.mjs'), '12', '5', sha, ...extra], {
    cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...env, PATH: `${join(temp, 'bin')}:${env.PATH}`, ORCA_CLI_COMMAND: 'false', ...extraEnv },
  });
  // Probe 讀到的環境：不帶這個 session 的 transcript 與這台機器真的 heavy-slot。
  const probeEnv = { ...Object.fromEntries(Object.entries(env).filter(([key]) => !['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'PILOT_TRANSCRIPT'].includes(key))),
    PATH: `${join(temp, 'bin')}:${env.PATH}`, ORCA_CLI_COMMAND: 'false', HEAVY_CHECK_DIR: join(temp, 'heavy-slot') };
  const probe = PROBE ? () => spawnSync('node', [join(scripts, 'pilot-probe.mjs'), repo, '--main', main], { encoding: 'utf8', timeout: 60000, env: probeEnv }) : undefined;
  return {
    repo, origin, sha, close, probe, temp,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    issue: () => JSON.parse(readFileSync(state, 'utf8')),
    checkpoint: () => readFileSync(join(repo, '.scratch/pilot/batch-12.md'), 'utf8'),
  };
}

const lines = result => result.stdout.trim().split('\n');

test('沒有 gh-tracker.mjs：留言與關單直接用 gh --repo <repo>，證據裡的 PR 網址照 --repo；主分支用 --main', t => {
  const f = fixture(t, { main: 'trunk' });
  const result = f.close('--repo', 'acme/app', '--main', 'trunk');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DONE 12 main', 'DONE 12 evidence', 'SKIP 12 counterpart', 'DONE 12 close', 'SKIP 12 terminal',
    'SKIP 12 worktree', 'DONE 12 branch', 'DONE 12 remote', 'SKIP 12 parent', 'CLOSED 12']);
  const issue = f.issue();
  assert.equal(issue.state, 'CLOSED');
  assert.match(issue.comments[0], new RegExp(`^已隨 https://github\\.com/acme/app/pull/5 合入 \`trunk\`（merge ${f.sha}）`));
  assert.match(issue.comments[0], /regression: abc1234 exit 0/);
  const writes = f.calls().filter(line => /^gh issue (comment|close) /.test(line));
  assert.deepEqual(writes.map(line => line.split(' ').slice(0, 6).join(' ')), ['gh issue comment 12 --repo acme/app', 'gh issue close 12 --repo acme/app']);
  assert.ok(f.calls().includes('gh api repos/acme/app/issues/12/parent'), f.calls().join('\n'));
  assert.equal(git(f.repo, 'rev-parse', 'trunk'), f.sha, '主 checkout 的 trunk 跟上 origin/trunk');
  assert.match(f.checkpoint(), /^current: closed$/m);
});

test('fresh 重派留下的本機 <branch>-prior、-prior2：主分支刪掉後一併 branch -D，名稱不符的留著', t => {
  const f = fixture(t);
  // 只在本機、沒合進主分支的 commit（branch -d 會拒絕）。
  const unmerged = git(f.repo, 'commit-tree', '-m', 'only local', '-p', `${f.sha}^1`, `${f.sha}^1^{tree}`);
  for (const name of ['issue/12-x-prior', 'issue/12-x-prior2', 'issue/12-x-priorX', 'issue/12-x-prior2b', 'issue/120-x-prior']) git(f.repo, 'branch', name, unmerged);
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DONE 12 main', 'DONE 12 evidence', 'SKIP 12 counterpart', 'DONE 12 close', 'SKIP 12 terminal',
    'SKIP 12 worktree', 'DONE 12 branch', 'DONE 12 prior issue/12-x-prior', 'DONE 12 prior issue/12-x-prior2', 'DONE 12 remote', 'SKIP 12 parent', 'CLOSED 12']);
  const left = git(f.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/issue/').split('\n').sort();
  assert.deepEqual(left, ['issue/12-x-prior2b', 'issue/12-x-priorX', 'issue/120-x-prior']);
});

test('--repo 帶主機（GitHub Enterprise）：gh 的 --repo 帶主機、gh api 帶 --hostname，PR 網址用那個主機', t => {
  const f = fixture(t);
  const result = f.close('--repo', 'ghe.example.com/acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(f.issue().comments[0], /^已隨 https:\/\/ghe\.example\.com\/acme\/app\/pull\/5 合入 `main`/);
  assert.ok(f.calls().some(line => line.startsWith('gh issue comment 12 --repo ghe.example.com/acme/app ')), f.calls().join('\n'));
  assert.ok(f.calls().includes('gh api --hostname ghe.example.com repos/acme/app/issues/12/parent'), f.calls().join('\n'));
});

test('旁邊有 gh-tracker.mjs：留言與關單經它寫，不直接呼叫 gh 寫入', t => {
  const f = fixture(t, { tracker: true });
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(f.calls().filter(line => line.startsWith('tracker ')).map(line => line.split(' ').slice(0, 3).join(' ')),
    ['tracker comment 12', 'tracker close 12']);
  assert.equal(f.calls().filter(line => /^gh issue (comment|close) /.test(line)).length, 0);
});

test('--protect-path：快轉會刪掉被保護的路徑時 STOP，主分支與檔案不動、不關單', t => {
  const f = fixture(t, { protectedFile: true });
  const before = git(f.repo, 'rev-parse', 'main');
  const result = f.close('--repo', 'acme/app', '--protect-path', 'private');
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(lines(result)[0], /^STOP 12 main .*private\/a\.txt/);
  assert.equal(git(f.repo, 'rev-parse', 'main'), before);
  assert.equal(readFileSync(join(f.repo, 'private/a.txt'), 'utf8'), 'only copy\n');
  assert.equal(f.issue().state, 'OPEN');
});

/**
 * 快轉會讓 private/a.txt 消失時一律 STOP，主分支與檔案都不動。
 * paths 是 --protect-path 的值；`{ adapter }` 開頭時改由 adapter 宣告（#303），其餘仍當 --protect-path。
 */
function assertProtected(t, change, ...paths) {
  const adapter = typeof paths[0] === 'object' ? paths.shift().adapter : null;
  const f = fixture(t, { protectedFile: change, adapter });
  const before = git(f.repo, 'rev-parse', 'main');
  const result = f.close('--repo', 'acme/app', ...paths.flatMap(path => ['--protect-path', path]));
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(lines(result)[0], /^STOP 12 main .*private\/a\.txt/);
  assert.equal(git(f.repo, 'rev-parse', 'main'), before);
  assert.equal(readFileSync(join(f.repo, 'private/a.txt'), 'utf8'), 'only copy\n');
  assert.equal(f.issue().state, 'OPEN');
}

test('--protect-path：改名也算刪掉舊路徑，rename 偵測不能讓它漏掉', t => {
  assertProtected(t, repo => git(repo, 'mv', 'private/a.txt', 'private/b.txt'), 'private');
  assertProtected(t, repo => {
    mkdirSync(join(repo, 'other'));
    git(repo, 'mv', 'private/a.txt', 'other/a.txt');
  }, 'private', 'other');
});

test('--protect-path：一般檔換成 symlink 時工作副本的內容一樣不見，要 STOP', t => {
  assertProtected(t, repo => {
    rmSync(join(repo, 'private/a.txt'));
    symlinkSync('../x.txt', join(repo, 'private/a.txt'));
    git(repo, 'add', 'private/a.txt');
  }, 'private');
});

test('--protect-path：可重複，每一個都有效', t => {
  assertProtected(t, true, 'other', 'private');
  assertProtected(t, true, 'private', 'other');
});

test('--protect-path：值是字面路徑，不是 pathspec', t => {
  const f = fixture(t, { protectedFile: true });
  const result = f.close('--repo', 'acme/app', '--protect-path', 'p*');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.sha);
});

test('--protect-path：沒有被保護的路徑會被刪時照常快轉', t => {
  const f = fixture(t, { protectedFile: true });
  const result = f.close('--repo', 'acme/app', '--protect-path', 'other', '--protect-path', 'more');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.sha);
  assert.equal(f.issue().state, 'CLOSED');
});

// #303：每個入口都要記得帶 --protect-path，實際上沒有防護；改由 adapter（主 checkout 的 docs/agents/issue-run.md）的 `Protected paths:` 行宣告。
const DECLARED = '# adapter\n\n## Delivery\n\nProtected paths: `private` `notes/local.md`\n';

test('adapter 宣告 Protected paths：不帶 --protect-path 也 STOP，主分支與檔案不動', t => {
  assertProtected(t, true, { adapter: DECLARED });
  assertProtected(t, true, { adapter: '- Protected paths: `private`（只在主 checkout 有工作副本）\n' });
});

test('adapter 宣告的路徑：改名、換類型一樣算消失', t => {
  assertProtected(t, repo => git(repo, 'mv', 'private/a.txt', 'private/b.txt'), { adapter: DECLARED });
  assertProtected(t, repo => {
    rmSync(join(repo, 'private/a.txt'));
    symlinkSync('../x.txt', join(repo, 'private/a.txt'));
    git(repo, 'add', 'private/a.txt');
  }, { adapter: DECLARED });
});

test('--protect-path 與 adapter 宣告合併：兩邊各自有效', t => {
  assertProtected(t, true, { adapter: 'Protected paths: `other`\n' }, 'private');
  assertProtected(t, true, { adapter: DECLARED }, 'other');
});

test('adapter 有 Protected paths: 行卻沒有任何路徑：不快轉，STOP 說明宣告寫錯', t => {
  const f = fixture(t, { protectedFile: true, adapter: 'Protected paths: private\n' });
  const before = git(f.repo, 'rev-parse', 'main');
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(lines(result)[0], /^STOP 12 main .*Protected paths/);
  assert.equal(git(f.repo, 'rev-parse', 'main'), before);
});

test('adapter 沒宣告（只在文字裡提到）或宣告的路徑沒被刪：輸出與沒有 adapter 時相同', t => {
  const expected = ['DONE 12 main', 'DONE 12 evidence', 'SKIP 12 counterpart', 'DONE 12 close', 'SKIP 12 terminal',
    'SKIP 12 worktree', 'DONE 12 branch', 'DONE 12 remote', 'SKIP 12 parent', 'CLOSED 12'];
  for (const adapter of [null, '# adapter\n\n見 `Protected paths:` 條目；這行不是宣告。\n', 'Protected paths: `other` `more`\n']) {
    const f = fixture(t, { protectedFile: true, adapter });
    const result = f.close('--repo', 'acme/app');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(lines(result), expected, String(adapter));
    assert.equal(git(f.repo, 'rev-parse', 'main'), f.sha);
  }
});

test('沒有 --repo、--repo 格式不對或 --main 不是分支名稱：用法錯誤 exit 2，什麼都不動', t => {
  const f = fixture(t);
  for (const extra of [[], ['--repo', 'acme'], ['--repo', 'a/b/c/d'], ['--repo', 'acme/app', '--main', '-x'], ['--repo', 'acme/app', '--bogus', '1'], ['--repo', 'acme/app', 'constructor', 'x'], ['--repo', 'acme/app', 'toString', 'x'], ['--repo', 'acme/app', '--protect-path', '--main']]) {
    const result = f.close(...extra);
    assert.equal(result.status, 2, `${extra.join(' ')}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /用法/);
  }
  assert.deepEqual(f.calls(), []);
  assert.match(f.checkpoint(), /^current: pushed /m);
});

// #345：最後的 `current: closed` 走 checkpoint 鎖；手動 pilot-batch 持鎖到逾時時印 CHECKPOINT_LOCKED、exit 3，不印 CLOSED。
test('checkpoint 被活著的 pid 鎖住到逾時：最後一行 CHECKPOINT_LOCKED、exit 3，current: 沒寫成 closed', t => {
  const f = fixture(t, { extraEnv: { PILOT_STORE_LOCK_TIMEOUT_MS: '200' } });
  const file = join(f.repo, '.scratch/pilot/batch-12.md');
  const holder = `pid=${process.pid} at=2026-11-21T00:00:00.000Z test`;
  writeFileSync(`${file}.lock`, `${holder}\n`);
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.equal(lines(result).at(-1), `CHECKPOINT_LOCKED ${file}.lock ${holder}`);
  assert.doesNotMatch(f.checkpoint(), /^current: closed$/m);
});

// #882：main-pr merge 之後整合分支只差主分支的 merge commit，下一輪 Probe 印 BEHIND_MAIN、coordinator 再跑一次 sync-main（結果都是 `SYNCED <sha> ff`）。
// Close 自己快轉：整合分支（成員分支已合入）是 origin/main 的祖先時跟上它，在 CLOSED 之前印 `SYNCED <sha> ff`。
test('整合分支只落後 origin/main 一個 merge commit：快轉並印 SYNCED <sha> ff，接著跑 Probe 不印 BEHIND_MAIN（#882）', async t => {
  const f = fixture(t);
  git(f.repo, 'branch', 'pilot/integration', `${f.sha}^2`);
  const result = f.close('--repo', 'acme/app');
  await t.test('SYNCED 行在所有步驟行之後、CLOSED 之前，整合分支指向 origin/main', () => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(lines(result), ['DONE 12 main', 'DONE 12 evidence', 'SKIP 12 counterpart', 'DONE 12 close', 'SKIP 12 terminal',
      'SKIP 12 worktree', 'DONE 12 branch', 'DONE 12 remote', 'SKIP 12 parent', `SYNCED ${f.sha} ff`, 'CLOSED 12']);
    assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), git(f.repo, 'rev-parse', 'origin/main'));
  });
  await t.test('接著跑 Probe 不印 BEHIND_MAIN', { skip: !f.probe && '旁邊沒有 pilot-probe.mjs（選用檔）' }, () => {
    const probed = f.probe();
    assert.equal(probed.status, 0, probed.stdout + probed.stderr);
    assert.deepEqual(probed.stdout.split('\n').filter(line => line.startsWith('BEHIND_MAIN')), []);
  });
  await t.test('重跑：整合分支已跟上，不再印 SYNCED', () => {
    const again = f.close('--repo', 'acme/app');
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(lines(again).filter(line => !line.startsWith('SKIP ')), ['CLOSED 12']);
  });
});

// 沒有快轉時的輸出：和修改前（fixture 沒有整合分支時）完全相同。
const UNSYNCED = ['DONE 12 main', 'DONE 12 evidence', 'SKIP 12 counterpart', 'DONE 12 close', 'SKIP 12 terminal',
  'SKIP 12 worktree', 'DONE 12 branch', 'DONE 12 remote', 'SKIP 12 parent', 'CLOSED 12'];

/** stderr 去掉暫存目錄：不同 fixture 之間可以逐字比對。 */
const stderrOf = (f, result) => result.stderr.replaceAll(f.temp, '<temp>');
/** 沒有整合分支的 fixture（等於修改前）跑完 Close 的 stderr：git push --delete 自己印的那幾行。「不報錯」的測試拿它逐字比對。 */
function plainStderr(t) {
  const f = fixture(t);
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return stderrOf(f, result);
}

/** 在整合分支上多一個 origin/main 沒有的 commit（另一個還沒推的 batch），傳回它的 SHA。 */
function diverge(f, branch = 'pilot/integration') {
  const tree = join(f.temp, 'diverge');
  git(f.repo, 'worktree', 'add', '-q', tree, branch);
  writeFileSync(join(tree, 'other.txt'), 'other batch\n');
  git(tree, 'add', 'other.txt');
  git(tree, 'commit', '-qm', 'other batch');
  const tip = git(tree, 'rev-parse', 'HEAD');
  git(f.repo, 'worktree', 'remove', '--force', tree);
  return tip;
}

test('整合分支與 origin/main 有分歧：不動整合分支、不印 SYNCED，輸出與 exit code 同修改前（#882）', t => {
  const f = fixture(t);
  git(f.repo, 'branch', 'pilot/integration', `${f.sha}^2`);
  const tip = diverge(f);
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), UNSYNCED);
  assert.equal(stderrOf(f, result), plainStderr(t));
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
});

test('整合分支有 worktree checkout（stage worktree）：在那裡 --ff-only，工作樹跟著更新且乾淨（#882）', t => {
  const f = fixture(t);
  const stage = join(f.temp, 'stage');
  // 整合分支停在 base：落後成員 commit 與 merge commit，快轉會帶進 x.txt。
  git(f.repo, 'branch', 'pilot/integration', `${f.sha}^1`);
  git(f.repo, 'worktree', 'add', '-q', stage, 'pilot/integration');
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result).slice(-2), [`SYNCED ${f.sha} ff`, 'CLOSED 12']);
  assert.equal(git(stage, 'rev-parse', 'HEAD'), f.sha);
  assert.equal(readFileSync(join(stage, 'x.txt'), 'utf8'), 'x\n');
  assert.equal(git(stage, 'status', '--porcelain'), '');
});

// 兩種都不會和快轉進來的檔衝突（git 自己不會拒絕），要靠 Close 先看 `git status --porcelain`。
test('整合分支的 worktree 有未提交變更（改過的追蹤檔、未追蹤檔）：不動、不印 SYNCED、不報錯（#882）', t => {
  const plain = plainStderr(t);
  for (const [file, content] of [['notes.txt', 'untracked work\n'], ['.gitignore', 'edited\n']]) {
    const f = fixture(t);
    const stage = join(f.temp, 'stage');
    git(f.repo, 'branch', 'pilot/integration', `${f.sha}^1`);
    git(f.repo, 'worktree', 'add', '-q', stage, 'pilot/integration');
    writeFileSync(join(stage, file), content);
    const result = f.close('--repo', 'acme/app');
    assert.equal(result.status, 0, `${file}\n${result.stdout}${result.stderr}`);
    assert.deepEqual(lines(result), UNSYNCED, file);
    assert.equal(stderrOf(f, result), plain, file);
    assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), git(f.repo, 'rev-parse', `${f.sha}^1`), file);
    assert.equal(readFileSync(join(stage, file), 'utf8'), content);
  }
});

// 進行中的 Stage、sync-main、push 以整合分支的 tip 為準（pilot-land 的 STOP drift）：執行鎖有人持有時 Close 不移動它。
test('pilot-land 執行鎖讀不懂或持有者還活著：不快轉；持有者結束後重跑才快轉（#882）', async t => {
  const f = fixture(t);
  git(f.repo, 'branch', 'pilot/integration', `${f.sha}^2`);
  const before = git(f.repo, 'rev-parse', 'pilot/integration');
  const lock = join(f.repo, '.scratch/pilot/landing.pid');
  const unsynced = () => {
    const result = f.close('--repo', 'acme/app');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(lines(result).filter(line => line.startsWith('SYNCED')), []);
    assert.equal(lines(result).at(-1), 'CLOSED 12');
    assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), before);
  };
  writeFileSync(lock, 'not a landing line\n');
  unsynced();
  // 命令列含 pilot-land 的活行程（lib/pilot-store.mjs 的 landAlive 這樣認持有者）。
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'pilot-land'], { stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  writeFileSync(lock, `pid=${holder.pid} command=stage key=99 out=${join(f.temp, 'landing-99.out')}\n`);
  unsynced();
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result).slice(-2), [`SYNCED ${f.sha} ff`, 'CLOSED 12']);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), f.sha);
});

test('整合分支取自 checkpoint 的 integration: 行：快轉那個分支，不碰 pilot/integration（#882）', t => {
  const f = fixture(t, { header: 'integration: pilot/custom @ abc1234\n' });
  git(f.repo, 'branch', 'pilot/custom', `${f.sha}^2`);
  git(f.repo, 'branch', 'pilot/integration', `${f.sha}^2`);
  const result = f.close('--repo', 'acme/app');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result).slice(-2), [`SYNCED ${f.sha} ff`, 'CLOSED 12']);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/custom'), f.sha);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), git(f.repo, 'rev-parse', `${f.sha}^2`));
});

test('checkpoint 的 integration: 行不是現有的本機分支（選項、路徑、revision 寫法）：不快轉任何分支，輸出同修改前（#882）', t => {
  const plain = plainStderr(t);
  for (const name of ['--upload-pack=x', '-d', '../heads/pilot/integration', 'pilot/integration..main', 'pilot/integration~0', 'pilot/integration^{commit}', 'pilot/missing']) {
    const f = fixture(t, { header: `integration: ${name} @ abc1234\n` });
    git(f.repo, 'branch', 'pilot/integration', `${f.sha}^2`);
    const result = f.close('--repo', 'acme/app');
    assert.equal(result.status, 0, `${name}\n${result.stdout}${result.stderr}`);
    assert.deepEqual(lines(result), UNSYNCED, name);
    assert.equal(stderrOf(f, result), plain, name);
    assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), git(f.repo, 'rev-parse', `${f.sha}^2`), name);
  }
});

// #1053：合併後還有驗收的 Issue 不關，清理照做；Probe 不再叫人 Close，allow-close 之後重跑同一行才關。
test('keep-open 的成員：留證據、清理、不關單，KEPT_OPEN；Probe 印 IN_MAIN_OPEN；拿掉標記後重跑就 CLOSED', t => {
  const f = fixture(t, { header: 'keep-open: #12 2026-12-24T00:00:00+08:00 等 main 的 CI\n' });
  if (f.probe) assert.match(f.probe().stdout, /^IN_MAIN 12$/m);
  const kept = f.close('--repo', 'acme/app');
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.deepEqual(lines(kept), ['DONE 12 main', 'DONE 12 evidence', 'SKIP 12 counterpart', 'KEEP 12 close', 'SKIP 12 terminal', 'SKIP 12 worktree', 'DONE 12 branch', 'DONE 12 remote', 'KEPT_OPEN 12 12']);
  assert.equal(f.issue().state, 'OPEN');
  assert.ok(!f.calls().some(line => line.startsWith('gh issue close')), f.calls().join('\n'));
  assert.match(f.checkpoint(), /^current: pushed /m);
  assert.match(f.checkpoint(), /^kept-open: \S+$/m);
  if (f.probe) {
    const out = f.probe().stdout;
    assert.match(out, /^IN_MAIN_OPEN 12 12$/m);
    assert.doesNotMatch(out, /^IN_MAIN 12$/m);
  }
  assert.equal(lines(f.close('--repo', 'acme/app')).at(-1), 'KEPT_OPEN 12 12');
  assert.equal(f.checkpoint().match(/^kept-open: /gm).length, 1);
  writeFileSync(join(f.repo, '.scratch/pilot/batch-12.md'), f.checkpoint().replace(/^(keep|kept)-open: .*\n/gm, ''));
  assert.equal(lines(f.close('--repo', 'acme/app')).at(-1), 'CLOSED 12');
  assert.equal(f.issue().state, 'CLOSED');
  assert.match(f.checkpoint(), /^current: closed$/m);
});
