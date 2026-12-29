// 保護清單的檢查（scripts/cloud/check-protected.mjs）：掛著的 hook 與它匯入的檔都要在 protected_paths 裡。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { usedBy } from '../scripts/cloud/check-protected.mjs';
import { linksOf } from '../scripts/cloud/claude-hook-protected.mjs';
import { guardedPaths, isProtected, parseConfig, tierOf, withLinks } from '../scripts/cloud/lib/config.mjs';
import { classifyHits, matchesAny } from '../scripts/cloud/lib/paths.mjs';
import { write } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/cloud/check-protected.mjs');
const temp = mkdtempSync(join(realTmpdir(), 'cloud-protected-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const run = root => { const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' }); return { status, stdout, stderr }; };
let count = 0;
const repo = (files, protectedPaths, command = 'node "$CLAUDE_PROJECT_DIR/tools/hook.mjs"', reviewPaths = undefined) => {
  const root = join(temp, `r${count += 1}`);
  write(root, { '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }), '.github/cloud-flow.json': JSON.stringify({ protected_paths: protectedPaths, review_paths: reviewPaths }), ...files });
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

// ── 兩級 ──
const FULL = { check_command: ['x'], check_timeout_minutes: 1, check_requires: [], allowed_skips: [], needs_mac_paths: [], control_issue: null };
const parsed = fields => parseConfig(JSON.stringify({ ...FULL, ...fields }));
test('兩級：第二級逐檔列；兩份都列、大小寫不同、docs/agents/ 底下沒列到的都算第一級', () => {
  const { config, errors } = parsed({ protected_paths: ['hooks/**', 'docs/agents/both.md'], review_paths: ['docs/agents/a.md', 'docs/agents/both.md', 'docs/agents/甲.md'] });
  assert.deepEqual(errors, []);
  const tiers = { 'docs/agents/a.md': 'review', ['docs/agents/甲.md'.normalize('NFD')]: 'review', 'docs/agents/both.md': 'owner', 'docs/agents/A.md': 'owner', 'docs/agents/new.md': 'owner', 'docs/agents/sub/x.md': 'owner', 'hooks/a.sh': 'owner', '.github/x.yml': 'owner', 'bin/check': 'owner', 'src/a.mjs': null, 'docs/guide.md': null };
  for (const [path, tier] of Object.entries(tiers)) {
    assert.equal(tierOf(path, config), tier, path);
    assert.equal(isProtected(path, config), tier === 'owner', path);
    assert.equal(matchesAny(path, guardedPaths(config)), tier !== null, path);
  }
});
test('兩級：沒寫 review_paths 時不分級，寫了空的時 docs/agents/ 全部是第一級；萬用字元、docs/agents/ 以外、不是陣列都是設定錯誤', () => {
  for (const [fields, tier] of [[{}, null], [{ review_paths: [] }, 'owner']]) {
    const { config, errors } = parsed({ protected_paths: ['hooks/**'], ...fields });
    assert.deepEqual(errors, []);
    assert.equal(tierOf('docs/agents/a.md', config), tier);
    assert.equal(tierOf('hooks/a.sh', config), 'owner');
  }
  for (const fields of [{ review_path: [] }, { Protected_paths: [] }, { auto_copies: 'scripts/x.mjs' }, { auto_copies: ['scripts/*.mjs'] }, { auto_copies: ['scripts/../x.mjs'] }]) assert.ok(parsed({ protected_paths: [], ...fields }).errors.length, JSON.stringify(fields));
  assert.deepEqual(parsed({ protected_paths: [], $schema: 'x' }).errors, []);
  for (const review of [['docs/agents/**'], ['docs/agents/?.md'], ['bin/check'], ['scripts/x.mjs'], ['docs/agents/../../bin/check'], 'docs/agents/a.md', [1]]) assert.ok(parsed({ protected_paths: [], review_paths: review }).errors.length, JSON.stringify(review));
});
test('本 repo 的分級：只有這三個檔在第二級，其他 docs/agents/ 與重要的檔都在第一級', () => {
  const { config, errors } = parseConfig(readFileSync(join(ROOT, '.github/cloud-flow.json'), 'utf8'));
  assert.deepEqual(errors, []);
  // 第二級一定逐檔列在設定檔裡，所以看清單就夠，不必掃資料夾。
  assert.deepEqual(config.review_paths.filter(path => tierOf(path, config) === 'review').sort(), ['docs/agents/domain.md', 'docs/agents/issue-run-tab-state.md', 'docs/agents/workflow-templates.json']);
  const templates = 'skills/engineering/setup-workflow/templates';
  for (const path of ['.github/workflows/checks.yml', '.githooks/pre-commit', '.claude/settings.json', 'CLAUDE.md', 'bin/check', 'hooks/x.sh', 'docs/adr/0006-cloud-flow.md', 'scripts/cloud/coordinator.mjs', 'scripts/cloud-sync.mjs', 'scripts/land.mjs', 'scripts/gh-tracker.mjs', `${templates}/land.mjs`, `${templates}/gh-tracker.mjs`, `${templates}/claude-hook-main-checkout.mjs`]) assert.equal(tierOf(path, config), 'owner', path);
});
// ── 範本副本 ──
const OWN = parseConfig(readFileSync(join(ROOT, '.github/cloud-flow.json'), 'utf8')).config;
const COPIES = JSON.parse(readFileSync(join(ROOT, 'docs/agents/workflow-templates.json'), 'utf8')).copies;
test('每個範本副本都有分級：目前沒有能自動更新的，副本與正本都是第一級', () => {
  assert.deepEqual(OWN.auto_copies, [], '名單變了要由擁有者決定');
  for (const [path, { template }] of Object.entries(COPIES)) for (const item of [path, template]) {
    assert.equal(tierOf(item, OWN), OWN.auto_copies.includes(path) ? null : 'owner', `${item}：加進 protected_paths；要讓雲端自動更新，另由擁有者決定放進 auto_copies`);
  }
  for (const path of OWN.auto_copies) assert.ok(Object.hasOwn(COPIES, path), `${path} 不是範本副本`);
});
test('Claude 設定放行的程式，以及受保護的程式匯入或執行的，一路跟到底都受保護', () => {
  const all = spawnSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.split('\0').filter(Boolean);
  const isTest = path => /\.test\.|(?:^|\/)fixtures\//.test(path);
  const isProgram = path => !isTest(path) && (/\.(?:mjs|js|sh|bash|zsh|yml)$/.test(path) || /^(?:bin|hooks|\.githooks)\/[\w-]+$/.test(path));
  // 放行清單裡的指令執行時不會問人：`Bash(node scripts/x.mjs:*)`、`Bash(bin/check:*)`。
  const allowed = JSON.parse(readFileSync(join(ROOT, '.claude/settings.json'), 'utf8')).permissions.allow.flatMap(rule => rule.match(/^Bash\((?:\w+ )?([\w.-]+\/[\w./-]+)/)?.[1] ?? []);
  assert.ok(allowed.includes('scripts/project-sync.mjs') && allowed.includes('bin/check'), '讀得到放行清單');
  const queue = [...allowed.map(path => [path, '.claude/settings.json 的放行清單']), ...all.filter(path => isProgram(path) && isProtected(path, OWN)).map(path => [path, 'protected_paths'])];
  const seen = new Set();
  const missing = [];
  while (queue.length) {
    const [path, by] = queue.shift();
    if (seen.has(path) || isTest(path) || !existsSync(join(ROOT, path))) continue;
    seen.add(path);
    if (!isProtected(path, OWN)) missing.push(`${path}（${by} 用到）`);
    const text = readFileSync(join(ROOT, path), 'utf8');
    // 流程檔與 shell 直接執行的；.mjs 用 join(<目錄>, '<路徑>') 找到再執行的。說明文字裡提到的不算。
    const names = /\.(?:sh|bash|zsh|yml)$|^(?:bin|hooks|\.githooks)\//.test(path) ? text.match(/\b(?:scripts|bin|skills)\/[\w./-]+\.(?:mjs|sh)\b/g) ?? []
      : /\.(?:mjs|js)$/.test(path) ? [...text.matchAll(/join\([^()']*'([\w./-]+\.(?:mjs|sh))'\)/g)].map(m => m[1]) : [];
    const runs = names.flatMap(name => [name, join('skills/engineering/setup-workflow', name), join(dirname(path), name)]);
    for (const used of [...usedBy(join(ROOT, path), ROOT).map(full => relative(ROOT, full)), ...runs]) queue.push([used, path]);
  }
  assert.ok(seen.has('scripts/lib/protected-paths.mjs') && seen.has('scripts/sync-skills.mjs') && seen.has('scripts/ci-run.mjs') && seen.has('scripts/restamp.mjs'), '真的有跟著走');
  assert.deepEqual(missing, []);
});
test('檢查的放行清單、上限與測試隔離的輔助檔都是第一級', () => {
  for (const path of ['.privacy-check-allow', 'scripts/adapter-size-budget.json', 'scripts/git-bypass-diff.mjs', ...['claude', 'git', 'heavy-slot', 'orca'].map(name => `skills/engineering/setup-workflow/templates/test/isolate-${name}-env.mjs`)]) {
    assert.ok(existsSync(join(ROOT, path)), path);
    assert.equal(tierOf(path, OWN), 'owner', path);
  }
});
test('第二級的檔寫著擁有者決定範圍、或不存在時檢查失敗', () => {
  const files = { 'tools/hook.mjs': '', 'docs/agents/a.md': '一般說明\n' };
  assert.equal(run(repo(files, ['tools/**'], undefined, ['docs/agents/a.md'])).status, 0);
  const rule = run(repo({ ...files, 'docs/agents/a.md': 'x\n要不要合併只有擁有者能決定\n' }, ['tools/**'], undefined, ['docs/agents/a.md']));
  assert.equal(rule.status, 1);
  assert.match(rule.stdout, /^CLOUD_TIER docs\/agents\/a\.md：寫著擁有者決定範圍/);
  assert.match(run(repo(files, ['tools/**'], undefined, ['docs/agents/none.md'])).stdout, /^CLOUD_TIER docs\/agents\/none\.md：檔案不存在/);
});

test('symlink 指到的檔：skill 本文是「可以改、合併要問」，同資料夾的程式與其他連結是第一級；和總管的判斷一致', () => {
  const links = [{ path: '.claude/skills/run', target: '../../skills/run' }, { path: 'hooks/a.sh', target: '../tools/a.sh' }, { path: 'hooks/doc.md', target: '../notes/doc.md' }, { path: '.claude/skills/listed', target: '../../skills/listed' }, { path: 'src/link', target: '../lib' }];
  const base = parsed({ protected_paths: ['hooks/**', '.claude/**', 'skills/listed/**'], review_paths: ['docs/agents/a.md'] }).config;
  const config = withLinks(base, links);
  const tiers = { 'skills/run/SKILL.md': 'skill', 'skills/run/deep/B.md': 'skill', 'skills/run/templates/x.py': 'owner', 'skills/run/x.sh': 'owner', 'tools/a.sh': 'owner', 'notes/doc.md': 'owner', 'skills/listed/SKILL.md': 'owner', '.claude/skills/run': 'owner', 'docs/agents/a.md': 'review', 'lib/x.md': null, 'skills/other/SKILL.md': null };
  for (const [path, tier] of Object.entries(tiers)) {
    assert.equal(tierOf(path, config), tier, path);
    const { files } = classifyHits({ files: [{ filename: path }], complete: true, headModes: new Map(), mainLinks: links }, guardedPaths(base));
    assert.equal(files.length > 0, tier !== null, `總管對 ${path}`);
  }
});
test('本 repo 的 skill symlink：hook 從主線讀到，本文可以改、程式不行', () => {
  const config = withLinks(parseConfig(readFileSync(join(ROOT, '.github/cloud-flow.json'), 'utf8')).config, linksOf(ROOT));
  assert.equal(tierOf('skills/engineering/retro-collect/SKILL.md', config), 'skill');
  assert.equal(tierOf('skills/engineering/issue-run/templates/pilot_git.py', config), 'owner');
});
