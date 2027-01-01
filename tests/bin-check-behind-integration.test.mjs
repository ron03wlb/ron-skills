// bin/check 失敗而輸出有上游漂移行（OVERLAY_FAILED、NEW、MISSING）時，HEAD 落後本機整合分支、而且整合分支那一側動到 overlays/、matt-skills.txt 或 pstack-skills.txt，
// 就在結果行之前多印一行 `CHECK_BEHIND_INTEGRATION <整合分支> <落後的 commit 數> <路徑>…`（#890-1）。
// 來源：#888 的 worker 在 f076c1bb（base 是 pilot/integration @ a63baf50）跑 bin/check --upstream，log 只有下面 FIXTURE_LOG 的兩行加 CHECK_FAIL ci；
// 當時本機 pilot/integration 已到 397c7ebc（重做的 overlays/grilling.patch 與 matt-skills.txt），adapter 卻只寫 STOP，沒有一行指出 base 落後。
// fixture：暫存 git repo 放真的 bin/check；scripts/heavy-slot.mjs、scripts/ci-run.mjs、bin/sync-skills 都是替身；git 經 PATH 前面的 shim 記下每次呼叫的參數。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';

const root = new URL('..', import.meta.url).pathname;
const SKIP = new Set(['NODE_OPTIONS', 'CHECK_LOCK_PID', 'HEAVY_SLOT_HELD', 'CI', 'CHECK_FULL', 'CHECK_INTEGRATION_BRANCH', 'HEAVY_CHECK_REPO_SLOTS', 'HEAVY_SLOT_FALLBACK']);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('NODE_TEST') && !SKIP.has(key)));
const realGit = spawnSync(...noDesktop('sh', ['-c', 'command -v git']), { encoding: 'utf8' }).stdout.trim();

const OVERLAY_FAILED = 'OVERLAY_FAILED grilling：/home/runner/work/ron-skills/ron-skills/overlays/grilling.patch 無法套用在目前的 Matt 版本，請重做補丁';
const CI_FAIL = 'CI_FAIL f076c1bb4e983b36477241d12d244997bca26e52 https://github.com/ron03wlb/ron-skills/actions/runs/48280954876 Checks_on_upstream_main';
/** #888 那次 ci-run 的 stdout 全文。 */
const FIXTURE_LOG = [OVERLAY_FAILED, CI_FAIL].join('\n');
const CHECK_FAIL_CI = 'CHECK_FAIL ci https://github.com/ron03wlb/ron-skills/actions/runs/48280954876 Checks_on_upstream_main';
const NEW = 'NEW pstack no-prose（上游新增；在 pstack-skills.txt 加入或以 -no-prose 略過）';
const MISSING = 'MISSING pstack no-prose（上游已移除或改名，請更新 pstack-skills.txt）';
/** 整合分支領先的兩個 commit 各改一個檔：397c7ebc 相對 a63baf50 和這裡有關的差異。 */
const REQ_7 = [{ 'overlays/grilling.patch': 'redone\n' }, { 'matt-skills.txt': 'pin 1fffdf0\n' }];

const FAKE_SLOT = `const args = process.argv.slice(2);
if (args[0] === 'quota') { console.log('QUOTA ' + args[1] + ' ' + (process.env.SLOT_QUOTA ?? '-')); process.exit(0); }
console.log('SLOT_RUN ' + args.join(' '));
process.exit(1);
`;
const FAKE_CI = `console.log(process.env.CI_RESULT);
process.exit(Number(process.env.CI_EXIT ?? 1));
`;
// 假的 bin/sync-skills：SYNC_ERR 印到 stderr，exit SYNC_EXIT（預設 0）。
const FAKE_SYNC = `#!/bin/sh
[ -z "\${SYNC_ERR:-}" ] || printf '%s\\n' "$SYNC_ERR" >&2
exit "\${SYNC_EXIT:-0}"
`;

/**
 * base commit 之後：`integration`（預設 pilot/integration，null 時不建）從 base 依序 commit `ahead` 的每一組檔案；
 * 工作分支 issue/888 從 base（`level` 為 true 時從整合分支的 tip）多一個自己的 commit，HEAD 停在它上面、工作樹乾淨。
 */
function fixture(t, { integration = 'pilot/integration', ahead = REQ_7, level = false } = {}) {
  const repo = mkdtempSync(join(realTmpdir(), 'bin-check-behind-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const shim = join(repo, '.shim');
  const calls = join(repo, 'git-calls');
  const write = files => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
  };
  const git = (...args) => {
    const result = spawnSync(realGit, ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8', env });
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
  };
  const commit = (files, message) => { write(files); git('add', '-A'); git('commit', '-qm', message); };
  git('init', '-q');
  cpSync(join(root, 'bin/check'), join(repo, 'bin/check'), { recursive: true });
  write({
    '.shim/git': `#!/bin/sh\necho "$*" >> "${calls}"\nexec "${realGit}" "$@"\n`,
    'bin/sync-skills': FAKE_SYNC,
    'scripts/heavy-slot.mjs': FAKE_SLOT,
    'scripts/ci-run.mjs': FAKE_CI,
    // 本機路徑走到 bin/sync-skills --check 之前的三支檢查：空檔，直接通過。其後的檢查腳本不存在，走到那裡就 CHECK_FAIL。
    'scripts/check-node-version.mjs': '', 'scripts/check-conflict-markers.mjs': '', 'scripts/check-invisible-chars.mjs': '',
    'overlays/grilling.patch': 'old\n', 'matt-skills.txt': 'pin 0\n', 'overlays-notes.txt': 'x\n', 'docs/notes.md': 'x\n',
    '.gitignore': '.shim\ngit-calls\n',
  });
  for (const path of ['bin/check', 'bin/sync-skills', '.shim/git']) chmodSync(join(repo, path), 0o755);
  git('add', '-A'); git('commit', '-qm', 'base');
  git('branch', '-M', 'main');
  if (integration) {
    git('checkout', '-q', '-b', integration);
    ahead.forEach((files, index) => commit(files, `integration ${index + 1}`));
  }
  git('checkout', '-q', '-b', 'issue/888', level && integration ? integration : 'main');
  commit({ 'docs/work.md': 'work\n' }, 'work');
  /** 跑 bin/check，傳回 stdout 各行、stderr、exit code 與這次 bin/check 用到的 git 呼叫。 */
  const run = (args, extra) => {
    rmSync(calls, { force: true });
    const result = spawnSync('bin/check', args, { cwd: repo, encoding: 'utf8', env: { ...env, PATH: `${shim}:${env.PATH}`, ...extra }, timeout: 60_000 });
    return { status: result.status, stderr: result.stderr, lines: result.stdout.trim().split('\n'), gitCalls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
  };
  return {
    /** 名額 0、工作樹乾淨：交給（假的）ci-run，它印 ciResult、exit ciExit。 */
    ci: (ciResult, { ciExit = '1', ...extra } = {}) => run(['--upstream'], { SLOT_QUOTA: '0', CI_RESULT: ciResult, CI_EXIT: ciExit, ...extra }),
    /** 已在 slot 裡：直接在本機跑，bin/sync-skills 的替身照 extra 的 SYNC_ERR、SYNC_EXIT。 */
    local: extra => run([], { HEAVY_SLOT_HELD: 'ron-skills:test', ...extra }),
  };
}

const behind = lines => lines.filter(line => line.startsWith('CHECK_BEHIND_INTEGRATION'));
/** 判斷落後與差異用的 git 呼叫：成功、或失敗但沒有漂移行時一次都不該有。 */
const probes = gitCalls => gitCalls.filter(call => /rev-list|diff|refs\/heads|merge-base|branch|log/.test(call));

test('#888 的 log：HEAD 落後 pilot/integration 兩個 commit、那一側改了 overlays/grilling.patch 與 matt-skills.txt → 多印 CHECK_BEHIND_INTEGRATION，最後一行仍是 CHECK_FAIL ci、exit 1', t => {
  const result = fixture(t).ci(FIXTURE_LOG);
  assert.equal(result.status, 1, result.lines.join('\n') + result.stderr);
  assert.deepEqual(result.lines, [OVERLAY_FAILED, CI_FAIL, 'CHECK_BEHIND_INTEGRATION pilot/integration 2 matt-skills.txt overlays/grilling.patch', CHECK_FAIL_CI]);
  assert.equal(result.stderr, '');
  // shim 真的記得到判斷用的 git 呼叫：下面「不多跑 git」的測試才不是空過。
  assert.deepEqual(probes(result.gitCalls).map(call => call.split(' ')[0]), ['rev-list', 'diff']);
});

test('漂移行是 NEW <上游> <skill>… 時也印；整合分支的名稱可用 CHECK_INTEGRATION_BRANCH 換掉', t => {
  const result = fixture(t, { integration: 'other/integration', ahead: [{ 'matt-skills.txt': 'pin 1\n' }] }).ci([NEW, CI_FAIL].join('\n'), { CHECK_INTEGRATION_BRANCH: 'other/integration' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines.slice(-2), ['CHECK_BEHIND_INTEGRATION other/integration 1 matt-skills.txt', CHECK_FAIL_CI]);
});

test('漂移行是 MISSING <上游> <skill>…、整合分支那一側改的是 pstack-skills.txt 時也印', t => {
  const result = fixture(t, { ahead: [{ 'pstack-skills.txt': 'y\n' }] }).ci([MISSING, CI_FAIL].join('\n'));
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines.slice(-2), ['CHECK_BEHIND_INTEGRATION pilot/integration 1 pstack-skills.txt', CHECK_FAIL_CI]);
});

test('同一個失敗，HEAD 已含 pilot/integration 的 tip：不印', t => {
  const result = fixture(t, { level: true }).ci(FIXTURE_LOG);
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines, [OVERLAY_FAILED, CI_FAIL, CHECK_FAIL_CI]);
  assert.equal(result.stderr, '');
});

test('落後，但整合分支那一側只改了無關的檔（含檔名以 overlays 開頭、不在 overlays/ 底下的）：不印', t => {
  const result = fixture(t, { ahead: [{ 'docs/notes.md': 'y\n' }, { 'overlays-notes.txt': 'y\n', 'windows-skills.txt': 'y\n' }] }).ci(FIXTURE_LOG);
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines, [OVERLAY_FAILED, CI_FAIL, CHECK_FAIL_CI]);
  assert.equal(result.stderr, '');
});

test('CI_FAIL 之前沒有漂移行：不印，也不為它多跑 git', t => {
  const result = fixture(t).ci(CI_FAIL);
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines, [CI_FAIL, CHECK_FAIL_CI]);
  assert.deepEqual(probes(result.gitCalls), []);
});

test('沒有 pilot/integration 分支：不印，git 的錯誤訊息不漏到輸出', t => {
  const result = fixture(t, { integration: null }).ci(FIXTURE_LOG);
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines, [OVERLAY_FAILED, CI_FAIL, CHECK_FAIL_CI]);
  assert.equal(result.stderr, '');
});

test('通過（CI_PASS）與 CI_PENDING：不印，也不為它多跑 git', t => {
  const fx = fixture(t);
  for (const [ciResult, ciExit, last] of [
    ['CI_PASS abc123 https://x/runs/1 270s', '0', 'CHECK_PASS ci abc123 https://x/runs/1 270s'],
    // 漂移行只在 CI_FAIL 之前才有；這裡刻意放在 CI_PENDING 之前，確認只有失敗才判斷。
    [`${OVERLAY_FAILED}\nCI_PENDING abc123 https://x/runs/3`, '75', 'CHECK_CI_PENDING https://x/runs/3'],
  ]) {
    const result = fx.ci(ciResult, { ciExit });
    assert.equal(result.status, Number(ciExit), result.lines.join('\n') + result.stderr);
    assert.equal(result.lines.at(-1), last);
    assert.deepEqual(behind(result.lines), []);
    assert.deepEqual(probes(result.gitCalls), [], ciResult);
  }
});

test('本機跑（不經 CI）：bin/sync-skills --check 印 OVERLAY_FAILED 而失敗時同樣多印，stderr 照印，最後一行仍是 CHECK_FAIL bin/sync-skills --check', t => {
  const result = fixture(t).local({ SYNC_ERR: OVERLAY_FAILED, SYNC_EXIT: '1' });
  assert.equal(result.status, 1, result.lines.join('\n') + result.stderr);
  assert.deepEqual(result.lines, ['CHECK_BEHIND_INTEGRATION pilot/integration 2 matt-skills.txt overlays/grilling.patch', 'CHECK_FAIL bin/sync-skills --check']);
  assert.equal(result.stderr, `${OVERLAY_FAILED}\n`);
});

test('本機跑：bin/sync-skills --check 只提示 NEW（exit 0）、後面的步驟才失敗時也印，CHECK_FAIL 仍是失敗的那一步', t => {
  const result = fixture(t).local({ SYNC_ERR: NEW });
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines, ['CHECK_BEHIND_INTEGRATION pilot/integration 2 matt-skills.txt overlays/grilling.patch', 'CHECK_FAIL node scripts/check-links.mjs']);
  assert.match(result.stderr, new RegExp(`^${NEW}$`, 'm'));
});

// review 1209c：`MISSING <上游> checkout：…`、`MISSING windows …` 也以 MISSING 開頭，但不是上游漂移（scripts/ci-run.mjs 的 DRIFT_PATTERNS 只認「（上游已移除」）。
test('本機跑：sync-skills 印的是 MISSING <上游> checkout 或 MISSING windows（不是上游漂移）→ 不印；exit code 照 sync-skills 的', t => {
  const fx = fixture(t);
  for (const line of ['MISSING Matt checkout：/nowhere（git clone 後再同步）', 'MISSING windows overlay/grilling（本 repo 沒有 overlays/grilling.patch，或上游清單沒有啟用 grilling，請更新 windows-skills.txt）']) {
    const result = fx.local({ SYNC_ERR: line, SYNC_EXIT: '3' });
    assert.equal(result.status, 3, result.lines.join('\n') + result.stderr);
    assert.deepEqual(result.lines, ['CHECK_FAIL bin/sync-skills --check']);
  }
});

test('本機跑：失敗但 bin/sync-skills 的 stderr 沒有漂移行（DUPLICATE、SKIP）→ 不印、不多跑 git，stderr 與 exit code 照舊', t => {
  const fx = fixture(t);
  let result = fx.local({ SYNC_ERR: 'DUPLICATE grilling', SYNC_EXIT: '1' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines, ['CHECK_FAIL bin/sync-skills --check']);
  assert.equal(result.stderr, 'DUPLICATE grilling\n');
  assert.deepEqual(probes(result.gitCalls), []);
  result = fx.local({ SYNC_ERR: 'SKIP Matt deprecated/foo' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines, ['CHECK_FAIL node scripts/check-links.mjs']);
  assert.match(result.stderr, /^SKIP Matt deprecated\/foo$/m);
  assert.deepEqual(probes(result.gitCalls), []);
});
