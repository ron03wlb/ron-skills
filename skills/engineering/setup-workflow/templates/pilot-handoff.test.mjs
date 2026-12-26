// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { FAST, fakeOrcaPrelude, orcaReplySource } from './test/fake-orca.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = new URL('./pilot-handoff.mjs', import.meta.url).pathname;
const SESSION = '00000000-0000-0000-0000-000000000001';
// pre-commit hook 匯出 GIT_DIR 等變數；繼承下去，腳本的 `git worktree list` 會指回本 repo 而不是 fixture。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

// 主 checkout 的 coordinator 檔（pid 42），以及記錄呼叫的假 Orca CLI（回應由 test/fake-orca.mjs 的真實樣本長出）。
// `takeover` 為真時，假 Orca 收到送出就像新 session 跑了 /issue-pilot 的 Entry：把自己的 `pid ` 行寫進 coordinator 檔；
// `sendRejected` 時通常不寫，`lateTakeover` 為真時仍寫（Orca 回報拒收，prompt 其實已經送進去）。
// `waitHangs` 為真時 `terminal wait` 永遠不回；`createDelayMs` 讓 `terminal create` 晚回（分頁已開、handle 還沒回來）；
// `orphanLate` 為真時 `terminal list` 看不到 create 開的分頁（create 被殺時 Orca 還沒建好）。
// 新 session 寫的 pid 行帶 `name <takeoverName>`（pilot-register 的格式）；`takeoverName` 為 null 時不帶 name 欄（舊格式的 coordinator 檔）。
// 主 checkout 另有既有 session（`--to` 的對象）：term_peer（標題 ron-skills-peer）、兩個標題都是 twin 的分頁；
// 別的 repo 也有一個標題 ron-skills-peer 的分頁，`--to` 不能選到它。`terminal list --worktree path:<p>` 只回那個 worktree 的分頁。
// term_peer 在 TAB_STATE_DIR 另有記錄的標題 `處理中｜[維運] renamed-peer`（Orca 讀不回 rename 設的標題，見 tab-state.mjs）。
// `screen` 是 `terminal read --screen` 回的畫面（沒給時同 `terminal read`：最後送出的文字）；`screenTakeover` 為 n 時第 n 次讀畫面那一刻新 session 才寫 pid 行
// （等於在第一次 WAIT_MS 之後才登記，#819）；`readFails`／`readHangs` 讓讀畫面失敗或卡住。
// 第二次 `terminal create` 開出 term_pilot2（重開的分頁）。分頁 status（不帶 `--screen` 的 `terminal read`）只在送出後的第二次讀起才套用下列設定
// （第一次是 sendPrompt 的送達確認）：`exitedTabs` 列的分頁回 `status: exited`、送出時也不登記；`statusFails`／`statusHangs` 讓查 status 失敗或卡住（卡住時先建 `<log>.status-hung`，證明真的進過這個分支，#1003）；`closeDelayMs` 讓 `terminal close` 晚回，`closeMarks` 為真時 `terminal close` 在主 checkout 建 held-now（模擬關 exited 分頁時開始合併），`closeTakeover` 為真時關分頁那一刻有別的 session 登記，`relistFails` 為真時關過分頁之後的 `terminal list` 失敗（#962）。
function fixture(t, { createError = false, tuiUnsatisfied = 0, sendRejected = false, takeover = true, lateTakeover = false, waitHangs = false, createDelayMs = 0, orphanLate = false, takeoverName = 'ron-skills-ac', waitTimeouts = 0, listHangs = false, screen = null, screenTakeover = 0, readFails = false, readHangs = false, exitedTabs = [], statusFails = false, statusHangs = false, closeDelayMs = 0, closeTakeover = false, relistFails = false, closeMarks = false } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-handoff-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  assert.equal(spawnSync('git', ['init', '-q', repo], { env }).status, 0);
  const pilot = join(repo, '.scratch/pilot');
  mkdirSync(pilot, { recursive: true });
  const coordinator = join(pilot, 'coordinator');
  const original = 'pid 42   loop yes   since 2026-10-30T14:13:54+08:00   name ron-skills-ab\n';
  writeFileSync(coordinator, original);
  const log = join(temp, 'orca.log');
  writeFileSync(log, '');
  const titles = join(temp, 'titles');
  mkdirSync(titles);
  writeFileSync(join(titles, 'term_peer'), '處理中｜[維運] renamed-peer');
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
${fakeOrcaPrelude(log)}
const [, b] = process.argv.slice(2);
${orcaReplySource()}
if (b === 'create') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${createDelayMs});
if (b === 'close' && ${closeMarks}) fs.writeFileSync(${JSON.stringify(join(repo, 'held-now'))}, '');
// 重開的分頁等 TUI 時睡到 FAKE_REOPEN_WAIT_UNTIL（epoch 毫秒），模擬重開吃掉預留的預算（#962 審查 r4）。
if (b === 'wait' && arg('--terminal') === 'term_pilot2' && process.env.FAKE_REOPEN_WAIT_UNTIL) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Number(process.env.FAKE_REOPEN_WAIT_UNTIL) - Date.now()));
const exitedTabs = ${JSON.stringify(exitedTabs)};
// 送出後第二次起查 status（不帶 --screen 的 read；log 已含這一次）。
const afterSend = () => {
  const calls = fs.readFileSync(${JSON.stringify(log)}, 'utf8'), h = arg('--terminal');
  const since = calls.lastIndexOf('terminal send --terminal ' + h + ' ');
  return since >= 0 && calls.slice(since).split('\\n').filter(line => line === 'terminal read --terminal ' + h + ' --json').length >= 2;
};
const statusRead = b === 'read' && !process.argv.includes('--screen') && afterSend();
if (b === 'create') ${createError ? `fail('create_failed')` : `reply('create', { terminal: { handle: (fs.readFileSync(${JSON.stringify(log)}, 'utf8').match(/^terminal create /gm) || []).length > 1 ? 'term_pilot2' : 'term_pilot' } })`};
else if (statusRead && ${statusFails}) fail('read_failed');
else if (statusRead && ${statusHangs}) fs.writeFileSync(${JSON.stringify(log)} + '.status-hung', ''), setInterval(() => {}, 1000);
else if (statusRead && exitedTabs.includes(arg('--terminal'))) reply('read', { terminal: { status: 'exited', tail: [], draft: '' } });
else if (b === 'wait' && ${waitHangs}) setInterval(() => {}, 1000);
else if (b === 'wait' && (fs.readFileSync(${JSON.stringify(log)}, 'utf8').match(/terminal wait/g) || []).length <= ${waitTimeouts}) fail('timeout');
else if (b === 'list' && ${listHangs}) setInterval(() => {}, 1000);
else if (b === 'list' && ${relistFails} && /^terminal close /m.test(fs.readFileSync(${JSON.stringify(log)}, 'utf8'))) fail('list_failed');
else if (b === 'wait') reply('wait', { wait: { satisfied: (fs.readFileSync(${JSON.stringify(log)}, 'utf8').match(/terminal wait/g) || []).length > ${tuiUnsatisfied} } });
else if (b === 'send') {
  fs.appendFileSync(${JSON.stringify(log)} + '.sent', arg('--text') + '\\n');
  fs.writeFileSync(${JSON.stringify(log)} + '.coordinator', fs.readFileSync(${JSON.stringify(coordinator)}, 'utf8'));
  if (${takeover && (!sendRejected || lateTakeover)} && !exitedTabs.includes(arg('--terminal'))) fs.writeFileSync(${JSON.stringify(coordinator)}, ${JSON.stringify(`pid 99   loop yes   since 2026-10-30T15:00:00+08:00${takeoverName === null ? '' : `   name ${takeoverName}`}\n`)});
  reply('send', { send: { accepted: ${!sendRejected} } });
}
else if (b === 'close') ${closeTakeover} && fs.writeFileSync(${JSON.stringify(coordinator)}, ${JSON.stringify('pid 77   loop yes   since 2026-10-30T15:00:00+08:00   name ron-skills-late\n')}), Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${closeDelayMs}), reply('close', { close: { handle: arg('--terminal') } });
else if (b === 'list') {
  // 主 checkout 原有現任 coordinator 的分頁（標題同名，還沒被 Claude 改名）；create 開出分頁後，另有一個人剛開、標題不同的分頁。
  // 第一次 list 是 create 前的快照，之後的 list 都在 create 之後：不靠 create 行程寫進 log 判斷，高負載下它可能還沒啟動就被殺（#185）。
  const calls = fs.readFileSync(${JSON.stringify(log)}, 'utf8');
  const opened = ${!createError && !orphanLate} && (/^terminal create /m.test(calls) || (calls.match(/^terminal list --worktree /gm) || []).length > 1);
  const here = [['term_current', 'issue-pilot coordinator'], ['term_peer', 'ron-skills-peer'], ['term_twin1', 'twin'], ['term_twin2', 'twin'],
    ...(opened ? [['term_pilot', 'issue-pilot coordinator'], ['term_other', 'dev@other-box: ~/code/ron-skills']] : [])];
  const all = [...here.map(([handle, title]) => ({ handle, title, worktreePath: ${JSON.stringify(repo)} })), { handle: 'term_far', title: 'ron-skills-peer', worktreePath: '/elsewhere/repo' }];
  const scope = process.argv.includes('--worktree') ? arg('--worktree').replace(/^path:/, '') : null;
  const terminals = all.filter(terminal => !scope || terminal.worktreePath === scope);
  reply('list', { terminals, totalCount: terminals.length });
}
else if (b === 'read' && process.argv.includes('--screen') && ${readFails}) fail('read_failed');
else if (b === 'read' && process.argv.includes('--screen') && ${readHangs}) setInterval(() => {}, 1000);
else if (b === 'read' && process.argv.includes('--screen') && ${JSON.stringify(screen)} !== null) {
  const reads = (fs.readFileSync(${JSON.stringify(log)}, 'utf8').match(/^terminal read .*--screen/gm) || []).length;
  if (reads === ${screenTakeover}) fs.writeFileSync(${JSON.stringify(coordinator)}, ${JSON.stringify(`pid 99   loop yes   since 2026-10-30T15:00:00+08:00   name ${takeoverName}\n`)});
  reply('read', { terminal: { tail: ${JSON.stringify(screen)}, draft: '' } });
}
else if (b === 'read') {
  const sent = ${JSON.stringify(log)} + '.sent';
  reply('read', { terminal: { tail: [fs.existsSync(sent) ? fs.readFileSync(sent, 'utf8').trim().split('\\n').pop() : '❯'], draft: '' } });
}
`);
  chmodSync(cli, 0o755);
  const args = (pid, more = []) => [script, '--session', SESSION, '--pid', pid, '--reason', '已合入 2 批', ...more];
  const options = extra => ({ cwd: repo, encoding: 'utf8', env: { ...env, ORCA_CLI_COMMAND: cli, ...FAST, PILOT_HANDOFF_WAIT_MS: '300', PILOT_HANDOFF_POLL_MS: '10', ORCA_TERMINAL_HANDLE: '', TAB_STATE_DIR: titles, ...extra } });
  const handoff = (pid = '42', extra = {}, more = []) => spawnSync('node', args(pid, more), { ...options(extra), timeout: 30000 });
  // 背景執行，給要在中途送訊號的測試用。
  const start = (extra = {}) => spawn('node', args('42'), options(extra));
  return { repo, coordinator, original, sessions: join(pilot, 'sessions.md'), log, titles, handoff, start };
}

// 真實發生過的錯：coordinator 已換人（pid 不是呼叫者）時舊 session 照樣交接，會把新 coordinator 的 pid 行蓋掉。
test('呼叫者不是 coordinator：STOP not-coordinator，不改 coordinator 檔、不呼叫 Orca', t => {
  const { coordinator, original, log, handoff } = fixture(t);
  const result = handoff('7');
  assert.equal(result.status, 4);
  assert.match(result.stdout.trim().split('\n').pop(), /^STOP not-coordinator /);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.equal(readFileSync(log, 'utf8'), '');
});

test('交接：改寫為 handoff 行、在主 checkout 開分頁並送出 /loop /issue-pilot，等新 session 寫入 pid 行才 HANDED_OFF', t => {
  const { repo, coordinator, log, handoff, titles } = fixture(t);
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron-skills-ac');
  const calls = readFileSync(log, 'utf8');
  assert.ok(calls.startsWith(`terminal list --worktree path:${repo} --json\nterminal create --worktree path:${repo} --title 處理中｜[維運] issue-pilot coordinator --command claude --json\n`), calls);
  assert.match(calls, /^terminal wait --terminal term_pilot --for tui-idle /m);
  assert.match(calls, /^terminal send --terminal term_pilot --text \/loop \/issue-pilot --enter --json$/m);
  assert.doesNotMatch(calls, /terminal split/);
  assert.match(readFileSync(coordinator, 'utf8'), /^pid 99 /);
  assert.deepEqual(JSON.parse(readFileSync(join(titles, 'term_pilot.launch'), 'utf8')), ['/loop /issue-pilot'], '#713：記下啟動 prompt');
});

// CoS item 41：只有交接開的後繼 coordinator 換模型。adapter（主 checkout 的 docs/agents/issue-run.md 的 Pilot 段與它連到的檔）宣告
// `Coordinator model: <model id>` 時帶 `--model`；沒宣告維持裸 claude；值不合法時 WARN 並照裸 claude 交接（宣告寫錯不該擋住交接）。
const writeAdapter = (repo, files) => {
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, 'docs/agents', name), text);
};

test('adapter 的 Pilot 段連到的檔宣告 Coordinator model：新分頁跑 claude --model <宣告值>', t => {
  const { repo, log, handoff } = fixture(t);
  writeAdapter(repo, { 'issue-run.md': '# adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n', 'pilot.md': '- **Coordinator model.** `Coordinator model: claude-sonnet-5-5`。\n' });
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron-skills-ac');
  assert.match(readFileSync(log, 'utf8'), /^terminal create --worktree path:\S+ --title 處理中｜\[維運\] issue-pilot coordinator --command claude --model claude-sonnet-5-5 --json$/m);
  assert.doesNotMatch(result.stderr, /WARN/);
});

test('adapter 沒宣告 Coordinator model（或宣告在 Pilot 段之外）：新分頁跑裸 claude', t => {
  const { repo, log, handoff } = fixture(t);
  writeAdapter(repo, { 'issue-run.md': '# adapter\n\nCoordinator model: claude-sonnet-5-5\n\n## Pilot\n\n沒有宣告。\n' });
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(log, 'utf8'), / --command claude --json$/m);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /--model/);
});

test('Coordinator model 宣告值不合法：stderr 印 WARN coordinator-model-invalid，照裸 claude 交接', t => {
  const { repo, log, handoff } = fixture(t);
  writeAdapter(repo, { 'issue-run.md': '# adapter\n\n## Pilot\n\nCoordinator model: `opus;touch$IFS/tmp/x`\n' });
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron-skills-ac');
  assert.match(result.stderr, /^WARN coordinator-model-invalid opus;touch\$IFS\/tmp\/x$/m);
  assert.match(readFileSync(log, 'utf8'), / --command claude --json$/m);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /--model/);
});

test('declaredModel：反引號包住的值、多處同值算一次；不同值 WARN conflict，空值 WARN invalid', async () => {
  const { declaredModel } = await import(script);
  assert.deepEqual(declaredModel('Coordinator model: `claude-sonnet-5-5`\n- **Coordinator model.** `Coordinator model: claude-sonnet-5-5`'), { model: 'claude-sonnet-5-5' });
  assert.deepEqual(declaredModel('沒有宣告'), {});
  assert.deepEqual(declaredModel('Coordinator model: a\nCoordinator model: b'), { warn: 'coordinator-model-conflict a b' });
  assert.deepEqual(declaredModel('Coordinator model:\n'), { warn: 'coordinator-model-invalid (空白)' });
  assert.deepEqual(declaredModel('Coordinator model: $(id)'), { warn: 'coordinator-model-invalid $(id)' });
});

// #372：別的 session 要 SendMessage 接手的 coordinator 得知道它的 name；接手 session 的 pid 行沒有 name 欄（舊版 pilot-register）時維持舊格式。
test('接手 session 的 coordinator 行沒有 name：HANDED_OFF 只帶 handle', t => {
  const { handoff } = fixture(t, { takeoverName: null });
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot');
});

test('接手 session 的 name 含空白：整段帶在行尾', t => {
  const { handoff } = fixture(t, { takeoverName: 'ron skills ac' });
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron skills ac');
});

// spay2 版在 script 內附加 sessions.md；ron-skills 版要 coordinator 在 HANDED_OFF 之後手動附加，漏了 `/retro` 就找不到交接。
test('交接完成：在 sessions.md 附加 handoff 行（保留既有行），stderr 提醒停掉 watcher', t => {
  const { sessions, handoff } = fixture(t);
  const start = '2026-10-30T20:43:33+08:00   session 00000000-0000-0000-0000-000000000001   pid 42   ron-skills-ab\n';
  writeFileSync(sessions, start);
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(sessions, 'utf8').split('\n');
  assert.equal(lines[0] + '\n', start);
  assert.match(lines[1], new RegExp(`^\\S+   handoff from-session ${SESSION} → terminal term_pilot   reason 已合入 2 批$`));
  assert.equal(lines[2], '');
  assert.match(result.stderr, /watcher/);
});

test('STOP 時不附加 sessions.md：提早記 handoff 會讓 STOP 後的自己誤判退役', t => {
  const { sessions, handoff } = fixture(t, { sendRejected: true });
  assert.equal(handoff().status, 4);
  assert.equal(existsSync(sessions), false);
});

// held-merge 是可選的 hook：adapter 指定了「整合分支合併進行中」的檢查指令才跑（spay2 有，ron-skills 沒有）；沒帶 --held-check 時照常交接（見上面的交接測試）。
// 指令 exit 0 表示合併進行中、1 表示沒有，其他 exit code 無法判斷，一律不交接。
for (const [name, check, cause] of [
  ['回報合併中', 'echo batch-3 合併中; exit 0', /^STOP held-merge batch-3 合併中$/],
  ['無法判斷', 'exit 3', /^STOP held-check exit 3$/],
  ['被訊號殺掉', 'kill -TERM $$', /^STOP held-check signal SIGTERM$/],
]) {
  test(`--held-check ${name}：STOP，不改 coordinator 檔、不開分頁`, t => {
    const { coordinator, original, log, handoff } = fixture(t);
    const result = handoff('42', {}, ['--held-check', check]);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stdout.trim().split('\n').pop(), cause);
    assert.equal(readFileSync(coordinator, 'utf8'), original);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /terminal create/);
  });
}

test('--held-check 回報沒有合併：照常 HANDED_OFF，指令在主 checkout 執行', t => {
  const { repo, handoff } = fixture(t);
  const result = handoff('42', {}, ['--held-check', 'pwd > held-cwd; exit 1']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron-skills-ac');
  assert.equal(readFileSync(join(repo, 'held-cwd'), 'utf8').trim(), repo);
});

// spay2 的 `--to <name|handle>`：交給已經開著的 session，不開新分頁；只找本 repo（任一 worktree）的分頁，handle 或標題完全相同才算。
for (const target of ['term_peer', 'ron-skills-peer', '處理中｜ron-skills-peer', '[維運] renamed-peer']) {
  test(`--to ${target}：送 /loop /issue-pilot 給既有 session、不開新分頁，HANDED_OFF term_peer 並記進 sessions.md`, t => {
    const { coordinator, sessions, log, handoff } = fixture(t);
    const result = handoff('42', {}, ['--to', target]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'HANDED_OFF term_peer name ron-skills-ac');
    const calls = readFileSync(log, 'utf8');
    assert.doesNotMatch(calls, /terminal (create|split|close) /);
    assert.match(calls, /^terminal send --terminal term_peer --text \/loop \/issue-pilot --enter --json$/m);
    assert.match(readFileSync(coordinator, 'utf8'), /^pid 99 /);
    assert.match(readFileSync(sessions, 'utf8'), /handoff from-session \S+ → terminal term_peer   reason /);
  });
}

// 新開的 coordinator 分頁一律記成同一個標題，交接雙方因此同主題：先排除呼叫者自己，才判斷 ambiguous。
test('--to 對到自己與另一個同標題分頁：排除自己，HANDED_OFF 另一個', t => {
  const { titles, log, handoff } = fixture(t);
  for (const handle of ['term_current', 'term_peer']) writeFileSync(join(titles, handle), '處理中｜[維運] issue-pilot coordinator');
  const result = handoff('42', { ORCA_TERMINAL_HANDLE: 'term_current' }, ['--to', 'issue-pilot coordinator']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_peer name ron-skills-ac');
  assert.match(readFileSync(log, 'utf8'), /^terminal send --terminal term_peer --text \/loop \/issue-pilot --enter --json$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(titles, 'term_peer.launch'), 'utf8')), ['/loop /issue-pilot'], '#713：既有 session 收到的也記');
});

for (const [name, to, extra, reason, cause] of [
  ['找不到', 'nobody', {}, 'to-not-found', /^STOP to-not-found nobody$/],
  ['標題對到兩個分頁', 'twin', {}, 'to-ambiguous', /^STOP to-ambiguous twin term_twin1 term_twin2$/],
  ['對象是自己的分頁', 'term_peer', { ORCA_TERMINAL_HANDLE: 'term_peer' }, 'to-self', /^STOP to-self term_peer$/],
  ['對象是 coordinator 檔裡自己的名字', 'ron-skills-ab', {}, 'to-self', /^STOP to-self ron-skills-ab$/],
]) {
  test(`--to ${name}：${reason}，不改 coordinator 檔、不送出`, t => {
    const { coordinator, original, log, handoff } = fixture(t);
    const result = handoff('42', extra, ['--to', to]);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stdout.trim().split('\n').pop(), cause);
    assert.equal(readFileSync(coordinator, 'utf8'), original);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /terminal (create|send) /);
  });
}

// 既有 session 不是這次開的，失敗時不能關掉它。
test('--to 對象沒寫入 pid 行：STOP pid-timeout、還原 coordinator 檔、不關對象的分頁', t => {
  const { coordinator, original, log, handoff } = fixture(t, { takeover: false });
  const result = handoff('42', {}, ['--to', 'term_peer']);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP pid-timeout term_peer screen /loop /issue-pilot');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /terminal close /);
});

// #962（investing#1001）：新分頁沒有任何輸出就結束（status: exited），舊碼仍等滿 WAIT_MS 才印 pid-timeout。
// 每個輪詢週期查分頁 status：exited 就關掉、在同一次預算內重開一次，第二個也 exited 才 STOP tab-exited <handle>。
const closes = calls => (calls.match(/^terminal close --terminal \S+ --json$/gm) || []).map(line => line.split(' ')[3]);

test('新分頁 exited、重開的分頁正常登記：HANDED_OFF 重開的分頁，第一個 exited 分頁已關', t => {
  const { coordinator, sessions, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'] });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot2 name ron-skills-ac');
  const calls = readFileSync(log, 'utf8');
  assert.equal((calls.match(/^terminal create /gm) || []).length, 2, calls);
  assert.deepEqual(closes(calls), ['term_pilot'], calls);
  assert.ok(calls.indexOf('terminal close --terminal term_pilot ') < calls.lastIndexOf('terminal create '), calls);
  assert.match(calls, /^terminal send --terminal term_pilot2 --text \/loop \/issue-pilot --enter --json$/m);
  assert.match(readFileSync(coordinator, 'utf8'), /^pid 99 /);
  assert.match(readFileSync(sessions, 'utf8'), /→ terminal term_pilot2 /);
});

test('兩個分頁都 exited：一個輪詢週期內 STOP tab-exited <第二個 handle>，還原 coordinator 檔、關掉分頁，不等到 WAIT_MS', t => {
  const { coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_pilot', 'term_pilot2'] });
  const started = Date.now();
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000', PILOT_HANDOFF_POLL_MS: '10' });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const last = result.stdout.trim().split('\n').pop();
  assert.equal(last, 'STOP tab-exited term_pilot2');
  assert.doesNotMatch(last, /pid-timeout/);
  assert.ok(elapsed < 20000, `花了 ${elapsed}ms，應遠小於 WAIT_MS 60000ms`);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  assert.equal((calls.match(/^terminal create /gm) || []).length, 2, calls);
  assert.deepEqual(closes(calls), ['term_pilot', 'term_pilot2'], calls);
  assert.doesNotMatch(calls, /--screen/, '分頁已結束，不讀畫面');
});

// 審查 r1 P2：等待期間別人可能開了同標題的分頁，重開前要重拍快照，create 失敗時 closeOrphans 才不會關到它。
test('重開前重拍主 checkout 的分頁快照：關掉 exited 分頁之後、第二次 create 之前再 list 一次', t => {
  const { repo, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'] });
  assert.equal(handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' }).status, 0);
  const calls = readFileSync(log, 'utf8');
  const close = calls.indexOf('terminal close --terminal term_pilot ');
  const relist = calls.indexOf(`terminal list --worktree path:${repo} `, close);
  assert.ok(close >= 0 && relist > close && relist < calls.lastIndexOf('terminal create '), calls);
});

// 審查 r1 P2：查 status 卡到步驟上限時，等待不能被拉長到撞上總預算（原本印 pid-timeout，不能變成 timeout）。
// 預算要留給假 orca 的啟動時間（#1087：電腦忙時每次啟動慢 400 ms，4 秒在走到這個分支前就用完）；POLL_MS 跟著不小於預算，等待被拉長時才會撞上它。
test('查 status 卡住、總預算接近：仍印 STOP pid-timeout，不變成 STOP timeout', t => {
  const { coordinator, original, handoff } = fixture(t, { takeover: false, statusHangs: true });
  const result = handoff('42', { PILOT_HANDOFF_STEP_MS: '1000', PILOT_HANDOFF_WAIT_MS: '1500', PILOT_HANDOFF_BUDGET_MS: '8000', PILOT_HANDOFF_POLL_MS: '8000' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout.trim().split('\n').pop(), /^STOP pid-timeout term_pilot screen /);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
});

// 審查 r1 P2：create 不受總預算中止；關 exited 分頁期間收到 SIGTERM 就不能再開第二個分頁。
test('關 exited 分頁時收到 SIGTERM：STOP signal SIGTERM，不重開', async t => {
  const { coordinator, original, log, start } = fixture(t, { exitedTabs: ['term_pilot'], closeDelayMs: 1500 });
  const child = start({ PILOT_HANDOFF_WAIT_MS: '60000' });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const deadline = Date.now() + 15000;
  while (!/^terminal close --terminal term_pilot /m.test(readFileSync(log, 'utf8'))) {
    assert.ok(Date.now() < deadline, '15 秒內沒有關分頁');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  child.kill('SIGTERM');
  const [status] = await once(child, 'exit');
  assert.equal(status, 4);
  assert.equal(stdout.trim().split('\n').pop(), 'STOP signal SIGTERM');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.equal((readFileSync(log, 'utf8').match(/^terminal create /gm) || []).length, 1);
});

// 審查 r2 P2：關 exited 分頁、重拍快照期間已有別的 session 登記，就不再開第二個分頁。
test('關 exited 分頁時已有別的 session 登記：不重開，照常 HANDED_OFF', t => {
  const { log, handoff } = fixture(t, { exitedTabs: ['term_pilot'], closeTakeover: true });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout.trim(), /^HANDED_OFF term_pilot name ron-skills-late$/);
  assert.equal((readFileSync(log, 'utf8').match(/^terminal create /gm) || []).length, 1);
});

// 審查 r2 P2：重開的分頁活著卻沒登記時，重新等的時間要留讀畫面與關分頁的預算，仍印 pid-timeout 而不是 timeout。
test('重開的分頁沒登記、總預算有限：STOP pid-timeout <重開的 handle>，不變成 STOP timeout', t => {
  const { coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'], takeover: false });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000', PILOT_HANDOFF_CREATE_MS: '1000', PILOT_HANDOFF_STEP_MS: '1000', PILOT_HANDOFF_BUDGET_MS: '8000' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout.trim().split('\n').pop(), /^STOP pid-timeout term_pilot2 screen /);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.deepEqual(closes(readFileSync(log, 'utf8')), ['term_pilot', 'term_pilot2']);
});

// 審查 r3 P2：重拍快照失敗時，關分頁期間已完成的登記不能被 STOP 蓋掉。
test('關 exited 分頁時已有人登記、重拍快照失敗：仍 HANDED_OFF，不 STOP', t => {
  const { log, handoff } = fixture(t, { exitedTabs: ['term_pilot'], closeTakeover: true, relistFails: true });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout.trim(), /^HANDED_OFF term_pilot name ron-skills-late$/);
  assert.equal((readFileSync(log, 'utf8').match(/^terminal create /gm) || []).length, 1);
});

// 審查 r3 P2：關分頁、重拍快照要花時間，create 前用同一門檻重算剩餘預算，不夠就不重開。
test('關 exited 分頁之後剩餘預算不夠重開：STOP tab-exited <第一個 handle>，不開第二個分頁', t => {
  const { coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_pilot', 'term_pilot2'], closeDelayMs: 2500 });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000', PILOT_HANDOFF_CREATE_MS: '1000', PILOT_HANDOFF_STEP_MS: '3000', PILOT_HANDOFF_BUDGET_MS: '9000' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP tab-exited term_pilot');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.equal((readFileSync(log, 'utf8').match(/^terminal create /gm) || []).length, 1);
});

// 審查 r4 P2：等第一個分頁期間整合分支開始合併，就不開第二個分頁；結果行同第一次開分頁前被擋時。
test('等 exited 分頁期間 --held-check 變成合併中：不重開、不 HANDED_OFF，STOP held-merge，還原 coordinator 檔', t => {
  const { coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'] });
  const check = 'if [ -e held-once ]; then echo batch-4 合併中; exit 0; fi; touch held-once; exit 1';
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' }, ['--held-check', check]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP held-merge batch-4 合併中');
  assert.doesNotMatch(result.stdout, /HANDED_OFF/);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  assert.equal((calls.match(/^terminal create /gm) || []).length, 1, calls);
  assert.deepEqual(closes(calls), ['term_pilot'], calls);
});

// 審查 r5：重開前的 held-check 排在關 exited 分頁之後、重拍快照之前（同第一次開分頁的順序），關分頁時才開始合併也不重開。
test('關 exited 分頁時整合分支開始合併：不重開、不 HANDED_OFF，STOP held-merge，held-check 在重拍快照之前', t => {
  const { repo, coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'], closeMarks: true });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' }, ['--held-check', 'if [ -e held-now ]; then echo batch-5 合併中; exit 0; fi; exit 1']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP held-merge batch-5 合併中');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  assert.equal((calls.match(/^terminal create /gm) || []).length, 1);
  assert.equal(calls.indexOf(`terminal list --worktree path:${repo} `, calls.indexOf('terminal close --terminal term_pilot ')), -1, '被擋就不重拍快照');
});

// 審查 r5 P2：重拍的快照是 create 前最後一步，held-check 期間才出現的同標題分頁也在快照裡，create 失敗時 closeOrphans 不會關到它。
test('重開前 held-check 沒擋：先跑 held-check 再重拍快照，之後才 create，HANDED_OFF 重開的分頁', t => {
  const { repo, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'] });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' }, ['--held-check', `echo held-check >> '${log}'; exit 1`]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot2 name ron-skills-ac');
  const calls = readFileSync(log, 'utf8');
  const close = calls.indexOf('terminal close --terminal term_pilot ');
  const held = calls.indexOf('held-check\n', close);
  const relist = calls.indexOf(`terminal list --worktree path:${repo} `, close);
  assert.ok(close >= 0 && held > close && relist > held && calls.lastIndexOf('terminal create ') > relist, calls);
});

// 審查 r5 P2：held-check 很慢時，關 exited 分頁期間已完成的登記要在 held-check 之前接住，不被拖成 STOP timeout。
test('關 exited 分頁時已有人登記、held-check 很慢：不等 held-check，照常 HANDED_OFF', t => {
  const { repo, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'], closeTakeover: true });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000', PILOT_HANDOFF_CREATE_MS: '1000', PILOT_HANDOFF_STEP_MS: '1000', PILOT_HANDOFF_BUDGET_MS: '12000' }, ['--held-check', 'if [ -e held-once ]; then sleep 20; exit 1; fi; touch held-once; exit 1']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout.trim(), /^HANDED_OFF term_pilot name ron-skills-late$/);
  assert.equal((readFileSync(log, 'utf8').match(/^terminal create /gm) || []).length, 1);
  assert.ok(existsSync(join(repo, 'held-once')));
});

// 審查 r4 P2：重開的 create 與送達吃掉預留、重新等的時間算成 0，第二個分頁 exited 時也要先查過 status，印 tab-exited 而不是 pid-timeout。
test('重開吃掉預留、重新等的時間是 0：第二個分頁 exited 仍印 STOP tab-exited <第二個 handle>', t => {
  const { coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_pilot', 'term_pilot2'] });
  const budget = 14000, step = 2000;
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000', PILOT_HANDOFF_CREATE_MS: '2000', PILOT_HANDOFF_STEP_MS: String(step), PILOT_HANDOFF_BUDGET_MS: String(budget),
    FAKE_REOPEN_WAIT_UNTIL: String(Date.now() + budget - 2 * step + 1000) });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const last = result.stdout.trim().split('\n').pop();
  assert.equal(last, 'STOP tab-exited term_pilot2');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  assert.equal((calls.match(/^terminal create /gm) || []).length, 2, calls);
  assert.deepEqual(closes(calls), ['term_pilot', 'term_pilot2'], calls);
});

test('分頁 exited 但剩餘預算不夠再做一輪 create：不重開，直接 STOP tab-exited <handle>', t => {
  const { coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_pilot'] });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000', PILOT_HANDOFF_CREATE_MS: '600000' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP tab-exited term_pilot');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  assert.equal((calls.match(/^terminal create /gm) || []).length, 1, calls);
  assert.deepEqual(closes(calls), ['term_pilot'], calls);
});

test('--to 對象 exited：STOP tab-exited <handle>、還原 coordinator 檔，不關對象、不開新分頁', t => {
  const { coordinator, original, log, handoff } = fixture(t, { exitedTabs: ['term_peer'] });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '60000' }, ['--to', 'term_peer']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP tab-exited term_peer');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /^terminal (create|close) /m);
});

for (const [name, options] of [['失敗', { statusFails: true }], ['逾時', { statusHangs: true }]]) {
  test(`查分頁 status ${name}：視同還活著，照舊等滿 WAIT_MS 後 STOP pid-timeout`, t => {
    const { coordinator, original, log, handoff } = fixture(t, { takeover: false, ...options });
    // 步驟上限也套在前面的 terminal list：太小時高負載下光啟動假 orca 就逾時，走不到查 status（#1003）。
    const result = handoff('42', { PILOT_HANDOFF_STEP_MS: '3000' });
    assert.equal(result.status, 4, result.stdout + result.stderr);
    assert.equal(result.stdout.trim().split('\n').pop(), 'STOP pid-timeout term_pilot screen /loop /issue-pilot');
    assert.equal(readFileSync(coordinator, 'utf8'), original);
    const calls = readFileSync(log, 'utf8');
    assert.equal((calls.match(/^terminal create /gm) || []).length, 1, calls);
    assert.match(calls, /^terminal close --terminal term_pilot --json$/m);
    // 送達確認之後至少查過一次 status，失敗／逾時的分支確實跑到（審查 r3 P3）。
    const afterSend = calls.slice(calls.lastIndexOf('terminal send --terminal term_pilot '));
    assert.ok(afterSend.split('\n').filter(line => line === 'terminal read --terminal term_pilot --json').length >= 2, calls);
    if (name === '逾時') assert.ok(existsSync(`${log}.status-hung`), `假 orca 沒有進過 statusHangs 分支\n${calls}`);
  });
}

test('coordinator 檔有多行：STOP not-coordinator 仍是單獨的最後一行', t => {
  const { coordinator, handoff } = fixture(t);
  writeFileSync(coordinator, 'pid 7   loop yes\nname other\n');
  const lines = handoff().stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^STOP not-coordinator pid 7   loop yes \/ name other$/);
});

test('沒有 coordinator 檔：STOP not-coordinator，不建檔、不呼叫 Orca', t => {
  const { coordinator, log, handoff } = fixture(t);
  rmSync(coordinator);
  const result = handoff();
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stdout.trim(), /^STOP not-coordinator/);
  assert.equal(existsSync(coordinator), false);
  assert.equal(readFileSync(log, 'utf8'), '');
});

test('送出時 coordinator 檔已是 handoff 行（不含 pid 欄），新 session 才會視為無人占用', t => {
  const { log, handoff } = fixture(t);
  assert.equal(handoff().status, 0);
  const seen = readFileSync(log + '.coordinator', 'utf8');
  assert.match(seen, new RegExp(`^handoff   from-session ${SESSION}   from-pid 42   at \\S+   reason 已合入 2 批\\n$`));
});

for (const [name, options, cause, opened] of [
  ['create 失敗', { createError: true }, /^STOP create create_failed$/, false],
  ['兩輪 TUI 都未就緒', { tuiUnsatisfied: 2 }, /^STOP tui-timeout term_pilot$/, true],
  ['send 被拒', { sendRejected: true }, /^STOP send term_pilot$/, true],
  ['新 session 沒寫入 pid 行', { takeover: false }, /^STOP pid-timeout term_pilot screen \/loop \/issue-pilot$/, true],
]) {
  // 開出來的分頁要關：留著的話 `/loop /issue-pilot` 之後仍可能接手，與照常繼續的舊 coordinator 同時活著。
  test(`${name}：STOP、還原 coordinator 檔${opened ? '、關掉新開的分頁' : ''}`, t => {
    const { coordinator, original, log, handoff } = fixture(t, options);
    const result = handoff();
    assert.equal(result.status, 4);
    assert.match(result.stdout.trim(), cause);
    assert.equal(readFileSync(coordinator, 'utf8'), original);
    assert.equal(/^terminal close --terminal term_pilot --json$/m.test(readFileSync(log, 'utf8')), opened);
  });
}

// 新 session 已寫入自己的 pid 行之後才 STOP（Orca 回報拒收，prompt 其實已送進去）：還原會把新 coordinator 蓋掉，所以不還原。
test('STOP 時 coordinator 檔已是新 session 的 pid 行：不還原、不蓋掉它', t => {
  const { coordinator, handoff } = fixture(t, { sendRejected: true, lateTakeover: true });
  const result = handoff();
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stdout.trim(), /^STOP send term_pilot/);
  assert.match(readFileSync(coordinator, 'utf8'), /^pid 99 /);
});

// #819（investing#823、#635、#638）：高負載下新 session 跑第一個 tick 到登記常超過 WAIT_MS；舊碼逾時就關分頁 STOP，畫面跟著消失、看不出原因，
// 10–20 分鐘後重試才交接，每次多一個 tick。逾時先讀畫面：Claude 還在跑就用同一個 WAIT_MS 再等一次，不關、不重開；STOP 行附畫面尾巴。
const BUSY = ['╭──────────────────────╮', '│ > /loop /issue-pilot │', '', '✳ Fiddle-faddling… (1m 32s · ↓ 1.2k tokens)', '  ⎿  Running node scripts/pilot-register.mjs', '   ', '  esc to interrupt'];
const IDLE = ['● 讀 coordinator 檔失敗', '', '│ ❯                    │', '  ? for shortcuts'];
const screenReads = calls => (calls.match(/^terminal read --terminal term_pilot --screen /gm) || []).length;

test('等不到登記但畫面顯示 Claude 還在跑，延長期間寫入 pid 行：HANDED_OFF，不關分頁、不重開', t => {
  const { coordinator, log, handoff } = fixture(t, { takeover: false, screen: BUSY, screenTakeover: 1 });
  const result = handoff();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron-skills-ac');
  const calls = readFileSync(log, 'utf8');
  assert.doesNotMatch(calls, /^terminal close /m);
  assert.equal((calls.match(/^terminal create /gm) || []).length, 1, calls);
  assert.match(readFileSync(coordinator, 'utf8'), /^pid 99 /);
});

// 審查 P2：讀畫面要花時間（最多一個步驟上限），新 session 可能在這段期間登記；用讀畫面前的「沒登記」關分頁，會關掉剛接手的 coordinator。
for (const [name, options] of [['第一次讀畫面時（畫面閒置）', { screen: IDLE, screenTakeover: 1 }], ['延長後重讀畫面時', { screen: BUSY, screenTakeover: 2 }]]) {
  test(`${name}新 session 才登記：HANDED_OFF，不關分頁`, t => {
    const { log, sessions, handoff } = fixture(t, { takeover: false, ...options });
    const result = handoff();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron-skills-ac');
    assert.doesNotMatch(readFileSync(log, 'utf8'), /^terminal close /m);
    assert.match(readFileSync(sessions, 'utf8'), /→ terminal term_pilot /);
  });
}

test('畫面在跑、延長後仍沒登記：STOP pid-timeout <handle> screen <尾巴>，讀完畫面才關分頁', t => {
  const { coordinator, original, log, handoff } = fixture(t, { takeover: false, screen: BUSY });
  const result = handoff();
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP pid-timeout term_pilot screen ╭──────────────────────╮ ⏎ │ > /loop /issue-pilot │'
    + ' ⏎ ✳ Fiddle-faddling… (1m 32s · ↓ 1.2k tokens) ⏎ ⎿ Running node scripts/pilot-register.mjs ⏎ esc to interrupt');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  assert.equal(screenReads(calls), 2, calls);
  assert.ok(calls.lastIndexOf('terminal read --terminal term_pilot --screen') < calls.indexOf('terminal close --terminal term_pilot'), calls);
});

test('畫面不是在跑（閒置提示列）：不延長，STOP pid-timeout 附尾巴並關分頁', t => {
  const { log, handoff } = fixture(t, { takeover: false, screen: IDLE });
  const result = handoff();
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP pid-timeout term_pilot screen ● 讀 coordinator 檔失敗 ⏎ │ ❯ │ ⏎ ? for shortcuts');
  const calls = readFileSync(log, 'utf8');
  assert.equal(screenReads(calls), 1, calls);
  assert.match(calls, /^terminal close --terminal term_pilot --json$/m);
});

for (const [name, options] of [['失敗', { readFails: true }], ['逾時', { readHangs: true }]]) {
  test(`讀畫面${name}：STOP pid-timeout <handle> screen unavailable，不延長，之後關分頁`, t => {
    const { coordinator, original, log, handoff } = fixture(t, { takeover: false, ...options });
    const result = handoff('42', { PILOT_HANDOFF_STEP_MS: '1000' });
    assert.equal(result.status, 4, result.stderr);
    assert.equal(result.stdout.trim().split('\n').pop(), 'STOP pid-timeout term_pilot screen unavailable');
    assert.equal(readFileSync(coordinator, 'utf8'), original);
    const calls = readFileSync(log, 'utf8');
    assert.equal(screenReads(calls), 1, calls);
    assert.ok(calls.indexOf('terminal read --terminal term_pilot --screen') < calls.indexOf('terminal close --terminal term_pilot'), calls);
  });
}

// 審查 r2 P2：逾時時離總預算不遠，讀畫面若照步驟上限卡住，預算先到、原因被蓋成 STOP timeout，pid-timeout 的診斷就丟了；讀畫面以剩餘預算為上限。
test('等滿 WAIT_MS 時剩餘預算不夠讀完畫面：仍印 STOP pid-timeout <handle> screen unavailable，不變成 STOP timeout', t => {
  const { coordinator, original, log, handoff } = fixture(t, { takeover: false, readHangs: true });
  const result = handoff('42', { PILOT_HANDOFF_STEP_MS: '60000', PILOT_HANDOFF_BUDGET_MS: '8000', PILOT_HANDOFF_WAIT_MS: '1500' });
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP pid-timeout term_pilot screen unavailable');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.match(readFileSync(log, 'utf8'), /^terminal close --terminal term_pilot --json$/m);
});

test('screenTail：取最後 5 行非空行、行內空白壓成一格、以 ⏎ 連接、截到 200 字元；空畫面是 unavailable', async () => {
  const { screenTail } = await import(script);
  assert.equal(screenTail(['a', '', 'b   c', '  ', 'd', 'e', 'f', 'g  ']), 'b c ⏎ d ⏎ e ⏎ f ⏎ g');
  assert.equal(screenTail(['x'.repeat(300)]).length, 200);
  assert.equal(screenTail(['', '  ']), 'unavailable');
  assert.equal(screenTail(['a\nb']), 'a ⏎ b');
});

// 真實發生過的錯：腳本一路同步等到底，最壞約 15 分鐘，超過 Bash 工具 600 秒上限；被殺時 coordinator 停在 handoff 行，不還原也不印 STOP。
test('總時間超過上限（新 session 一直沒寫 pid 行）：STOP timeout、還原 coordinator 檔、關掉新開的分頁', t => {
  const { coordinator, original, log, handoff } = fixture(t, { takeover: false });
  const result = handoff('42', { PILOT_HANDOFF_WAIT_MS: '600000', PILOT_HANDOFF_BUDGET_MS: '1500' });
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP timeout');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.match(readFileSync(log, 'utf8'), /^terminal close --terminal term_pilot --json$/m);
});

test('等 TUI 時 Orca 卡住：預算到了殺掉它、STOP timeout、還原並關掉分頁', t => {
  const { coordinator, original, log, handoff } = fixture(t, { waitHangs: true });
  const result = handoff('42', { SESSION_TUI_WAIT_MS: '120000', PILOT_HANDOFF_BUDGET_MS: '1500' });
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP timeout');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.match(readFileSync(log, 'utf8'), /^terminal close --terminal term_pilot --json$/m);
});

// 中止若殺掉進行中的 create，Orca 可能已開好分頁卻沒回 handle，分頁就關不掉、一直跑著 claude。
test('預算在 terminal create 進行中用完：等 create 回來再關掉分頁、STOP timeout', t => {
  const { coordinator, original, log, handoff } = fixture(t, { createDelayMs: 1000 });
  const result = handoff('42', { PILOT_HANDOFF_BUDGET_MS: '300' });
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP timeout');
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.match(readFileSync(log, 'utf8'), /^terminal close --terminal term_pilot --json$/m);
});

// #535 真實發生過（investing 連續三次交接失敗）：`terminal wait` 逾時時 Orca CLI 回 { ok: false, error: { code: 'timeout' } }，不是 satisfied: false；
// 舊碼把它當 Orca 錯誤，第一輪就 STOP orca timeout：第二輪沒機會跑，STOP 也看不出是哪一步。
test('terminal wait 第一輪回 timeout 錯誤碼：當作未就緒再等一輪，照常 HANDED_OFF', t => {
  const { handoff } = fixture(t, { waitTimeouts: 1 });
  const result = handoff();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^HANDED_OFF term_pilot\b/);
});

test('terminal wait 兩輪都回 timeout 錯誤碼：STOP tui-timeout，關分頁前先在 stderr 附畫面尾巴，還原並關掉分頁（#536）', t => {
  const { coordinator, original, log, handoff } = fixture(t, { waitTimeouts: 2 });
  const result = handoff();
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'STOP tui-timeout term_pilot');
  assert.match(result.stderr, /^SCREEN_TAIL term_pilot$/m);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  assert.ok(calls.indexOf('terminal read --terminal term_pilot --screen') < calls.indexOf('terminal close --terminal term_pilot'), calls);
});

test('某個 Orca 步驟逾時（terminal list 卡住超過步驟上限）：STOP 帶出步驟名稱與已花時間、還原 coordinator 檔', t => {
  const { coordinator, original, handoff } = fixture(t, { listHangs: true });
  const result = handoff('42', { PILOT_HANDOFF_STEP_MS: '300' });
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stdout.trim().split('\n').pop(), /^STOP orca timeout terminal list \d+ms$/);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
});

// 真實發生過的錯：每步寫死 10 秒，WSL 上 `terminal create` 常超過 10 秒，handoff 第一步就 STOP create The operation was aborted。
test('terminal create 花 15 秒：預設上限內，照常 HANDED_OFF', t => {
  const { handoff } = fixture(t, { createDelayMs: 15000 });
  const result = handoff();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), 'HANDED_OFF term_pilot name ron-skills-ac');
});

// #22 審查 P3：create 逾時被殺時 Orca 可能已開好分頁卻沒回 handle；從 `terminal list` 找回來關掉。
// 只關 create 之後才出現、標題相符的分頁：同名的既有分頁（現任 coordinator）和標題不同的新分頁都不碰，後者列在 STOP 原因裡。
test('terminal create 超過上限：STOP create、還原 coordinator 檔、關掉用標題找到的新分頁', t => {
  const { repo, coordinator, original, log, handoff } = fixture(t, { createDelayMs: 2000 });
  const result = handoff('42', { PILOT_HANDOFF_CREATE_MS: '300' });
  assert.equal(result.status, 4, result.stderr);
  const last = result.stdout.trim().split('\n').pop();
  assert.match(last, /^STOP create /);
  assert.match(last, /term_other/);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  const calls = readFileSync(log, 'utf8');
  // create 行程可能在寫 log 前就被殺（高負載），只要求快照在最前面（#185）。
  assert.ok(calls.startsWith(`terminal list --worktree path:${repo} --json\n`), calls);
  assert.match(calls, /^terminal close --terminal term_pilot --json$/m);
  assert.doesNotMatch(calls, /^terminal close --terminal term_(current|other) /m);
});

// 審查 P2：create 被殺時 Orca 可能還在建分頁，list 看不到；什麼都沒關時 STOP 原因仍要提醒人去確認，分頁才不會無聲地留著。
test('terminal create 超過上限、list 還看不到分頁：STOP create 附上請人確認的提醒', t => {
  const { coordinator, original, log, handoff } = fixture(t, { createDelayMs: 2000, orphanLate: true });
  const result = handoff('42', { PILOT_HANDOFF_CREATE_MS: '300' });
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stdout.trim().split('\n').pop(), /^STOP create .*請確認有沒有留下標題 處理中｜\[維運\] issue-pilot coordinator 或剛由 create 開出的分頁/);
  assert.equal(readFileSync(coordinator, 'utf8'), original);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /^terminal close /m);
});

for (const name of ['SIGTERM', 'SIGINT']) {
  test(`等新 session 時收到 ${name}：STOP signal ${name}、還原 coordinator 檔、關掉新開的分頁`, async t => {
    const { coordinator, original, log, start } = fixture(t, { takeover: false });
    const child = start({ PILOT_HANDOFF_WAIT_MS: '600000' });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    const deadline = Date.now() + 10000;
    while (!existsSync(log + '.sent')) {
      assert.ok(Date.now() < deadline, '10 秒內沒有送出');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    child.kill(name);
    const [status] = await once(child, 'exit');
    assert.equal(status, 4);
    assert.equal(stdout.trim().split('\n').pop(), `STOP signal ${name}`);
    assert.equal(readFileSync(coordinator, 'utf8'), original);
    assert.match(readFileSync(log, 'utf8'), /^terminal close --terminal term_pilot --json$/m);
  });
}

// 驗證輪 P2：讀畫面時收到訊號，中止不能被讀畫面吞掉、接著因重讀到 pid 行就回 HANDED_OFF；照等待中收到訊號的原路 STOP signal。
test('讀畫面時收到 SIGTERM（新 session 同時登記）：仍是 STOP signal SIGTERM，不附加 sessions.md', async t => {
  const { coordinator, sessions, log, start } = fixture(t, { takeover: false, readHangs: true });
  const child = start({ PILOT_HANDOFF_STEP_MS: '60000' });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const deadline = Date.now() + 10000;
  while (!/--screen/.test(readFileSync(log, 'utf8'))) {
    assert.ok(Date.now() < deadline, '10 秒內沒有讀畫面');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  writeFileSync(coordinator, 'pid 99   loop yes   since 2026-10-30T15:00:00+08:00   name ron-skills-ac\n');
  child.kill('SIGTERM');
  const [status] = await once(child, 'exit');
  assert.equal(status, 4);
  assert.equal(stdout.trim().split('\n').pop(), 'STOP signal SIGTERM');
  assert.equal(existsSync(sessions), false);
  assert.match(readFileSync(coordinator, 'utf8'), /^pid 99 /, '已登記的 pid 行不被還原蓋掉');
});

test('用法錯誤 exit 2', t => {
  const { repo } = fixture(t);
  const run = args => spawnSync('node', [script, ...args], { cwd: repo, encoding: 'utf8', env: { ...env, ORCA_CLI_COMMAND: 'x' } });
  assert.equal(run(['--session', SESSION]).status, 2);
  assert.equal(run(['--session', SESSION, '--pid', 'abc', '--reason', 'x']).status, 2);
  assert.equal(run(['--session', SESSION, '--pid', '42', '--reason', 'x', '--to']).status, 2);
  assert.equal(run(['--session', SESSION, '--pid', '42', '--reason', 'x', '--held-check']).status, 2);
});
