// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// --start 記 decisions.md 的測試要 pilot-decision.mjs 在旁邊；pilot-retro-due.mjs 只把它當選用檔，所以宣告在測試檔（#870）。
// copy-templates: requires pilot-decision.mjs
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_AGE_HOURS, DEFAULT_COUNT, declaredRoster, declaredThreshold, labelledRetro, retroDue, rosterItems, trackerItems } from './pilot-retro-due.mjs';
import { FAST, fakeOrcaPrelude, orcaReplySource } from './test/fake-orca.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-retro-due.mjs', import.meta.url));
const NOW = Date.parse('2026-11-23T12:00:00Z');
const HOUR = 3_600_000;
const DEFAULTS = { count: DEFAULT_COUNT, ageHours: DEFAULT_AGE_HOURS };
const aged = (...hours) => hours.map(h => ({ createdAt: NOW - h * HOUR }));

// CoS item 41：未收集的 retro 達 5 則或最舊一則滿 8 小時就收集；land 中、已有收集者在跑時不開第二個。
test('觸發邊界：0 則、4 則不觸發；5 則觸發；1 則滿 8h 觸發、未滿不觸發', () => {
  assert.equal(retroDue({ items: [], threshold: DEFAULTS, now: NOW }).state, 'IDLE');
  assert.equal(retroDue({ items: aged(1, 1, 1, 1), threshold: DEFAULTS, now: NOW }).state, 'IDLE');
  assert.equal(retroDue({ items: aged(1, 1, 1, 1, 1), threshold: DEFAULTS, now: NOW }).state, 'DUE');
  assert.equal(retroDue({ items: aged(8), threshold: DEFAULTS, now: NOW }).state, 'DUE');
  assert.equal(retroDue({ items: aged(7.9), threshold: DEFAULTS, now: NOW }).state, 'IDLE');
  assert.equal(retroDue({ items: [{ createdAt: null }], threshold: DEFAULTS, now: NOW }).state, 'IDLE', '沒有時間的項目只計數');
});

test('land 中（staged batch）到期也只等；已有收集者時 RUNNING；staged 優先', () => {
  assert.deepEqual(retroDue({ items: aged(1, 1, 1, 1, 1), threshold: DEFAULTS, now: NOW, staged: '1123a' }).state, 'WAIT');
  assert.equal(retroDue({ items: aged(9), threshold: DEFAULTS, now: NOW, running: 'term_x' }).state, 'RUNNING');
  assert.equal(retroDue({ items: aged(9), threshold: DEFAULTS, now: NOW, staged: '1123a', running: 'term_x' }).state, 'WAIT');
  assert.equal(retroDue({ items: aged(1), threshold: DEFAULTS, now: NOW, staged: '1123a' }).state, 'IDLE', '沒到期時不論 land');
});

test('宣告行：沒宣告用預設 5／8h；count=3 age=2h；格式錯是 null', () => {
  assert.deepEqual(declaredThreshold('沒有宣告'), { count: 5, ageHours: 8 });
  assert.deepEqual(declaredThreshold('- **Retro trigger.** `Retro trigger: count=3 age=2h`，其他'), { count: 3, ageHours: 2 });
  assert.equal(declaredThreshold('Retro trigger: count=0 age=8h'), null);
  assert.equal(declaredThreshold('Retro trigger: 5 8h'), null);
});

test('Declared roster：Roster due 的行才算，年齡取 ISO 時刻或檔案 mtime', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'retro-due-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'a1b2c3d4.md');
  writeFileSync(file, '# retro');
  utimesSync(file, (NOW - 9 * HOUR) / 1000, (NOW - 9 * HOUR) / 1000);
  assert.deepEqual(declaredRoster('- Roster command: `node scripts/retro-collect.mjs --status`. Roster due: `DONE`.'), { command: 'node scripts/retro-collect.mjs --status', due: ['DONE'] });
  assert.equal(declaredRoster('- Roster command: `x`.').due, null);
  assert.equal(declaredRoster('沒有名單'), null);
  const items = rosterItems([
    `DONE a1b2c3d4 term_1 ${file}`, 'DONE e5f6a7b8 term_2 2026-11-23T10:00:00Z', 'PENDING 11112222 term_3 -', 'SUMMARY done=2',
  ].join('\n'), ['DONE'], dir);
  assert.deepEqual(items.map(item => [item.id, (NOW - item.createdAt) / HOUR]), [['a1b2c3d4', 9], ['e5f6a7b8', 2]]);
});

test('tracker：內文有 From: retro-collect 的不算；GitHub 與 GitLab 欄位都認得', () => {
  const items = trackerItems([
    { number: 1, createdAt: '2026-11-23T00:00:00Z', body: 'Orca: term_a\n1. x' },
    { number: 2, createdAt: '2026-11-23T01:00:00Z', body: 'Orca: term_b\nFrom: retro-collect\n1. y' },
    { iid: 3, created_at: '2026-11-23T02:00:00Z', description: 'Chat: s' },
  ]);
  assert.deepEqual(items.map(item => item.id), ['#1', '#3']);
});

/** 暫存 checkout：adapter（Pilot 段 → pilot.md → retro.md 兩層）、假 gh（回 issues）、選用的 batch checkpoint。 */
function fixture(t, { orca = false, trigger = '- **Retro trigger.** `Retro trigger: count=5 age=8h`', collect = '- **Retro collect.** 見主 checkout。', issues = [], batch } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'retro-due-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  mkdirSync(join(root, 'docs/agents'), { recursive: true });
  writeFileSync(join(root, 'docs/agents/issue-run.md'), '# Adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n\n## Other\n');
  writeFileSync(join(root, 'docs/agents/pilot.md'), `# Pilot\n\n- **Retro.** 見 [retro.md](retro.md)。\n`);
  writeFileSync(join(root, 'docs/agents/retro.md'), `# Retro\n\n${collect}\n${trigger}\n`);
  writeFileSync(join(root, 'docs/agents/issue-tracker.md'), 'Issues 用 `gh issue` 管理。\n');
  if (batch) {
    mkdirSync(join(root, '.scratch/pilot'), { recursive: true });
    writeFileSync(join(root, '.scratch/pilot/batch-1123a.md'), `# batch 1123a\ncurrent: ${batch}\n`);
  }
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  // 假 gh 照真的 gh 截斷：沒帶 --limit 只回 30 張（1123a 開著 42 張只看到 30 張，CoS item 89）。
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const at = process.argv.indexOf('--limit'); const limit = at < 0 ? 30 : Number(process.argv[at + 1]);
console.log(JSON.stringify(${JSON.stringify(issues)}.slice(0, limit)));
`);
  chmodSync(join(bin, 'gh'), 0o755);
  // 假 Orca：create 開 term_new；list 只在 tab 檔存在時列出它，標題取 tab 檔（收集者分頁的實際標題）；tuiStuck 檔在時 wait 不滿足（分頁開了、TUI 沒就緒）。
  const log = join(temp, 'orca.log');
  const tab = join(temp, 'tab');
  const tuiStuck = join(temp, 'tui-stuck');
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env node
${fakeOrcaPrelude(log)}
const [, b] = process.argv.slice(2);
${orcaReplySource()}
if (b === 'create') reply('create', { terminal: { handle: 'term_new' } });
else if (b === 'wait') reply('wait', { wait: { satisfied: !fs.existsSync(${JSON.stringify(tuiStuck)}) } });
else if (b === 'send') { fs.writeFileSync(${JSON.stringify(log)} + '.sent', arg('--text')); reply('send', { send: { accepted: true } }); }
else if (b === 'read') reply('read', { terminal: { tail: [fs.existsSync(${JSON.stringify(log)} + '.sent') ? fs.readFileSync(${JSON.stringify(log)} + '.sent', 'utf8') : '❯'] } });
else if (b === 'list' && fs.existsSync(${JSON.stringify(tab)})) reply('list-visual', { terminals: [{ handle: 'term_new' }], visualLayouts: [{ root: { second: { tabs: [{ title: fs.readFileSync(${JSON.stringify(tab)}, 'utf8'), panes: { first: { handle: 'term_new' } } }] } } }] });
else if (b === 'list') reply('list-visual', { terminals: [], visualLayouts: [] });
`);
  chmodSync(join(bin, 'orca'), 0o755);
  // 全機帳本放在暫存目錄（#622：--start 開分頁前查帳本、開成功後記一筆 retro session），不碰真的 ~/.local/state。
  const ledger = join(temp, 'pilot-workers.tsv');
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, root, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ...FAST, PATH: `${bin}:${process.env.PATH}`, RETRO_DUE_NOW: new Date(NOW).toISOString(),
      ORCA_CLI_COMMAND: orca ? join(bin, 'orca') : '', ORCA_TERMINAL_HANDLE: '', TAB_STATE_DIR: join(temp, 'titles'),
      PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '2' },
  });
  return { root, run, log, tab, ledger, tuiStuck };
}
const issue = (number, hours, body = '1. x') => ({ number, createdAt: new Date(NOW - hours * HOUR).toISOString(), body });

test('CLI：沒有 Retro trigger 條目印 RETRO_OFF', t => {
  const { run } = fixture(t, { trigger: '' });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'RETRO_OFF no-trigger-entry\n');
});

// #881（investing retro 1209b）：--collect-in 打錯成不存在的路徑時照印 `RETRO_IDLE 0 oldest=-`、exit 0，和路徑正確的 `RETRO_IDLE 1` 分不出來。
test('CLI：--collect-in 的路徑不存在（或不是目錄）印 STOP retro-collect-in <path> missing、exit 4，不印 RETRO_ 行；路徑存在時照舊', t => {
  const { root, run } = fixture(t, { issues: [issue(1, 1)] });
  const missing = join(root, 'no-such-checkout');
  for (const args of [['--collect-in', missing], ['--collect-in', missing, '--start']]) {
    const result = run(...args);
    assert.equal(result.stdout, `STOP retro-collect-in ${missing} missing\n`, result.stderr);
    assert.equal(result.status, 4);
  }
  assert.equal(existsSync(missing), false, '--start 不替它建目錄');
  writeFileSync(join(root, 'a-file'), '');
  assert.equal(run('--collect-in', join(root, 'a-file')).stdout, `STOP retro-collect-in ${join(root, 'a-file')} missing\n`);
  mkdirSync(missing);
  const present = run('--collect-in', missing);
  assert.equal(present.stdout, 'RETRO_IDLE 1 oldest=1.0h threshold count=5 age=8h\n', present.stderr);
  assert.equal(present.status, 0);
  const unflagged = run();
  assert.equal(unflagged.stdout, 'RETRO_IDLE 1 oldest=1.0h threshold count=5 age=8h\n', '沒帶旗標：預設主 checkout，不變');
});

test('CLI：4 則（第 5 則是收集者自己的）RETRO_IDLE；5 則 RETRO_DUE 附 --start 指令', t => {
  const four = fixture(t, { issues: [issue(1, 1), issue(2, 1), issue(3, 1), issue(4, 1), issue(5, 1, 'From: retro-collect')] }).run();
  assert.equal(four.stdout, 'RETRO_IDLE 4 oldest=1.0h threshold count=5 age=8h\n', four.stderr);
  const { root, run } = fixture(t, { issues: [1, 2, 3, 4, 5].map(n => issue(n, 2)) });
  const five = run();
  assert.equal(five.status, 0, five.stderr);
  assert.equal(five.stdout, `RETRO_DUE 5 oldest=2.0h → node scripts/pilot-retro-due.mjs ${root} --start\n`);
});

test('CLI：1 則滿 8h 觸發；land 中（staged batch）印 RETRO_WAIT', t => {
  assert.match(fixture(t, { issues: [issue(7, 8.5)] }).run().stdout, /^RETRO_DUE 1 oldest=8\.5h → /);
  const waiting = fixture(t, { issues: [issue(7, 8.5)], batch: 'staged abc1234 onto def5678' }).run();
  assert.equal(waiting.stdout, 'RETRO_WAIT staged 1123a 1 oldest=8.5h\n');
  assert.match(fixture(t, { issues: [issue(7, 8.5)], batch: 'merged abc1234' }).run().stdout, /^RETRO_DUE /, 'merged 已過 stage 到合入的區段');
});

// spay2 #1227：spay2 的批次狀態檔在 `.scratch/batch-<key>/state.md`、`current:` 不在行首，預設判定從來看不到 land 中的批次。
// adapter 在 Retro trigger 條目宣告 `Retro safe point: \`<command>\``：輸出第一個字是 BUSY 時印 RETRO_WAIT busy <key>，沒宣告時照舊讀 .scratch/pilot/batch-*.md。
test('CLI：宣告 Retro safe point 時改由它判定；BUSY <key> 印 RETRO_WAIT busy <key>，其他輸出照常到期', t => {
  const declared = command => `- **Retro trigger.** \`Retro trigger: count=5 age=8h\`\n  - Retro safe point: \`${command}\``;
  const busy = fixture(t, { trigger: declared("echo 'BUSY batch-i1133 regressing'"), issues: [issue(7, 8.5)] }).run();
  assert.equal(busy.status, 0, busy.stderr);
  assert.equal(busy.stdout, 'RETRO_WAIT busy batch-i1133 1 oldest=8.5h\n');
  const free = fixture(t, { trigger: declared('echo FREE'), issues: [issue(7, 8.5)], batch: 'staged abc1234 onto def5678' }).run();
  assert.match(free.stdout, /^RETRO_DUE 1 oldest=8\.5h → /, '宣告了就只看宣告的指令，不再讀 .scratch/pilot/batch-*.md');
  assert.match(fixture(t, { trigger: declared('true'), issues: [issue(7, 8.5)] }).run().stdout, /^RETRO_DUE 1 /, '沒有輸出也不算 BUSY');
});

test('CLI：Retro safe point 失敗時 RETRO_FAILED safe-point <原因> exit 1；沒到期時不跑它', t => {
  const failing = '- **Retro trigger.** `Retro trigger: count=5 age=8h`\n  - Retro safe point: `echo boom >&2; exit 3`';
  const failed = fixture(t, { trigger: failing, issues: [issue(7, 8.5)] }).run();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, 'RETRO_FAILED safe-point exit 3：boom\n');
  assert.match(fixture(t, { trigger: failing, issues: [issue(7, 1)] }).run().stdout, /^RETRO_IDLE 1 /, '沒到期不必判斷安全點');
});

test('CLI：自訂門檻；宣告格式錯、Roster 沒有 Roster due 時 RETRO_FAILED exit 1', t => {
  assert.match(fixture(t, { trigger: '- **Retro trigger.** `Retro trigger: count=2 age=24h`', issues: [issue(1, 1), issue(2, 1)] }).run().stdout, /^RETRO_DUE 2 /);
  const bad = fixture(t, { trigger: '- **Retro trigger.** `Retro trigger: count=five`' }).run();
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^RETRO_FAILED bad-declaration/);
  const roster = fixture(t, { collect: '- **Retro collect.** x\n  - Roster command: `echo DONE a 2026-11-23T00:00:00Z`.' }).run();
  assert.equal(roster.status, 1);
  assert.equal(roster.stdout, 'RETRO_FAILED roster-due-missing\n');
});

test('CLI：Declared roster 在 checkout 跑 Roster command，只算 Roster due 的行', t => {
  const command = "printf 'DONE a1 t1 2026-11-23T03:00:00Z\\nPENDING b2 t2 -\\nTOOLING 12 x\\nSUMMARY done=1\\n'";
  const { run } = fixture(t, { collect: `- **Retro collect.** x\n  - Roster command: \`${command}\`. Roster due: \`DONE\`.` });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^RETRO_DUE 1 oldest=9\.0h → /);
});

test('CLI --start：到期時新開分頁送 /retro-collect、記下收集者；它還在處理中時 RETRO_RUNNING，換成待關閉後再到期', t => {
  const { root, run, log, tab } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  const started = run('--start');
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.stdout, 'RETRO_STARTED term_new\n');
  const calls = readFileSync(log, 'utf8');
  assert.match(calls, new RegExp(`terminal create --worktree path:${root} --title 處理中｜retro-collect --command claude`));
  assert.match(calls, /terminal send --terminal term_new --text \/retro-collect --enter/);
  assert.equal(readFileSync(join(root, '.scratch/retro/collector'), 'utf8'), `${new Date(NOW).toISOString()} term_new\n`);
  writeFileSync(tab, '處理中｜retro-collect');
  assert.equal(run().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
  writeFileSync(tab, '待關閉｜retro-collect');
  assert.match(run().stdout, /^RETRO_DUE 1 /);
});

// spay2 followups 1157：分頁停在自動完成選單、/retro-collect 從沒送出，RETRO_RUNNING 印了約 14 小時沒有任何提示
test('CLI：收集者啟動滿 2 小時、啟動後沒有計畫檔時 RETRO_RUNNING 帶 stuck；有計畫檔或未滿 2 小時不帶', t => {
  const { root, run, tab } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  run('--start');
  writeFileSync(tab, '處理中｜retro-collect');
  const record = join(root, '.scratch/retro/collector');
  writeFileSync(record, `${new Date(NOW - 3 * 3_600_000).toISOString()} term_new\n`);
  assert.match(run().stdout, /^RETRO_RUNNING term_new 1 oldest=9\.0h stuck=3\.0h → 讀該分頁畫面；.*按 Enter.*\n$/);
  writeFileSync(record, `${new Date(NOW - 1 * 3_600_000).toISOString()} term_new\n`);
  assert.equal(run().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n', '未滿 2 小時');
  writeFileSync(record, `${new Date(NOW - 3 * 3_600_000).toISOString()} term_new\n`);
  const plan = join(root, '.scratch/retro/plan-1202a.md');
  writeFileSync(plan, 'x');
  utimesSync(plan, new Date(NOW - 60_000), new Date(NOW - 60_000));
  assert.equal(run().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n', '計畫檔在動');
});

// #784（investing retro 1204a）：計畫檔寫了之後收集者死掉、標題停在處理中｜，RETRO_RUNNING 永遠不帶 stuck=。
test('CLI：收集者啟動後的計畫檔超過 4 小時沒動時 RETRO_RUNNING 帶 stuck；4 小時內有動不帶', t => {
  const { root, run, tab } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  run('--start');
  writeFileSync(tab, '處理中｜retro-collect');
  writeFileSync(join(root, '.scratch/retro/collector'), `${new Date(NOW - 6 * HOUR).toISOString()} term_new\n`);
  const plan = join(root, '.scratch/retro/plan-1204a.md');
  writeFileSync(plan, 'x');
  utimesSync(plan, (NOW - 5 * HOUR) / 1000, (NOW - 5 * HOUR) / 1000);
  assert.match(run().stdout, /^RETRO_RUNNING term_new 1 oldest=9\.0h stuck=6\.0h → /, '計畫檔 5 小時沒動');
  utimesSync(plan, (NOW - 3 * HOUR) / 1000, (NOW - 3 * HOUR) / 1000);
  assert.equal(run().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n', '計畫檔 3 小時前有動');
});

// #784：--start 在分頁開出後失敗（tui-timeout、send、orca）時沒寫 collector，下一輪照印 RETRO_DUE、重試再開一個分頁。
test('CLI --start：分頁開出後失敗時照樣寫 collector、exit 4；下一輪 RETRO_RUNNING，滿 2 小時帶 stuck，分頁關了才再到期', t => {
  const { root, run, tab, tuiStuck } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  writeFileSync(tuiStuck, '');
  const started = run('--start');
  assert.equal(started.status, 4, started.stderr);
  assert.equal(started.stdout, 'RETRO_START_FAILED tui-timeout term_new\n');
  const record = join(root, '.scratch/retro/collector');
  assert.equal(readFileSync(record, 'utf8'), `${new Date(NOW).toISOString()} term_new\n`);
  writeFileSync(tab, '處理中｜retro-collect');
  assert.equal(run().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n', '下一輪不再 RETRO_DUE');
  assert.match(run('--start').stdout, /^RETRO_RUNNING term_new /, '--start 也不開第二個');
  writeFileSync(record, `${new Date(NOW - 3 * HOUR).toISOString()} term_new\n`);
  assert.match(run().stdout, /^RETRO_RUNNING term_new 1 oldest=9\.0h stuck=3\.0h → /);
  rmSync(tab);
  assert.match(run().stdout, /^RETRO_DUE 1 /, '分頁已關');
});

test('CLI --start：分頁開出後失敗、collector 又寫不進去時仍印 RETRO_START_FAILED、exit 4，寫入錯誤印在 stderr', t => {
  const { root, run, tuiStuck } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  writeFileSync(tuiStuck, '');
  if (process.getuid?.() === 0) return t.skip('root 不受目錄權限限制');
  mkdirSync(join(root, '.scratch/retro'), { recursive: true });
  chmodSync(join(root, '.scratch/retro'), 0o555);
  t.after(() => { if (existsSync(join(root, '.scratch/retro'))) chmodSync(join(root, '.scratch/retro'), 0o755); });
  const started = run('--start');
  assert.equal(started.status, 4, started.stderr);
  assert.equal(started.stdout, 'RETRO_START_FAILED tui-timeout term_new\n');
  assert.match(started.stderr, /collector 沒記到/);
});

// #649：收集者跑完（report 已落地）但分頁標題留在處理中｜、狀態列殘留「1 shell still running」或「← 1 agent」，
// 這裡連續 12 小時印 RETRO_RUNNING，retro-candidates 沒人收。收集者啟動之後有 report 或 collect 紀錄就不算在跑。
test('CLI：收集者分頁仍是處理中｜但啟動後已寫 report 或 collect 紀錄時照常到期；真的在收（計畫 4 小時內有動、沒有 report）仍 RETRO_RUNNING', t => {
  const { root, run, tab } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  const started = Date.parse('2026-11-23T03:00:00Z');
  mkdirSync(join(root, '.scratch/retro/reports'), { recursive: true });
  writeFileSync(join(root, '.scratch/retro/collector'), `${new Date(started).toISOString()} term_new\n`);
  writeFileSync(tab, '處理中｜retro-collect');
  const stamp = (path, at) => utimesSync(path, at / 1000, at / 1000);
  const old = join(root, '.scratch/retro/reports/2026-11-22-1122a.md');
  writeFileSync(old, 'x');
  stamp(old, started - HOUR);
  const plan = join(root, '.scratch/retro/plan-1123a.md');
  writeFileSync(plan, '# plan\n');
  stamp(plan, NOW - HOUR);
  assert.equal(run().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n', '啟動前的舊 report 不算；計畫還在動、沒有 report');
  const report = join(root, '.scratch/retro/reports/2026-11-23-1123a.md');
  writeFileSync(report, 'x');
  stamp(report, NOW - HOUR / 2);
  assert.match(run().stdout, /^RETRO_DUE 1 /, '已寫 report：收完了，標題殘留處理中｜不算');
  rmSync(report);
  appendFileSync(join(root, '.scratch/retro/triggers.log'), `${JSON.stringify({ time: new Date(started - HOUR).toISOString(), event: 'collect', key: '1122a' })}\n`);
  assert.match(run().stdout, /^RETRO_RUNNING term_new /, '啟動前的 collect 紀錄不算');
  appendFileSync(join(root, '.scratch/retro/triggers.log'), `${JSON.stringify({ time: new Date(NOW - HOUR / 2).toISOString(), event: 'collect', key: '1123a' })}\n`);
  assert.match(run().stdout, /^RETRO_DUE 1 /, '啟動後的 collect 紀錄（落地失敗也寫）：收完了');
});

test('CLI --start：沒到期時照印那一行、不開分頁', t => {
  const { root, run, log } = fixture(t, { orca: true, issues: [issue(1, 1)] });
  assert.match(run('--start').stdout, /^RETRO_IDLE 1 /);
  assert.equal(existsSync(log), false);
  assert.equal(existsSync(join(root, '.scratch/retro/collector')), false);
});

// CoS item 89：自動觸發沒接上卻沒人發現；觸發與收集各留一行證據，下一次觸發時讀得回來。
test('觸發條件：count、age、兩者都到；沒到期時 null', () => {
  assert.equal(retroDue({ items: aged(1, 1, 1, 1, 1), threshold: DEFAULTS, now: NOW }).trigger, 'count');
  assert.equal(retroDue({ items: aged(9), threshold: DEFAULTS, now: NOW }).trigger, 'age');
  assert.equal(retroDue({ items: aged(9, 1, 1, 1, 1), threshold: DEFAULTS, now: NOW }).trigger, 'count+age');
  assert.equal(retroDue({ items: aged(1), threshold: DEFAULTS, now: NOW }).trigger, null);
});

test('labelledRetro：GraphQL 的 labels.nodes 與 gh 的 labels 陣列都認得', () => {
  const picked = labelledRetro([
    { number: 1, labels: { nodes: [{ name: 'retro-candidates' }] } },
    { number: 2, labels: { nodes: [{ name: 'ready-for-agent' }] } },
    { number: 3, labels: [{ name: 'retro-candidates' }] },
  ]);
  assert.deepEqual(picked.map(issue => issue.number), [1, 3]);
});

test('CLI：開著的超過 30 張時全部算到（gh 帶 --limit，CoS item 89：1123a 的 42 張只看到 30 張）', t => {
  const { run } = fixture(t, { issues: Array.from({ length: 42 }, (_, i) => issue(i + 1, 1)) });
  assert.match(run().stdout, /^RETRO_DUE 42 oldest=1\.0h → /);
});

test('CLI --start：開分頁後在 triggers.log 追加一行、decisions.md 記一列', t => {
  const { root, run } = fixture(t, { orca: true, issues: [issue(1, 9), issue(2, 1)] });
  const started = run('--start');
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.stdout, 'RETRO_STARTED term_new\n');
  const log = readFileSync(join(root, '.scratch/retro/triggers.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(log, [{ time: new Date(NOW).toISOString(), event: 'start', trigger: 'age', uncollected: 2, oldestHours: 9, handle: 'term_new', threshold: { count: 5, ageHours: 8 } }]);
  const decisions = readFileSync(join(root, '.scratch/pilot/decisions.md'), 'utf8');
  assert.match(decisions, /^\| [^|]+ \| retro-collect 自動觸發，開分頁 term_new \| RETRO_DUE age 2 oldest=9\.0h（門檻 count=5 age=8h） \| .*\.scratch\/retro\/triggers\.log \| RETRO_STARTED term_new \|$/m);
});

test('CLI --log-collect：收集結束時追加 collect 一行；--item 格式錯、和 --start 混用是用法錯誤', t => {
  const { root, run } = fixture(t);
  const logged = run('--log-collect', '1124a', '--item', '#12=done 3, covered 1', '--item', '#15=left out: claimed elsewhere');
  assert.equal(logged.status, 0, logged.stderr);
  assert.equal(logged.stdout, 'RETRO_LOGGED 1124a 2\n');
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.scratch/retro/triggers.log'), 'utf8')), {
    time: new Date(NOW).toISOString(), event: 'collect', key: '1124a', collected: 2,
    items: [{ ref: '#12', result: 'done 3, covered 1' }, { ref: '#15', result: 'left out: claimed elsewhere' }],
  });
  assert.equal(run('--log-collect', '1124a', '--item', 'no-equals').status, 2);
  assert.equal(run('--item', '#1=done').status, 2);
  assert.equal(run('--log-collect', '1124a', '--start').status, 2);
});

// CoS item 89：手動開的 retro-collect（term_41eb9968，標題「Retro-collect retro-candidates issues」，沒有處理中｜前綴）在收 20 張，
// 這支卻印 RETRO_DUE；修好觸發後 coordinator 會再開第二個收集者。改由計畫檔認出正在收集。
test('CLI：手動收集者的計畫檔還沒有報告時 RETRO_RUNNING plan-<key>；有報告、collect 紀錄或超過 4 小時沒動時照常到期', t => {
  const { root, run } = fixture(t, { issues: [issue(1, 9)] });
  const plan = join(root, '.scratch/retro/plan-1124a.md');
  mkdirSync(join(root, '.scratch/retro'), { recursive: true });
  writeFileSync(plan, '# plan\n');
  utimesSync(plan, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  assert.equal(run().stdout, 'RETRO_RUNNING plan-1124a 1 oldest=9.0h\n');
  assert.match(run('--start').stdout, /^RETRO_RUNNING plan-1124a /, '--start 也不開第二個');
  utimesSync(plan, (NOW - 5 * HOUR) / 1000, (NOW - 5 * HOUR) / 1000);
  assert.match(run().stdout, /^RETRO_DUE /, '超過 4 小時沒動：當作中斷');
  utimesSync(plan, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  mkdirSync(join(root, '.scratch/retro/reports'));
  writeFileSync(join(root, '.scratch/retro/reports/2026-11-23-1124a.md'), 'x');
  assert.match(run().stdout, /^RETRO_DUE /, '已寫報告：收完了');
  rmSync(join(root, '.scratch/retro/reports'), { recursive: true });
  assert.equal(run('--log-collect', '1124a', '--item', '#1=done').status, 0);
  assert.match(run().stdout, /^RETRO_DUE /, 'triggers.log 已有 collect 行：收完了');
});

// #913：認領全被別的 session 搶走、空手結束的收集寫了 collect 行；立刻到期會在認領者還活著時一輪開一個空手分頁。
test('CLI：最新一筆 collect 行每一項都是 left out 時一小時內 RETRO_RUNNING empty-<key>，之後或有收到的項目時照常到期', t => {
  const { root, run } = fixture(t, { issues: [issue(1, 9)] });
  assert.equal(run('--log-collect', '1124a', '--item', '#1=left out: claimed elsewhere').status, 0);
  assert.equal(run().stdout, 'RETRO_RUNNING empty-1124a 1 oldest=9.0h\n', '沒有 stuck= 尾巴');
  assert.match(run('--start').stdout, /^RETRO_RUNNING empty-1124a /, '--start 也不開');
  const log = join(root, '.scratch/retro/triggers.log');
  const old = { time: new Date(NOW - 61 * 60_000).toISOString(), event: 'collect', key: '1124a', collected: 1, items: [{ ref: '#1', result: 'left out: claimed elsewhere' }] };
  writeFileSync(log, `${JSON.stringify(old)}\n`);
  assert.match(run().stdout, /^RETRO_DUE /, '滿一小時：認領者若已停由下一個收集者接手');
  assert.equal(run('--log-collect', '1124b', '--item', '#1=left out: claimed elsewhere', '--item', '#2=closed: 1 done').status, 0);
  assert.match(run().stdout, /^RETRO_DUE /, '有收到的項目：照常收完');
});

// #939（investing#919）：空手 collect 行的 time 缺或解析不了時，舊碼 `now - NaN < …` 為 false 而立刻 RETRO_DUE（fail open）；當成剛收過，冷卻中。
test('CLI：最新一筆空手 collect 行沒有 time 或 time 解析不了時仍 RETRO_RUNNING empty-<key>', t => {
  const { root, run } = fixture(t, { issues: [issue(1, 9)] });
  const log = join(root, '.scratch/retro/triggers.log');
  mkdirSync(join(root, '.scratch/retro'), { recursive: true });
  for (const time of [undefined, 'not a time']) {
    writeFileSync(log, `${JSON.stringify({ time, event: 'collect', key: '1124a', collected: 0, items: [{ ref: '#1', result: 'left out: claimed elsewhere' }] })}\n`);
    assert.equal(run().stdout, 'RETRO_RUNNING empty-1124a 1 oldest=9.0h\n', String(time));
  }
});

// #874：計畫檔是別的 repo 的收集借這裡落地時寫的（Close 在那個 repo 跑），這裡永遠不會有報告或 collect 行；
// retro 的 commit 已在非 retro 分支上，就是收完了，不能擋 Retro trigger 到 4 小時窗結束。
function landedPlan(t, key, setup) {
  const fx = fixture(t, { issues: [issue(1, 9)] });
  const { root } = fx;
  const git = (...args) => {
    const env = typeof args.at(-1) === 'object' ? args.pop() : {};
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', timeout: 60000, killSignal: 9, env: { ...process.env, ...env } });
    assert.equal(r.error, undefined);
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  setup(git);
  mkdirSync(join(root, '.scratch/retro'), { recursive: true });
  const plan = join(root, `.scratch/retro/plan-${key}.md`);
  writeFileSync(plan, '# plan\n');
  utimesSync(plan, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  return fx;
}

test('CLI：計畫檔的 key 的 retro commit 已在 main（subject 或 PR merge subject）時不算在跑，印 RETRO_DUE', t => {
  const { run } = landedPlan(t, '1208c', git => {
    git('checkout', '-q', '-b', 'retro/1208c');
    git('commit', '-q', '--allow-empty', '-m', 'chore: retro 1208c hook 攔 sed 經 symlink 讀 tool-results 存檔');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', 'retro/1208c', '-m', 'Merge pull request #867 from someone/retro/1208c');
  });
  assert.match(run().stdout, /^RETRO_DUE /);
});

test('CLI：只有 merge subject 落在 main 也算已落地', t => {
  const { run } = landedPlan(t, '1208c', git => {
    git('commit', '-q', '--allow-empty', '-m', "Merge branch 'retro/1208c' into 'main'");
  });
  assert.match(run().stdout, /^RETRO_DUE /);
});

test('CLI：retro commit 只在 retro/<key> 分支上（還沒合入）時計畫檔仍算在跑', t => {
  const { run } = landedPlan(t, '1208c', git => {
    git('checkout', '-q', '-b', 'retro/1208c');
    git('commit', '-q', '--allow-empty', '-m', 'chore: retro 1208c hook 攔 sed');
    git('checkout', '-q', 'main');
  });
  assert.equal(run().stdout, 'RETRO_RUNNING plan-1208c 1 oldest=9.0h\n');
});

test('CLI：stopped 後 retro commit 只多了 CI 暫存分支 ci/<sha>（本機與 origin）時不算落地，不印 RETRO_DUE；進了 main 才算（#1014）', t => {
  let git;
  const { root, run } = landedPlan(t, '1208c', g => {
    git = g;
    g('checkout', '-q', '-b', 'retro/1208c');
    g('commit', '-q', '--allow-empty', '-m', 'chore: retro 1208c hook 攔 sed');
    g('update-ref', 'refs/heads/ci/f4095b1fe1d8', 'HEAD');
    g('update-ref', 'refs/remotes/origin/ci/f4095b1fe1d8', 'HEAD');
    g('checkout', '-q', 'main');
  });
  appendFileSync(join(root, '.scratch/retro/triggers.log'), `${JSON.stringify({ time: new Date(NOW - HOUR).toISOString(), event: 'collect', key: '1208c', stopped: true })}\n`);
  assert.equal(run().stdout, 'RETRO_RUNNING plan-1208c 1 oldest=9.0h\n');
  git('update-ref', '-d', 'refs/heads/ci/f4095b1fe1d8');
  assert.equal(run().stdout, 'RETRO_RUNNING plan-1208c 1 oldest=9.0h\n', '只剩 origin/ci');
  git('merge', '-q', '--no-ff', 'retro/1208c', '-m', 'Merge pull request #867 from someone/retro/1208c');
  assert.match(run().stdout, /^RETRO_DUE 1 /);
});

test('CLI：main 上只有別的 key（1208cc、1208c2）的 retro commit 時 plan-1208c 仍算在跑', t => {
  const { run } = landedPlan(t, '1208c', git => {
    git('commit', '-q', '--allow-empty', '-m', 'chore: retro 1208cc hook 攔 sed');
    git('commit', '-q', '--allow-empty', '-m', 'Merge pull request #1 from someone/retro/1208c2');
  });
  assert.equal(run().stdout, 'RETRO_RUNNING plan-1208c 1 oldest=9.0h\n');
});

test('CLI：一年前的 retro 1208c commit（key 每年重複）不算落地，新的 plan-1208c 仍算在跑', t => {
  const old = new Date(Date.now() - 365 * 24 * HOUR).toISOString();
  const { run } = landedPlan(t, '1208c', git => {
    git('commit', '-q', '--allow-empty', '-m', 'chore: retro 1208c hook 攔 sed', { GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old });
  });
  assert.equal(run().stdout, 'RETRO_RUNNING plan-1208c 1 oldest=9.0h\n');
});

test('CLI：retro commit 已落地但有暫停標記、沒有報告與 collect 行時仍印 RETRO_RESUME（已落地只看計畫檔，不看暫停標記）', t => {
  const { root, run } = landedPlan(t, '1208c', git => {
    git('commit', '-q', '--allow-empty', '-m', 'chore: retro 1208c hook 攔 sed');
    git('commit', '-q', '--allow-empty', '-m', 'Merge pull request #867 from someone/retro/1208c');
  });
  mkdirSync(join(root, '.scratch/retro/1208c'), { recursive: true });
  const marker = join(root, '.scratch/retro/1208c/paused');
  writeFileSync(marker, `${new Date(NOW - HOUR).toISOString()} owner-pause\n`);
  utimesSync(marker, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  utimesSync(join(root, '.scratch/retro/plan-1208c.md'), (NOW - 2 * HOUR) / 1000, (NOW - 2 * HOUR) / 1000);
  assert.match(run().stdout, /^RETRO_RESUME 1208c /);
});

// #622：收集者跑完整檢查，算進全機帳本。
test('CLI --start：全機上限已滿時不開分頁，印 RETRO_START_FAILED capacity、exit 4、不寫 collector', t => {
  const { root, run, log, ledger } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  writeFileSync(ledger, `spay2\t2\t${new Date().toISOString()}\n`);
  const started = run('--start');
  assert.equal(started.status, 4, started.stderr);
  assert.equal(started.stdout, 'RETRO_START_FAILED capacity 3/2 spay2=2 +1 → node scripts/pilot-capacity.mjs wait 1\n');
  assert.doesNotMatch(existsSync(log) ? readFileSync(log, 'utf8') : '', /terminal create/);
  assert.equal(existsSync(join(root, '.scratch/retro/collector')), false);
});

test('CLI --start：開成功時在帳本記一筆 retro session（repo 是 coordinator checkout 的目錄名）', t => {
  const { run, ledger } = fixture(t, { orca: true, issues: [issue(1, 9)] });
  assert.equal(run('--start').stdout, 'RETRO_STARTED term_new\n');
  assert.match(readFileSync(ledger, 'utf8'), /^session\trepo\tretro\tterm_new\t\d{4}-/m);
});

// #907（retro 1211a）：落地失敗也寫 collect 行與報告，之後收集者還在等 CI 或被 --pause；兩者都不能當成收完。
const COLLECT_1211A = { time: '2026-12-10T18:24:48.291Z', event: 'collect', key: '1211a', collected: 2, items: [{ ref: '#903', result: 'landing stopped: ci-not-started, PR #906 open' }, { ref: '#904', result: 'landing stopped: ci-not-started, PR #906 open' }] };
function stoppedFixture(t, collect, opts = {}) {
  const fx = fixture(t, { orca: true, issues: [issue(1, 9)], ...opts });
  const retro = join(fx.root, '.scratch/retro');
  mkdirSync(join(retro, 'reports'), { recursive: true });
  mkdirSync(join(retro, '1211a'), { recursive: true });
  appendFileSync(join(retro, 'triggers.log'), `${JSON.stringify(collect)}\n`);
  const at = (path, iso) => { writeFileSync(path, path.endsWith('paused') ? `${iso} ci-wait\n` : 'x'); utimesSync(path, Date.parse(iso) / 1000, Date.parse(iso) / 1000); };
  at(join(retro, 'reports/2026-12-11-1211a.md'), '2026-12-10T18:25:00Z');
  at(join(retro, '1211a/paused'), '2026-12-10T18:54:47Z');
  const plan = join(retro, 'plan-1211a.md');
  writeFileSync(plan, '# plan 1211a\n');
  utimesSync(plan, (NOW - 6 * HOUR) / 1000, (NOW - 6 * HOUR) / 1000);
  return { ...fx, retro };
}

test('CLI --log-collect --stopped：該行多記 stopped: true、印 RETRO_LOGGED … stopped；--stopped 單獨或配 --pause 是用法錯誤', t => {
  const { root, run } = fixture(t);
  const logged = run('--log-collect', '1211a', '--stopped', '--item', '#903=landing stopped: ci-not-started');
  assert.equal(logged.stdout, 'RETRO_LOGGED 1211a 1 stopped\n', logged.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.scratch/retro/triggers.log'), 'utf8')).stopped, true);
  assert.equal(run('--stopped').status, 2);
  assert.equal(run('--pause', '1211a', '--stopped').status, 2);
});

test('CLI：1211a 落地失敗後 --pause（collect 行 stopped、報告在、標記較晚）印 RETRO_RESUME 1211a；pilot 暫停中印 RETRO_WAIT；沒有 stopped 的舊行照舊算收完', t => {
  const { root, run, retro } = stoppedFixture(t, { ...COLLECT_1211A, stopped: true });
  assert.match(run().stdout, /^RETRO_RESUME 1211a /);
  mkdirSync(join(root, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(root, '.scratch/pilot/hold'), JSON.stringify({ kind: 'pause' }));
  assert.match(run().stdout, /^RETRO_WAIT paused 1211a/);
  rmSync(join(root, '.scratch/pilot/hold'));
  // 舊行（沒有 stopped 欄位）：收完了，標記過期、計畫檔已中斷也不算在收。
  writeFileSync(join(retro, 'triggers.log'), `${JSON.stringify(COLLECT_1211A)}\n`);
  assert.match(run().stdout, /^RETRO_DUE 1 /);
});

test('CLI：stopped 的收集者分頁仍是處理中｜、啟動後只有 stopped collect 行與報告時印 RETRO_RUNNING；後面有不帶 stopped 的 collect 行才算收完', t => {
  const { root, run, tab, retro } = stoppedFixture(t, { ...COLLECT_1211A, time: new Date(NOW - HOUR).toISOString(), stopped: true });
  rmSync(join(retro, '1211a'), { recursive: true });
  rmSync(join(retro, 'plan-1211a.md'));
  writeFileSync(join(retro, 'collector'), `${new Date(NOW - 3 * HOUR).toISOString()} term_new\n`);
  writeFileSync(tab, '處理中｜retro-collect');
  assert.match(run().stdout, /^RETRO_RUNNING term_new /);
  appendFileSync(join(retro, 'triggers.log'), `${JSON.stringify({ ...COLLECT_1211A, time: new Date(NOW - HOUR / 2).toISOString() })}\n`);
  assert.match(run().stdout, /^RETRO_DUE 1 /);
});

// #725：retro-collect 1127a 暫停在安全點，恢復後這裡印 RETRO_DUE、開新分頁送 /retro-collect，和接手 worker 撞同一批候選（a8b3bc98）。
// 暫停中的 key 由 `.scratch/retro/<key>/paused` 標記，印 RETRO_RESUME 接續它；已有接手的收集者時不印、不開。
function paused(t, opts = {}) {
  const fx = fixture(t, { orca: true, issues: [issue(1, 2)], ...opts });
  mkdirSync(join(fx.root, '.scratch/retro'), { recursive: true });
  const plan = join(fx.root, '.scratch/retro/plan-1127a.md');
  writeFileSync(plan, '# plan 1127a\n- #700 adopted\n');
  utimesSync(plan, (NOW - 2 * HOUR) / 1000, (NOW - 2 * HOUR) / 1000);
  const marked = fx.run('--pause', '1127a', '--reason', 'owner-pause');
  assert.equal(marked.status, 0, marked.stderr);
  assert.equal(marked.stdout, 'RETRO_PAUSE_SET 1127a\n');
  const marker = join(fx.root, '.scratch/retro/1127a/paused');
  utimesSync(marker, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  return { ...fx, plan, marker };
}

test('CLI：1127a 的計畫檔有暫停標記時印 RETRO_RESUME 1127a（不看門檻）；沒有標記的近似案例照舊', t => {
  const { root, run, marker } = paused(t);
  assert.match(readFileSync(marker, 'utf8'), /^\d{4}-\d\d-\d\dT\S+ owner-pause\n$/);
  assert.equal(run().stdout, `RETRO_RESUME 1127a 1 oldest=2.0h → node scripts/pilot-retro-due.mjs ${root} --start\n`);
  rmSync(marker);
  assert.equal(run().stdout, 'RETRO_IDLE 1 oldest=2.0h threshold count=5 age=8h\n', '沒標記：門檻未到照舊 IDLE');
});

test('CLI：沒有暫停標記、計畫檔已中斷的近似案例照舊印 RETRO_DUE；標記的 key 已有報告或 collect 紀錄時當作過期', t => {
  const { run, plan, marker } = paused(t, { issues: [issue(1, 9)] });
  rmSync(marker);
  utimesSync(plan, (NOW - 5 * HOUR) / 1000, (NOW - 5 * HOUR) / 1000);
  assert.match(run().stdout, /^RETRO_DUE 1 oldest=9.0h → /);
  assert.equal(run('--pause', '1127a').status, 0);
  assert.match(run().stdout, /^RETRO_RESUME 1127a /);
  assert.equal(run('--log-collect', '1127a', '--item', '#700=done').status, 0);
  assert.match(run().stdout, /^RETRO_DUE 1 /, 'collect 紀錄已有 1127a：收完了，標記過期');
});

test('CLI --start：RETRO_RESUME 的 key 送出的 /retro-collect 帶接續 <key>，清掉標記、記 resume', t => {
  const { root, run, log, marker } = paused(t);
  const started = run('--start');
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.stdout, 'RETRO_STARTED term_new\n');
  assert.match(readFileSync(`${log}.sent`, 'utf8'), /^\/retro-collect 接續 1127a/);
  assert.equal(existsSync(marker), false, 'resume 時清除標記');
  assert.equal(readFileSync(join(root, '.scratch/retro/collector'), 'utf8'), `${new Date(NOW).toISOString()} term_new\n`);
  const record = JSON.parse(readFileSync(join(root, '.scratch/retro/triggers.log'), 'utf8').trim().split('\n').at(-1));
  assert.deepEqual([record.event, record.key, record.handle], ['resume', '1127a', 'term_new']);
});

test('CLI：該 key 已有接手 worker（收集者分頁處理中｜，或標記之後計畫檔有動）時不印 RETRO_RESUME、不開新分頁', t => {
  const { root, run, log, tab, plan, marker } = paused(t);
  writeFileSync(join(root, '.scratch/retro/collector'), `${new Date(NOW - HOUR / 2).toISOString()} term_new\n`);
  writeFileSync(tab, '處理中｜retro-collect');
  assert.equal(run().stdout, 'RETRO_RUNNING term_new 1 oldest=2.0h\n');
  assert.equal(run('--start').stdout, 'RETRO_RUNNING term_new 1 oldest=2.0h\n');
  writeFileSync(join(root, '.scratch/retro/collector'), `${new Date(NOW - 3 * HOUR).toISOString()} term_new\n`);
  utimesSync(plan, (NOW - 5 * HOUR) / 1000, (NOW - 5 * HOUR) / 1000);
  assert.match(run().stdout, /^RETRO_RUNNING term_new 1 oldest=2\.0h stuck=3\.0h → /, '接手路徑同樣提示卡住');
  writeFileSync(join(root, '.scratch/retro/collector'), `${new Date(NOW - HOUR / 2).toISOString()} term_new\n`);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /terminal create/);
  assert.equal(existsSync(marker), true);
  rmSync(join(root, '.scratch/retro/collector'));
  utimesSync(plan, (NOW - HOUR / 4) / 1000, (NOW - HOUR / 4) / 1000);
  assert.equal(run('--start').stdout, 'RETRO_RUNNING plan-1127a 1 oldest=2.0h\n', '標記之後計畫檔有動：有人在接手');
  assert.doesNotMatch(readFileSync(log, 'utf8'), /terminal create/);
});

test('CLI：pilot 還在暫停（pilot-hold pause）時暫停的 key 只印 RETRO_WAIT paused、--start 不開分頁；--reason 可含空白', t => {
  const { root, run, log, marker } = paused(t);
  mkdirSync(join(root, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(root, '.scratch/pilot/hold'), `${JSON.stringify({ since: 'x', reason: 'owner 暫停', kind: 'pause', by: 'owner' })}\n`);
  assert.equal(run('--start').stdout, 'RETRO_WAIT paused 1127a 1 oldest=2.0h\n');
  assert.equal(existsSync(log), false);
  assert.equal(existsSync(marker), true);
  writeFileSync(join(root, '.scratch/pilot/hold'), `${JSON.stringify({ since: 'x', reason: 'land', session: 's' })}\n`);
  assert.match(run().stdout, /^RETRO_RESUME 1127a /, '一般 hold 不是暫停');
  assert.equal(run('--pause', '1128a', '--reason', 'owner 暫停 pilot').status, 0);
  assert.match(readFileSync(join(root, '.scratch/retro/1128a/paused'), 'utf8'), / owner 暫停 pilot\n$/);
});

test('CLI：暫停的 key 遇到 land 中（staged batch）也只印 RETRO_WAIT；--pause 的 key 格式錯是用法錯誤', t => {
  const { run } = paused(t, { batch: 'staged 2026-11-23' });
  assert.match(run().stdout, /^RETRO_WAIT staged 1123a 1 /);
  assert.equal(run('--pause', '--start').status, 2);
  assert.equal(run('--pause', '../x').status, 2);
  assert.equal(run('--pause', '1127a', '--start').status, 2);
});

// #983：收集者分頁停在輸入框、最後一句是問句（「要我重跑 … 嗎？」）時，RETRO_RUNNING 要換成 RETRO_ASKING，不等 2 小時 stuck 門檻。
const RULE = '─'.repeat(60);

/** 收集者啟動 1 小時（未到 stuck 門檻）、標題處理中｜、畫面是 `screen`（tail 行陣列；null 時 read 失敗）。 */
function askingFixture(t, screen) {
  const temp = mkdtempSync(join(realTmpdir(), 'retro-asking-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  mkdirSync(join(root, 'docs/agents'), { recursive: true });
  mkdirSync(join(root, '.scratch/retro'), { recursive: true });
  writeFileSync(join(root, 'docs/agents/issue-run.md'), '# Adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n\n## Other\n');
  writeFileSync(join(root, 'docs/agents/pilot.md'), '# Pilot\n\n- **Retro.** 見 [retro.md](retro.md)。\n');
  writeFileSync(join(root, 'docs/agents/retro.md'), '# Retro\n\n- **Retro collect.** 見主 checkout。\n- **Retro trigger.** `Retro trigger: count=5 age=8h`\n');
  writeFileSync(join(root, 'docs/agents/issue-tracker.md'), 'Issues 用 `gh issue` 管理。\n');
  writeFileSync(join(root, '.scratch/retro/collector'), `${new Date(NOW - HOUR).toISOString()} term_new\n`);
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  const issues = [{ number: 1, createdAt: new Date(NOW - 9 * HOUR).toISOString(), body: '1. x' }];
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconsole.log(JSON.stringify(${JSON.stringify(issues)}));\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env node
${fakeOrcaPrelude()}
const [, b] = process.argv.slice(2);
${orcaReplySource()}
if (b === 'read') { if (${JSON.stringify(screen === null)}) fail('read_failed'); else reply('read', { terminal: { tail: ${JSON.stringify(screen ?? [])} } }); }
else if (b === 'list') reply('list-visual', { terminals: [{ handle: 'term_new' }], visualLayouts: [{ root: { second: { tabs: [{ title: '處理中｜retro-collect', panes: { first: { handle: 'term_new' } } }] } } }] });
`);
  chmodSync(join(bin, 'orca'), 0o755);
  return () => spawnSync(process.execPath, [SCRIPT, root], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ...FAST, PATH: `${bin}:${process.env.PATH}`, RETRO_DUE_NOW: new Date(NOW).toISOString(),
      ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: '', TAB_STATE_DIR: join(temp, 'titles') },
  });
}

const askingPrompt = ['', RULE, '❯', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];

test('閒置在輸入框、最後一句是問句：未到 stuck 門檻也印 RETRO_ASKING，問句截到 160 字', t => {
  const question = '● 報告已寫好，但 #12 的驗證失敗了。要我重跑 /retro-collect 嗎？';
  const result = askingFixture(t, ['❯ /retro-collect', '● 讀完了。', question, ...askingPrompt])();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'RETRO_ASKING term_new 報告已寫好，但 #12 的驗證失敗了。要我重跑 /retro-collect 嗎？ → 讀該分頁畫面，依規則在該分頁回答\n');
  const long = `● ${'長'.repeat(200)}？`;
  const cut = askingFixture(t, [long, ...askingPrompt])().stdout;
  assert.equal(cut, `RETRO_ASKING term_new ${'長'.repeat(160)} → 讀該分頁畫面，依規則在該分頁回答\n`);
});

test('半形問號結尾也算', t => {
  assert.match(askingFixture(t, ['● Shall I rerun it?', ...askingPrompt])().stdout, /^RETRO_ASKING term_new Shall I rerun it\? → /);
});

test('工作中（spinner 或 esc to interrupt）：即使上一句是問句仍印 RETRO_RUNNING', t => {
  const spinner = askingFixture(t, ['● 要我重跑嗎？', '✶ Effecting… (19s · ↓ 209 tokens)', ...askingPrompt])();
  assert.equal(spinner.stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
  const esc = askingFixture(t, ['● 要我重跑嗎？', ...askingPrompt.slice(0, 3), '  esc to interrupt'])();
  assert.equal(esc.stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
});

test('閒置但最後一句不是問句：RETRO_RUNNING', t => {
  assert.equal(askingFixture(t, ['● 完成了。', ...askingPrompt])().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
});

test('讀畫面失敗：退回 RETRO_RUNNING', t => {
  assert.equal(askingFixture(t, null)().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
});

test('真實畫面：問句與輸入框之間有 `✻ <動詞> for <時間> · done <時刻>` 完成行，仍印 RETRO_ASKING', t => {
  // 2026-12-19 coordinator 分頁閒置時的畫面底部（retro 1219b）：完成行在最後一句與輸入框之間，輸入框上下是整列 ─。
  const wide = '─'.repeat(180);
  const screen = [
    '● 合入 PR #976 時 checks-macos 失敗了。',
    '  要我重跑 run 50372473011 失敗的 macOS job，再用同一條 land 指令合入 PR #976 嗎？',
    '✻ Cogitated for 48s · done 6:01 PM',
    wide, '❯ ', wide, '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ];
  assert.match(askingFixture(t, screen)().stdout, /^RETRO_ASKING term_new 要我重跑 run 50372473011 失敗的 macOS job，再用同一條 land 指令合入 PR #976 嗎？ → /);
});

// #1032：Retro trigger 填了 repo-cap 時，本 repo 名額已滿就不印會開分頁的指令。
const REPO_CAP = '- **Retro trigger.** `Retro trigger: count=5 age=8h repo-cap=1`';
const ledgerRow = (line, hours = 0) => `${line}\t${new Date(Date.now() - hours * HOUR).toISOString()}\n`;

test('宣告行 repo-cap=<n>：正整數才認', () => {
  assert.deepEqual(declaredThreshold(REPO_CAP), { count: 5, ageHours: 8, repoCap: 1 });
});

for (const value of ['0', 'x', '', '1.5', '-1']) {
  test(`宣告行 repo-cap=${value} 不合法：RETRO_FAILED bad-declaration、exit 1`, t => {
    const result = fixture(t, { trigger: `- **Retro trigger.** \`Retro trigger: count=5 age=8h repo-cap=${value}\``, issues: [issue(1, 9)] }).run();
    assert.equal(result.stdout, 'RETRO_FAILED bad-declaration（格式：Retro trigger: count=<n> age=<h>h [repo-cap=<n>]）\n', value);
    assert.equal(result.status, 1);
  });
}

for (const line of ['repo\t1', 'session\trepo\tfix\tterm_a', 'session\trepo\tretro\tterm_a', 'session\trepo\tfix\tpending:1.a']) {
  test(`repo-cap=1 而帳本有 ${line.replaceAll('\t', ' ')}：到期印 RETRO_WAIT repo-cap 2/1、不附指令`, t => {
    const { run, ledger } = fixture(t, { trigger: REPO_CAP, issues: [issue(1, 9)] });
    writeFileSync(ledger, ledgerRow(line));
    const waiting = run();
    assert.equal(waiting.stdout, 'RETRO_WAIT repo-cap 2/1 1 oldest=9.0h\n', waiting.stderr);
    assert.equal(waiting.status, 0);
  });
}

test('repo-cap=1 而名額空出（別的 repo 的列、超過 2 小時的列不數）：恢復印 RETRO_DUE', t => {
  const { root, run, ledger } = fixture(t, { trigger: REPO_CAP, issues: [issue(1, 9)] });
  writeFileSync(ledger, ledgerRow('repo\t0') + ledgerRow('other\t1') + ledgerRow('session\trepo\tfix\tterm_a', 2.1));
  assert.equal(run().stdout, `RETRO_DUE 1 oldest=9.0h → node scripts/pilot-retro-due.mjs ${root} --start\n`);
});

test('repo-cap=1 名額已滿：沒到期仍印 RETRO_IDLE，已有收集者仍印 RETRO_RUNNING；沒填 repo-cap 時照印 RETRO_DUE', t => {
  const idle = fixture(t, { trigger: REPO_CAP, issues: [issue(1, 1)] });
  writeFileSync(idle.ledger, ledgerRow('repo\t1'));
  assert.match(idle.run().stdout, /^RETRO_IDLE 1 /);
  const running = fixture(t, { trigger: REPO_CAP, orca: true, issues: [issue(1, 9)] });
  assert.equal(running.run('--start').stdout, 'RETRO_STARTED term_new\n');
  writeFileSync(running.tab, '處理中｜retro-collect');
  assert.equal(running.run().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n', '收集者自己的 retro 列占著名額');
  const plain = fixture(t, { issues: [issue(1, 9)] });
  writeFileSync(plain.ledger, ledgerRow('repo\t1'));
  assert.match(plain.run().stdout, /^RETRO_DUE 1 /);
});

test('repo-cap=1 名額已滿：暫停中的收集印 RETRO_WAIT repo-cap，不印 RETRO_RESUME；空出後恢復', t => {
  const { run, ledger } = paused(t, { trigger: REPO_CAP });
  writeFileSync(ledger, ledgerRow('repo\t1'));
  assert.equal(run().stdout, 'RETRO_WAIT repo-cap 2/1 1 oldest=2.0h\n');
  rmSync(ledger);
  assert.match(run().stdout, /^RETRO_RESUME 1127a /);
});

const created = log => (existsSync(log) ? readFileSync(log, 'utf8') : '').includes('create');

test('--start：repo-cap=1 名額已滿時印 RETRO_WAIT、不開分頁', t => {
  const { run, ledger, log } = fixture(t, { trigger: REPO_CAP, orca: true, issues: [issue(1, 9)] });
  writeFileSync(ledger, ledgerRow('repo\t1'));
  assert.equal(run('--start').stdout, 'RETRO_WAIT repo-cap 2/1 1 oldest=9.0h\n');
  assert.equal(created(log), false);
});

test('--start：判斷之後 repo 名額才被占走時由預留擋下，印 RETRO_START_FAILED capacity repo 2/1、不開分頁', t => {
  const { root, run, ledger, log } = fixture(t, { trigger: REPO_CAP, orca: true, issues: [issue(1, 9)] });
  // 判斷不拿帳本鎖，預留才拿：在第一次建鎖時寫入別人的列，就是「判斷之後才被占走」。
  const preload = join(root, 'take-slot.mjs');
  writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const mkdirSync = fs.mkdirSync;
fs.mkdirSync = (path, ...rest) => {
  if (path === ${JSON.stringify(`${ledger}.lock`)}) fs.writeFileSync(${JSON.stringify(ledger)}, ${JSON.stringify(ledgerRow('repo\t1'))});
  return mkdirSync(path, ...rest);
};
syncBuiltinESMExports();
`);
  process.env.NODE_OPTIONS = `--import ${preload}`;
  t.after(() => { delete process.env.NODE_OPTIONS; });
  const raced = run('--start');
  assert.equal(raced.stdout, 'RETRO_START_FAILED capacity repo 2/1\n', raced.stderr);
  assert.equal(raced.status, 4);
  assert.equal(created(log), false);
  assert.equal(existsSync(join(root, '.scratch/retro/collector')), false);
  assert.doesNotMatch(readFileSync(ledger, 'utf8'), /pending:/);
});

test('CLI：掛 cloud 的候選由雲端收，不算進則數與年齡，stderr 印出跳過的單號', t => {
  const cloud = (number, hours) => ({ ...issue(number, hours), labels: [{ name: 'retro-candidates' }, { name: 'cloud' }] });
  const { run } = fixture(t, { issues: [cloud(1, 30), cloud(2, 1), issue(3, 1)] });
  const result = run();
  assert.match(result.stdout, /^RETRO_IDLE 1 oldest=1\.0h /);
  assert.equal(result.stderr, 'CLOUD_SKIPPED 2 #1 #2\n');
});
