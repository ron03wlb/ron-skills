// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { declaredCascade } from './unit-cascade.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = fileURLToPath(new URL('./unit-cascade.mjs', import.meta.url));
// pre-commit hook 匯出 GIT_DIR 等變數；繼承下去，腳本的 `git worktree list` 會指回本 repo 而不是 fixture。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

/** 暫存 git repo（主 checkout），`docs/agents/` 下寫入 `files`（檔名 → 內容）。 */
function fixture(t, files) {
  const repo = mkdtempSync(join(realTmpdir(), 'unit-cascade-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', repo], { env }).status, 0);
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, 'docs/agents', name), text);
  return repo;
}

const run = (cwd, ...args) => spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' });

test('adapter 的 Pilot 段沒宣告 Unit cascade：印 UNIT_CASCADE off，沒有警告', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n', 'pilot.md': '- **Coordinator model.** `Coordinator model: claude-opus-5-5`。\n' });
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'UNIT_CASCADE off\n');
  assert.equal(result.stderr, '');
});

test('Pilot 段連到的檔宣告 Unit cascade: on（可包在反引號與條目裡）：印 UNIT_CASCADE on', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n', 'pilot.md': '- **Unit cascade.** `Unit cascade: on`：試行中。\n' });
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'UNIT_CASCADE on\n');
  assert.equal(result.stderr, '');
});

test('宣告值不合法：stderr 印 WARN unit-cascade-invalid <值>，視為關', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n\n## Pilot\n\nUnit cascade: `yes`\n' });
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'UNIT_CASCADE off\n');
  assert.equal(result.stderr, 'WARN unit-cascade-invalid yes\n');
});

test('反引號裡有兩個詞（`on off`）：整段是不合法的值，WARN 後視為關', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n\n## Pilot\n\nUnit cascade: `on off`\n' });
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'UNIT_CASCADE off\n');
  assert.equal(result.stderr, 'WARN unit-cascade-invalid on off\n');
});

test('declaredCascade：off 不警告、空白與其他值警告、不同的值算衝突、宣告在 Pilot 段之外不算', t => {
  assert.deepEqual(declaredCascade('Unit cascade: off'), { on: false });
  assert.deepEqual(declaredCascade('Unit cascade: `on`\n- **Unit cascade.** `Unit cascade: on`'), { on: true });
  assert.deepEqual(declaredCascade('Unit cascade:\n'), { on: false, warn: 'unit-cascade-invalid (空白)' });
  assert.deepEqual(declaredCascade('Unit cascade: On'), { on: false, warn: 'unit-cascade-invalid On' });
  assert.deepEqual(declaredCascade('Unit cascade: on\nUnit cascade: off'), { on: false, warn: 'unit-cascade-conflict on off' });
  // review 2：反引號裡的整段才是值，`on off` 不能只取第一個詞當成 on。
  assert.deepEqual(declaredCascade('Unit cascade: `on off`'), { on: false, warn: 'unit-cascade-invalid on off' });
  assert.deepEqual(declaredCascade('Unit cascade: `on'), { on: false, warn: 'unit-cascade-invalid (空白)' });
  const repo = fixture(t, { 'issue-run.md': '# adapter\n\nUnit cascade: on\n\n## Pilot\n\n沒有宣告。\n\n## Permissions\n\nUnit cascade: on\n' });
  assert.equal(run(repo).stdout, 'UNIT_CASCADE off\n');
});

test('其他條目的說明文字提到 `Unit cascade: on` 不算宣告：印 UNIT_CASCADE off', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n', 'pilot.md': '- **Trial notes.** Add `Unit cascade: on` after the trial is approved.\n' });
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'UNIT_CASCADE off\n');
  assert.equal(result.stderr, '');
});

test('declaredCascade：只認行首或 `- **Unit cascade.** ` 條目開頭的宣告，句中提到的不算', () => {
  assert.deepEqual(declaredCascade('  Unit cascade: on'), { on: true });
  assert.deepEqual(declaredCascade('`Unit cascade: on`'), { on: true });
  assert.deepEqual(declaredCascade('- **Unit cascade.** Unit cascade: `on`（試行）'), { on: true });
  assert.deepEqual(declaredCascade('- **Unit cascade.** `Unit cascade: on`：試行中。'), { on: true });
  assert.deepEqual(declaredCascade('- **Trial notes.** Add `Unit cascade: on` after the trial is approved.'), { on: false });
  assert.deepEqual(declaredCascade('To try it, write Unit cascade: on in the Pilot section.'), { on: false });
  assert.deepEqual(declaredCascade('- **Trial notes.** Add `Unit cascade: yes` later.\nUnit cascade: on'), { on: true });
  // review 3（重派）：整行包在反引號裡時，值是到收尾反引號為止的整段，`on off` 不能只取 on。
  assert.deepEqual(declaredCascade('`Unit cascade: on off`'), { on: false, warn: 'unit-cascade-invalid on off' });
  assert.deepEqual(declaredCascade('- **Unit cascade.** `Unit cascade: on off`'), { on: false, warn: 'unit-cascade-invalid on off' });
  assert.deepEqual(declaredCascade('`Unit cascade: off`'), { on: false });
  // final review（重派 2）：開頭有反引號、沒有收尾反引號的宣告不合法，整段原文寫進 WARN，不能把 `on off` 讀成 on。
  assert.deepEqual(declaredCascade('`Unit cascade: on off'), { on: false, warn: 'unit-cascade-invalid `Unit cascade: on off' });
  assert.deepEqual(declaredCascade('`Unit cascade: on'), { on: false, warn: 'unit-cascade-invalid `Unit cascade: on' });
  assert.deepEqual(declaredCascade('- **Unit cascade.** `Unit cascade: on off'), { on: false, warn: 'unit-cascade-invalid `Unit cascade: on off' });
  assert.deepEqual(declaredCascade('`Unit cascade: on\nUnit cascade: on'), { on: false, warn: 'unit-cascade-conflict `Unit cascade: on on' });
});

test('整行宣告缺收尾反引號（`Unit cascade: on off）：WARN unit-cascade-invalid 後視為關', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n\n## Pilot\n\n`Unit cascade: on off\n' });
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'UNIT_CASCADE off\n');
  assert.equal(result.stderr, 'WARN unit-cascade-invalid `Unit cascade: on off\n');
});

const TIME = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d`;

test('record：在主 checkout 的 .scratch/unit-cascade/results.md 附加一行（三個空白分隔），印 UNIT_RESULT', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n' });
  const accepted = run(repo, 'record', '902', 'cascade-script', 'accepted');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout, 'UNIT_RESULT 902 cascade-script accepted\n');
  const escalated = run(repo, 'record', 'retro-1209c', 'probe-lines', 'escalated', 'bin/check --changed', 'exit 1');
  assert.equal(escalated.status, 0, escalated.stderr);
  assert.equal(escalated.stdout, 'UNIT_RESULT retro-1209c probe-lines escalated\n');
  const lines = readFileSync(join(repo, '.scratch/unit-cascade/results.md'), 'utf8').split('\n');
  assert.match(lines[0], new RegExp(`^${TIME}   902   cascade-script   accepted   -$`));
  assert.match(lines[1], new RegExp(`^${TIME}   retro-1209c   probe-lines   escalated   bin/check --changed exit 1$`));
  const bare = run(repo, 'record', '902', 'no-reason', 'escalated');
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(readFileSync(join(repo, '.scratch/unit-cascade/results.md'), 'utf8').split('\n')[2], new RegExp(`^${TIME}   902   no-reason   escalated   -$`));
  assert.deepEqual(lines.slice(2), ['']);
});

test('record 從 worktree 呼叫：寫進主 checkout，不寫在 worktree', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n' });
  const git = (...args) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env }).status, 0);
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const worktree = `${repo}-wt`;
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  git('worktree', 'add', '-q', worktree, '-b', 'issue/1-x');
  assert.equal(run(worktree, 'record', '1', 'unit', 'accepted').status, 0);
  assert.ok(existsSync(join(repo, '.scratch/unit-cascade/results.md')));
  assert.ok(!existsSync(join(worktree, '.scratch')));
});

test('record 的用法錯誤：結果不是 accepted／escalated、少欄位、欄位帶空白、原因帶換行或連續三個空白，都 exit 2、不寫檔', t => {
  const repo = fixture(t, { 'issue-run.md': '# adapter\n' });
  for (const args of [['902', 'unit', 'rejected'], ['902', 'unit'], ['9 02', 'unit', 'accepted'], ['902', 'my unit', 'accepted'], ['902', 'unit', 'escalated', 'a   b'], ['902', 'unit', 'escalated', 'a\nb']]) {
    const result = run(repo, 'record', ...args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /用法：/);
  }
  assert.ok(!existsSync(join(repo, '.scratch/unit-cascade')));
});
