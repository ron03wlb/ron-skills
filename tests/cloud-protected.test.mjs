// 保護清單的檢查（scripts/cloud/check-protected.mjs）：掛著的 hook 與它匯入的檔都要在 protected_paths 裡。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { matchesAny } from '../scripts/cloud/lib/paths.mjs';
import { write } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/cloud/check-protected.mjs');
const temp = mkdtempSync(join(realTmpdir(), 'cloud-protected-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const run = root => { const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' }); return { status, stdout, stderr }; };
let count = 0;
const repo = (files, protectedPaths, command = 'node "$CLAUDE_PROJECT_DIR/tools/hook.mjs"') => {
  const root = join(temp, `r${count += 1}`);
  write(root, { '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }), '.github/cloud-flow.json': JSON.stringify({ protected_paths: protectedPaths }), ...files });
  return root;
};

test('本 repo 掛的 hook 與匯入的檔都受保護，bin/check 會跑這支', () => {
  const { status, stdout } = run(ROOT);
  assert.equal(status, 0, stdout);
  assert.match(readFileSync(join(ROOT, 'bin/check'), 'utf8'), /^node scripts\/cloud\/check-protected\.mjs$/m);
});
test('本 repo 的保護清單涵蓋檢查與 hook 的正本', () => {
  const { protected_paths: globs } = JSON.parse(readFileSync(join(ROOT, '.github/cloud-flow.json'), 'utf8'));
  const base = 'skills/engineering/setup-workflow/templates';
  for (const path of ['scripts/check-links.mjs', 'scripts/check-subset.json', 'scripts/tab-state.mjs', 'scripts/lib/shell-quote.mjs', `${base}/heredoc-hook-pair.mjs`, `${base}/hook-floor/run.mjs`, `${base}/hook-floor/git-bypass.mjs`, `${base}/hook-acceptance.mjs`, 'skills/productivity/session-handoff/scripts/context-handoff-hook.mjs']) assert.ok(matchesAny(path, globs), path);
});
test('hook 本身、直接與間接匯入的檔漏掉任何一個都失敗，寫出是誰用到', () => {
  const files = { 'tools/hook.mjs': "import { a } from './lib/a.mjs';\n", 'tools/lib/a.mjs': "const b = await import('../b.mjs');\n", 'tools/b.mjs': '' };
  assert.deepEqual(run(repo(files, ['tools/**'])), { status: 0, stdout: 'CLOUD_PROTECTED_OK 3\n', stderr: '' });
  for (const [globs, missing] of [[['tools/lib/**', 'tools/b.mjs'], 'tools/hook.mjs（settings'], [['tools/*'], 'tools/lib/a.mjs（tools/hook.mjs'], [['tools/hook.mjs', 'tools/lib/**'], 'tools/b.mjs（tools/lib/a.mjs']]) {
    const { status, stdout } = run(repo(files, globs));
    assert.equal(status, 1);
    assert.ok(stdout.startsWith(`CLOUD_UNPROTECTED ${missing}`), stdout);
  }
});
test('shell hook 載入的檔、symlink 指到的檔也算', () => {
  const shell = repo({ 'tools/hook.sh': '#!/bin/bash\n. "$dir/x.sh"\n', 'tools/x.sh': '' }, ['tools/hook.sh'], 'bash "$CLAUDE_PROJECT_DIR/tools/hook.sh"');
  assert.match(run(shell).stdout, /^CLOUD_UNPROTECTED tools\/x\.sh/);
  const linked = repo({ 'real/hook.mjs': '', 'tools/.keep': '' }, ['tools/**']);
  symlinkSync('../real/hook.mjs', join(linked, 'tools/hook.mjs'));
  assert.match(run(linked).stdout, /^CLOUD_UNPROTECTED real\/hook\.mjs/);
});
test('hook 指到的檔不存在、設定讀不到時 exit 2，不當成通過', () => {
  assert.equal(run(repo({}, ['tools/**'])).status, 2);
  const broken = repo({ 'tools/hook.mjs': '' }, []);
  rmSync(join(broken, '.github'), { recursive: true });
  assert.equal(run(broken).status, 2);
});
