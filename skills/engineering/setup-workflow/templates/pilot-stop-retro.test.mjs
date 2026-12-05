// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lastResult, recheck, reserve, transcriptDir } from './pilot-stop-retro.mjs';
import { FAST, orcaReplySource } from './test/fake-orca.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-stop-retro.mjs', import.meta.url));
const BATCH = fileURLToPath(new URL('./pilot-batch.mjs', import.meta.url));
const SID = '1a2b3c4d-0000-4000-8000-000000000001';
const OLD = '9f8e7d6c-0000-4000-8000-000000000002';
const HEADER = '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n';

/** transcript 的一行：assistant 的文字訊息。 */
const said = text => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

test('lastResult：取 assistant 文字裡最後一個 `DONE|STOP <n>` 行；別張單、user 訊息、行中段的不算', () => {
  const lines = [
    said('開工'),
    said('報告\nSTOP 515 decision 要人選'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'DONE 515 abc' } }),
    said('說明 `STOP 515 x` 只是引用\nDONE 516 abcdef0'),
    'not json',
  ].join('\n');
  assert.deepEqual(lastResult(lines, '515'), { kind: 'STOP', line: 'STOP 515 decision 要人選' });
  assert.equal(lastResult(said('DONE 5150 abc'), '515'), null);
  assert.deepEqual(lastResult([said('STOP 515 x'), said('DONE 515 abcdef0')].join('\n'), '515').kind, 'DONE');
});

test('transcriptDir：英數以外的字元都換成 -（Claude Code 專案目錄命名）', () => {
  assert.equal(transcriptDir('/home/u/orca/workspaces/my.repo/issue-515', '/cfg'), '/cfg/projects/-home-u-orca-workspaces-my-repo-issue-515');
});

/**
 * 暫存環境：coordinator checkout（issue-tracker.md 寫 gh、batch-<key>.md）、假 gh（回 issues，記錄參數）、假 Orca、CLAUDE_CONFIG_DIR。
 * `session(id, text, ageSeconds)` 在成員 worktree 的 transcript 目錄寫一個 jsonl。
 */
function fixture(t, { issues = [], ghFails = false, state = 'stop', tuiStuck = false, orcaLost = false, tracker = 'Issues 用 `gh issue` 管理。\n' } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'stop-retro-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'repo');
  const worktree = join(temp, 'workspaces/repo/issue-515');
  mkdirSync(join(checkout, 'docs/agents'), { recursive: true });
  mkdirSync(join(checkout, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(checkout, 'docs/agents/issue-tracker.md'), tracker);
  const row = `| 515 | issue/515-x | ${worktree} | term_515 | 2026-12-01T10:00:00+08:00 | 90m | ${state} | |`;
  writeFileSync(join(checkout, '.scratch/pilot/batch-515.md'), `# batch 515\ncurrent: dispatched 2026-12-01T10:00:00+08:00\nintegration: pilot/integration @ 370114b\n\n${HEADER}${row}\n`);
  const config = join(temp, 'claude');
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  const ghLog = join(temp, 'gh.log');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
require('fs').appendFileSync(${JSON.stringify(ghLog)}, process.argv.slice(2).join(' ') + '\\n');
if (${ghFails}) { console.error('HTTP 502'); process.exit(1); }
console.log(JSON.stringify(${JSON.stringify(issues)}));
`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'glab'), readFileSync(join(bin, 'gh'), 'utf8').replace('process.argv.slice(2).join', "'glab ' + process.argv.slice(2).join"));
  chmodSync(join(bin, 'glab'), 0o755);
  const log = join(temp, 'orca.log');
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env node
const fs = require('fs'); const [, b] = process.argv.slice(2); const arg = k => process.argv[process.argv.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
${orcaReplySource()}
if (b === 'create') reply('create', { terminal: { handle: 'term_retro' } });
else if (b === 'wait' && ${orcaLost}) fail('connection_lost');
else if (b === 'wait') reply('wait', { wait: { satisfied: ${!tuiStuck} } });
else if (b === 'send') { fs.writeFileSync(${JSON.stringify(log)} + '.sent', arg('--text')); reply('send', { send: { accepted: true } }); }
else if (b === 'read') reply('read', { terminal: { tail: [fs.existsSync(${JSON.stringify(log)} + '.sent') ? fs.readFileSync(${JSON.stringify(log)} + '.sent', 'utf8') : '❯'] } });
`);
  chmodSync(join(bin, 'orca'), 0o755);
  const env = {
    ...process.env, ...FAST, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: config, ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: '',
    TAB_STATE_DIR: join(temp, 'titles'), PILOT_WORKERS_LEDGER: join(temp, 'pilot-workers.tsv'), PILOT_MACHINE_WORKER_CAP: '4',
  };
  const node = (script, ...args) => spawnSync(process.execPath, [script, ...args], { cwd: checkout, encoding: 'utf8', env });
  const session = (id, text, ageSeconds = 0) => {
    const dir = transcriptDir(worktree, config);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, `${text}\n`);
    const at = (Date.now() - ageSeconds * 1000) / 1000;
    utimesSync(file, at, at);
  };
  const ghCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : '');
  const orcaCalls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  return { checkout, worktree, node, session, ghCalls, orcaCalls, sent: () => (existsSync(`${log}.sent`) ? readFileSync(`${log}.sent`, 'utf8') : null) };
}

// investing#420：worker 以 STOP 結束後 coordinator 直接結案，兩個 session 都沒跑 retro（#824）。
test('close-nochange 收 STOP 成員：印 STOP_RETRO（在 CLOSED_NOCHANGE 前）；照箭頭跑 --start 開分頁送 /retro <session id>', t => {
  const fx = fixture(t, { issues: [{ number: 9, title: 'retro 9f8e7d6c: 別的 session' }] });
  fx.session(OLD, said('DONE 515 abcdef0'), 600);
  fx.session(SID, said('卡住了\nSTOP 515 decision 要人選'), 60);
  const closed = fx.node(BATCH, fx.checkout, 'close-nochange', '515', '515');
  assert.equal(closed.status, 0, closed.stderr);
  const start = `node scripts/pilot-stop-retro.mjs ${fx.checkout} --start 515 ${SID}`;
  assert.equal(closed.stdout, `STOP_RETRO 515 ${SID} → ${start}\nCLOSED_NOCHANGE 515 515 closed\n`);
  assert.match(fx.ghCalls(), /issue list --state all --label retro-candidates .*--search retro 1a2b3c4d/);
  assert.equal(fx.orcaCalls(), '', '偵測不開分頁');
  const started = fx.node(SCRIPT, fx.checkout, '--start', '515', SID);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.stdout, 'STOP_RETRO_STARTED 515 term_retro\n');
  assert.match(fx.orcaCalls(), new RegExp(`terminal create --worktree path:${fx.checkout} --title \\S*retro-515`));
  assert.equal(fx.sent(), `/retro ${SID}`);
  // 分頁已開：重跑偵測與 --start 都不再開第二個。
  assert.equal(fx.node(SCRIPT, fx.checkout, fx.worktree, '515').stdout, `STOP_RETRO_SKIP 515 started ${SID}\n`);
  const again = fx.node(SCRIPT, fx.checkout, '--start', '515', SID);
  assert.equal(again.stdout, `STOP_RETRO_SKIP 515 started ${SID}\n`);
  assert.equal(fx.orcaCalls().split('\n').filter(line => line.startsWith('terminal create')).length, 1);
});

test('--start：分頁開了卻沒送出 /retro（tui-timeout）時不寫標記，START_FAILED 帶 handle，重跑偵測仍印 STOP_RETRO', t => {
  const fx = fixture(t, { tuiStuck: true });
  fx.session(SID, said('STOP 515 decision x'));
  const started = fx.node(SCRIPT, fx.checkout, '--start', '515', SID);
  assert.equal(started.status, 4, started.stderr);
  assert.equal(started.stdout, 'STOP_RETRO_START_FAILED 515 tui-timeout term_retro\n');
  assert.equal(fx.sent(), null);
  assert.equal(existsSync(join(fx.checkout, '.scratch/retro/stop-retro', SID)), false);
  assert.match(fx.node(SCRIPT, fx.checkout, fx.worktree, '515').stdout, new RegExp(`^STOP_RETRO 515 ${SID} → `));
});

test('--start：分頁開了才遇到 Orca 例外時，START_FAILED 行尾帶 handle、不寫標記', t => {
  const fx = fixture(t, { orcaLost: true });
  const started = fx.node(SCRIPT, fx.checkout, '--start', '515', SID);
  assert.equal(started.status, 4, started.stderr);
  assert.match(started.stdout, /^STOP_RETRO_START_FAILED 515 orca .*connection_lost.* term_retro\n$/);
  assert.equal(existsSync(join(fx.checkout, '.scratch/retro/stop-retro', SID)), false);
});

test('origin 與 tracker 不同種 host 時，tracker 查詢以 issue-tracker.md 的專案網址帶 --repo', t => {
  const fx = fixture(t, { tracker: 'Issues 用 `gh issue` 管理：https://github.com/acme/widgets 。\n' });
  spawnSync('git', ['init', '-q', fx.checkout]);
  spawnSync('git', ['-C', fx.checkout, 'remote', 'add', 'origin', 'http://192.168.200.202/acme/widgets.git']);
  fx.session(SID, said('STOP 515 decision x'));
  assert.match(fx.node(SCRIPT, fx.checkout, fx.worktree, '515').stdout, /^STOP_RETRO 515 /);
  assert.match(fx.ghCalls(), /^issue list --repo acme\/widgets --state all /m);
});

test('--start：開分頁前再查 tracker，已有候選時不開；另一個 --start 的預留還新時不開，過期的預留作廢', t => {
  const exists = fixture(t, { issues: [{ number: 838, title: 'retro 1a2b3c4d: x' }] });
  const skipped = exists.node(SCRIPT, exists.checkout, '--start', '515', SID);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(skipped.stdout, `STOP_RETRO_SKIP 515 retro-exists #838 ${SID}\n`);
  assert.equal(exists.orcaCalls(), '');
  const fx = fixture(t);
  const dir = join(fx.checkout, '.scratch/retro/stop-retro');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SID}.starting`), 'x\n');
  assert.equal(fx.node(SCRIPT, fx.checkout, '--start', '515', SID).stdout, `STOP_RETRO_SKIP 515 starting ${SID}\n`);
  assert.equal(fx.orcaCalls(), '');
  const old = (Date.now() - 20 * 60_000) / 1000;
  utimesSync(join(dir, `${SID}.starting`), old, old);
  assert.equal(fx.node(SCRIPT, fx.checkout, '--start', '515', SID).stdout, 'STOP_RETRO_STARTED 515 term_retro\n');
  assert.equal(existsSync(join(dir, `${SID}.starting`)), false);
  assert.equal(existsSync(join(dir, SID)), true);
});

test('recheck：結案前偵測的 session 已被較新的 DONE 取代時改印重新偵測的一行，否則原行照回', t => {
  const fx = fixture(t);
  fx.session(SID, said('STOP 515 decision x'), 600);
  const config = join(fx.checkout, '..', 'claude');
  const line = `STOP_RETRO 515 ${SID} → cmd`;
  assert.equal(recheck({ line, checkout: fx.checkout, worktree: fx.worktree, n: '515', configDir: config }), line);
  assert.equal(recheck({ line: 'STOP_RETRO_SKIP 515 tracker x', checkout: fx.checkout, worktree: fx.worktree, n: '515', configDir: config }), 'STOP_RETRO_SKIP 515 tracker x');
  fx.session(OLD, said('DONE 515 abcdef0'), 10);
  assert.equal(recheck({ line, checkout: fx.checkout, worktree: fx.worktree, n: '515', configDir: config }), `STOP_RETRO_SKIP 515 last-done ${OLD}`);
});

// 重派留言第 1 項：舊 STOP 已有候選（SKIP retro-exists），等鎖期間又出現沒有候選的新 STOP 時，結案不能沿用舊的 SKIP。
test('recheck：帶 session 的 SKIP 行（retro-exists、started、last-done）在較新的 STOP 出現時也重新偵測', t => {
  const fx = fixture(t);
  const config = join(fx.checkout, '..', 'claude');
  // recheck 在本行程裡查 tracker：用 fixture 的假 gh。
  const path = process.env.PATH;
  process.env.PATH = `${join(dirname(fx.checkout), 'bin')}:${path}`;
  t.after(() => { process.env.PATH = path; });
  fx.session(OLD, said('STOP 515 decision x'), 600);
  const args = { checkout: fx.checkout, worktree: fx.worktree, n: '515', configDir: config };
  const exists = `STOP_RETRO_SKIP 515 retro-exists #838 ${OLD}`;
  assert.equal(recheck({ line: exists, ...args }), exists, 'session 沒變時原行照回');
  fx.session(SID, said('STOP 515 decision y'), 10);
  assert.equal(recheck({ line: exists, ...args, checkoutArg: '/co' }), `STOP_RETRO 515 ${SID} → node scripts/pilot-stop-retro.mjs /co --start 515 ${SID}`);
  assert.match(recheck({ line: `STOP_RETRO_SKIP 515 started ${OLD}`, ...args }), new RegExp(`^STOP_RETRO 515 ${SID} `));
  assert.match(recheck({ line: `STOP_RETRO_SKIP 515 last-done ${OLD}`, ...args }), new RegExp(`^STOP_RETRO 515 ${SID} `));
  assert.equal(recheck({ line: 'STOP_RETRO_SKIP 515 tracker gh exit 1', ...args }), 'STOP_RETRO_SKIP 515 tracker gh exit 1', 'tracker 失敗不重查');
});

// review 第 1 輪：自架 GitLab 要帶完整專案網址（協定與連接埠），只帶 host/path 時 glab 會連到錯的端點（HOSTS.md）。
test('origin 是 GitHub、tracker 是自架 GitLab 時，glab -R 帶完整專案網址', t => {
  const fx = fixture(t, { tracker: 'Issues 用 `glab issue` 管理：http://192.168.200.202:8081/team/project 。\n' });
  spawnSync('git', ['init', '-q', fx.checkout]);
  spawnSync('git', ['-C', fx.checkout, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
  fx.session(SID, said('STOP 515 decision x'));
  assert.match(fx.node(SCRIPT, fx.checkout, fx.worktree, '515').stdout, /^STOP_RETRO 515 /);
  assert.match(fx.ghCalls(), /^glab issue list -R http:\/\/192\.168\.200\.202:8081\/team\/project --all /m);
});

// review 第 1 輪：回收過期預留不能有「暫時移走別人的預留」的空檔；回收要先拿 `.reclaim` 鎖，拿不到就不動。
test('reserve：另一個行程正在回收（.reclaim 鎖在）時不動過期預留、回 null', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'stop-retro-reclaim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const starting = join(dir, `${SID}.starting`);
  const now = new Date();
  writeFileSync(starting, 'old\n');
  const old = (now.getTime() - 20 * 60_000) / 1000;
  utimesSync(starting, old, old);
  writeFileSync(`${starting}.reclaim`, 'other\n');
  assert.equal(reserve(starting, now), null);
  assert.equal(readFileSync(starting, 'utf8'), 'old\n');
  rmSync(`${starting}.reclaim`);
  const mine = reserve(starting, now);
  assert.ok(mine, '回收鎖放開後就能回收');
  assert.equal(existsSync(`${starting}.reclaim`), false, '回收完放掉鎖');
  mine.release();
});

// 重派留言第 3 項：A 判定預留過期之後、回收之前，B 已回收並寫了新預留；A 不能刪掉 B 的。
test('reserve：回收過期預留時若已被換成新的，保留新的並回 false；釋放只刪自己的', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'stop-retro-reserve-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const starting = join(dir, `${SID}.starting`);
  const now = new Date();
  writeFileSync(starting, 'old\n');
  const old = (now.getTime() - 20 * 60_000) / 1000;
  utimesSync(starting, old, old);
  const raced = reserve(starting, now, { beforeReclaim: () => writeFileSync(starting, 'B\n') });
  assert.equal(raced, null);
  assert.equal(readFileSync(starting, 'utf8'), 'B\n', 'B 的新預留還在');
  rmSync(starting);
  const mine = reserve(starting, now);
  assert.equal(typeof mine?.release, 'function');
  writeFileSync(starting, 'C\n');
  mine.release();
  assert.equal(readFileSync(starting, 'utf8'), 'C\n', '別人的預留不刪');
  rmSync(starting);
  const again = reserve(starting, now);
  again.release();
  assert.equal(existsSync(starting), false);
});

test('箭頭指令：checkout 路徑含空白時加引號', t => {
  const fx = fixture(t);
  fx.session(SID, said('STOP 515 decision x'));
  const spaced = join(dirname(fx.checkout), 'my repo');
  symlinkSync(fx.checkout, spaced);
  const out = fx.node(SCRIPT, spaced, fx.worktree, '515').stdout;
  assert.equal(out, `STOP_RETRO 515 ${SID} → node scripts/pilot-stop-retro.mjs '${spaced}' --start 515 ${SID}\n`);
});

test('已有標題 retro <前 8 碼> 的 retro-candidates Issue（開著或已關）時不印 STOP_RETRO、不開分頁', t => {
  for (const state of ['OPEN', 'CLOSED']) {
    const fx = fixture(t, { issues: [{ number: 838, title: 'retro 1a2b3c4d: 停下前的經驗', state }] });
    fx.session(SID, said('STOP 515 decision x'));
    const closed = fx.node(BATCH, fx.checkout, 'close-nochange', '515', '515');
    assert.equal(closed.status, 0, closed.stderr);
    assert.equal(closed.stdout, `STOP_RETRO_SKIP 515 retro-exists #838 ${SID}\nCLOSED_NOCHANGE 515 515 closed\n`);
    assert.equal(fx.orcaCalls(), '');
  }
});

test('找不到 transcript 時印 STOP_RETRO_SKIP no-transcript，close-nochange 照原樣結案；沒有結果行、最後是 DONE、tracker 失敗也只印 SKIP', t => {
  const none = fixture(t);
  const closed = none.node(BATCH, none.checkout, 'close-nochange', '515', '515');
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(closed.stdout, 'STOP_RETRO_SKIP 515 no-transcript\nCLOSED_NOCHANGE 515 515 closed\n');
  assert.match(readFileSync(join(none.checkout, '.scratch/pilot/batch-515.md'), 'utf8'), /\| moved nochange \| \|/);
  assert.equal(none.ghCalls(), '', '沒有 STOP 就不查 tracker');

  const silent = fixture(t);
  silent.session(SID, said('還在想'));
  assert.equal(silent.node(SCRIPT, silent.checkout, silent.worktree, '515').stdout, 'STOP_RETRO_SKIP 515 no-result\n');

  // 人在 worktree 另開的 session 沒有結果行：不遮住較舊的 STOP。較新的 DONE 則表示已重派並做完。
  const human = fixture(t);
  human.session(SID, said('STOP 515 decision x'), 600);
  human.session(OLD, said('隨便看看'), 10);
  assert.equal(human.node(SCRIPT, human.checkout, human.worktree, '515').stdout.split(' ').slice(0, 3).join(' '), `STOP_RETRO 515 ${SID}`);
  const redone = fixture(t);
  redone.session(SID, said('STOP 515 decision x'), 600);
  redone.session(OLD, said('DONE 515 abcdef0'), 10);
  assert.equal(redone.node(SCRIPT, redone.checkout, redone.worktree, '515').stdout, `STOP_RETRO_SKIP 515 last-done ${OLD}\n`);

  const tracker = fixture(t, { ghFails: true });
  tracker.session(SID, said('STOP 515 decision x'));
  const failed = tracker.node(BATCH, tracker.checkout, 'close-nochange', '515', '515');
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stdout, /^STOP_RETRO_SKIP 515 tracker gh exit 1：HTTP 502\nCLOSED_NOCHANGE 515 515 closed\n$/);
});

test('close-nochange 的 done 成員與失敗的 close 都不偵測；--start 沒有 Orca 時 STOP_RETRO_START_FAILED、exit 4；用法錯誤 exit 2', t => {
  const done = fixture(t, { state: 'done' });
  done.session(SID, said('STOP 515 decision x'));
  assert.equal(done.node(BATCH, done.checkout, 'close-nochange', '515', '515').stdout, 'CLOSED_NOCHANGE 515 515 closed\n');
  assert.equal(done.ghCalls(), '');
  const running = fixture(t, { state: 'running' });
  running.session(SID, said('STOP 515 decision x'));
  const refused = running.node(BATCH, running.checkout, 'close-nochange', '515', '515');
  assert.equal(refused.status, 4);
  assert.equal(refused.stdout, 'STOP 515 state running\n');
  const fx = fixture(t);
  const noOrca = spawnSync(process.execPath, [SCRIPT, fx.checkout, '--start', '515', SID], { encoding: 'utf8', env: { ...process.env, ORCA_CLI_COMMAND: '' } });
  assert.equal(noOrca.status, 4);
  assert.match(noOrca.stdout, new RegExp(`^STOP_RETRO_START_FAILED 515 no-orca.*/retro ${SID}`));
  assert.equal(fx.node(SCRIPT, fx.checkout, '--start', '515', 'not-a-session').status, 2);
  assert.equal(fx.node(SCRIPT, fx.checkout).status, 2);
  assert.equal(fx.node(SCRIPT, fx.checkout, fx.worktree, 'x').status, 2);
});
