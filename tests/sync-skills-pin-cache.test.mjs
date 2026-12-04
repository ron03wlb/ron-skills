// #785：本機上游 checkout 的 HEAD 不是清單的 pin（本機 fork 甚至沒有 pin 物件）時，sync-skills 拿 HEAD 套 overlay 而 OVERLAY_FAILED，
// 訊息叫人重做補丁；每個 worker 的 bin/check、pre-commit 與 land 後的同步都失敗。改用主 checkout 的 pin 版快取。
// 假的 ROOT（git repo，放 sync-skills.mjs 的副本與假的檢查腳本）＋假的上游（HEAD 落後 pin、沒有 pin 物件），不連網。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const script = new URL('../scripts/sync-skills.mjs', import.meta.url).pathname;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !['MATT_SKILLS', 'PSTACK_SKILLS', 'SKILL_DIRS', 'HOOK_DIR', 'XDG_DATA_HOME'].includes(key)));
const git = (dir, ...args) => {
  const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
// 假的 check-loop-invocable：記下收到的 MATT_SKILLS，確認傳過去的是快取路徑。
const RECORD_ENV = `import { appendFileSync } from 'node:fs';
appendFileSync(new URL('../env.log', import.meta.url), (process.env.MATT_SKILLS ?? '') + '\\n');
`;
// 被 import 時的 upstreamSkill：scripts/overlay-edit.mjs 用它取上游原版。
const PROBE = `import { upstreamSkill } from './sync-skills.mjs';
console.log(upstreamSkill('alpha').dir);
`;
const PATCH = `--- a/SKILL.md
+++ b/SKILL.md
@@ -1,2 +1,2 @@
 # alpha
-pinned
+overlaid
`;

function setup(t) {
  const tmp = mkdtempSync(join(realTmpdir(), 'sync-pin-cache-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  // 上游：A 是本機 checkout 停留的版本，B 是 pin；overlay 只套得上 B。
  const upstream = join(tmp, 'upstream');
  write(join(upstream, 'skills/eng/alpha/SKILL.md'), '# alpha\nold\n');
  git(tmp, 'init', '-q', '-b', 'main', upstream);
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'A');
  const home = join(tmp, 'home'), checkout = join(home, 'code/skills');
  git(tmp, 'clone', '-q', upstream, checkout);
  write(join(upstream, 'skills/eng/alpha/SKILL.md'), '# alpha\npinned\n');
  git(upstream, 'commit', '-q', '-am', 'B');
  const pin = git(upstream, 'rev-parse', 'HEAD');
  mkdirSync(join(home, 'code/pstack/skills'), { recursive: true });

  const root = join(tmp, 'root');
  write(join(root, 'matt-skills.txt'), `# pin: ${pin}\neng/alpha\n`);
  write(join(root, 'pstack-skills.txt'), '# 空清單\n');
  write(join(root, 'windows-skills.txt'), '');
  write(join(root, 'overlays/alpha.patch'), PATCH);
  write(join(root, 'scripts/check-loop-invocable.mjs'), RECORD_ENV);
  write(join(root, 'scripts/check-pilot-lines.mjs'), '');
  write(join(root, 'scripts/probe.mjs'), PROBE);
  copyFileSync(script, join(root, 'scripts/sync-skills.mjs'));
  write(join(root, '.gitignore'), '.scratch/\nenv.log\n');
  git(tmp, 'init', '-q', '-b', 'main', root);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'root');

  const extra = { HOME: home, SKILL_DIRS: join(tmp, 'dest'), HOOK_DIR: join(tmp, 'hooks'), XDG_DATA_HOME: join(tmp, 'xdg'), WIN_SKILL_DIR: '', GIT_HOOKS_DIR: join(tmp, 'git-hooks') };
  const run = (args, more = {}, from = root) => spawnSync('node', [join(from, 'scripts/sync-skills.mjs'), ...args], { encoding: 'utf8', cwd: from, env: { ...env, ...extra, ...more } });
  const cache = join(root, '.scratch/upstream-pin', `matt-${pin.slice(0, 12)}`);
  return { tmp, root, checkout, pin, cache, run, extra };
}

test('預設 checkout 不在 pin、也沒有 pin 物件：建 pin 版快取，印 UPSTREAM_PIN_CACHE，overlay 與檢查都用快取', t => {
  const { root, checkout, pin, cache, run } = setup(t);
  assert.notEqual(spawnSync('git', ['-C', checkout, 'cat-file', '-e', pin], { env }).status, 0, '前提：本機 checkout 沒有 pin 物件');

  const result = run(['--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`^UPSTREAM_PIN_CACHE Matt ${pin.slice(0, 12)} ${cache}$`, 'm'));
  assert.doesNotMatch(result.stderr, /OVERLAY_FAILED|WARN Matt HEAD/);
  assert.match(result.stdout, /^CHECK_OK 1 skills$/m);
  assert.equal(readFileSync(join(cache, 'skills/eng/alpha/SKILL.md'), 'utf8'), '# alpha\npinned\n');
  assert.equal(readFileSync(join(root, 'env.log'), 'utf8'), `${cache}\n`);
  assert.equal(git(checkout, 'rev-parse', 'HEAD') === pin, false, '不動本機 checkout');

  // 已有快取就直接用，不再 clone。
  const again = run(['--check']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, new RegExp(`^UPSTREAM_PIN_CACHE Matt ${pin.slice(0, 12)} ${cache}$`, 'm'));

  // 被 import 時（scripts/overlay-edit.mjs）upstreamSkill 也指快取。
  const probe = spawnSync('node', [join(root, 'scripts/probe.mjs')], { encoding: 'utf8', env: { ...env, HOME: join(checkout, '../..') } });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, `${join(cache, 'skills/eng/alpha')}\n`);
});

test('從 worktree 跑：快取放在主 checkout，所有 worktree 共用', t => {
  const { tmp, root, cache, run } = setup(t);
  const tree = join(tmp, 'tree');
  git(root, 'worktree', 'add', '-q', '-b', 'side', tree);
  const result = run(['--check'], {}, tree);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`^UPSTREAM_PIN_CACHE Matt \\S+ ${cache}$`, 'm'));
  assert.equal(existsSync(join(tree, '.scratch')), false);
});

test('抓不到 pin：照舊用本機 HEAD，但先印 UPSTREAM_PIN_UNAVAILABLE 指名原因與 fetch 修法，OVERLAY_FAILED 不再只叫人重做補丁', t => {
  const { checkout, pin, cache, run } = setup(t);
  git(checkout, 'remote', 'set-url', 'origin', join(checkout, '../../gone'));
  const result = run(['--check']);
  assert.equal(result.status, 1);
  const line = result.stderr.split('\n').find(l => l.startsWith('UPSTREAM_PIN_UNAVAILABLE '));
  assert.ok(line, result.stderr);
  assert.match(line, new RegExp(`^UPSTREAM_PIN_UNAVAILABLE Matt ${pin.slice(0, 12)}`));
  assert.ok(line.includes(`git -C ${checkout} fetch origin ${pin}`), line);
  assert.match(result.stderr, /^OVERLAY_FAILED alpha：.*UPSTREAM_PIN_UNAVAILABLE/m);
  assert.doesNotMatch(result.stderr, /UPSTREAM_PIN_CACHE/);
  assert.equal(existsSync(cache), false);
});

test('有設 MATT_SKILLS 時完全不碰快取：照舊 WARN 並拿那份 checkout 套補丁', t => {
  const { checkout, cache, run } = setup(t);
  const result = run(['--check'], { MATT_SKILLS: checkout });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^WARN Matt HEAD \S+ 不是 matt-skills\.txt 的 pin/m);
  assert.match(result.stderr, /^OVERLAY_FAILED alpha：/m);
  assert.doesNotMatch(result.stderr, /UPSTREAM_PIN_/);
  assert.equal(existsSync(join(cache, '..')), false);
});

test('本機 checkout 已在 pin：直接用，不建快取', t => {
  const { checkout, pin, cache, run } = setup(t);
  git(checkout, 'pull', '-q');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), pin);
  const result = run(['--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /UPSTREAM_PIN_/);
  assert.equal(existsSync(cache), false);
});
