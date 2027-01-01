// bin/check 把 HEAD 交給 ci-run 時，不論改了什麼都只等 `checks`：macOS 不在合入前跑（owner 2026-12-23，取代 #980-1），checks.yml 對 ci/** 的 dispatch 也會略過 checks-macos，要求它會變成 CI_FAIL。
// fixture：暫存 git repo 放真的 bin/check；heavy-slot、ci-run 是替身（ci-run 把參數記到 ci-args）；scripts/pilot-land.mjs 轉出真正的 needsMacos，讓舊版 bin/check 在這裡真的會要求 macOS（紅燈）。
// BIN_CHECK_SRC 可換掉被測的 bin/check（驗證修改前紅燈用）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';

const root = new URL('..', import.meta.url).pathname;
const SKIP = new Set(['NODE_OPTIONS', 'CHECK_LOCK_PID', 'HEAVY_SLOT_HELD', 'CI', 'CHECK_FULL', 'HEAVY_CHECK_REPO_SLOTS', 'HEAVY_SLOT_FALLBACK']);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('NODE_TEST') && !SKIP.has(key)));
const realGit = spawnSync(...noDesktop('sh', ['-c', 'command -v git']), { encoding: 'utf8' }).stdout.trim();

const FAKE_SLOT = `const args = process.argv.slice(2);
if (args[0] === 'quota') { console.log('QUOTA ' + args[1] + ' 0'); process.exit(0); }
console.log('SLOT_RUN ' + args.join(' '));
process.exit(1);
`;
const FAKE_CI = `import { appendFileSync } from 'node:fs';
appendFileSync(new URL('../ci-args', import.meta.url), process.argv.slice(2).join(' ') + '\\n');
console.log('CI_PASS abc123 https://example.test/run/1 5s');
`;

/** main 上一個 base commit，issue/980 上多一個改 `files` 的 commit；跑 bin/check --upstream，名額 0、工作樹乾淨 → 交給假的 ci-run。傳回 ci-run 收到的參數行。 */
function ciArgs(t, files) {
  const repo = mkdtempSync(join(realTmpdir(), 'bin-check-macos-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const write = (path, content) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); };
  const git = (...args) => {
    const result = spawnSync(realGit, ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8', env });
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
  };
  git('init', '-q');
  mkdirSync(join(repo, 'bin'));
  copyFileSync(process.env.BIN_CHECK_SRC ?? join(root, 'bin/check'), join(repo, 'bin/check'));
  write('scripts/heavy-slot.mjs', FAKE_SLOT);
  write('scripts/ci-run.mjs', FAKE_CI);
  write('scripts/pilot-land.mjs', `export { needsMacos } from ${JSON.stringify(join(root, 'scripts/pilot-land.mjs'))};\n`);
  write('scripts/check-stamp.mjs', '');
  write('docs/notes.md', 'x\n');
  write('.gitignore', 'ci-args\n');
  chmodSync(join(repo, 'bin/check'), 0o755);
  git('add', '-A'); git('commit', '-qm', 'base');
  git('branch', '-M', 'main');
  git('checkout', '-q', '-b', 'issue/980');
  for (const [path, content] of Object.entries(files)) write(path, content);
  git('add', '-A'); git('commit', '-qm', 'work');
  const result = spawnSync('bin/check', ['--upstream'], { cwd: repo, encoding: 'utf8', env, timeout: 60_000 });
  assert.match(result.stdout, /^CHECK_PASS ci /m, result.stdout + result.stderr);
  return readFileSync(join(repo, 'ci-args'), 'utf8').trim().split('\n');
}

for (const [name, files] of [
  ['bin/ 底下的檔', { 'bin/sync-skills': '#!/bin/sh\n' }],
  ['.mjs', { 'scripts/x.mjs': 'x\n' }],
  ['文件', { 'docs/notes.md': 'y\n' }],
]) {
  test(`變更檔有${name}：只等 checks（不帶 --job、--dispatch）`, t => {
    const [line, ...rest] = ciArgs(t, files);
    assert.deepEqual(rest, []);
    assert.match(line, /^HEAD --timeout \d+$/);
  });
}
