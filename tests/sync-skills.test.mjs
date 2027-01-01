import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';
import { hasSystemBash, systemBashPath } from '../skills/engineering/setup-workflow/templates/test/bash32.mjs';

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const sync = join(root, 'bin/sync-skills');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
/** 主 checkout：沒帶 --dest 同步時，本 repo 的 skill 與 hooks/ 連到這裡；在 worktree 跑測試時不是 root。 */
const mainRoot = join(spawnSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', env }).stdout.trim(), '..');
/**
 * 有上限的 spawnSync：卡住時 SIGKILL 並 throw，讓那支測試以 ✖ <測試名> 失敗，不必等到 CI job 逾時（#977：macOS 上 sort 卡住，整檔吃掉 45 分鐘）。
 * 預設上限要比 sync-skills.mjs 自己的 sort 逾時（60 秒）長，sort 卡住時先看到它的 SORT_TIMEOUT。
 */
const bounded = (cmd, args, options, timeout = 120_000) => {
  const result = spawnSync(cmd, args, { timeout, killSignal: 'SIGKILL', ...options });
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`${cmd} ${args.join(' ')} 超過 ${timeout} ms 沒結束，已 SIGKILL；stderr：${result.stderr}`);
  return result;
};
const run = (args, extra = {}, cwd = root, timeout) => bounded(sync, args, { encoding: 'utf8', cwd, env: { ...env, ...extra } }, timeout);

const scratch = t => {
  const dir = mkdtempSync(join(realTmpdir(), 'sync-skills-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const skill = (dir, front = '') => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: x\n${front}---\n`);
  return dir;
};

// 重現真實歷史：macOS 內建 bash 3.2 沒有 `declare -A`，bash 版的 sync-skills 一開始就失敗（#85）。
test('PATH 上的 bash 是 /bin/bash 時 --check 照樣通過', { skip: !hasSystemBash && '沒有 /bin/bash' }, t => {
  const result = run(['--check'], { PATH: systemBashPath(t) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^CHECK_OK \d+ skills$/m);
});

// #977：macOS CI 上 sync-skills 起的系統 sort 卡了 30 分鐘，整條同步呼叫鏈沒有逾時，--test-timeout 也不觸發。
test('sort 不結束時在逾時內以 SORT_TIMEOUT 失敗並指名 sort、flags 與輸入行數', t => {
  const tmp = scratch(t);
  const bin = join(tmp, 'bin'), dest = join(tmp, 'dest');
  mkdirSync(bin);
  skill(join(dest, 'alpha'));
  writeFileSync(join(bin, 'sort'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const started = Date.now();
  const result = run(['--list'], { PATH: `${bin}:${env.PATH}`, SKILL_DIRS: dest, SYNC_SKILLS_SORT_TIMEOUT_MS: '500' }, tmp, 20_000);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /SORT_TIMEOUT sort -u 超過 500 ms 沒結束（1 行輸入，LC_ALL=\S*，LC_COLLATE=\S*，LANG=\S*）/);
  assert.ok(Date.now() - started < 15_000, `花了 ${Date.now() - started} ms`);
});

// #287：連結目標消失時 --check 仍只印 CHECK_OK，依賴 repo 外來源也看不出來（~/Documents/Workspace/skills 四個連結）。
test('--check 回報失效連結與 repo 外的來源，不影響 exit；受管來源不報', t => {
  const tmp = scratch(t);
  const dest = join(tmp, 'dest');
  mkdirSync(dest);
  symlinkSync(join(tmp, 'gone/old-skill'), join(dest, 'gone'));
  const outside = realpathSync(skill(join(tmp, 'elsewhere/delta')));
  symlinkSync(outside, join(dest, 'delta'));
  symlinkSync(join(root, 'skills/engineering/issue-run'), join(dest, 'issue-run'));

  const result = run(['--check'], { SKILL_DIRS: dest });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`^DANGLING ${join(dest, 'gone')} -> `, 'm'));
  assert.match(result.stderr, new RegExp(`^EXTERNAL ${join(dest, 'delta')} -> ${outside}$`, 'm'));
  assert.doesNotMatch(result.stderr, /(DANGLING|EXTERNAL) \S*\/issue-run /);
});

test('--list 依連結的真實位置標出來源，並列出目前目錄的專案 skill', t => {
  const tmp = scratch(t);
  const matt = join(tmp, 'matt'), pstack = join(tmp, 'pstack'), xdg = join(tmp, 'xdg'), dest = join(tmp, 'dest'), proj = join(tmp, 'proj');
  mkdirSync(dest);
  symlinkSync(skill(join(matt, 'skills/eng/alpha')), join(dest, 'alpha'));
  symlinkSync(skill(join(pstack, 'skills/beta'), 'disable-model-invocation: true\n'), join(dest, 'beta'));
  symlinkSync(skill(join(xdg, 'ron-skills/overlay/gamma')), join(dest, 'gamma'));
  symlinkSync(join(root, 'skills/engineering/issue-run'), join(dest, 'issue-run'));
  symlinkSync(skill(join(tmp, 'elsewhere/delta')), join(dest, 'delta'));
  skill(join(dest, 'local'));
  mkdirSync(join(dest, 'no-skill-md'));
  writeFileSync(join(dest, 'README'), '');
  skill(join(proj, '.claude/skills/proj-only'));

  const result = run(['--list'], { MATT_SKILLS: matt, PSTACK_SKILLS: pstack, XDG_DATA_HOME: xdg, SKILL_DIRS: dest }, proj);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    'model\talpha\tmatt',
    'model\tdelta\tother',
    'model\tgamma\toverlay',
    'model\tissue-run\tron-skills',
    'model\tlocal\tother',
    'model\tproj-only\tproject',
    'user\tbeta\tpstack',
    '',
  ].join('\n'));
});

test('同步把 hooks/ 連到 HOOK_DIR：沒有就建，內容相同的實體檔換成連結，內容不同的不覆蓋', t => {
  const tmp = scratch(t);
  const hooks = join(tmp, 'hooks');
  mkdirSync(hooks);
  const same = join(hooks, 'orca-tab-title.sh'), different = join(hooks, 'orca-tab-title.test.sh');
  writeFileSync(same, readFileSync(join(mainRoot, 'hooks/orca-tab-title.sh')));
  writeFileSync(different, '本機改過\n');
  const result = run([], { XDG_DATA_HOME: join(tmp, 'xdg'), SKILL_DIRS: join(tmp, 'a'), HOOK_DIR: hooks });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(same), join(mainRoot, 'hooks/orca-tab-title.sh'));
  assert.equal(lstatSync(different).isSymbolicLink(), false);
  assert.equal(readFileSync(different, 'utf8'), '本機改過\n');
  assert.match(result.stderr, /SKIP .*orca-tab-title\.test\.sh/);
  const fresh = join(tmp, 'fresh');
  assert.equal(run([], { XDG_DATA_HOME: join(tmp, 'xdg'), SKILL_DIRS: join(tmp, 'a'), HOOK_DIR: fresh }).status, 0);
  assert.equal(readlinkSync(join(fresh, 'orca-tab-title.sh')), join(mainRoot, 'hooks/orca-tab-title.sh'));
});

test('同步只換掉受管連結：清掉清單外的舊連結，不碰別處的連結與實體目錄', t => {
  const tmp = scratch(t);
  const xdg = join(tmp, 'xdg'), a = join(tmp, 'a'), b = join(tmp, 'b');
  mkdirSync(a);
  symlinkSync(join(root, 'skills/engineering/removed-skill'), join(a, 'removed-skill'));
  symlinkSync(join(tmp, 'foreign'), join(a, 'foreign'));
  skill(join(a, 'issue-pilot'));
  const extra = { XDG_DATA_HOME: xdg, SKILL_DIRS: `${a} ${b}`, HOOK_DIR: join(tmp, 'hooks') };

  const count = run(['--check'], extra).stdout.match(/^CHECK_OK (\d+) skills$/m)?.[1];
  const result = run([], extra);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.replace(/^SKILL_CHANGED .*\n/gm, ''), `SYNCED ${count} skills → ${a} ${b}\n`);
  assert.match(result.stderr, new RegExp(`^SKIP ${a}/issue-pilot（實體目錄，不覆蓋）$`, 'm'));
  assert.equal(lstatSync(join(a, 'issue-pilot')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(a, 'removed-skill'), { throwIfNoEntry: false }), undefined);
  assert.equal(readlinkSync(join(a, 'foreign')), join(tmp, 'foreign'));
  assert.equal(readlinkSync(join(b, 'issue-pilot')), join(mainRoot, 'skills/engineering/issue-pilot'));
  assert.equal(readlinkSync(join(b, 'issue-run')), join(mainRoot, 'skills/engineering/issue-run'));
  // 清單裡啟用、而且有補丁的 skill 才會連到 overlay build。
  const enabled = ['matt-skills.txt', 'pstack-skills.txt'].flatMap(file => readFileSync(join(root, file), 'utf8').split('\n')).map(line => line.trim()).filter(line => line && !/^[#-]/.test(line));
  const overlay = enabled.map(rel => rel.split('/').pop()).sort().find(name => existsSync(join(root, 'overlays', `${name}.patch`)));
  assert.equal(readlinkSync(join(b, overlay)), join(xdg, 'ron-skills/overlay', overlay));
  assert.equal(existsSync(join(xdg, 'ron-skills/overlay', overlay, 'SKILL.md')), true);
});

// retro spay2 b949589b#2：land.mjs 的 sync-skills 把 /retro 換版，輸出只有 SYNC_SKILLS ok。
test('同步：overlay 內容變了才印 SKILL_CHANGED <名稱>', t => {
  const tmp = scratch(t);
  const xdg = join(tmp, 'xdg'), dest = join(tmp, 'dest');
  const extra = { XDG_DATA_HOME: xdg, SKILL_DIRS: dest };
  const changed = out => out.split('\n').filter(line => line.startsWith('SKILL_CHANGED '));
  const first = run([], extra);
  assert.equal(first.status, 0, first.stderr);
  const built = changed(first.stdout);
  assert.ok(built.length > 0, '第一次建立視為變更');
  const again = run([], extra);
  assert.deepEqual(changed(again.stdout), []);
  const name = built[0].split(' ')[1];
  writeFileSync(join(xdg, 'ron-skills/overlay', name, 'SKILL.md'), 'stale\n');
  assert.deepEqual(changed(run([], extra).stdout), [`SKILL_CHANGED ${name}`]);
});

// retro spay2 b949589b#3：`bin/check >/dev/null` 吞掉 stdout 的 CHECK_FAIL，commit 只有 exit 1、沒有任何訊息。
test('pre-commit：bin/check 失敗時把 stdout 的 CHECK_FAIL 印到 stderr；成功時只把最後一行印到 stderr（#512）', t => {
  const repo = join(scratch(t), 'repo');
  mkdirSync(join(repo, 'bin'), { recursive: true });
  spawnSync('git', ['init', '-q', repo], { env });
  // hook 會看提交身分（.githooks/noreply-identity.sh）
  for (const [key, value] of [['user.name', 'fixture'], ['user.email', 'fixture@users.noreply.github.com']]) spawnSync('git', ['-C', repo, 'config', key, value], { env });
  const hook = join(root, '.githooks/pre-commit');
  const fake = script => writeFileSync(join(repo, 'bin/check'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  fake('echo noise; echo CHECK_FAIL step; exit 1');
  const failed = spawnSync(...noDesktop('bash', [hook]), { cwd: repo, env, encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /CHECK_FAIL step/);
  fake('echo noise; echo CHECK_PASS tests 1');
  const passed = spawnSync(...noDesktop('bash', [hook]), { cwd: repo, env, encoding: 'utf8' });
  assert.equal(passed.status, 0);
  assert.equal(passed.stdout, '');
  assert.equal(passed.stderr, 'CHECK_PASS tests 1\n', '只印 bin/check 的最後一行，前面的輸出不印');
});

// #300：c32f1bd 只改正本、50aef8f 才改副本，pre-commit 該擋卻進了分支；hook 要每個 clone 手動 ln，Mac 那份 clone 有沒有做過看不出來。
test('同步時連結 git 的 pre-commit hook；已有的不覆蓋；--check 不動', t => {
  const dir = scratch(t);
  const hooks = join(dir, 'git-hooks');
  const base = { SKILL_DIRS: join(dir, 'skills'), HOOK_DIR: join(dir, 'claude-hooks'), XDG_DATA_HOME: join(dir, 'data'), GIT_HOOKS_DIR: hooks };
  mkdirSync(hooks);
  assert.equal(run(['--check'], base).status, 0);
  assert.equal(existsSync(join(hooks, 'pre-commit')), false);

  const linked = run([], base);
  assert.equal(linked.status, 0, linked.stderr);
  assert.match(linked.stderr, new RegExp(`^GIT_HOOK_LINKED ${join(hooks, 'pre-commit')}$`, 'm'));
  assert.ok(lstatSync(join(hooks, 'pre-commit')).isSymbolicLink());
  assert.match(readFileSync(join(hooks, 'pre-commit'), 'utf8'), /bin\/check/, '連結要指到真的 hook');
  // retro spay2 ff00a288#2：commit-msg 一起連，本 repo 沒設 core.hooksPath
  assert.match(linked.stderr, new RegExp(`^GIT_HOOK_LINKED ${join(hooks, 'commit-msg')}$`, 'm'));
  assert.match(readFileSync(join(hooks, 'commit-msg'), 'utf8'), /check-commit-message\.mjs/);
  // #306-1：pre-push 擋直接 push 到 main。連結指向主 checkout 的 .githooks；在還沒合入的 worktree 跑時主 checkout 沒有這個檔，sync 照設計略過。
  if (existsSync(join(mainRoot, '.githooks/pre-push'))) {
    assert.match(linked.stderr, new RegExp(`^GIT_HOOK_LINKED ${join(hooks, 'pre-push')}$`, 'm'));
    assert.match(readFileSync(join(hooks, 'pre-push'), 'utf8'), /PUSH_MAIN_BLOCKED/);
  } else {
    assert.equal(existsSync(join(hooks, 'pre-push')), false);
  }

  rmSync(join(hooks, 'pre-commit'));
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\n# 使用者自己的 hook\n');
  const kept = run([], base);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stderr, /^SKIP .*pre-commit/m);
  assert.match(readFileSync(join(hooks, 'pre-commit'), 'utf8'), /使用者自己的 hook/);
});

// #380：~/.claude/skills 連到的 checkout 落後時沒有提示，investing 用到舊版 skill。
const gitIn = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
/** 一個含 skills/<名稱>/SKILL.md 的 clone，落後 upstream behind 個 commit；upstream 為 false 時沒有 upstream。 */
const sourceRepo = (tmp, name, { behind = 0, upstream = true } = {}) => {
  const origin = join(tmp, `${name}-origin`), clone = join(tmp, name);
  mkdirSync(origin);
  gitIn(origin, 'init', '-q', '-b', 'main');
  skill(join(origin, 'skills', name));
  gitIn(origin, 'add', '.');
  gitIn(origin, 'commit', '-qm', 'init');
  gitIn(tmp, 'clone', '-q', origin, clone);
  for (let i = 0; i < behind; i++) gitIn(origin, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
  gitIn(clone, 'fetch', '-q');
  if (!upstream) gitIn(clone, 'branch', '--unset-upstream');
  return clone;
};

test('--check 對連結來源落後 upstream 的 repo 印 SKILLS_BEHIND <repo> <n>，不連網、不影響 exit', t => {
  const tmp = scratch(t);
  const dest = join(tmp, 'dest');
  mkdirSync(dest);
  const lagging = sourceRepo(tmp, 'lagging', { behind: 3 });
  for (const repo of [lagging, sourceRepo(tmp, 'current'), sourceRepo(tmp, 'loose', { upstream: false })]) {
    symlinkSync(join(repo, 'skills', basename(repo)), join(dest, basename(repo)));
  }
  symlinkSync(join(lagging, 'skills/lagging'), join(dest, 'lagging-again'));

  const result = run(['--check'], { SKILL_DIRS: dest });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^CHECK_OK \d+ skills$/m);
  assert.deepEqual(result.stderr.split('\n').filter(line => line.startsWith('SKILLS_BEHIND')), [`SKILLS_BEHIND ${realpathSync(lagging)} 3`]);
});

// retro spay2 8fb55a3a#4：`bin/sync-skills --help` 不印說明，直接執行同步（從 worktree 跑會把已安裝連結改指向 worktree）。
for (const flag of ['--help', '-h', '--bogus']) {
  test(`${flag} 印用法並 exit 2，不同步`, t => {
    const tmp = scratch(t);
    const dest = join(tmp, 'dest'), hooks = join(tmp, 'hooks'), xdg = join(tmp, 'xdg');
    const result = run([flag], { SKILL_DIRS: dest, HOOK_DIR: hooks, XDG_DATA_HOME: xdg, WIN_SKILL_DIR: '', GIT_HOOKS_DIR: join(tmp, 'git-hooks') });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /^用法：bin\/sync-skills \[--check \| --list\]/m);
    assert.doesNotMatch(result.stdout, /SYNCED/);
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(xdg), false);
  });
}

// #462-2：在 worktree 驗收 overlay 要自己湊 XDG_DATA_HOME、SKILL_DIRS、HOOK_DIR 三個變數，否則全域連結會指到 worktree。
test('--dest <dir>：overlay build、skill 連結、hook 都放在 <dir> 底下，不碰環境變數指的目的地與 Windows', t => {
  const tmp = scratch(t);
  const dest = join(tmp, 'dest'), elsewhere = join(tmp, 'elsewhere');
  const { SKILL_DIRS, WIN_SKILL_DIR, ORCA_CLI_COMMAND, ...base } = env;
  const extra = { XDG_DATA_HOME: join(elsewhere, 'xdg'), HOOK_DIR: join(elsewhere, 'hooks'), GIT_HOOKS_DIR: join(tmp, 'git-hooks') };
  const result = bounded(sync, ['--dest', dest], { encoding: 'utf8', cwd: root, env: { ...base, ...extra } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^SYNCED \\d+ skills → ${join(dest, 'skills')}$`, 'm'));
  assert.match(result.stderr, /^WIN_SKIP 有 --dest/m);
  assert.equal(readlinkSync(join(dest, 'skills/issue-run')), join(root, 'skills/engineering/issue-run'));
  assert.equal(readlinkSync(join(dest, 'skills/code-review')), join(dest, 'data/ron-skills/overlay/code-review'));
  assert.equal(existsSync(join(dest, 'data/ron-skills/overlay/code-review/SKILL.md')), true);
  assert.equal(readlinkSync(join(dest, 'hooks/orca-tab-title.sh')), join(root, 'hooks/orca-tab-title.sh'));
  assert.equal(existsSync(elsewhere), false, '--dest 優先於 XDG_DATA_HOME、HOOK_DIR');

  const list = bounded(sync, ['--list', '--dest', dest], { encoding: 'utf8', cwd: tmp, env: { ...base, ...extra } });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^model\tcode-review\toverlay$/m);
  const missing = run(['--dest']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--dest <dir>/);
});

// 12-04：在 issue-787 的 worktree 沒帶 --dest 跑同步，~/.claude/hooks/orca-tab-title.sh 改指 worktree；worktree 清掉後 spay2 的 hook 全報 not found。
test('worktree 裡沒帶 --dest 同步：hook 與本 repo skill 的連結指主 checkout，不指 worktree', t => {
  const tmp = scratch(t);
  const main = join(tmp, 'main'), wt = join(tmp, 'wt'), upstream = join(tmp, 'upstream');
  mkdirSync(join(upstream, 'skills'), { recursive: true });
  mkdirSync(join(main, 'hooks'), { recursive: true });
  mkdirSync(join(main, 'scripts'));
  writeFileSync(join(main, 'hooks/tab.sh'), '#!/bin/sh\n');
  skill(join(main, 'skills/eng/alpha'));
  for (const list of ['matt-skills.txt', 'pstack-skills.txt', 'windows-skills.txt']) writeFileSync(join(main, list), '');
  for (const check of ['check-loop-invocable.mjs', 'check-pilot-lines.mjs']) writeFileSync(join(main, 'scripts', check), '');
  symlinkSync(join(root, 'scripts/sync-skills.mjs'), join(main, 'scripts/sync-skills.mjs'));
  gitIn(tmp, 'init', '-q', '-b', 'main', main);
  gitIn(main, 'add', '.');
  gitIn(main, 'commit', '-qm', 'init');
  gitIn(main, 'worktree', 'add', '-q', '--detach', wt);

  const hooks = join(tmp, 'claude-hooks'), skills = join(tmp, 'skills');
  const result = bounded('node', [join(wt, 'scripts/sync-skills.mjs')], {
    encoding: 'utf8', cwd: wt,
    env: { ...env, MATT_SKILLS: upstream, PSTACK_SKILLS: upstream, XDG_DATA_HOME: join(tmp, 'xdg'), SKILL_DIRS: skills, HOOK_DIR: hooks, WIN_SKILL_DIR: '', GIT_HOOKS_DIR: join(tmp, 'git-hooks') },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(join(hooks, 'tab.sh')), join(main, 'hooks/tab.sh'));
  assert.equal(readlinkSync(join(skills, 'alpha')), join(main, 'skills/eng/alpha'));
});
