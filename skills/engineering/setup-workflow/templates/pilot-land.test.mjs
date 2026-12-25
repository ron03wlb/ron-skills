// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// #860 的 gate hold 測試以 pilot-gate.mjs 開、解 gate；pilot-land.mjs 自己不呼叫它，所以宣告在測試檔（#872：單獨帶入時 2 個測試 Cannot find module）。
// copy-templates: requires pilot-gate.mjs
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { mergeSample, fakeOrcaPrelude, orcaReplySource } from './test/fake-orca.mjs';
import { GH_SAMPLES } from './test/gh-samples.mjs';
import { gateLoop, killGroup } from './test/gate-loop.mjs';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { gateIssues, workerAlive, workerStart } from './lib/pilot-store.mjs';
import { overdueMs } from './heavy-slot.mjs';
import { REGRESSION_SLOT_TIMEOUT_S, needsMacos } from './pilot-land.mjs';

// 正本的通用路徑：沒有專案 resolver 時只自己解 workflow-templates.json 的 restamp，其他衝突一律 STOP conflict；
// 專案值（regression 指令、整合分支、主分支、resolver）都從參數來。ron-skills 的條目解法另在 tests/pilot-land.test.mjs 測。
const script = fileURLToPath(new URL('./pilot-land.mjs', import.meta.url));
const MANIFEST = 'docs/agents/workflow-templates.json';

const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'PILOT_LOAD_MAX')),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', PILOT_LOAD_NOW: '0' };

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

// 假 regression 指令：每次呼叫在 $FAKE_CHECK_LOG 記下參數，以 $FAKE_CHECK_EXIT 結束（預設 0），通過時印 CHECK_PASS；有 $FAKE_CHECK_SLEEP 時先睡那麼多秒；
// 有 $FAKE_CHECK_OUTPUT 時先印它（#810：上游漂移行）；有 $FAKE_CHECK_RUN 時先在工作樹執行它（#1007：Regression 期間改分支）。
const FAKE_CHECK = `#!/bin/sh
echo "check $*" >> "$FAKE_CHECK_LOG"
[ -n "$FAKE_CHECK_OUTPUT" ] && printf '%s\\n' "$FAKE_CHECK_OUTPUT"
[ -n "$FAKE_CHECK_SLEEP" ] && sleep "$FAKE_CHECK_SLEEP"
[ -n "$FAKE_CHECK_RUN" ] && sh -c "$FAKE_CHECK_RUN"
[ "\${FAKE_CHECK_EXIT:-0}" = 0 ] && echo "CHECK_PASS tests 1+2"
exit "\${FAKE_CHECK_EXIT:-0}"
`;

/**
 * 主 checkout（main、整合分支）＋ stage worktree（停在整合分支）＋ 成員分支。members 是 [{ n, files }]，每個成員從整合分支開分支、寫入 files 後 commit。
 * `integration` 是整合分支名稱；`base` 是 main 上的額外檔案。
 */
function fixture(t, { members, base = {}, integration = 'pilot/integration', extraEnv = {} }) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-land-template-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');
  write(repo, { '.gitignore': '.scratch/\n', 'bin/check': FAKE_CHECK, ...base });
  chmodSync(join(repo, 'bin/check'), 0o755);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'branch', integration);
  for (const { n, files } of members) {
    const tree = join(temp, `issue-${n}`);
    git(repo, 'worktree', 'add', '-q', '-b', `issue/${n}-x`, tree, integration);
    write(tree, files);
    git(tree, 'add', '.');
    git(tree, 'commit', '-qm', `issue ${n}`);
  }
  const stageTree = join(temp, 'pilot-stage');
  git(repo, 'worktree', 'add', '-q', stageTree, integration);
  const key = members.map(m => m.n).join('-');
  const file = join(repo, `.scratch/pilot/batch-${key}.md`);
  write(repo, {
    [`.scratch/pilot/batch-${key}.md`]: `# batch ${key}\ncurrent: dispatched 2026-11-01T07:00:00+08:00\nintegration: ${integration} @ ${git(repo, 'rev-parse', '--short', integration)}\n\n`
      + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n'
      + `${members.map(({ n, state = 'done', started = '2026-11-01T07:00:00+08:00' }) => `| ${n} | issue/${n}-x | ${temp}/issue-${n} | term_${n} | ${started} | 90m | ${state} | ${state === 'done' ? 'abc1234' : ''} |`).join('\n')}\n`,
  });
  const log = join(temp, 'check.log');
  writeFileSync(log, '');
  const land = (...args) => {
    const result = spawnSync('node', [script, ...args], { cwd: repo, encoding: 'utf8', env: { ...env, FAKE_CHECK_LOG: log, ...extraEnv } });
    const lines = result.stdout.trim().split('\n');
    return { ...result, lines, last: lines.at(-1) };
  };
  return { temp, repo, stageTree, key, file, land, checks: () => readFileSync(log, 'utf8'), read: () => readFileSync(file, 'utf8') };
}

test('預設 regression 指令是 bin/check；--check-command 以 sh 跑指定的指令', t => {
  const plain = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const result = plain.land(plain.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.equal(plain.checks(), 'check \n');
  assert.match(plain.read(), /^regression: [0-9a-f]{40} exit 0 CHECK_PASS tests 1\+2$/m);

  const custom = fixture(t, { members: [{ n: 2, files: { 'b.txt': 'b\n' } }] });
  const flagged = custom.land(custom.key, '--check-command', 'bin/check --upstream');
  assert.equal(flagged.status, 0, flagged.stdout + flagged.stderr);
  assert.equal(custom.checks(), 'check --upstream\n');
});

// CoS item 67：Regression 經全機共用的 heavy-slot 執行；slot 都被佔住而等到上限時是負載關卡，不是 Regression 沒過。
test('Regression 經 heavy-slot 執行；等 slot 逾時印 STOP load slot-timeout、exit 4，regression 行記 exit 75，下一輪拿得到 slot 就 MERGED', async t => {
  const slots = mkdtempSync(join(realTmpdir(), 'pilot-land-slots-'));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  const slotEnv = { HEAVY_CHECK_DIR: slots, HEAVY_CHECK_SLOTS: '1', HEAVY_CHECK_TIMEOUT: '0.5' };
  const f = fixture(t, { members: [{ n: 67, files: { 'a.txt': 'a\n' } }], extraEnv: slotEnv });
  // 另一個 repo 的重型檢查佔住唯一的 slot，直到 gate 檔出現。
  const gate = join(slots, 'release');
  const other = spawn(...noDesktop(process.execPath, [fileURLToPath(new URL('./heavy-slot.mjs', import.meta.url)), 'run', '--label', 'other:check', '--',
    'sh', '-c', gateLoop(gate, slots)]), { env: { ...env, ...slotEnv }, stdio: 'ignore', detached: true });
  t.after(() => killGroup(other));
  const closed = new Promise(resolve => other.on('close', resolve));
  for (let i = 0; i < 200 && !(existsSync(join(slots, 'slot-1.lock')) && readFileSync(join(slots, 'slot-1.lock'), 'utf8').includes('other:check')); i++) await sleep(25);

  const blocked = f.land(f.key);
  assert.equal(blocked.status, 4, blocked.stdout + blocked.stderr);
  assert.match(blocked.last, /^STOP load slot-timeout \d+s$/);
  assert.equal(f.checks(), '', '沒拿到 slot 不跑檢查');
  assert.match(f.read(), /^regression: [0-9a-f]{40} exit 75$/m);
  assert.match(readFileSync(join(f.repo, `.scratch/pilot/reg-${f.key}.log`), 'utf8'), /^SLOT_TIMEOUT repo:regression \d+s holders=other:check@\d+:\d+s$/m);

  writeFileSync(gate, '');
  await closed;
  const merged = f.land(f.key);
  assert.equal(merged.status, 0, merged.stdout + merged.stderr);
  assert.match(merged.last, /^MERGED 67 [0-9a-f]{40}$/);
  assert.match(readFileSync(join(f.repo, `.scratch/pilot/reg-${f.key}.log`), 'utf8'), /^SLOT_ACQUIRED repo:regression slot-1\/1 waited=\d+s$/m);
});

// #367：gate 用 `- hold：#<n>` 擋住的成員不能被 stage；resolved 之後照常落地。
test('done 成員被開著的 gate hold 住：STOP held <n> G<k>、exit 4，不 stage、不跑 Regression；gate resolved 後 MERGED', t => {
  const f = fixture(t, { members: [{ n: 320, files: { 'a.txt': 'a\n' } }] });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const gate = resolved => `# Gates\n\n## G28 #320 等人決定\n- Issue：#320\n- parked：batch 320 的 Stage\n- hold：#320\n- opened：2026-11-18T11:00:00+08:00\n${resolved}`;
  write(f.repo, { '.scratch/pilot/gates.md': gate('') });
  const held = f.land(f.key);
  assert.equal(held.status, 4, held.stdout + held.stderr);
  assert.equal(held.last, 'STOP held 320 G28');
  assert.equal(f.checks(), '');
  assert.match(f.read(), /^current: dispatched /m);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
  write(f.repo, { '.scratch/pilot/gates.md': gate('- resolved 2026-11-18T12:00:00+08:00 選 A\n') });
  const landed = f.land(f.key);
  assert.equal(landed.status, 0, landed.stdout + landed.stderr);
  assert.match(landed.last, /^MERGED 320 [0-9a-f]{40}$/);
});

// #406（investing#457 第 2 項）：#432 帶著沒人答的 Operator 問題（confirm ruling）落地，下游 #434 照樣派工、停在 STOP decision。
// 成員 checkpoint 的 `[confirm]` ruling 在 gates.md 沒有任何 gate 指向該 Issue 時不 stage；開了 gate（開著或已 resolved）就照常。
test('done 成員的 checkpoint 有 [confirm] ruling、gates.md 沒有它的 gate：STOP operator-questions <n> <數量>；開了 gate 後 MERGED', t => {
  const f = fixture(t, { members: [{ n: 432, files: { 'a.txt': 'a\n' } }] });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  write(f.temp, { 'issue-432/.scratch/issue-run-432/state.md': '# issue-run 432\n\n## rulings\n'
    + '- [confirm] 來源用 A；Issue 沒指定；source 驗收 2；rejected B\n[confirm] budgets.yaml 額度 300；沿用舊值；source ADR 0002；rejected 500\n'
    + '- [reversible] 測試放 tests/；慣例；source 驗收 1；rejected 無\n' });
  write(f.repo, { '.scratch/pilot/gates.md': '# Gates\n\n## G7 #77 別張單\n- Issue：#77\n- opened：2026-11-18T11:00:00+08:00\n' });
  const stopped = f.land(f.key);
  assert.equal(stopped.status, 4, stopped.stdout + stopped.stderr);
  assert.equal(stopped.last, 'STOP operator-questions 432 2');
  assert.equal(f.checks(), '');
  assert.match(f.read(), /^current: dispatched /m);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
  // #881：同一份 fixture，Probe 在 Stage 之前就印 CONFIRM_OPEN，筆數和上面的 STOP operator-questions 相同（兩邊都讀 lib/pilot-store.mjs 的 unaskedConfirms）。
  // PATH 最前面放一支一律失敗的 gh：probe 的 tracker 查詢不碰網路（印 POOL_FAILED，不影響 batch 的行）。
  write(f.temp, { 'bin/gh': '#!/bin/sh\nexit 1\n' });
  chmodSync(join(f.temp, 'bin/gh'), 0o755);
  const probeLines = () => spawnSync('node', [fileURLToPath(new URL('./pilot-probe.mjs', import.meta.url)), f.repo],
    { cwd: f.repo, encoding: 'utf8', env: { ...env, PATH: `${join(f.temp, 'bin')}:${env.PATH}`, ORCA_CLI_COMMAND: '' } }).stdout.split('\n');
  const hinted = probeLines();
  assert.deepEqual(hinted.filter(line => line.startsWith('CONFIRM_OPEN ')), [stopped.last.replace('STOP operator-questions', 'CONFIRM_OPEN')], hinted.join('\n'));
  assert.ok(hinted.includes('STAGEABLE 432'), hinted.join('\n'));
  write(f.repo, { '.scratch/pilot/gates.md': '# Gates\n\n## G29 #432 來源與額度\n- Issue：#432\n- opened：2026-11-19T11:00:00+08:00\n- resolved 2026-11-19T12:00:00+08:00 照 ruling\n' });
  assert.deepEqual(probeLines().filter(line => line.startsWith('CONFIRM_OPEN ')), [], '有 gate 指向：Probe 不印，land 放行');
  const landed = f.land(f.key);
  assert.equal(landed.status, 0, landed.stdout + landed.stderr);
  assert.match(landed.last, /^MERGED 432 [0-9a-f]{40}$/);
});

test('gateIssues：表格列的 Issue 欄與段落的 `- Issue：` 行，開著或已 resolved 都算；batch 欄與段落標題不算', () => {
  const text = '# Gates\n\n| id | Issue | question | options | default | parks | opened | status |\n|---|---|---|---|---|---|---|---|\n'
    + '| G1 | #9 | 誰？ | a｜b | b | #10 | 2026-10-30T13:23:09+08:00 | resolved 2026-10-30T13:29:27+08:00 選 b |\n'
    + '| G5 | batch 11 | 改名？ | 改｜不改 | 改 | - | 2026-10-31T11:00:00+08:00 | open |\n\n'
    + '## G28 #320 等人決定\n- Issue：#320、#321\n- hold：#320\n\n## G29 #55 只有標題\n- opened：2026-11-18T11:00:00+08:00\n';
  assert.deepEqual([...gateIssues(text)].sort(), ['320', '321', '9']);
});

// #860（#857 review P2）：held 與 operator-questions 關卡在 Regression 之前讀 gates.md 與成員，Regression（交給 CI 時最長等 $PILOT_CI_TIMEOUT_S）之後
// 只查 hold 檔與 tip 就合入，等待期間新開的 hold gate 擋不住。同 #588 的 load 等待：等完要重讀再合入。
// 假 Regression 先跑 bin/check（記 log）、再等放行檔出現才結束：during() 一定在 Regression 執行中跑，不靠秒數；暫存目錄被清掉時也結束，不留孤兒迴圈。
async function landDuringRegression(t, f, during) {
  const release = join(f.temp, 'release');
  const child = spawn(process.execPath, [script, f.key, '--check-command', `bin/check; ${gateLoop('"$DURING_RELEASE"', '"$DURING_TEMP"')}`],
    { cwd: f.repo, env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), DURING_RELEASE: release, DURING_TEMP: f.temp } });
  t.after(() => child.kill());
  // Regression 在脫離前景的工作行程群組裡跑（landing.pid 記它的 pid，它是群組 leader）：child.kill() 殺不到。
  // 等待時就記下 pid、清理在任何斷言之前註冊，測試中途失敗時連它的 sh 一起收；fixture 的刪目錄比這裡的 t.after 先執行，不能到清理時才讀（#917）。
  const lock = join(f.repo, '.scratch/pilot/landing.pid');
  let worker = 0;
  t.after(() => { if (worker) try { process.kill(-worker, 'SIGKILL'); } catch { /* 已結束 */ } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.on('close', resolve));
  for (let i = 0; i < 2400 && !f.checks() && child.exitCode === null; i++) {
    worker ||= Number((existsSync(lock) ? readFileSync(lock, 'utf8') : '').match(/^pid=(\d+) /)?.[1] ?? 0);
    await sleep(25);
  }
  worker ||= Number((existsSync(lock) ? readFileSync(lock, 'utf8') : '').match(/^pid=(\d+) /)?.[1] ?? 0);
  assert.equal(f.checks(), 'check \n', `Regression 沒開始：${stdout}${stderr}`);
  during();
  writeFileSync(release, '');
  const status = await exited;
  const lines = stdout.trim().split('\n');
  return { status, stdout, stderr, lines, last: lines.at(-1) };
}

const storeScript = name => fileURLToPath(new URL(`./${name}`, import.meta.url));
/** 跑一支 store 腳本（pilot-gate.mjs、pilot-batch.mjs），斷言 stdout。 */
function store(name, args, expected) {
  const result = spawnSync('node', [storeScript(name), ...args], { encoding: 'utf8', env: { ...env, ORCA_CLI_COMMAND: '' } });
  assert.equal(result.stdout, expected, result.stderr);
}
/** 以 pilot-gate.mjs 開一個 hold 住 #n 的 gate（第一個 gate 是 G1）。 */
const openHoldGate = (f, n) => store('pilot-gate.mjs', [f.repo, 'open', '--title', `#${n} 等人決定`, '--issue', `#${n}`, '--question', '要不要落地？',
  '--options', '落地｜不落地', '--default', '不落地', '--parked', `batch ${n} 的 Stage`, '--hold', String(n)], 'GATE_OPENED G1\n');

test('#860 Regression 期間開了 hold 住成員的 gate：通過後重讀 gates，STOP held <n> G<k>，整合分支不動；gate resolved 後 RESUME、MERGED，不重跑 Regression', async t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const held = await landDuringRegression(t, f, () => openHoldGate(f, 1));
  assert.equal(held.last, 'STOP held 1 G1', held.stdout + held.stderr);
  assert.equal(held.status, 4, held.stdout + held.stderr);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip, '整合分支不動');
  // Regression 的結果照記：gate 解開後的重跑沿用它，不重新 stage。
  const sha = f.read().match(/^current: staged ([0-9a-f]{40}) onto /m)?.[1];
  assert.match(f.read(), new RegExp(`^regression: ${sha} exit 0 CHECK_PASS tests 1\\+2$`, 'm'));
  assert.equal(held.lines[0], `STAGED 1 ${sha} onto ${tip}`);
  store('pilot-gate.mjs', [f.repo, 'resolve', 'G1', '--how', '落地'], 'ISSUE_COMMENT_NEEDED #1 G1\nGATE_RESOLVED G1\n');
  const landed = f.land(f.key);
  assert.deepEqual(landed.lines, [`RESUME 1 ${sha}`, `MERGED 1 ${sha}`], landed.stdout + landed.stderr);
  assert.equal(f.checks(), 'check \n', 'Regression 只跑一次');
});

// 近似案例：期間開的 gate hold 的不是成員，照常合入；輸出與沒有 gate 時相同（重讀不多印 RESUME）。
test('#860 Regression 期間開的 gate hold 的不是 batch 成員：照常 MERGED', async t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = await landDuringRegression(t, f, () => openHoldGate(f, 2));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sha = git(f.repo, 'rev-parse', 'pilot/integration');
  assert.deepEqual(result.lines, [`STAGED 1 ${sha} onto ${tip}`, `MERGED 1 ${sha}`]);
  assert.notEqual(sha, tip);
  assert.match(f.read(), new RegExp(`^current: merged ${sha}$`, 'm'));
  assert.equal(f.checks(), 'check \n');
});

// #860 列的另外三種（當時只從程式順序推論）：Regression 期間成員被 move --state stop、park，或成員 checkpoint 多了 [confirm] ruling。
test('#860 Regression 期間成員被 pilot-batch move --state stop：不合入含它的 staged SHA，只帶剩下的 done 成員重新 stage、重跑 Regression 後 MERGED', async t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }, { n: 2, files: { 'b.txt': 'b\n' } }] });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = await landDuringRegression(t, f, () => store('pilot-batch.mjs', [f.repo, 'move', f.key, '2', '--state', 'stop'], 'MOVED 1-2 2 batch-2\n'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sha = git(f.repo, 'rev-parse', 'pilot/integration');
  assert.equal(result.lines.length, 3, result.stdout);
  assert.match(result.lines[0], new RegExp(`^STAGED 1-2 [0-9a-f]{40} onto ${tip}$`));
  assert.deepEqual(result.lines.slice(1), [`STAGED 1-2 ${sha} onto ${tip}`, `MERGED 1-2 ${sha}`]);
  assert.notEqual(result.lines[0], result.lines[1], '第二次 stage 是另一個 SHA');
  assert.equal(git(f.repo, 'show', 'pilot/integration:a.txt'), 'a');
  assert.notEqual(spawnSync('git', ['-C', f.repo, 'cat-file', '-e', 'pilot/integration:b.txt'], { env }).status, 0, '被搬走的 #2 不在整合分支裡');
  assert.equal(f.checks(), 'check \ncheck \n', '新的組合有自己的 Regression');
});

test('#860 Regression 期間 done 成員的分支多了 commit：staged SHA 不含它，重新 stage、重跑 Regression 後 MERGED 含新 commit 的 SHA', async t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const result = await landDuringRegression(t, f, () => {
    write(join(f.temp, 'issue-1'), { 'late.txt': 'late\n' });
    git(join(f.temp, 'issue-1'), 'add', '.');
    git(join(f.temp, 'issue-1'), 'commit', '-qm', 'late');
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.lines.map(line => line.split(' ')[0]), ['STAGED', 'STAGED', 'MERGED']);
  assert.equal(git(f.repo, 'show', 'pilot/integration:late.txt'), 'late');
  assert.equal(f.checks(), 'check \ncheck \n');
});

// 合入前的重讀只在期間有人改了成員才重新 stage：moved 成員的分支疊在 done 成員底下（staged SHA 一定含它，sameMembers 對整份成員列一直是 false）時
// 也只 stage 一次、跑一次 Regression，和 #860 之前相同，不會繞圈。
test('#860 moved 成員的分支疊在 done 成員的分支底下、期間沒人改：照舊只 stage 一次、Regression 一次就 MERGED', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }, { n: 2, files: { 'b.txt': 'b\n' } }] });
  git(join(f.temp, 'issue-2'), 'merge', '-q', '--no-edit', 'issue/1-x');
  store('pilot-batch.mjs', [f.repo, 'move', f.key, '1', '--state', 'stop'], 'MOVED 1-2 1 batch-1\n');
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.lines.map(line => line.split(' ')[0]), ['STAGED', 'MERGED']);
  assert.equal(f.checks(), 'check \n');
});

test('#860 Regression 期間唯一的成員被 pilot-batch park（就地）：STOP member <n> parked after #<m>，整合分支不動', async t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = await landDuringRegression(t, f, () => store('pilot-batch.mjs', [f.repo, 'park', f.key, '1', '--after', '9', '--reason', '等 #9 先合入'], 'PARKED_MEMBER 1 after #9\n'));
  assert.equal(result.last, 'STOP member 1 parked after #9', result.stdout + result.stderr);
  assert.equal(result.status, 4);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
});

test('#860 Regression 期間成員的 checkpoint 多了 [confirm] ruling、沒有它的 gate：STOP operator-questions <n> <數量>，整合分支不動', async t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = await landDuringRegression(t, f, () => write(f.temp, { 'issue-1/.scratch/issue-run-1/state.md': '# issue-run 1\n\n## rulings\n- [confirm] 來源用 A；Issue 沒指定；source 驗收 2；rejected B\n' }));
  assert.equal(result.last, 'STOP operator-questions 1 1', result.stdout + result.stderr);
  assert.equal(result.status, 4);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
});

test('--integration：stage 從指定的整合分支開、MERGED 後快轉它', t => {
  const f = fixture(t, { members: [{ n: 3, files: { 'c.txt': 'c\n' } }], integration: 'trunk/integration' });
  const result = f.land(f.key, '--integration', 'trunk/integration');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sha = git(f.repo, 'rev-parse', 'trunk/integration');
  assert.equal(result.last, `MERGED 3 ${sha}`);
  assert.equal(git(f.repo, 'show', `${sha}:c.txt`), 'c');
  assert.equal(git(f.stageTree, 'symbolic-ref', '--short', 'HEAD'), 'trunk/integration');
});

test('沒有 resolver：Markdown 條目衝突也不自己解，abort 後 STOP conflict（種類 other）', t => {
  const entry = name => `- **${name}.** 內容\n`;
  const f = fixture(t, {
    base: { 'docs/a.md': `${entry('A')}${entry('B')}` },
    members: [{ n: 1, files: { 'docs/a.md': `- **A.** 一\n${entry('B')}` } }, { n: 2, files: { 'docs/a.md': `${entry('A')}- **B.** 二\n` } }],
  });
  const result = f.land(f.key);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP conflict 2 docs/a.md=member 1:other');
  assert.equal(git(f.stageTree, 'status', '--porcelain'), '');
  assert.equal(f.checks(), '');
});

test('程式檔衝突的種類是 code', t => {
  const f = fixture(t, {
    base: { 'lib/x.mjs': 'export const x = 0;\n' },
    members: [{ n: 1, files: { 'lib/x.mjs': 'export const x = 1;\n' } }, { n: 2, files: { 'lib/x.mjs': 'export const x = 2;\n' } }],
  });
  assert.equal(f.land(f.key).last, 'STOP conflict 2 lib/x.mjs=member 1:code');
});

test('只有 workflow-templates.json 衝突：取兩邊 copies 的聯集重算，RESOLVED restamp', t => {
  const entry = (template, sha256) => ({ template, commit: 'c0ffee', sha256 });
  const manifest = copies => `${JSON.stringify({ copies }, null, 2)}\n`;
  const hash = text => spawnSync('shasum', ['-a', '256'], { input: text, encoding: 'utf8' }).stdout.split(' ')[0];
  const f = fixture(t, {
    base: { [MANIFEST]: manifest({}) },
    members: [
      { n: 1, files: { 'scripts/a.mjs': 'a\n', [MANIFEST]: manifest({ 'scripts/a.mjs': entry('t/a.mjs', hash('a\n')) }) } },
      { n: 2, files: { 'scripts/b.mjs': 'b\n', [MANIFEST]: manifest({ 'scripts/b.mjs': entry('t/b.mjs', hash('b\n')) }) } },
    ],
  });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.lines.filter(line => line.startsWith('RESOLVED')), [`RESOLVED 2 restamp ${MANIFEST}`]);
  const merged = JSON.parse(git(f.repo, 'show', `pilot/integration:${MANIFEST}`));
  assert.deepEqual(Object.keys(merged.copies), ['scripts/a.mjs', 'scripts/b.mjs']);
  assert.equal(merged.copies['scripts/b.mjs'].sha256, hash('b\n'));
});

// #637：解完衝突的 commit 會跑 pre-commit，pre-commit 排 heavy-slot；別的 repo 一直忙時等滿上限就 STOP git commit。
// 這次 commit 不設等待上限（HEAVY_CHECK_TIMEOUT=0），Regression 的 slot 仍照呼叫端的上限。
test('解完衝突的 commit 帶 HEAVY_CHECK_TIMEOUT=0；Regression 的 heavy-slot 上限照呼叫端設定', t => {
  const entry = (template, sha256) => ({ template, commit: 'c0ffee', sha256 });
  const manifest = copies => `${JSON.stringify({ copies }, null, 2)}\n`;
  const hash = text => spawnSync('shasum', ['-a', '256'], { input: text, encoding: 'utf8' }).stdout.split(' ')[0];
  const f = fixture(t, {
    base: { [MANIFEST]: manifest({}) },
    members: [
      { n: 1, files: { 'scripts/a.mjs': 'a\n', [MANIFEST]: manifest({ 'scripts/a.mjs': entry('t/a.mjs', hash('a\n')) }) } },
      { n: 2, files: { 'scripts/b.mjs': 'b\n', [MANIFEST]: manifest({ 'scripts/b.mjs': entry('t/b.mjs', hash('b\n')) }) } },
    ],
    extraEnv: { HEAVY_CHECK_TIMEOUT: '0.5' },
  });
  const hook = join(git(f.repo, 'rev-parse', '--absolute-git-dir'), 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "pre-commit $HEAVY_CHECK_TIMEOUT" >> "$FAKE_CHECK_LOG"\n');
  chmodSync(hook, 0o755);
  const result = f.land(f.key, '--check-command', 'echo "regression $HEAVY_CHECK_TIMEOUT" >> "$FAKE_CHECK_LOG"; bin/check');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.lines.filter(line => line.startsWith('RESOLVED')), [`RESOLVED 2 restamp ${MANIFEST}`]);
  assert.equal(f.checks(), 'pre-commit 0\nregression 0.5\ncheck \n');
});

test('--resolver：專案模組解它認得的檔、補種類，專案戳記檔最後交給它的 restamp', t => {
  const f = fixture(t, {
    base: { 'notes.txt': 'base\n', 'stamp.json': '{}\n', 'other.txt': 'o\n' },
    members: [
      { n: 1, files: { 'notes.txt': 'one\n', 'stamp.json': '{"a":1}\n' } },
      { n: 2, files: { 'notes.txt': 'two\n', 'stamp.json': '{"b":1}\n' } },
    ],
  });
  // 專案 resolver：notes.txt 兩邊都留（依號碼），stamp.json 是專案戳記檔，寫成固定內容；other.txt 不認得（種類 custom）。
  write(f.temp, {
    'resolver.mjs': `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const show = (tree, spec) => spawnSync('git', ['-C', tree, 'show', spec], { encoding: 'utf8' }).stdout;
export const STAMP_FILES = ['stamp.json'];
export function resolveFile(tree, path, kinds) {
  if (path !== 'notes.txt') return undefined;
  kinds.add('both');
  return show(tree, ':2:' + path) + show(tree, ':3:' + path);
}
export function conflictKind(tree, path) { return path === 'other.txt' ? 'custom' : undefined; }
export function restamp(tree, files) {
  writeFileSync(join(tree, 'stamp.json'), '{"restamped":true}\\n');
  return spawnSync('git', ['-C', tree, 'add', ...files]).status === 0;
}
`,
  });
  const resolver = join(f.temp, 'resolver.mjs');
  const result = f.land(f.key, '--resolver', resolver);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.lines.filter(line => line.startsWith('RESOLVED')), ['RESOLVED 2 both+restamp notes.txt stamp.json']);
  assert.equal(git(f.repo, 'show', 'pilot/integration:notes.txt'), 'one\ntwo');
  assert.equal(git(f.repo, 'show', 'pilot/integration:stamp.json'), '{"restamped":true}');

  const g = fixture(t, {
    base: { 'other.txt': 'o\n' },
    members: [{ n: 1, files: { 'other.txt': '1\n' } }, { n: 2, files: { 'other.txt': '2\n' } }],
  });
  write(g.temp, { 'resolver.mjs': readFileSync(resolver, 'utf8') });
  assert.equal(g.land(g.key, '--resolver', join(g.temp, 'resolver.mjs')).last, 'STOP conflict 2 other.txt=member 1:custom');
});

test('--resolver 指向不存在的模組：用法錯誤 exit 2，什麼都不動', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const before = f.read();
  const result = f.land(f.key, '--resolver', join(f.temp, 'missing.mjs'));
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(f.read(), before);
});

// #430：旗標表是 object literal 時，`constructor`、`toString` 會命中 Object.prototype 而不是被當成未知旗標。
test('未知旗標（含 constructor、toString）：用法錯誤 exit 2，什麼都不動', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const before = f.read();
  for (const flag of ['--bogus', 'constructor', 'toString']) {
    const result = f.land(f.key, flag, 'x');
    assert.equal(result.status, 2, `${flag}：${result.stdout}${result.stderr}`);
  }
  assert.equal(f.read(), before);
});

test('sync-main --main：讓整合分支包含 origin/<主分支>，落後時快轉', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const origin = join(f.temp, 'origin.git');
  git(f.temp, 'init', '-q', '--bare', '-b', 'trunk', origin);
  git(f.repo, 'remote', 'add', 'origin', origin);
  git(f.repo, 'branch', 'trunk', 'main');
  write(f.repo, { 'up.txt': 'up\n' });
  git(f.repo, 'add', 'up.txt');
  // 在 trunk 上多一個 commit 再 push：pilot/integration 落後 origin/trunk。
  const tree = git(f.repo, 'write-tree');
  const sha = git(f.repo, 'commit-tree', tree, '-p', 'trunk', '-m', 'up');
  git(f.repo, 'reset', '-q');
  git(f.repo, 'update-ref', 'refs/heads/trunk', sha);
  git(f.repo, 'push', '-q', 'origin', 'trunk');
  const result = f.land('sync-main', '--main', 'trunk');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.last, `SYNCED ${sha} ff`);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), sha);
});

// #345：current:／regression: 的讀改寫走 checkpoint 鎖；手動 pilot-batch 持鎖到逾時時印 CHECKPOINT_LOCKED、exit 3，不拿舊內容整檔寫回。
test('checkpoint 被活著的 pid 鎖住到逾時：印 CHECKPOINT_LOCKED、exit 3，checkpoint 不動', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { PILOT_STORE_LOCK_TIMEOUT_MS: '200' } });
  const before = f.read();
  const holder = `pid=${process.pid} at=2026-11-21T00:00:00.000Z test`;
  writeFileSync(`${f.file}.lock`, `${holder}\n`);
  const result = f.land(f.key);
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.equal(result.last, `CHECKPOINT_LOCKED ${f.file}.lock ${holder}`);
  assert.equal(f.read(), before);
});

// 假 Orca CLI：`screens` 是 handle → `terminal read --screen` 的 `{ status, tail }`，不在表裡的 handle 回 terminal_handle_stale。
function fakeOrca(temp, screens) {
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
${fakeOrcaPrelude()}
${orcaReplySource()}
const screen = ${JSON.stringify(screens)}[arg('--terminal')];
if (!screen) { fail('terminal_handle_stale'); process.exit(1); }
reply('read', { terminal: screen });
`);
  chmodSync(cli, 0o755);
  return cli;
}

const recent = () => new Date(Date.now() - 5 * 60000).toISOString();

// #361：pilot-watch 已印 `DONE 133 …`，緊接的 pilot-land 仍因 checkpoint 還記 running 而 STOP member，要先跑一輪 probe --apply。
// running 成員先用 Probe 的 worker 解析讀一次畫面：讀到 DONE 就照 --apply 寫回 done 與 candidate 再繼續。
test('running 成員的畫面最後是 DONE <n> <sha>：寫回 done 與 candidate 後照常 stage、MERGED', t => {
  const f = fixture(t, { members: [{ n: 133, state: 'running', started: recent(), files: { 'a.txt': 'a\n' } }] });
  const sha = git(f.repo, 'rev-parse', 'issue/133-x');
  const cli = fakeOrca(f.temp, { term_133: { status: 'running', tail: ['工作完成', `DONE 133 ${sha}`, ''] } });
  const result = spawnSync('node', [script, f.key], { cwd: f.repo, encoding: 'utf8', env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), ORCA_CLI_COMMAND: cli } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const out = result.stdout.trim().split('\n');
  assert.equal(out[0], `WORKER 133 DONE ${sha}`);
  assert.match(out.at(-1), /^MERGED 133 [0-9a-f]{40}$/);
  assert.match(f.read(), new RegExp(`^\\| 133 \\| issue/133-x \\|.*\\| done \\| ${sha} \\|$`, 'm'));
});

test('running 成員仍在工作或讀不到畫面：STOP member <n> running 並提示 probe --apply，成員列不動', t => {
  const working = fixture(t, { members: [{ n: 133, state: 'running', started: recent(), files: { 'a.txt': 'a\n' } }] });
  const before = working.read();
  const cli = fakeOrca(working.temp, { term_133: { status: 'running', tail: ['● 跑測試中…'] } });
  const run = (f, extra) => spawnSync('node', [script, f.key], { cwd: f.repo, encoding: 'utf8', env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), ...extra } });
  const busy = run(working, { ORCA_CLI_COMMAND: cli });
  assert.equal(busy.status, 4, busy.stdout + busy.stderr);
  assert.match(busy.stdout.trim().split('\n').at(-1), /^STOP member 133 running \(RUNNING \d+\)，先跑 pilot-probe\.mjs --apply$/);
  assert.equal(working.read(), before);
  assert.equal(working.checks(), '');

  const stale = fixture(t, { members: [{ n: 133, state: 'running', started: recent(), files: { 'a.txt': 'a\n' } }] });
  const staleBefore = stale.read();
  const failed = run(stale, { ORCA_CLI_COMMAND: fakeOrca(stale.temp, {}) });
  assert.equal(failed.status, 4, failed.stdout + failed.stderr);
  assert.equal(failed.stdout.trim().split('\n').at(-1), 'STOP member 133 running (STUCK orca terminal_handle_stale)，先跑 pilot-probe.mjs --apply');
  assert.equal(stale.read(), staleBefore);

  const noOrca = fixture(t, { members: [{ n: 133, state: 'running', started: recent(), files: { 'a.txt': 'a\n' } }] });
  const bare = spawnSync('node', [script, noOrca.key], { cwd: noOrca.repo, encoding: 'utf8',
    env: Object.fromEntries(Object.entries({ ...env, FAKE_CHECK_LOG: join(noOrca.temp, 'check.log') }).filter(([key]) => key !== 'ORCA_CLI_COMMAND')) });
  assert.equal(bare.stdout.trim().split('\n').at(-1), 'STOP member 133 running (STUCK no-orca)，先跑 pilot-probe.mjs --apply');
});

// #743（investing retro 1201b）：consumer 的 worker checkpoint 不在預設路徑、只有表格列。--worker-state 與 probe 同義，
// running 成員的分頁已結束時從那裡讀到 candidate；operator-questions 關卡也讀同一個路徑。
test('--worker-state：分頁已結束的 running 成員從自訂路徑的表格式 checkpoint 讀到 DONE from-state；沒帶時照舊 STOP', t => {
  const f = fixture(t, { members: [{ n: 133, state: 'running', started: recent(), files: { 'a.txt': 'a\n' } }] });
  const sha = git(f.repo, 'rev-parse', 'issue/133-x');
  const cli = fakeOrca(f.temp, { term_133: { status: 'exited', tail: [] } });
  write(f.temp, { 'notes/issue-133/state.md': '| ticket | kind | blockers | branch | notes | state | candidate |\n|---|---|---|---|---|---|---|\n'
    + `| 133 | code (docs) | none | issue/133-x | … | candidate | ${sha} |\n` });
  const run = (...args) => spawnSync('node', [script, f.key, ...args], { cwd: f.repo, encoding: 'utf8', env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), ORCA_CLI_COMMAND: cli } });
  const before = f.read();
  const stuck = run();
  assert.equal(stuck.status, 4, stuck.stdout + stuck.stderr);
  assert.equal(stuck.stdout.trim().split('\n').at(-1), 'STOP member 133 running (STUCK exited)，先跑 pilot-probe.mjs --apply');
  assert.equal(f.read(), before);
  const result = run('--worker-state', join(f.temp, 'notes/issue-<n>/state.md'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const out = result.stdout.trim().split('\n');
  assert.equal(out[0], `WORKER 133 DONE ${sha} from-state`);
  assert.match(out.at(-1), /^MERGED 133 [0-9a-f]{40}$/);
});

test('--worker-state：operator-questions 關卡讀自訂路徑的 checkpoint', t => {
  const f = fixture(t, { members: [{ n: 432, files: { 'a.txt': 'a\n' } }] });
  write(f.temp, { 'notes/issue-432/state.md': '## rulings\n- [confirm] 來源用 A；Issue 沒指定；source 驗收 2；rejected B\n' });
  const stopped = f.land(f.key, '--worker-state', join(f.temp, 'notes/issue-<n>/state.md'));
  assert.equal(stopped.status, 4, stopped.stdout + stopped.stderr);
  assert.equal(stopped.last, 'STOP operator-questions 432 1');
  assert.equal(f.checks(), '');
});

// 畫面是 STOP 時照 --apply 寫回 stop，接著和以前一樣 STOP member <n> stop（stop 成員要先 move）。
test('running 成員的畫面最後是 STOP <n> <cause>：寫回 stop 後 STOP member <n> stop', t => {
  const f = fixture(t, { members: [{ n: 133, state: 'running', started: recent(), files: { 'a.txt': 'a\n' } }] });
  const cli = fakeOrca(f.temp, { term_133: { status: 'running', tail: ['STOP 133 decision 選哪個格式'] } });
  const result = spawnSync('node', [script, f.key], { cwd: f.repo, encoding: 'utf8', env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), ORCA_CLI_COMMAND: cli } });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['WORKER 133 STOP decision 選哪個格式', 'STOP member 133 stop']);
  assert.match(f.read(), /^\| 133 \|.*\| stop \| +\|$/m);
});

// #361：Regression 期間 checkpoint 留 `regressing: <staged sha> pid <pid>`，Probe 據此印 REGRESSING 而不是 RESTAGE … none；
// regression 行寫入時同一次寫入拿掉它。
test('Regression 期間 checkpoint 有 regressing 標記，寫 regression 行時拿掉', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const during = join(f.temp, 'during.md');
  const result = f.land(f.key, '--check-command', `cp '${f.file}' '${during}' && echo 'CHECK_PASS tests 1'`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const staged = result.lines.find(line => line.startsWith('STAGED ')).split(' ')[2];
  const copy = readFileSync(during, 'utf8');
  assert.match(copy, new RegExp(`^current: staged ${staged} onto [0-9a-f]{40}$`, 'm'));
  assert.match(copy, new RegExp(`^regressing: ${staged} pid \\d+$`, 'm'));
  assert.doesNotMatch(f.read(), /^regressing:/m);
  assert.match(f.read(), new RegExp(`^regression: ${staged} exit 0 CHECK_PASS tests 1$`, 'm'));
});

/**
 * 給 fixture 加 origin（bare，主分支 main）：先在整合分支（stage worktree）commit `integration`，再在 main commit `upstream`，最後 push main。
 * 傳回 origin/main 的 SHA。兩邊都空時整合分支就是 origin/main。
 */
function withOrigin(f, { upstream = {}, integration = {} } = {}) {
  const origin = join(f.temp, 'origin.git');
  git(f.temp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(f.repo, 'remote', 'add', 'origin', origin);
  for (const [tree, files, message] of [[f.stageTree, integration, 'integration only'], [f.repo, upstream, 'upstream']]) {
    if (!Object.keys(files).length) continue;
    write(tree, files);
    git(tree, 'add', '--', ...Object.keys(files));
    git(tree, 'commit', '-qm', message);
  }
  git(f.repo, 'push', '-q', 'origin', 'main');
  return git(f.repo, 'rev-parse', 'main');
}

// #366（investing#313：batch 299 stage 在落後 origin/develop 的整合分支上，Push gate 拒推，完整回歸跑了兩次）：
// 要 stage 時先確認 origin/<主分支> 是整合分支的祖先，不是就在同一次執行裡照 sync-main 同步，再從同步後的 tip stage。
test('stage 前 origin/<主分支> 不是整合分支的祖先（落後）：同一次執行先 SYNCED … ff 再從新的 tip stage、MERGED', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const upstream = withOrigin(f, { upstream: { 'up.txt': 'up\n' } });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.lines.length, 3, result.stdout);
  assert.equal(result.lines[0], `SYNCED ${upstream} ff`);
  assert.match(result.lines[1], new RegExp(`^STAGED 1 [0-9a-f]{40} onto ${upstream}$`));
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  assert.equal(git(f.repo, 'merge-base', '--is-ancestor', upstream, tip), '');
  assert.equal(f.checks(), 'check \n');
});

test('stage 前整合分支與 origin/<主分支> 分叉：照 sync-main 合併並跑 Regression，通過後才 stage', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const upstream = withOrigin(f, { upstream: { 'up.txt': 'up\n' }, integration: { 'int.txt': 'int\n' } });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [synced, staged] = result.lines;
  const [, sha] = synced.match(/^SYNCED ([0-9a-f]{40}) CHECK_PASS tests 1\+2$/) ?? [];
  assert.ok(sha, result.stdout);
  assert.equal(git(f.repo, 'merge-base', '--is-ancestor', upstream, sha), '');
  assert.match(staged, new RegExp(`^STAGED 1 [0-9a-f]{40} onto ${sha}$`));
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.equal(f.checks(), 'check \ncheck \n');
});

test('stage 前 origin/<主分支> 已是整合分支的祖先：不同步，輸出與沒有 origin 時相同', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  withOrigin(f);
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.lines.length, 2, result.stdout);
  assert.match(result.lines[0], /^STAGED 1 [0-9a-f]{40} onto [0-9a-f]{40}$/);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.equal(f.checks(), 'check \n');
});

test('stage 前同步失敗（sync-main 衝突）：STOP conflict sync-main、不 stage、不跑 Regression，checkpoint 與整合分支都不動', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  withOrigin(f, { upstream: { 'same.txt': 'up\n' }, integration: { 'same.txt': 'int\n' } });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const before = f.read();
  const result = f.land(f.key);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP conflict sync-main same.txt=main:other');
  assert.ok(!result.stdout.includes('STAGED'), result.stdout);
  assert.equal(f.checks(), '');
  assert.equal(f.read(), before);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
  assert.equal(git(f.stageTree, 'status', '--porcelain'), '');
});

// #502（investing#601）：worker 的 `POSTLAND <n> <command>` 經 pilot-watch 記成 checkpoint 的 `postland:` 行；落地整合分支後每條印 POSTLAND_PENDING，
// #500（investing retro 1122a，#504）：成員合了衝突、重報 DONE 新候選後，checkpoint 已是 merged <舊 SHA>，pilot-land 只回舊的 MERGED。
// candidate 不在 merged SHA 裡就從 Stage 重來（新 STAGED、自己的 Regression、新 MERGED）；candidate 是 merged 本身或它的祖先時照舊只回 MERGED。
test('merged 之後成員重報 DONE 新候選：重新 stage、跑 Regression、印新的 MERGED；candidate 已在 merged 裡時只回舊的 MERGED', t => {
  const fx = fixture(t, { members: [{ n: 504, files: { 'a.txt': 'a\n' } }] });
  const first = fx.land(fx.key);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const [, merged] = first.last.match(/^MERGED 504 ([0-9a-f]{40})$/);
  const memberTip = git(fx.repo, 'rev-parse', 'issue/504-x');
  const setCandidate = sha => writeFileSync(fx.file, fx.read().replace(/\| done \| \S+ \|$/m, `| done | ${sha} |`));
  // candidate 是 merged 的祖先（成員 tip）或 merged 本身：照舊只回 MERGED，不再跑 Regression。
  for (const sha of [memberTip, merged]) {
    setCandidate(sha);
    const again = fx.land(fx.key);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.lines, [`MERGED 504 ${merged}`]);
  }
  assert.equal(fx.checks(), 'check \n');
  // 成員在分支上多了新 commit（修衝突），重報 DONE <B>。
  const tree = join(fx.temp, 'issue-504');
  write(tree, { 'b.txt': 'b\n' });
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'fix conflict');
  setCandidate(git(tree, 'rev-parse', 'HEAD'));
  const restaged = fx.land(fx.key);
  assert.equal(restaged.status, 0, restaged.stdout + restaged.stderr);
  assert.match(restaged.lines.join('\n'), new RegExp(`^STAGED 504 [0-9a-f]{40} onto ${merged}$`, 'm'));
  const [, next] = restaged.last.match(/^MERGED 504 ([0-9a-f]{40})$/);
  assert.notEqual(next, merged);
  assert.equal(fx.checks(), 'check \ncheck \n', '新候選自己跑 Regression');
  assert.match(fx.read(), new RegExp(`^current: merged ${next}$`, 'm'));
  assert.equal(git(fx.repo, 'show', `${next}:b.txt`), 'b');
});

// coordinator 照 adapter 執行或開 gate。MERGED 仍是最後一行；已 merged 的重跑照樣再印（還沒有人跑之前都算 pending）。
test('checkpoint 有 postland 行：MERGED 之前對每個 done 成員的每條印 POSTLAND_PENDING <n> <command>，不是成員的不印', t => {
  const f = fixture(t, { members: [{ n: 601, files: { 'a.txt': 'a\n' } }, { n: 602, files: { 'b.txt': 'b\n' } }] });
  writeFileSync(f.file, `${f.read()}postland: #602 make sync\npostland: #601 scripts/project-sync.py --setup-status-field --apply\npostland: #9 echo other\n`);
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const tail = ['POSTLAND_PENDING 601 scripts/project-sync.py --setup-status-field --apply', 'POSTLAND_PENDING 602 make sync'];
  assert.deepEqual(result.lines.slice(-3, -1), tail);
  assert.match(result.last, /^MERGED 601-602 [0-9a-f]{40}$/);
  const again = f.land(f.key);
  assert.deepEqual(again.lines, [...tail, result.last]);
});

// #395（batch 342：stage onto d31d973 之後 origin/main 才前進，Push gate 的 land.mjs 印 STOP behind-main，coordinator 再手動跑
// sync-main → pilot-pr-body → land，多兩次背景等待與三次喚醒）：`push` 一個入口串起 pr-body 與 land，behind-main 時自己 sync-main、重產 body、再 land。
/**
 * PATH 上的假 gh（輸出從 test/gh-samples.mjs 的真實樣本長出來），讓真的 land.mjs 跑完 push → 開 PR → CI → 合併；
 * `pr merge` 在 origin 的另一個 clone 真的做 --no-ff 合併。呼叫記在 calls()。
 */
function fakeGh(f) {
  const bin = join(f.temp, 'bin');
  const merger = join(f.temp, 'merger');
  const state = join(f.temp, 'gh-state.json');
  const log = join(f.temp, 'gh.log');
  mkdirSync(bin);
  git(f.temp, 'clone', '-q', join(f.temp, 'origin.git'), merger);
  writeFileSync(state, JSON.stringify({ prs: [] }));
  writeFileSync(log, '');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs'); const { execFileSync } = require('child_process');
const SAMPLES = ${JSON.stringify(GH_SAMPLES)};
const mergeSample = ${mergeSample.toString()};
const args = process.argv.slice(2); const arg = k => args[args.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(log)}, 'gh ' + args.join(' ') + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s));
const git = (...a) => execFileSync('git', ['-C', ${JSON.stringify(merger)}, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const out = ({ head, ...fields }) => mergeSample(SAMPLES['pr-view'], fields, 'pr');
const find = ref => {
  const pr = s.prs.find(pr => pr.number === Number(String(ref).split('/').pop()));
  if (pr.state === 'OPEN') { git('fetch', '-q', 'origin'); pr.headRefOid = git('rev-parse', 'origin/' + pr.head); save(); }
  return pr;
};
const sub = args[1];
if (sub === 'list') console.log(JSON.stringify(s.prs.filter(pr => pr.head === arg('--head')).map(out)));
else if (sub === 'create') {
  git('fetch', '-q', 'origin');
  const pr = { head: arg('--head'), number: 40 + s.prs.length, state: 'OPEN', url: 'https://github.com/o/r/pull/' + (40 + s.prs.length), headRefOid: git('rev-parse', 'origin/' + arg('--head')), mergeCommit: null };
  s.prs.push(pr); save(); console.log(pr.url);
}
else if (sub === 'edit') console.log(find(args[2]).url);
else if (sub === 'view' && arg('--json').includes('statusCheckRollup')) {
  const pr = find(args[2]);
  // FAKE_GH_PENDING：checks 已 pass、checks-macos 還在跑（retro spay2 1dce1925#2 的 PR 682）。
  // FAKE_GH_PENDING_MS：同一個 head 第一次被讀 checks 之後這麼多毫秒內同上，之後全綠（checks-macos 排隊比 land.mjs 的預設期限久，#665 第 4 項）。
  s.firstPoll ??= {}; s.firstPoll[pr.headRefOid] ??= Date.now(); save();
  const pendingMs = process.env.FAKE_GH_PENDING_MS;
  const rollup = process.env.FAKE_GH_PENDING || (pendingMs && Date.now() - s.firstPoll[pr.headRefOid] < Number(pendingMs))
    ? [{ name: 'checks', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'checks-macos', status: 'IN_PROGRESS', conclusion: '' }]
    : [{ status: 'COMPLETED', conclusion: 'SUCCESS' }];
  console.log(JSON.stringify(mergeSample(SAMPLES['pr-view-checks'], { headRefOid: pr.headRefOid, statusCheckRollup: rollup }, 'pr')));
}
else if (sub === 'view') console.log(JSON.stringify(out(find(args[2]))));
else if (sub === 'merge') {
  const pr = find(args[2]);
  git('fetch', '-q', 'origin'); git('checkout', '-q', '-B', 'main', 'origin/main');
  git('merge', '-q', '--no-ff', '-m', 'Merge pull request #' + pr.number, 'origin/' + pr.head);
  git('push', '-q', 'origin', 'main');
  Object.assign(pr, { state: 'MERGED', mergeCommit: { oid: git('rev-parse', 'HEAD') } }); save();
}
else { console.error('fake gh：未支援 ' + args.join(' ')); process.exit(1); }
`);
  chmodSync(join(bin, 'gh'), 0o755);
  const push = (extra = {}, ...args) => {
    const result = spawnSync('node', [script, 'push', '--title', 'batch 1：a', ...args], {
      cwd: f.repo, encoding: 'utf8', timeout: 120000,
      env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), PATH: `${bin}:${env.PATH}`, LAND_CHECKS_POLL_MS: '1', LAND_CHECKS_TIMEOUT_MS: '10000', PILOT_CI_TIMEOUT_S: '10', ...extra },
    });
    const lines = result.stdout.trim().split('\n');
    return { ...result, lines, last: lines.at(-1) };
  };
  return { push, calls: () => readFileSync(log, 'utf8'), origin: () => git(merger, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0] };
}

/** origin/main 在 stage 之後前進一個 commit（別的 PR 先合入）：從另一個 clone push。 */
function advanceOrigin(f) {
  const other = join(f.temp, 'other');
  git(f.temp, 'clone', '-q', join(f.temp, 'origin.git'), other);
  write(other, { 'later.txt': 'later\n' });
  git(other, 'add', 'later.txt');
  git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'main moves on');
  git(other, 'push', '-q', 'origin', 'main');
  return git(other, 'rev-parse', 'HEAD');
}

/** batch 1 已 MERGED 進整合分支（stage 時已包含 origin/main），之後 origin/main 前進一個 commit。 */
function mergedThenBehind(t) {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  withOrigin(f);
  const staged = f.land(f.key);
  assert.equal(staged.status, 0, staged.stdout + staged.stderr);
  const later = advanceOrigin(f);
  return { f, later };
}

test('push：stage 後 origin/main 前進，舊流程的 land.mjs 印 STOP behind-main；新入口一次 sync-main、重產 body、land，印 LANDED', t => {
  const { f, later } = mergedThenBehind(t);
  const gh = fakeGh(f);
  const old = spawnSync('node', [join(dirname(script), 'land.mjs'), 'pilot/integration', '--keep-branch', '--title', 't', '--body-file', join(f.temp, 'x.md')],
    { cwd: f.repo, encoding: 'utf8', env: { ...env, PATH: `${join(f.temp, 'bin')}:${env.PATH}` } });
  assert.equal(old.status, 4, old.stdout + old.stderr);
  assert.match(old.stdout.trim().split('\n').at(-1), /^STOP behind-main pilot\/integration /);

  const result = gh.push({}, '--check-command', 'bin/check --upstream');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // land.mjs 的 STOP behind-main 換成 PUSH_BEHIND_MAIN，緊接著是 sync-main 的輸出。
  const behind = result.lines.indexOf('PUSH_BEHIND_MAIN pilot/integration');
  assert.ok(behind > 0, result.stdout);
  assert.equal(result.lines[behind + 1], 'RECORDED 1', result.stdout);
  const synced = result.lines.find(line => line.startsWith('SYNCED '));
  assert.match(synced ?? '', /^SYNCED [0-9a-f]{40} CHECK_PASS tests 1\+2$/, result.stdout);
  assert.ok(result.lines.includes('RECORDED 1'), result.stdout);
  assert.ok(!result.lines.some(line => line.startsWith('STOP ')), result.stdout);
  // body 在 sync 之後重產：最後一份帶 sync-main 的 regression 行，land 用的就是它。
  assert.equal(result.lines.filter(line => line.startsWith('PR_BODY ')).length, 2, result.stdout);
  const body = readFileSync(join(f.repo, '.scratch/pilot/pr-body.md'), 'utf8');
  assert.match(body, /Closes #1/);
  assert.match(body, /sync-main CHECK_PASS tests 1\+2/);
  const [, pr, sha] = result.last.match(/^LANDED (\d+) ([0-9a-f]{40})$/) ?? [];
  assert.ok(pr, result.stdout);
  assert.equal(gh.origin(), sha);
  git(f.repo, 'merge-base', '--is-ancestor', later, sha);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), sha);
  assert.match(gh.calls(), /gh pr create .*--title batch 1：a/);
  assert.equal(f.checks(), 'check \ncheck --upstream\n');
});

test('push：sync-main 的 Regression 失敗時 STOP regression sync-main，不 land、不開 PR，整合分支不動', t => {
  const { f } = mergedThenBehind(t);
  const gh = fakeGh(f);
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = gh.push({ FAKE_CHECK_EXIT: '1' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP regression sync-main 1');
  assert.ok(!result.lines.some(line => line.startsWith('LANDED ')), result.stdout);
  assert.doesNotMatch(gh.calls(), /pr create|pr merge/);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
});

test('push：sync-main 衝突時 STOP conflict sync-main，不 land、不開 PR，整合分支不動', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'same.txt': 'int\n' } }] });
  withOrigin(f);
  assert.equal(f.land(f.key).status, 0);
  const other = join(f.temp, 'other');
  git(f.temp, 'clone', '-q', join(f.temp, 'origin.git'), other);
  write(other, { 'same.txt': 'up\n' });
  git(other, 'add', 'same.txt');
  git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'main moves on');
  git(other, 'push', '-q', 'origin', 'main');
  const gh = fakeGh(f);
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = gh.push();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP conflict sync-main same.txt=main:other');
  assert.doesNotMatch(gh.calls(), /pr create|pr merge/);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
  assert.equal(git(f.stageTree, 'status', '--porcelain'), '');
});

test('push：已包含 origin/main 時不 sync，pr-body 後直接 land，印 LANDED', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  withOrigin(f);
  assert.equal(f.land(f.key).status, 0);
  const gh = fakeGh(f);
  const result = gh.push();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(!result.lines.some(line => line.startsWith('SYNCED ')), result.stdout);
  assert.equal(result.lines.filter(line => line.startsWith('PR_BODY ')).length, 1, result.stdout);
  assert.match(result.last, /^LANDED \d+ [0-9a-f]{40}$/);
  assert.equal(f.checks(), 'check \n');
});

// retro spay2 1dce1925#2：land.mjs 的 STOP checks-timeout 箭頭後要印 coordinator 該重跑的 pilot-land push 那一行，不是 land.mjs 自己的指令。
test('push：等 CI 逾時時 STOP checks-timeout 帶 pending 的 check 名與 pilot-land push 的重跑指令', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  withOrigin(f);
  assert.equal(f.land(f.key).status, 0);
  const gh = fakeGh(f);
  const result = gh.push({ FAKE_GH_PENDING: '1', PILOT_CI_TIMEOUT_S: '0.3' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, `STOP checks-timeout 40 → 重跑同一指令接著等（pending：checks-macos）：node ${script} push --title 'batch 1：a'`);
  assert.doesNotMatch(gh.calls(), /^gh pr merge /m);
});

// #665 第 4 項：push 本來就以 run_in_background 跑，land.mjs 為 Bash 前景 600 秒設的期限（LAND_CHECKS_TIMEOUT_MS，預設 480 秒）讓
// checks-macos 排隊的每一批都多一次 STOP checks-timeout、一次喚醒與重跑。push 的等 CI 改以 $PILOT_CI_TIMEOUT_S 為期限（同 ci-run）。
test('push：CI 比 land.mjs 的預設期限久時在腳本內續等到 PILOT_CI_TIMEOUT_S，印 LANDED，不印 STOP checks-timeout', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  withOrigin(f);
  assert.equal(f.land(f.key).status, 0);
  const gh = fakeGh(f);
  // LAND_CHECKS_TIMEOUT_MS 300 代表手動 land.mjs 的期限；checks-macos 要 1.5 秒才綠。
  const result = gh.push({ FAKE_GH_PENDING_MS: '1500', LAND_CHECKS_TIMEOUT_MS: '300', LAND_CHECKS_POLL_MS: '50', PILOT_CI_TIMEOUT_S: '30' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(!result.lines.some(line => line.startsWith('STOP ')), result.stdout);
  assert.match(result.lines.find(line => line.startsWith('CHECKS_PASSED ')) ?? '', /^CHECKS_PASSED 40 /, result.stdout);
  assert.match(result.last, /^LANDED 40 [0-9a-f]{40}$/);
});

// #665 第 4 項（PR 688）：PUSH_BEHIND_MAIN 之後 sync-main 的合併 SHA 是新一輪 CI，等它的期限從那輪開始算，不扣 sync-main Regression 花掉的時間。
test('push：sync-main 之後的那輪 CI 有自己的 PILOT_CI_TIMEOUT_S，不扣掉 sync-main Regression 的時間', t => {
  const { f } = mergedThenBehind(t);
  const gh = fakeGh(f);
  // Regression 睡 3 秒、新一輪 CI 3 秒才綠，期限 5 秒：從 push 開頭算的期限會在 CI 綠之前到。
  const result = gh.push({ FAKE_CHECK_SLEEP: '3', FAKE_GH_PENDING_MS: '3000', LAND_CHECKS_TIMEOUT_MS: '300', LAND_CHECKS_POLL_MS: '50', PILOT_CI_TIMEOUT_S: '5' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.lines.includes('PUSH_BEHIND_MAIN pilot/integration'), result.stdout);
  assert.ok(!result.lines.some(line => line.startsWith('STOP ')), result.stdout);
  assert.match(result.last, /^LANDED \d+ [0-9a-f]{40}$/);
});

test('push：沒有 merged batch 時印 pilot-pr-body 的 STOP no-merged-batch，不跑 land', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  withOrigin(f);
  const gh = fakeGh(f);
  const result = gh.push();
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP no-merged-batch');
  assert.equal(gh.calls(), '');
});

test('push：沒有 --title 是用法錯誤 exit 2', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const result = spawnSync('node', [script, 'push'], { cwd: f.repo, encoding: 'utf8', env });
  assert.equal(result.status, 2, result.stdout + result.stderr);
});

/**
 * CoS item 67：PATH 上的假 gh，給 ci-run.mjs 讀 run。狀態檔 `{ run, view }`：`gh run list` 回 [run]（run 是 null 時空陣列），`gh run view` 回 view；
 * set() 換狀態（重跑之間 CI 有了結論）；calls() 是 gh 的參數，一行一次。env 另帶 repo 名額 0（fixture 的主 checkout 目錄名是 repo）與 ci-run 時限 0（沒結論就 CI_PENDING）。
 * #857：狀態另可帶 `runs`（`gh run list` 回整個陣列）、`views`（`gh run view <id>` 依 run id 回）、`afterDispatch`（`gh workflow run` 之後換成這個狀態：dispatch 的 run 才出現）
 * 與 `afterCancel`（`gh run cancel` 之後換成這個狀態：run 結束，`--log-failed` 才讀得到）。
 * `api` 是沿用查詢的回應 `{ runs, jobs }`（`gh api …/runs?…`、`gh api …/jobs?…`），缺的那個 exit 1。
 */
function fakeCi(t, quota = 'repo=0') {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-land-ci-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state.json');
  const log = join(dir, 'gh.log');
  writeFileSync(log, '');
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/gh'), `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
if (args.includes('--log-failed')) { if (s.failedLog === undefined) process.exit(1); process.stdout.write(s.failedLog); }
else if (args[0] === 'workflow') { if (s.afterDispatch) fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s.afterDispatch)); }
else if (args[1] === 'cancel') { if (s.afterCancel) fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s.afterCancel)); }
else if (args[0] === 'api' && s.api) { const jobs = args[1].includes('/jobs?'); if (!s.api[jobs ? 'jobs' : 'runs']) process.exit(1); console.log(JSON.stringify(s.api[jobs ? 'jobs' : 'runs'])); }
else if (args[1] === 'list') console.log(JSON.stringify(s.runs ?? (s.run ? [s.run] : [])));
else console.log(JSON.stringify(s.views?.[args[2]] ?? s.view));
`);
  chmodSync(join(dir, 'bin/gh'), 0o755);
  const set = ({ run = null, view = {}, failedLog, runs, views, afterDispatch, afterCancel, api }) => writeFileSync(state, JSON.stringify({ run, view, failedLog, runs, views, afterDispatch, afterCancel, api }));
  set({});
  return { set, calls: () => readFileSync(log, 'utf8'), env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HEAVY_CHECK_REPO_SLOTS: quota, PILOT_CI_TIMEOUT_S: '0' } };
}

const RUN_URL = 'https://github.com/o/r/actions/runs/7';
const ciRun = (status = 'completed', conclusion = 'success') => ({ databaseId: 7, status, conclusion, event: 'push', createdAt: new Date().toISOString(), url: RUN_URL });
const ciJob = (status, conclusion, steps = [{ name: 'Checks on upstream main', conclusion }]) =>
  ({ name: 'checks', status, conclusion, steps, startedAt: '2026-11-26T00:00:00Z', completedAt: '2026-11-26T00:04:30Z' });
const ciPass = { run: ciRun(), view: { jobs: [ciJob('completed', 'success')], status: 'completed', conclusion: 'success', url: RUN_URL } };
const ciFail = { run: ciRun('completed', 'failure'), view: { jobs: [ciJob('completed', 'failure', [{ name: 'Set up', conclusion: 'success' }, { name: 'Checks on upstream main', conclusion: 'failure' }])], status: 'completed', conclusion: 'failure', url: RUN_URL } };
const ciPending = { run: ciRun('in_progress', null), view: { jobs: [ciJob('in_progress', null)], status: 'in_progress', conclusion: null, url: RUN_URL } };

test('名額 0：Regression 交給 CI（ci-run），CI_PASS 時 regression 行記 exit 0 CI_PASS <run url>、MERGED，本機不跑檢查', t => {
  const ci = fakeCi(t);
  ci.set(ciPass);
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: ci.env });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sha = result.lines[0].match(/^STAGED 1 ([0-9a-f]{40}) onto /)?.[1];
  assert.ok(sha, result.stdout);
  assert.equal(result.last, `MERGED 1 ${sha}`);
  assert.equal(f.checks(), '', '名額 0：本機不跑 Regression');
  assert.match(f.read(), new RegExp(`^regression: ${sha} exit 0 CI_PASS ${RUN_URL}$`, 'm'));
  assert.match(ci.calls(), new RegExp(`^run list --commit ${sha} --workflow checks.yml `, 'm'));
  const log = readFileSync(join(f.repo, `.scratch/pilot/reg-${f.key}.log`), 'utf8');
  assert.match(log, /^SLOT_DELEGATED repo:regression ci$/m);
  assert.match(log, new RegExp(`^CI_PASS ${sha} ${RUN_URL} 270s$`, 'm'));
});

test('名額 0、CI_FAIL：regression 行記 exit 1 CI_FAIL <run url> <step>，STOP regression 1，不退回本機', t => {
  const ci = fakeCi(t);
  ci.set(ciFail);
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: ci.env });
  const before = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = f.land(f.key);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP regression 1');
  assert.equal(f.checks(), '');
  assert.match(f.read(), new RegExp(`^regression: [0-9a-f]{40} exit 1 CI_FAIL ${RUN_URL} Checks_on_upstream_main$`, 'm'));
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), before, '整合分支不動');
});

test('名額 0、CI_PENDING：STOP load ci-pending <run url>、記 exit 75；重跑不重新 stage，RESUME … ci-pending 接著等同一個 SHA 的 run 後 MERGED', t => {
  const ci = fakeCi(t);
  ci.set(ciPending);
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: ci.env });
  const pending = f.land(f.key);
  assert.equal(pending.status, 4, pending.stdout + pending.stderr);
  assert.equal(pending.last, `STOP load ci-pending ${RUN_URL}`);
  const sha = pending.lines[0].match(/^STAGED 1 ([0-9a-f]{40}) onto /)?.[1];
  assert.ok(sha, pending.stdout);
  assert.match(f.read(), new RegExp(`^regression: ${sha} exit 75 CI_PENDING ${RUN_URL}$`, 'm'));

  ci.set(ciPass);
  const resumed = f.land(f.key);
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.deepEqual(resumed.lines, [`RESUME 1 ${sha} ci-pending`, `MERGED 1 ${sha}`]);
  assert.match(f.read(), new RegExp(`^regression: ${sha} exit 0 CI_PASS ${RUN_URL}$`, 'm'));
  assert.equal((ci.calls().match(new RegExp(`^run list --commit ${sha} `, 'gm')) ?? []).length, 2, '兩次都等同一個 SHA 的 run');
  assert.equal(f.checks(), '');
  assert.doesNotMatch(f.read(), /^regressing:/m, '寫 regression 行時拿掉存活標記');
});

test('名額 0、CI 不可用（沒有 run、push 失敗）：以 --fallback 在本機排隊跑 Regression，照本機結果 MERGED', t => {
  const ci = fakeCi(t);
  const slots = mkdtempSync(join(realTmpdir(), 'pilot-land-fallback-'));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { ...ci.env, HEAVY_CHECK_DIR: slots } });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.equal(f.checks(), 'check \n', 'CI 不可用：退回本機');
  assert.match(f.read(), /^regression: [0-9a-f]{40} exit 0 CHECK_PASS tests 1\+2$/m);
  const log = readFileSync(join(f.repo, `.scratch/pilot/reg-${f.key}.log`), 'utf8');
  assert.match(log, /^CI_UNAVAILABLE [0-9a-f]{40} push /m);
  const records = readFileSync(join(slots, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => [Boolean(r.delegated), Boolean(r.fallback)]), [[true, false], [false, true]], '先交給 CI，CI 不可用才 --fallback');
});

test('名額大於 0：Regression 照舊在本機跑，不呼叫 gh', t => {
  const ci = fakeCi(t, 'repo=1');
  ci.set(ciPass);
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: ci.env });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(f.checks(), 'check \n');
  assert.match(f.read(), /^regression: [0-9a-f]{40} exit 0 CHECK_PASS tests 1\+2$/m);
  assert.equal(ci.calls(), '');
});

// coordinator G50：名額 0 時 sync-main 的 Regression 拿到 SLOT_DELEGATED（exit 76），舊版當成 STOP regression sync-main 76。
test('名額 0、sync-main 的 Regression 交給 CI（--ref pilot/stage-sync-main）：CI_PASS 時 SYNCED <sha> CI_PASS <run url>，不是 STOP regression sync-main 76', t => {
  const ci = fakeCi(t);
  ci.set(ciPass);
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: ci.env });
  const upstream = withOrigin(f, { upstream: { 'up.txt': 'up\n' }, integration: { 'int.txt': 'int\n' } });
  const result = f.land('sync-main');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sha = result.last.match(new RegExp(`^SYNCED ([0-9a-f]{40}) CI_PASS ${RUN_URL}$`))?.[1];
  assert.ok(sha, result.stdout);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), sha);
  assert.equal(git(f.repo, 'merge-base', '--is-ancestor', upstream, sha), '');
  assert.equal(f.checks(), '');
  assert.match(ci.calls(), new RegExp(`^run list --commit ${sha} `, 'm'));
});

test('名額 0、sync-main 的 CI_PENDING：STOP load ci-pending，重跑沿用同一個合併 commit 接著等，通過後 SYNCED', t => {
  const ci = fakeCi(t);
  ci.set(ciPending);
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: ci.env });
  withOrigin(f, { upstream: { 'up.txt': 'up\n' }, integration: { 'int.txt': 'int\n' } });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const pending = f.land('sync-main');
  assert.equal(pending.status, 4, pending.stdout + pending.stderr);
  assert.equal(pending.last, `STOP load ci-pending ${RUN_URL}`);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip, '整合分支不動');
  const sha = ci.calls().match(/^run list --commit ([0-9a-f]{40}) /m)?.[1];
  assert.ok(sha, ci.calls());

  ci.set(ciPass);
  const synced = f.land('sync-main');
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assert.equal(synced.last, `SYNCED ${sha} CI_PASS ${RUN_URL}`);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), sha);
  assert.equal(f.checks(), '');
});

// #1007：resolver 解不了的 sync-main 衝突，coordinator 在 stage worktree 手動合併、解完 commit 後重跑要能接著走（原本重新合併、又 abort）。
/** 兩邊都改 same.txt：第一次 sync-main STOP conflict。`resolve(text)` 在 stage worktree 手動合併、把 same.txt 寫成 text 後 commit，傳回 SHA。 */
function conflictedSync(t, upstreamFiles = {}) {
  const extraEnv = {};
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv });
  const upstream = withOrigin(f, { upstream: { 'same.txt': 'up\n', ...upstreamFiles }, integration: { 'same.txt': 'int\n' } });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const stopped = f.land('sync-main');
  assert.equal(stopped.last, 'STOP conflict sync-main same.txt=main:other', stopped.stdout + stopped.stderr);
  const resolve = text => {
    spawnSync('git', ['-C', f.stageTree, 'merge', '--no-ff', 'origin/main'], { env });
    write(f.stageTree, { 'same.txt': text });
    git(f.stageTree, 'add', 'same.txt');
    git(f.stageTree, 'commit', '-q', '--no-edit');
    return git(f.stageTree, 'rev-parse', 'HEAD');
  };
  return { f, extraEnv, upstream, tip, resolve };
}

const assertSynced = (f, result, sha) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.lines, [`RESUME sync-main ${sha} merge`, `SYNCED ${sha} CHECK_PASS tests 1+2`]);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), sha);
  assert.equal(git(f.repo, 'branch', '--list', 'pilot/stage-sync-main'), '');
};

test('#1007 sync-main 衝突手動解完 commit 後重跑：沿用那個合併、在它上面跑 Regression、快轉整合分支、刪分支；parent 原有的標記樣內容不算沒解', t => {
  const { f, resolve } = conflictedSync(t, { 'sample.txt': '<<<<<<< a\n=======\n>>>>>>> b\n' });
  const sha = resolve('int\nup\n');
  assert.equal(f.checks(), '');
  assertSynced(f, f.land('sync-main'), sha);
  assert.equal(f.checks(), 'check \n');
});

test('#1007 手動合併之後 origin/main 又前進、或分支上是單一 parent 的 commit：不沿用，重新合併 STOP conflict', t => {
  const advanced = conflictedSync(t);
  advanced.resolve('int\nup\n');
  write(advanced.f.repo, { 'later.txt': 'later\n' });
  git(advanced.f.repo, 'add', 'later.txt');
  git(advanced.f.repo, 'commit', '-qm', 'later');
  git(advanced.f.repo, 'push', '-q', 'origin', 'main');
  const stacked = conflictedSync(t);
  stacked.resolve('int\nup\n');
  git(stacked.f.stageTree, 'commit', '-q', '--allow-empty', '-m', 'on top');
  for (const { f, tip } of [advanced, stacked]) {
    const result = f.land('sync-main');
    assert.equal(result.last, 'STOP conflict sync-main same.txt=main:other', result.stdout + result.stderr);
    assert.ok(!result.stdout.includes('RESUME'), result.stdout);
    assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
    assert.equal(f.checks(), '');
  }
});

test('#1007 手動合併的 Regression 沒過：不合入、保留解法，重跑在同一個 SHA 上再跑一次 Regression，通過才快轉', t => {
  const { f, extraEnv, tip, resolve } = conflictedSync(t);
  const sha = resolve('int\nup\n');
  extraEnv.FAKE_CHECK_EXIT = '1';
  for (let i = 0; i < 2; i++) {
    const failed = f.land('sync-main');
    assert.deepEqual(failed.lines, [`RESUME sync-main ${sha} merge`, 'STOP regression sync-main 1'], failed.stdout + failed.stderr);
    assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
  }
  extraEnv.FAKE_CHECK_EXIT = '0';
  assertSynced(f, f.land('sync-main'), sha);
  assert.equal(f.checks(), 'check \ncheck \ncheck \n');
});

test('#1007 手動合併還留著衝突標記：STOP conflict-markers sync-main <檔>:<行>、不跑 Regression；amend 解掉後 SYNCED', t => {
  const { f, tip, resolve } = conflictedSync(t);
  resolve('<<<<<<< HEAD\nint\n=======\nup\n>>>>>>> origin/main\n');
  const marked = f.land('sync-main');
  assert.equal(marked.status, 4, marked.stdout + marked.stderr);
  assert.equal(marked.last, 'STOP conflict-markers sync-main same.txt:1 same.txt:3 same.txt:5');
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
  assert.equal(f.checks(), '');
  write(f.stageTree, { 'same.txt': 'int\nup\n' });
  git(f.stageTree, 'commit', '-q', '-a', '--amend', '--no-edit');
  assertSynced(f, f.land('sync-main'), git(f.stageTree, 'rev-parse', 'HEAD'));
});

test('#1007 Regression 期間手動合併被 amend：STOP drift，整合分支不動；重跑在新的 SHA 上驗過才快轉', t => {
  const { f, extraEnv, tip, resolve } = conflictedSync(t);
  const sha = resolve('int\nup\n');
  extraEnv.FAKE_CHECK_RUN = 'echo unverified > same.txt && git commit -q -a --amend --no-edit';
  const moved = f.land('sync-main');
  assert.equal(moved.status, 4, moved.stdout + moved.stderr);
  assert.deepEqual(moved.lines, [`RESUME sync-main ${sha} merge`, 'STOP drift']);
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
  delete extraEnv.FAKE_CHECK_RUN;
  const amended = git(f.stageTree, 'rev-parse', 'HEAD');
  assert.notEqual(amended, sha);
  assertSynced(f, f.land('sync-main'), amended);
});

test('#1007 pilot-land 自己合出的 sync-main 合併 Regression 沒過：重跑照舊重新合併，不印 RESUME', t => {
  const extraEnv = { FAKE_CHECK_EXIT: '1' };
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv });
  withOrigin(f, { upstream: { 'up.txt': 'up\n' }, integration: { 'int.txt': 'int\n' } });
  assert.equal(f.land('sync-main').last, 'STOP regression sync-main 1');
  extraEnv.FAKE_CHECK_EXIT = '0';
  const again = f.land('sync-main');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.lines.length, 1, again.stdout);
  assert.match(again.last, /^SYNCED [0-9a-f]{40} CHECK_PASS tests 1\+2$/);
});

// #857：macOS 專屬的失敗（#478、#840、#855、#858）要到 Push gate 的 PR 才看得到，那時批次已合進整合分支。
// `--macos-job <名稱>`：批次改到 .mjs、.sh 或 bin/ 底下的檔時，交給 CI 的 Regression 另外要求這個 job（ci-run `--job checks,<名稱> --dispatch`）。
test('needsMacos（#857）：變更檔有 .mjs、.sh 或 bin/ 底下的檔才要加跑 macOS；全是文件不用', () => {
  assert.equal(needsMacos([]), false);
  assert.equal(needsMacos(['docs/a.md', 'README.md', 'docs/agents/workflow-templates.json', '.github/workflows/checks.yml']), false);
  assert.equal(needsMacos(['docs/a.md', 'scripts/x.mjs']), true);
  assert.equal(needsMacos(['.githooks/run.sh']), true);
  assert.equal(needsMacos(['bin/check']), true);
  assert.equal(needsMacos(['skills/x/bin/tool']), true);
  assert.equal(needsMacos(['docs/bin.md', 'cabin/readme.txt', 'x.mjs.md', 'a.sh.txt', 'binary']), false, '只看副檔名與 bin 目錄');
});

const MAC = ['--macos-job', 'checks-macos'];
const MAC_URL = 'https://github.com/o/r/actions/runs/8';
const macJob = (status, conclusion, steps) => ({ ...ciJob(status, conclusion, steps), name: 'checks-macos' });
/** workflow_dispatch 觸發的 run 8：checks 與 checks-macos 各自的 job。 */
const dispatchRun = (status, conclusion) => ({ ...ciRun(status, conclusion), databaseId: 8, event: 'workflow_dispatch', headBranch: 'pilot/stage-1', url: MAC_URL });
const dispatchState = (jobs, status = 'completed', conclusion = 'success') => ({ runs: [dispatchRun(status, conclusion)], views: { 8: { jobs, status, conclusion, url: MAC_URL } } });
/** 同一個 SHA 上 push 觸發的 run 7：checks 通過、checks-macos 被 workflow 的 if 跳過。 */
const pushRunSkipsMac = { runs: [ciRun()], views: { 7: { jobs: [ciJob('completed', 'success'), macJob('completed', 'skipped', [])], status: 'completed', conclusion: 'success', url: RUN_URL } } };
const script857 = { 'tool.mjs': 'export const a = 1;\n' };

test('#857 名額 0、批次改到 .mjs：Regression 以 workflow_dispatch 觸發並等 checks 與 checks-macos，兩個都過才記 exit 0 CI_PASS、MERGED', t => {
  const ci = fakeCi(t);
  const both = dispatchState([ciJob('completed', 'success'), macJob('completed', 'success')]);
  ci.set({ ...pushRunSkipsMac, afterDispatch: { runs: [...pushRunSkipsMac.runs, ...both.runs], views: { ...pushRunSkipsMac.views, ...both.views } } });
  const f = fixture(t, { members: [{ n: 1, files: script857 }], extraEnv: ci.env });
  withOrigin(f);
  const result = f.land(f.key, ...MAC);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sha = result.lines[0].match(/^STAGED 1 ([0-9a-f]{40}) onto /)?.[1];
  assert.equal(result.last, `MERGED 1 ${sha}`);
  assert.match(f.read(), new RegExp(`^regression: ${sha} exit 0 CI_PASS ${MAC_URL}$`, 'm'), 'regression 行格式不變，run 是 dispatch 的那一個');
  assert.match(ci.calls(), /^workflow run checks\.yml --ref pilot\/stage-1$/m);
  assert.doesNotMatch(ci.calls(), /^run view 7 /m, 'push 的 run（macOS skipped）不採用');
  assert.equal(f.checks(), '', '本機不跑');
  assert.equal(git(f.repo, 'ls-remote', 'origin', 'refs/heads/pilot/stage-1'), '', '有結論後刪掉遠端的 stage 分支');
});

test('#857 Linux 過、macOS 失敗：STOP regression 1，CI_FAIL 的細節標出 checks-macos，批次不合入；SHA 上 push 的 run 不被當成已含 macOS', t => {
  const ci = fakeCi(t);
  const macFailed = dispatchState([ciJob('completed', 'success'), macJob('completed', 'failure')], 'completed', 'failure');
  ci.set({ ...pushRunSkipsMac, afterDispatch: { runs: [...pushRunSkipsMac.runs, ...macFailed.runs], views: { ...pushRunSkipsMac.views, ...macFailed.views } } });
  const f = fixture(t, { members: [{ n: 1, files: script857 }], extraEnv: ci.env });
  withOrigin(f);
  const before = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = f.land(f.key, ...MAC);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP regression 1');
  assert.match(f.read(), new RegExp(`^regression: [0-9a-f]{40} exit 1 CI_FAIL ${MAC_URL} checks-macos:Checks_on_upstream_main$`, 'm'));
  assert.doesNotMatch(f.read(), /CI_PASS/);
  assert.match(ci.calls(), /^workflow run checks\.yml --ref pilot\/stage-1$/m, '只有 push 的 run 時仍要觸發 dispatch');
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), before, '整合分支不動');
  assert.equal(f.checks(), '', '不退回本機');
});

test('#857 要求加跑但 dispatch 的 run 裡 checks-macos 是 skipped 或缺席：不當成通過，STOP regression 1', t => {
  for (const [jobs, detail] of [[[ciJob('completed', 'success'), macJob('completed', 'skipped', [])], 'checks-macos:skipped'], [[ciJob('completed', 'success')], 'checks-macos:missing']]) {
    const ci = fakeCi(t);
    ci.set(dispatchState(jobs));
    const f = fixture(t, { members: [{ n: 1, files: script857 }], extraEnv: ci.env });
    const before = git(f.repo, 'rev-parse', 'pilot/integration');
    const result = f.land(f.key, ...MAC);
    assert.equal(result.status, 4, result.stdout + result.stderr);
    assert.equal(result.last, 'STOP regression 1');
    assert.match(f.read(), new RegExp(`^regression: [0-9a-f]{40} exit 1 CI_FAIL ${MAC_URL} ${detail}$`, 'm'));
    assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), before);
    assert.equal(f.checks(), '', '不退回本機：本機通過會讓批次照樣合入');
  }
});

test('#857 Linux 過、macOS 未結束：STOP load ci-pending；重跑 RESUME … ci-pending 接同一個 run，仍要求 checks-macos（它失敗就 STOP regression 1）', t => {
  const ci = fakeCi(t);
  ci.set(dispatchState([ciJob('completed', 'success'), macJob('in_progress', null)], 'in_progress', null));
  const f = fixture(t, { members: [{ n: 1, files: script857 }], extraEnv: ci.env });
  const pending = f.land(f.key, ...MAC);
  assert.equal(pending.status, 4, pending.stdout + pending.stderr);
  assert.equal(pending.last, `STOP load ci-pending ${MAC_URL}`);
  const sha = pending.lines[0].match(/^STAGED 1 ([0-9a-f]{40}) onto /)?.[1];
  assert.match(f.read(), new RegExp(`^regression: ${sha} exit 75 CI_PENDING ${MAC_URL}$`, 'm'));

  ci.set(dispatchState([ciJob('completed', 'success'), macJob('completed', 'failure')], 'completed', 'failure'));
  const resumed = f.land(f.key, ...MAC);
  assert.equal(resumed.status, 4, resumed.stdout + resumed.stderr);
  assert.deepEqual(resumed.lines, [`RESUME 1 ${sha} ci-pending`, 'STOP regression 1']);
  assert.match(f.read(), new RegExp(`^regression: ${sha} exit 1 CI_FAIL ${MAC_URL} checks-macos:Checks_on_upstream_main$`, 'm'));
  assert.doesNotMatch(ci.calls(), /^workflow run /m, '兩次都接現成的 dispatch run，不再觸發');
});

const linuxFailedJob = () => ciJob('completed', 'failure', [{ name: 'Checks on upstream main', conclusion: 'failure' }]);
/** Linux 已失敗、macOS 還在跑；`gh run cancel` 之後 run 結束（macOS cancelled），這時才有 failedLog。 */
const linuxFailedEarly = failedLog => ({
  ...dispatchState([linuxFailedJob(), macJob('in_progress', null)], 'in_progress', null),
  afterCancel: { ...dispatchState([linuxFailedJob(), macJob('completed', 'cancelled')], 'completed', 'cancelled'), failedLog },
});

test('#857 Linux 失敗、macOS 還在跑：不等 macOS，STOP regression 1，並取消那個 run', t => {
  const ci = fakeCi(t);
  ci.set(linuxFailedEarly());
  const f = fixture(t, { members: [{ n: 1, files: script857 }], extraEnv: { ...ci.env, CI_RUN_POLL_S: '0.05' } });
  const result = f.land(f.key, ...MAC);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP regression 1');
  assert.match(f.read(), new RegExp(`^regression: [0-9a-f]{40} exit 1 CI_FAIL ${MAC_URL} checks:Checks_on_upstream_main$`, 'm'));
  assert.match(ci.calls(), /^run cancel 8$/m);
});

// #857 review：上游漂移讓 Linux 在第一分鐘就失敗，macOS 還在跑；run 沒結束時 gh 不給 --log-failed，漂移行讀不到就會印成一般的 STOP regression。
test('#857 Linux 因上游漂移先失敗、macOS 還在跑：取消後等 run 結束再讀 log，照舊印 STOP upstream-drift', t => {
  const ci = fakeCi(t);
  ci.set(linuxFailedEarly(DRIFT_GH_LOG));
  const f = fixture(t, { members: [{ n: 1, files: script857 }], extraEnv: { ...ci.env, CI_RUN_POLL_S: '0.05' } });
  const result = f.land(f.key, ...MAC);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP upstream-drift grilling.patch pstack:no-prose');
  assert.match(f.read(), new RegExp(`^regression: [0-9a-f]{40} exit 1 CI_FAIL ${MAC_URL} checks:Checks_on_upstream_main$`, 'm'));
});

test('#857 純文件批次、或沒帶 --macos-job：照舊只等 checks（push 的 run），不觸發 dispatch', t => {
  for (const [files, args] of [[{ 'docs/a.md': 'a\n' }, MAC], [script857, []], [{ 'docs/a.md': 'a\n' }, []]]) {
    const ci = fakeCi(t);
    ci.set(pushRunSkipsMac);
    const f = fixture(t, { members: [{ n: 1, files }], extraEnv: ci.env });
    const result = f.land(f.key, ...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
    assert.match(f.read(), new RegExp(`^regression: [0-9a-f]{40} exit 0 CI_PASS ${RUN_URL}$`, 'm'));
    assert.doesNotMatch(ci.calls(), /^workflow run /m);
    assert.equal(f.checks(), '');
  }
});

test('#857 要求加跑而 CI 不可用（checks-macos 被取消）：照舊以 --fallback 退回本機，stderr 說明 checks-macos 未驗', t => {
  const ci = fakeCi(t);
  ci.set(dispatchState([ciJob('completed', 'success'), macJob('completed', 'cancelled')], 'completed', 'cancelled'));
  const slots = mkdtempSync(join(realTmpdir(), 'pilot-land-fallback-'));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  const f = fixture(t, { members: [{ n: 1, files: script857 }], extraEnv: { ...ci.env, HEAVY_CHECK_DIR: slots } });
  const result = f.land(f.key, ...MAC);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.equal(f.checks(), 'check \n');
  assert.match(f.read(), /^regression: [0-9a-f]{40} exit 0 CHECK_PASS tests 1\+2$/m);
  assert.match(readFileSync(join(f.repo, `.scratch/pilot/reg-${f.key}.log`), 'utf8'), new RegExp(`^CI_UNAVAILABLE [0-9a-f]{40} checks-macos:cancelled ${MAC_URL}$`, 'm'));
  assert.match(result.stderr, /checks-macos 未驗/);
});

test('#857 --macos-job 的值要是 job 名稱：空白或含逗號是用法錯誤', t => {
  const f = fixture(t, { members: [{ n: 1, files: script857 }] });
  for (const bad of ['', 'a,b', 'a b', '--dispatch']) assert.equal(f.land(f.key, '--macos-job', bad).status, 2, bad);
});

// #693（#679、#685-2）：push、sync-main、Stage 執行期間在主 checkout 的 `.scratch/pilot/landing.pid` 持有一行鎖
// `pid=<pid> command=<子命令> key=<key> out=<輸出檔>`，結束時移除；另一個子命令遇到活著的鎖印 `STOP busy <子命令> <key> pid=<pid>`、exit 4，什麼都不動。
// 活著的鎖：命令列帶 pilot-land 的 node 行程（同 Probe 的 landAlive）；pid 已死的殘留鎖清掉照常做。
function landSleeper(t, temp) {
  const file = join(temp, 'pilot-land.mjs');
  writeFileSync(file, 'setTimeout(() => {}, 60000);\n');
  const child = spawn(process.execPath, [file], { stdio: 'ignore' });
  t.after(() => child.kill());
  return child.pid;
}

test('push 鎖還活著：Stage 印 STOP busy push <整合分支> pid=<pid>、exit 4，stage worktree、分支與 checkpoint 都不動', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const pid = landSleeper(t, f.temp);
  const lock = join(f.repo, '.scratch/pilot/landing.pid');
  const held = `pid=${pid} command=push key=pilot/integration out=${join(f.repo, '.scratch/pilot/landing-push.out')}\n`;
  writeFileSync(lock, held);
  const before = { checkpoint: f.read(), branches: git(f.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), head: git(f.stageTree, 'rev-parse', '--abbrev-ref', 'HEAD') };
  const result = f.land(f.key);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, `STOP busy push pilot/integration pid=${pid}`);
  assert.deepEqual({ checkpoint: f.read(), branches: git(f.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), head: git(f.stageTree, 'rev-parse', '--abbrev-ref', 'HEAD') }, before);
  assert.equal(git(f.stageTree, 'status', '--porcelain'), '');
  assert.equal(readFileSync(lock, 'utf8'), held);
  assert.equal(f.checks(), '');
  // sync-main 與 push 也一樣擋。
  for (const args of [['sync-main'], ['push', '--title', 'x']]) {
    const other = f.land(...args);
    assert.equal(other.status, 4, other.stdout + other.stderr);
    assert.equal(other.last, `STOP busy push pilot/integration pid=${pid}`);
  }
});

test('Stage 期間持有 landing.pid（含本行程 pid、子命令、key、輸出檔），結束後移除；輸出檔收到 stdout；pid 已死的殘留鎖清掉照常做', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const lock = join(f.repo, '.scratch/pilot/landing.pid');
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  writeFileSync(lock, `pid=${gone} command=push key=pilot/integration out=/nowhere\n`);
  const during = join(f.temp, 'during.pid');
  const result = f.land(f.key, '--check-command', `cp '${lock}' '${during}' && echo 'CHECK_PASS tests 1'`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const out = join(f.repo, `.scratch/pilot/landing-${f.key}.out`);
  assert.match(readFileSync(during, 'utf8'), new RegExp(`^pid=\\d+ command=stage key=${f.key} out=${out.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n$`));
  assert.ok(!existsSync(lock), 'landing.pid 沒移除');
  assert.equal(readFileSync(out, 'utf8').trim().split('\n').at(-1), result.last);
});

// #844（investing batch-447）：coordinator 以 run_in_background 跑 pilot-land，交接時 session 收尾殺掉背景任務的整個程序群組（exit 144），
// Regression 跟著死，繼任者要重跑。pilot-land 把工作交給脫離呼叫端 session 與程序樹的行程（landing.pid 記它的 pid），前景那支只轉印輸出：
// 殺掉前景那支（及其程序群組）之後，工作行程照樣跑完，landing-<key>.out 持續寫入直到結果行，checkpoint 寫出 regression 行與 merged。
test('前景那支連同程序群組被 SIGTERM：工作行程不在它的程序樹裡、照樣跑完，landing.pid 指向它，輸出檔寫到 MERGED', async t => {
  const f = fixture(t, { members: [{ n: 447, files: { 'a.txt': 'a\n' } }] });
  const lock = join(f.repo, '.scratch/pilot/landing.pid');
  const out = join(f.repo, `.scratch/pilot/landing-${f.key}.out`);
  const release = join(f.temp, 'release');
  // Regression 等 release 檔出現才通過：殺前景那支時它一定還在跑。暫存目錄被清掉（測試中途失敗）時也結束，不留孤兒迴圈。
  // 路徑經環境變數傳給 check 指令，不嵌進 shell 引號：暫存目錄含單引號或空白時照樣成立。
  const caller = spawn(process.execPath, [script, f.key, '--check-command', `${gateLoop('"$SURVIVE_RELEASE"', '"$SURVIVE_TEMP"')}; echo 'CHECK_PASS tests 1'`],
    { cwd: f.repo, env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), SURVIVE_RELEASE: release, SURVIVE_TEMP: f.temp }, stdio: 'ignore', detached: true });
  t.after(() => killGroup(caller));
  const exited = new Promise(resolve => caller.on('exit', (code, signal) => resolve({ code, signal })));
  let holder;
  for (let i = 0; i < 400 && !(holder = existsSync(lock) && readFileSync(lock, 'utf8').match(/^pid=(\d+) command=stage /)?.[1]); i++) await sleep(25);
  assert.ok(holder, 'landing.pid 沒出現');
  const worker = Number(holder);
  // 工作行程是自己群組的 leader（下面驗證）：清理殺整個群組，Regression 的 sh 一起收（#917）。
  t.after(() => { try { process.kill(-worker, 'SIGKILL'); } catch { /* 已結束 */ } });
  assert.notEqual(worker, caller.pid, 'landing.pid 要指向工作行程，不是前景那支');
  for (let i = 0; i < 400 && !/^STAGED /m.test(existsSync(out) ? readFileSync(out, 'utf8') : ''); i++) await sleep(25);
  assert.match(readFileSync(out, 'utf8'), /^STAGED 447 /m);
  // 工作行程不在前景那支的程序樹裡（session 收尾逐一殺子孫也殺不到）。
  const ppid = spawnSync('ps', ['-o', 'ppid=', '-p', String(worker)], { encoding: 'utf8' }).stdout.trim();
  assert.notEqual(ppid, String(caller.pid));
  // 工作行程是自己程序群組的 leader：中止 land 是 `kill -- -<pid>`，它起的子行程一起停。
  assert.equal(spawnSync('ps', ['-o', 'pgid=', '-p', String(worker)], { encoding: 'utf8' }).stdout.trim(), String(worker));

  process.kill(-caller.pid, 'SIGTERM');
  assert.deepEqual(await exited, { code: null, signal: 'SIGTERM' });
  process.kill(worker, 0);
  assert.equal(readFileSync(lock, 'utf8').match(/^pid=(\d+) /)?.[1], String(worker));

  writeFileSync(release, '');
  for (let i = 0; i < 400 && existsSync(lock); i++) await sleep(25);
  assert.ok(!existsSync(lock), '工作行程結束時移除 landing.pid');
  assert.match(readFileSync(out, 'utf8').trim().split('\n').at(-1), /^MERGED 447 [0-9a-f]{40}$/);
  assert.match(f.read(), /^regression: [0-9a-f]{40} exit 0 CHECK_PASS tests 1$/m);
  assert.match(f.read(), /^current: merged [0-9a-f]{40}$/m);
});

// #844 review P2：中介行程的 stdout 可能混進預載模組（NODE_OPTIONS --require）印的字；pid 不從那裡解析，
// 工作行程起了之後前景那支絕不退回本行程再跑一次：Regression 只跑一次，前景那支轉印工作行程的結果行。
test('NODE_OPTIONS 預載模組往 stdout 印字：子指令只跑一次，前景那支轉印工作行程的 MERGED', t => {
  const preload = join(realTmpdir(), `pilot-land-preload-${process.pid}.cjs`);
  writeFileSync(preload, "process.stdout.write('preload says hi\\n');\n");
  const pgid = join(realTmpdir(), `pilot-land-pgid-${process.pid}`);
  t.after(() => { for (const file of [preload, pgid]) rmSync(file, { force: true }); });
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { NODE_OPTIONS: `--require=${preload}`, SEEN_PGID: pgid } });
  // Regression 記下自己的程序群組：要是工作行程（自己群組的 leader）跑的，就不是本測試行程的群組。
  const result = f.land(f.key, '--check-command', `ps -o pgid= -p $$ > "$SEEN_PGID"; bin/check`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.doesNotMatch(result.stdout + result.stderr, /STOP busy/);
  assert.equal(f.checks(), 'check \n');
  const own = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
  assert.notEqual(readFileSync(pgid, 'utf8').trim(), own, '子指令在前景那支裡跑了（退回本行程）');
});

// #844 review P2：轉印迴圈每秒確認工作行程還在；ps 的命令列被 COLUMNS 截短時也不能誤判它已死、提早以 1 結束。
test('COLUMNS=20：Regression 跑超過一秒時前景那支照樣等到工作行程的 MERGED，exit 0', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { COLUMNS: '20' } });
  const result = f.land(f.key, '--check-command', 'sleep 3; bin/check');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.doesNotMatch(result.stderr, /沒留下 exit code/);
});

// #844 review P3：轉印檔準備不起來時工作行程還沒起，退回本行程跑不會重跑，但要明確印一行 WARN detach-prepare，不能無聲退回。
test('轉印檔準備失敗：stderr 印 WARN detach-prepare，照常在本行程跑到 MERGED、子指令只跑一次', t => {
  const preload = join(realTmpdir(), `pilot-land-noprep-${process.pid}.cjs`);
  // 只在前景那支（不是 node -e 的中介行程，也還沒脫離）讓 land-relay-*.out 寫不進去。
  writeFileSync(preload, "if (!process.execArgv.includes('-e') && !process.env.PILOT_LAND_DETACHED) { const fs = require('node:fs'); const write = fs.writeFileSync;\n"
    + "  fs.writeFileSync = (file, ...rest) => { if (/land-relay-\\d+\\.out$/.test(String(file))) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return write(file, ...rest); }; require('node:module').syncBuiltinESMExports(); }\n");
  t.after(() => rmSync(preload, { force: true }));
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { NODE_OPTIONS: `--require=${preload}` } });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.match(result.stderr, /^WARN detach-prepare \S+\/land-relay-\d+ EACCES/m);
  assert.equal(f.checks(), 'check \n');
});

// #844 review P2：NODE_OPTIONS=--title 把命令列整條換掉（ps 印不出 pilot-land），轉印迴圈也不能誤判工作行程已死。
test('NODE_OPTIONS=--title：Regression 跑超過一秒時前景那支照樣等到工作行程的 MERGED，exit 0', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { NODE_OPTIONS: '--title=coordinator' } });
  const result = f.land(f.key, '--check-command', 'sleep 3; bin/check');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.doesNotMatch(result.stderr, /沒留下 exit code/);
});

/**
 * #965：PATH 最前面放一支假 ps，查 lstart 的呼叫才動手，其餘照轉真的 ps。
 * `drift`：每次在 lstart 後面多接一個遞增的序號，模擬 WSL 牆鐘被調整（/proc/stat 的 btime 跟著變）時同一個行程的 lstart 字串改變；
 * `flaky`：第 2 到第 7 次查 lstart 時 exit 1、什麼都不印（重負載下 ps 暫時失敗，連續六次）。
 * 每次查都記進 trace；前一筆是 slowForeground 記的暫停時，另在 polls 加一行：等待迴圈裡查的次數，不含 exit 檔出現後（或誤判已死後）收尾等待連續查的那些。
 */
function fakePs(t, mode) {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-land-fake-ps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = spawnSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();
  const count = join(dir, 'count');
  const trace = join(dir, 'trace');
  const polls = join(dir, 'polls');
  writeFileSync(join(dir, 'ps'), `#!/bin/sh
case " $* " in *lstart=*) ;; *) exec '${real}' "$@" ;; esac
n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > '${count}'
[ "$(tail -n 1 '${trace}' 2>/dev/null)" = pause ] && echo x >> '${polls}'; echo ps >> '${trace}'
${mode === 'drift'
    ? `'${real}' "$@" | sed "s/\\$/ +$n/"`
    : `[ "$n" -ge 2 ] && [ "$n" -le 7 ] && exit 1\nexec '${real}' "$@"`}
`);
  chmodSync(join(dir, 'ps'), 0o755);
  return { PATH: `${dir}:${env.PATH}`, dir, polls, trace, calls: () => Number(existsSync(count) ? readFileSync(count, 'utf8') : 0) };
}

const hasProc = existsSync('/proc/self/stat'); // portability-ok: 只用來決定 skip，macOS 跳過

// #965：batch 957、962 在 WSL 上 Regression 跑到一半，前景那支印「沒留下 exit code」、exit 1，工作行程其實還在跑：
// ps 的 lstart 是 btime + starttime 算的，牆鐘被調整時同一個行程的 lstart 變了，被當成 pid 已被重用。
// macOS 的 lstart 是行程起時存下的絕對時間，不會漂移，那裡 lstart 變了就是真的被重用：只在有 /proc 的平台驗。
test('#965 lstart 在執行中改變（牆鐘被調整）：前景那支照樣等到工作行程的 MERGED，exit 0，不印沒留下 exit code', { skip: !hasProc && '沒有 /proc：lstart 不會因牆鐘漂移' }, t => {
  const ps = fakePs(t, 'drift');
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { PATH: ps.PATH } });
  const result = f.land(f.key, '--check-command', 'sleep 3; bin/check');
  assert.doesNotMatch(result.stderr, /沒留下 exit code/);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
});

test('#965 lstart 在執行中改變、Regression 失敗：前景那支以工作行程的 exit 4 結束，轉印 STOP regression 1', { skip: !hasProc && '沒有 /proc：lstart 不會因牆鐘漂移' }, t => {
  const ps = fakePs(t, 'drift');
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { PATH: ps.PATH, FAKE_CHECK_EXIT: '1' } });
  const result = f.land(f.key, '--check-command', 'sleep 3; bin/check');
  assert.doesNotMatch(result.stderr, /沒留下 exit code/);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP regression 1');
});

test('#965 起工作行程時讀 /proc 失敗一次、之後 lstart 改變：/proc 讀得到後只看它，前景那支等到 MERGED、exit 0', { skip: !hasProc && '沒有 /proc：lstart 不會因牆鐘漂移' }, t => {
  const preload = join(realTmpdir(), `pilot-land-procfail-${process.pid}.cjs`);
  // 只在前景那支（不是 node -e 的中介行程，也還沒脫離）讓第一次讀 /proc/<pid>/stat 回 EIO：workerStart 只拿得到 ps 身分。
  writeFileSync(preload, "if (!process.execArgv.includes('-e') && !process.env.PILOT_LAND_DETACHED) { const fs = require('node:fs'); const read = fs.readFileSync; let failed = false;\n"
    + "  fs.readFileSync = (file, ...rest) => { if (!failed && /^\\/proc\\/\\d+\\/stat$/.test(String(file))) { failed = true; throw Object.assign(new Error('io'), { code: 'EIO' }); } return read(file, ...rest); }; require('node:module').syncBuiltinESMExports(); }\n");
  t.after(() => rmSync(preload, { force: true }));
  const ps = fakePs(t, 'drift');
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { PATH: ps.PATH, NODE_OPTIONS: `--require=${preload}` } });
  const result = f.land(f.key, '--check-command', 'sleep 3; bin/check');
  assert.doesNotMatch(result.stderr, /沒留下 exit code/);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
  assert.ok(ps.calls() >= 1, '前景那支沒有退回 ps 取身分：preload 沒生效');
});

/** trace 裡兩次查 ps 之間最多隔幾圈暫停。 */
const longestGap = trace => Math.max(...readFileSync(trace, 'utf8').split('ps\n').slice(0, -1).map(part => part.split('\n').length - 1));

/**
 * 只對前景那支生效的 preload：讓它看不到 /proc（macOS 的樣子），並把等待迴圈的每圈暫停（50 ms）記進 trace；
 * `slowMs` 是每圈實際暫停的毫秒數，模擬計時較慢的機器（#1040：由 log 推算 macOS runner 約 150 ms）。
 */
function slowForeground(t, trace, slowMs) {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-land-slow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, 'slow-foreground.cjs');
  writeFileSync(preload, `if (!process.env.PILOT_LAND_DETACHED && /pilot-land\\.mjs$/.test(process.argv[1] ?? '')) {
  const fs = require('node:fs'); const { readFileSync, existsSync } = fs; const proc = file => /^\\/proc\\//.test(String(file));
  fs.readFileSync = (file, ...rest) => { if (proc(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return readFileSync(file, ...rest); };
  fs.existsSync = file => !proc(file) && existsSync(file); require('node:module').syncBuiltinESMExports();
  const wait = Atomics.wait;
  Atomics.wait = (array, index, value, ms) => { if (ms === 50) fs.appendFileSync(${JSON.stringify(trace)}, 'pause\\n'); return wait(array, index, value, ms === 50 ? ${slowMs} : ms); };
}
`);
  return `--require=${preload}`;
}

for (const [name, slowMs] of [['', 50], ['，每圈暫停慢成 150 ms（#1040）', 150]]) {
  test(`#965 沒有 /proc、ps 暫時失敗（連續六次 exit 1）：活著的工作行程不被判成已死，前景那支等到 MERGED、exit 0${name}`, t => {
    const ps = fakePs(t, 'flaky');
    const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { PATH: ps.PATH, NODE_OPTIONS: slowForeground(t, ps.trace, slowMs) } });
    // Regression 等到等待迴圈查滿 7 次（失敗六次、恢復一次；之前另有一次取身分）才往下；600 圈（至少 120 秒）仍不夠或暫存目錄已清掉就失敗，不會卡住。
    const result = f.land(f.key, '--check-command',
      `i=0; until [ $(cat '${ps.polls}' 2>/dev/null | wc -l) -ge 7 ]; do i=$((i + 1)); [ "$i" -le 600 ] && [ -d '${ps.dir}' ] || exit 1; sleep 0.2; done; bin/check`);
    assert.doesNotMatch(result.stderr, /沒留下 exit code/);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.last, /^MERGED 1 [0-9a-f]{40}$/);
    assert.ok(ps.calls() > 7, `沒有 /proc 時要以 ps 判斷：只查了 ${ps.calls()} 次`);
    // 每圈至少 150 ms 時一秒最多約 7 圈；機器忙時每圈更久、圈數更少。以圈數計時的寫法固定隔 20 圈（實際 3 秒）。
    if (slowMs === 150) assert.ok(longestGap(ps.trace) <= 10, `約每秒要查一次存活：兩次之間隔了 ${longestGap(ps.trace)} 圈暫停`);
  });
}

test('#965 工作行程被 kill -9（不存在、沒寫 exit 檔）：前景那支照舊印沒留下 exit code、exit 1', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const lock = join(f.repo, '.scratch/pilot/landing.pid');
  // Regression 從 landing.pid 讀工作行程的 pid、只殺它（不殺群組）：工作行程的 exit hook 不跑，不寫 exit 檔。
  const result = spawnSync('node', [script, f.key, '--check-command', `kill -9 $(sed -n 's/^pid=\\([0-9]*\\) .*/\\1/p' "$LOCK_FILE")`],
    { cwd: f.repo, encoding: 'utf8', env: { ...env, FAKE_CHECK_LOG: join(f.temp, 'check.log'), LOCK_FILE: lock } });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^pilot-land: 工作行程 \d+ 沒留下 exit code 就結束（被 kill？）$/m);
});

test('#965 workerAlive：活著是 true；pid 上換成別的行程（身分不同）、被 kill、殭屍都是 false', async t => {
  const own = workerStart(process.pid);
  assert.ok(own);
  assert.equal(workerAlive(process.pid, own), true);
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise(resolve => child.on('exit', resolve));
  const childStart = workerStart(child.pid);
  assert.ok(childStart);
  assert.equal(workerAlive(child.pid, childStart), true);
  // 本測試行程比 child 早起：拿 child 的身分問本行程的 pid，就是 pid 被別的行程重用。
  assert.equal(workerAlive(process.pid, childStart), false);
  child.kill('SIGKILL');
  await exited;
  assert.equal(workerAlive(child.pid, childStart), false);
  // 殭屍：sh 在背景起 sleep 1 後 exec 成 sleep 30，從不 wait，sleep 1 結束後留成殭屍（kill 0 仍成功）。
  const holder = spawn('sh', ['-c', 'sleep 1 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => holder.kill('SIGKILL'));
  const zombie = Number(await new Promise(resolve => holder.stdout.once('data', data => resolve(String(data).trim()))));
  const zombieStart = workerStart(zombie);
  assert.ok(zombieStart);
  assert.equal(workerAlive(zombie, zombieStart), true);
  for (let i = 0; i < 200 && workerAlive(zombie, zombieStart) !== false; i++) await sleep(25);
  process.kill(zombie, 0);
  assert.equal(workerAlive(zombie, zombieStart), false);
});

// 中介行程起了卻寫不出 pid 檔：工作行程可能已在跑，前景那支印 STOP detach（帶 pid 檔與輸出檔）、exit 1，不在本行程重跑。
test('中介行程寫不出 pid 檔：前景那支印 STOP detach、exit 1，子指令只由工作行程跑一次', async t => {
  const preload = join(realTmpdir(), `pilot-land-nopid-${process.pid}.cjs`);
  // 只在中介行程（node -e）裡讓 land-relay-*.pid 寫不進去。
  writeFileSync(preload, "if (process.execArgv.includes('-e')) { const fs = require('node:fs'); const write = fs.writeFileSync;\n"
    + "  fs.writeFileSync = (file, ...rest) => /land-relay-\\d+\\.pid$/.test(String(file)) ? undefined : write(file, ...rest); }\n");
  t.after(() => rmSync(preload, { force: true }));
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { NODE_OPTIONS: `--require=${preload}` } });
  const result = f.land(f.key);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.last, /^STOP detach \S+\/land-relay-\d+\.pid \S+\/land-relay-\d+\.out$/);
  const lock = join(f.repo, '.scratch/pilot/landing.pid');
  for (let i = 0; i < 400 && !/^current: merged /m.test(f.read()); i++) await sleep(25);
  for (let i = 0; i < 400 && existsSync(lock); i++) await sleep(25);
  assert.match(f.read(), /^current: merged [0-9a-f]{40}$/m);
  assert.equal(f.checks(), 'check \n');
});

// #844 review P3：PILOT_LAND_DETACHED 只給本檔與轉交的同名腳本；工作行程內 import 的專案 resolver（及它起的子行程）看不到它。
test('工作行程 import 的 --resolver 模組看不到 PILOT_LAND_DETACHED', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  const seen = join(f.temp, 'seen.txt');
  const resolver = join(f.temp, 'resolver.mjs');
  writeFileSync(resolver, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(seen)}, String(process.env.PILOT_LAND_DETACHED ?? 'unset'));\n`
    + 'export const KINDS = [];\nexport const STAMP_FILES = [];\nexport const isGenerated = () => false;\nexport const resolveFile = () => undefined;\nexport const conflictKind = () => undefined;\nexport const restamp = () => {};\n');
  const result = f.land(f.key, '--resolver', resolver);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(seen, 'utf8'), 'unset');
});

test('STOP 結束（例如 STOP hold）也移除 landing.pid', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
  writeFileSync(join(f.repo, '.scratch/pilot/hold'), '');
  const result = f.land(f.key);
  assert.equal(result.last, 'STOP hold', result.stdout + result.stderr);
  assert.ok(!existsSync(join(f.repo, '.scratch/pilot/landing.pid')));
});

// #744：No-change decision 的成員（已結案、無 diff）用 pilot-batch close-nochange 收成 `moved nochange` 後，pilot-land 不把它當 pending，只 stage done 成員。
test('stop 成員經 pilot-batch close-nochange 收尾後不再 STOP member，done 成員照常 MERGED', t => {
  const f = fixture(t, { members: [{ n: 515, state: 'stop', files: { 'nochange.txt': 'x\n' } }, { n: 662, files: { 'b.txt': 'b\n' } }] });
  const blocked = f.land(f.key);
  assert.equal(blocked.status, 4, blocked.stdout + blocked.stderr);
  assert.equal(blocked.last, 'STOP member 515 stop');
  const batchScript = fileURLToPath(new URL('./pilot-batch.mjs', import.meta.url));
  // CLAUDE_CONFIG_DIR 指向不存在的目錄：close-nochange 的 STOP retro 偵測（#824）不讀真的 transcript。
  const closed = spawnSync('node', [batchScript, f.repo, 'close-nochange', f.key, '515'], { encoding: 'utf8', env: { ...env, ORCA_CLI_COMMAND: '', CLAUDE_CONFIG_DIR: join(f.repo, '.no-claude') } });
  assert.equal(closed.stdout, `STOP_RETRO_SKIP 515 no-transcript\nCLOSED_NOCHANGE ${f.key} 515\n`, closed.stderr);
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.last, new RegExp(`^MERGED ${f.key} [0-9a-f]{40}$`));
  assert.equal(git(f.repo, 'show', 'pilot/integration:b.txt'), 'b');
  assert.notEqual(spawnSync('git', ['-C', f.repo, 'cat-file', '-e', 'pilot/integration:nochange.txt'], { env }).status, 0);
});

// #810：真實 run 47418604414 的 `gh run view --log-failed` 片段（上游 Matt 改了 grilling 補的檔、pstack 新增 no-prose）。
const DRIFT_GH_LOG = [
  'checks\tChecks on upstream main\t\uFEFF2026-12-04T20:26:39.0855367Z ##[group]Run bin/check --upstream',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5164701Z WARN Matt HEAD 72188b29f453 不是 matt-skills.txt 的 pin 58af1d77d729；驗證後更新 pin',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5291300Z OVERLAY_FAILED grilling：/home/runner/work/ron-skills/ron-skills/overlays/grilling.patch 無法套用在目前的 Matt 版本，請重做補丁',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.5839195Z NEW pstack no-prose（上游新增；在 pstack-skills.txt 加入或以 -no-prose 略過）',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.6627625Z CHECK_FAIL bin/sync-skills --check',
  'checks\tChecks on upstream main\t2026-12-04T20:26:40.6840172Z ##[error]Process completed with exit code 1.',
  '',
].join('\n');
// 同一個漂移在本機 `bin/check --upstream` 的輸出（沒有 gh 前綴）。
const DRIFT_LOCAL = [
  'OVERLAY_FAILED grilling：/repo/overlays/grilling.patch 無法套用在目前的 Matt 版本，請重做補丁',
  'NEW pstack no-prose（上游新增；在 pstack-skills.txt 加入或以 -no-prose 略過）',
  'CHECK_FAIL bin/sync-skills --check',
].join('\n');

test('名額 0、CI_FAIL 而 CI log 有上游漂移行（#810）：印 STOP upstream-drift grilling.patch pstack:no-prose，reg log 有漂移行，regression 行照舊', t => {
  const ci = fakeCi(t);
  ci.set({ ...ciFail, failedLog: DRIFT_GH_LOG });
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: ci.env });
  const before = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = f.land(f.key);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP upstream-drift grilling.patch pstack:no-prose');
  assert.match(f.read(), new RegExp(`^regression: [0-9a-f]{40} exit 1 CI_FAIL ${RUN_URL} Checks_on_upstream_main$`, 'm'));
  assert.match(ci.calls(), /^run view 7 --log-failed$/m);
  const log = readFileSync(join(f.repo, `.scratch/pilot/reg-${f.key}.log`), 'utf8');
  assert.match(log, /^OVERLAY_FAILED grilling：\/home\/runner\/work\/ron-skills\/ron-skills\/overlays\/grilling\.patch 無法套用在目前的 Matt 版本，請重做補丁\nNEW pstack no-prose（上游新增；在 pstack-skills.txt 加入或以 -no-prose 略過）\nCI_FAIL [0-9a-f]{40} /m,
    'ci-run 把漂移行（去掉 gh 前綴）印在 CI_FAIL 之前');
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), before, '整合分支不動');
});

test('本機 Regression 沒過而 log 有上游漂移行（#810）：STOP upstream-drift …；沒有漂移行照舊 STOP regression <exit>', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { FAKE_CHECK_EXIT: '1', FAKE_CHECK_OUTPUT: DRIFT_LOCAL } });
  const result = f.land(f.key);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP upstream-drift grilling.patch pstack:no-prose');
  assert.match(f.read(), /^regression: [0-9a-f]{40} exit 1$/m);
  const plain = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { FAKE_CHECK_EXIT: '1', FAKE_CHECK_OUTPUT: 'CHECK_FAIL tests ✖ x' } });
  assert.equal(plain.land(plain.key).last, 'STOP regression 1');
});

test('sync-main 的 Regression 沒過而 log 有上游漂移行（#810）：STOP upstream-drift sync-main …，整合分支不動', t => {
  const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }], extraEnv: { FAKE_CHECK_EXIT: '1', FAKE_CHECK_OUTPUT: DRIFT_LOCAL } });
  withOrigin(f, { upstream: { 'up.txt': 'up\n' }, integration: { 'int.txt': 'int\n' } });
  const tip = git(f.repo, 'rev-parse', 'pilot/integration');
  const result = f.land('sync-main');
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.last, 'STOP upstream-drift sync-main grilling.patch pstack:no-prose');
  assert.equal(git(f.repo, 'rev-parse', 'pilot/integration'), tip);
});

// 沿用 worker 剛通過的 CI：staged SHA 只比成員多一個 merge commit、tree 相同時，不在 Stage 再跑一次。
const REUSE_URL = 'https://github.com/o/r/actions/runs/70';
/** 成員 1 的 candidate 在 CI 通過的狀態；本身（staged SHA）的 run 由 own 給，預設沒有（ci-run 會去 push，origin 拒收 pilot/stage-*，就退回本機跑 FAKE_CHECK）。 */
function reusable(t, { extraEnv = {}, members = [{ n: 1, files: { 'a.txt': 'a\n' } }], own = {}, conclusion = 'success', ageSec = 0 } = {}) {
  const ci = fakeCi(t);
  const slots = mkdtempSync(join(realTmpdir(), 'pilot-land-reuse-'));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  // land() 每次呼叫才展開這個物件：測試改它就能換下一次執行的環境變數。
  const landEnv = { ...ci.env, HEAVY_CHECK_DIR: slots, ...extraEnv };
  const f = fixture(t, { members, extraEnv: landEnv });
  const bare = join(f.temp, 'o', 'r.git');
  git(f.repo, 'clone', '-q', '--bare', f.repo, bare);
  git(f.repo, 'remote', 'add', 'origin', bare);
  writeFileSync(join(bare, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  git(f.repo, 'fetch', '-q', 'origin');
  const head = git(f.repo, 'rev-parse', 'issue/1-x');
  const at = new Date(Date.now() - ageSec * 1000).toISOString().replace(/\.\d+/, '');
  const api = {
    runs: { total_count: 1, workflow_runs: [{ id: 70, head_sha: head, event: 'push', path: '.github/workflows/checks.yml', status: 'completed', conclusion, run_attempt: 1, html_url: REUSE_URL, repository: { full_name: 'o/r' }, head_repository: { full_name: 'o/r' } }] },
    jobs: { total_count: 1, jobs: [{ name: 'checks', head_sha: head, status: 'completed', conclusion, started_at: at, steps: [{ name: 'Checks on upstream main', conclusion }] }] },
  };
  ci.set({ ...own, api });
  return { ...f, ci, head, env: landEnv, at };
}

test('沿用：tree 與成員剛通過的 candidate 相同時不重跑，regression 行、輸出與 PR body 都看得出是沿用', t => {
  const f = reusable(t);
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sha = result.last.match(/^MERGED 1 ([0-9a-f]{40})$/)?.[1];
  const tree = git(f.repo, 'rev-parse', `${sha}^{tree}`);
  const note = `CI_REUSED ${REUSE_URL} tree ${tree} from ${f.head} checked ${f.at}`;
  assert.ok(result.lines.includes(`REUSED 1 ${sha} ${note.slice('CI_REUSED '.length)}`), result.stdout);
  assert.ok(f.read().includes(`\nregression: ${sha} exit 0 ${note}\n`), f.read());
  assert.doesNotMatch(f.read(), /CI_PASS|CHECK_PASS/);
  assert.equal(f.checks(), '');
  const body = spawnSync('node', [storeScript('pilot-pr-body.mjs'), f.repo], { cwd: f.repo, encoding: 'utf8', env });
  assert.ok(body.stdout.includes(`exit 0 ${note}`), body.stdout + body.stderr);
});

test('沿用關閉（PILOT_CI_REUSE_MAX_AGE_S=0）：不查來源，照舊等自己的 run；值不是數字是用法錯誤', t => {
  const f = reusable(t, { extraEnv: { PILOT_CI_REUSE_MAX_AGE_S: '0' }, own: ciPass });
  const result = f.land(f.key);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(f.read(), /^regression: [0-9a-f]{40} exit 0 CI_PASS /m);
  assert.doesNotMatch(f.ci.calls(), /^api /m);
  const bad = reusable(t, { extraEnv: { PILOT_CI_REUSE_MAX_AGE_S: 'off' } });
  assert.equal(bad.land(bad.key).status, 2);
});

test('沿用不成立（來源失敗、超過 PILOT_CI_REUSE_MAX_AGE_S、兩個成員合起來 tree 不同）：照舊跑 Regression', t => {
  for (const [reason, options] of [
    ['run-failure', { conclusion: 'failure' }],
    ['too-old', { ageSec: 600, extraEnv: { PILOT_CI_REUSE_MAX_AGE_S: '60' } }],
    ['no-same-tree', { members: [{ n: 1, files: { 'a.txt': 'a\n' } }, { n: 2, files: { 'b.txt': 'b\n' } }] }],
  ]) {
    const f = reusable(t, options);
    const result = f.land(f.key);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + f.read(), /REUSED/);
    assert.match(readFileSync(join(f.repo, `.scratch/pilot/reg-${f.key}.log`), 'utf8'), new RegExp(`^CI_REUSE_NONE ${reason}`, 'm'));
    assert.equal(f.checks(), 'check \n');
  }
});

test('同一個 tree 的 Regression 沒過、或 stage 之後沒留下結論：不拿成員較早的通過蓋掉它，照舊跑', t => {
  const cases = {
    '這批記了沒過': (f, sha) => writeFileSync(f.file, `${f.read()}regression: ${sha} exit 1 CI_FAIL ${RUN_URL} Checks\n`),
    '這批記了沒過、那個 SHA 已讀不到': f => writeFileSync(f.file, `${f.read()}regression: ${'9'.repeat(40)} exit 1\n`),
    '別批記了沒過（成員移批）': (f, sha) => writeFileSync(join(dirname(f.file), 'batch-9.md'), `# batch 9\ncurrent: closed moved\nregression: ${sha} exit 1 CI_FAIL ${RUN_URL} Checks\n`),
    '上次 stage 之後被中斷，沒寫 regression 行': (f, sha) => writeFileSync(f.file, f.read().replace(/^current: .*$/m, `current: staged ${sha} onto ${'8'.repeat(40)}\nregressing: ${sha} pid 999999999`)),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const f = reusable(t);
    prepare(f, f.head);
    const result = f.land(f.key);
    assert.equal(result.status, 0, `${name}\n${result.stdout}${result.stderr}`);
    assert.doesNotMatch(result.stdout, /REUSED/, name);
    assert.equal(f.checks(), 'check \n', name);
  }
});

test('沿用後停在 hold：時限內重跑印 RESUME；關掉沿用或已超過時限時重新 stage、真的跑', t => {
  for (const [name, change, real] of [
    ['時限內', () => ({}), false],
    ['關掉', () => ({ PILOT_CI_REUSE_MAX_AGE_S: '0' }), true],
    ['超過時限', f => { writeFileSync(f.file, f.read().replace(/ checked \S+$/m, ' checked 2026-01-01T00:00:00Z')); f.ci.set({}); return {}; }, true],
  ]) {
    const f = reusable(t);
    const hold = join(f.repo, '.scratch/pilot/hold');
    writeFileSync(hold, '');
    assert.equal(f.land(f.key).last, 'STOP hold', name);
    rmSync(hold);
    Object.assign(f.env, change(f));
    const result = f.land(f.key);
    assert.equal(result.status, 0, `${name}\n${result.stdout}${result.stderr}`);
    assert.equal(result.lines[0].startsWith('RESUME '), !real, `${name}\n${result.stdout}`);
    assert.equal(f.checks(), real ? 'check \n' : '', name);
  }
});

// #1059：擱置的 done 成員沒有 gate 也不能整合。
test('checkpoint 有 done 成員的 held 行：STOP held <n> <原因>、不 stage；拿掉後 MERGED', t => {
  const f = fixture(t, { members: [{ n: 7, files: { 'a.txt': 'a\n' } }] });
  store('pilot-batch.mjs', [f.repo, 'hold', '7', '7', '--reason', '先改兩行'], 'HELD_MEMBER 7 先改兩行\n');
  const held = f.land(f.key);
  assert.equal(held.status, 4, held.stdout + held.stderr);
  assert.equal(held.last, 'STOP held 7 先改兩行');
  assert.equal(f.checks(), '');
  assert.match(f.read(), /^current: dispatched /m);
  store('pilot-batch.mjs', [f.repo, 'unhold', '7', '7'], 'UNHELD 7\n');
  assert.match(f.land(f.key).last, /^MERGED 7 [0-9a-f]{40}$/);
});

// #1070：成員的內容已全在整合分支裡時，stage 出來就是剛通過的那個 SHA，仍排了 17 分鐘的名額。
test('stage 出的 SHA 已有別的 batch 的通過紀錄：不再跑 Regression，REUSED … SAME_SHA；那個 SHA 另有沒過的紀錄時照跑', t => {
  const landed = failed => {
    const f = fixture(t, { members: [{ n: 1, files: { 'a.txt': 'a\n' } }] });
    const tree = join(f.temp, 'issue-1');
    git(f.repo, 'update-ref', 'refs/heads/pilot/integration', git(tree, 'rev-parse', 'HEAD'));
    git(f.stageTree, 'reset', '-q', '--hard');
    const tip = git(f.repo, 'rev-parse', 'pilot/integration');
    write(f.repo, { '.scratch/pilot/batch-2.md': `# batch 2\ncurrent: merged ${tip}\n\n${failed ? `regression: ${tip} exit 1\n` : ''}regression: ${tip} exit 0 CHECK_PASS tests 1+2\n` });
    return { f, tip, result: f.land(f.key) };
  };
  const { f, tip, result } = landed(false);
  assert.equal(result.last, `MERGED 1 ${tip}`, result.stdout + result.stderr);
  assert.ok(result.lines.includes(`REUSED 1 ${tip} SAME_SHA batch-2`), result.stdout);
  assert.equal(f.checks(), '');
  assert.match(f.read(), new RegExp(`^regression: ${tip} exit 0 SAME_SHA batch-2$`, 'm'));
  const again = landed(true);
  assert.equal(again.result.last, `MERGED 1 ${again.tip}`);
  assert.equal(again.f.checks(), 'check \n');
});

// #1053：等名額的上限低於等滿優先門檻時，低優先的 repo 每次都在輪到之前就逾時，多叫醒一次 coordinator、多 stage 一次。
test('Regression 等名額的上限高於 heavy-slot 的等滿優先門檻', () => {
  assert.ok(REGRESSION_SLOT_TIMEOUT_S * 1000 > overdueMs({}), `${REGRESSION_SLOT_TIMEOUT_S}s <= ${overdueMs({})}ms`);
});
