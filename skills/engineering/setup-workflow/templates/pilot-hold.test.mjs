// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-hold.mjs', import.meta.url));
const checkout = t => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-hold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const run = (dir, ...args) => spawnSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'sess-1' } });
const hold = dir => join(dir, '.scratch/pilot/hold');

test('沒有 hold：show 印 NO_HOLD，exit 0', t => {
  const result = run(checkout(t), 'show');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'NO_HOLD\n');
});

test('set 寫一行 JSON {since,reason,session}，reason 照原文跳脫；show 印出原因', t => {
  const dir = checkout(t);
  const set = run(dir, 'set', '等 "#27" 合入');
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout, 'HOLD_SET\n');
  const text = readFileSync(hold(dir), 'utf8');
  assert.match(text, /^\{.*\}\n$/);
  const value = JSON.parse(text);
  assert.deepEqual(Object.keys(value), ['since', 'reason', 'session']);
  assert.equal(value.reason, '等 "#27" 合入');
  assert.equal(value.session, 'sess-1');
  assert.match(value.since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([+-]\d\d:\d\d|Z)$/);
  assert.equal(run(dir, 'show').stdout, `HOLD ${value.since}   等 "#27" 合入\n`);
});

test('舊的空檔與壞掉的內容仍是 hold，只是沒有原因', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(hold(dir), '');
  assert.equal(run(dir, 'show').stdout, 'HOLD (no reason)\n');
  writeFileSync(hold(dir), 'not json');
  assert.equal(run(dir, 'show').stdout, 'HOLD (no reason)\n');
  writeFileSync(hold(dir), '{"reason":"手寫的"}');
  assert.equal(run(dir, 'show').stdout, 'HOLD (no since)   手寫的\n');
});

test('clear 刪掉 hold 印 HOLD_CLEARED；本來就沒有時印 NO_HOLD', t => {
  const dir = checkout(t);
  run(dir, 'set', 'x');
  assert.equal(run(dir, 'clear').stdout, 'HOLD_CLEARED\n');
  assert.ok(!existsSync(hold(dir)));
  const again = run(dir, 'clear');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, 'NO_HOLD\n');
});

test('用法錯誤：exit 2', t => {
  const dir = checkout(t);
  assert.equal(run(dir, 'set').status, 2);
  assert.equal(run(dir, 'bogus').status, 2);
  // show 以三個空白分欄，reason 有三個空白或換行就分不出欄位。
  assert.equal(run(dir, 'set', 'a   b').status, 2);
  assert.equal(run(dir, 'set', 'a\nb').status, 2);
  assert.equal(spawnSync('node', [SCRIPT], { encoding: 'utf8' }).status, 2);
});

// #379（#330 第 3 項）：main 暫停推送期間 Probe 每 tick 印所有 NOT_IN_MAIN／RESUME_PUSH；set-main 寫旗標，Probe 收成一行 MAIN_PAUSED。
const mainPaused = dir => join(dir, '.scratch/pilot/main-paused');

test('set-main 寫一行 JSON {since,reason,until,session}，印 MAIN_PAUSE_SET；clear-main 刪掉', t => {
  const dir = checkout(t);
  const set = run(dir, 'set-main', '等 #246 過渡期', '--until', '2999-12-01');
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout, 'MAIN_PAUSE_SET\n');
  const text = readFileSync(mainPaused(dir), 'utf8');
  assert.match(text, /^\{.*\}\n$/);
  const value = JSON.parse(text);
  assert.deepEqual(Object.keys(value), ['since', 'reason', 'until', 'session']);
  assert.equal(value.reason, '等 #246 過渡期');
  assert.equal(value.until, '2999-12-01');
  assert.equal(value.session, 'sess-1');
  // hold 是另一個旗標，不受影響。
  assert.ok(!existsSync(hold(dir)));
  assert.equal(run(dir, 'clear-main').stdout, 'MAIN_PAUSE_CLEARED\n');
  assert.ok(!existsSync(mainPaused(dir)));
  const again = run(dir, 'clear-main');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, 'NO_MAIN_PAUSE\n');
});

test('set-main 用法錯誤：沒有 --until、日期格式不對或不存在、已過期、reason 有三個空白：exit 2，不寫檔', t => {
  const dir = checkout(t);
  for (const args of [
    ['set-main', 'x'],
    ['set-main', 'x', '--until'],
    ['set-main', 'x', '--until', '2999/12/01'],
    ['set-main', 'x', '--until', '2999-02-30'],
    ['set-main', 'x', '--until', '2000-01-01'],
    ['set-main', 'a   b', '--until', '2999-12-01'],
    ['set-main', '--until', '2999-12-01'],
    ['clear-main', 'x'],
  ]) assert.equal(run(dir, ...args).status, 2, args.join(' '));
  assert.ok(!existsSync(mainPaused(dir)));
});

// #724（#720-A）：owner 暫停 pilot 沒有指令；pause 是 hold 的超集，寫同一個 hold 檔（kind pause、by），sessions.md 附加不代表退役的 pause 行。
const sessions = dir => join(dir, '.scratch/pilot/sessions.md');
const BATCH = [
  '# batch 701', 'current: dispatched 2026-11-27T10:00:00+08:00', 'integration: pilot/integration @ abc1234', '',
  '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |', '|---|---|---|---|---|---|---|---|',
  '| 701 | issue/701-x | /wt/issue-701 | term_1 | 2026-11-27T10:00:00+08:00 | 60 | running | |',
  '| 702 | issue/702-y | /wt/issue-702 | term_2 | 2026-11-27T10:00:00+08:00 | 60 | done | 0123456789abcdef0123456789abcdef01234567 |', '',
].join('\n');
const ADAPTER = '# adapter\n\n## Pilot\n\n見 [pilot-exceptions.md](pilot-exceptions.md)。\n\n## Other\n';
const withAdapter = (dir, line = '`Resume by: owner, bot, watcher`') => {
  mkdirSync(join(dir, 'docs/agents'), { recursive: true });
  writeFileSync(join(dir, 'docs/agents/issue-run.md'), ADAPTER);
  writeFileSync(join(dir, 'docs/agents/pilot-exceptions.md'), `- **Hold flag.** 白名單 ${line}。\n`);
};

test('pause 寫 kind pause 與 by 的 hold、附加 sessions.md pause 行、印各 batch／worker 停點摘要（#724）', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(sessions(dir), '2026-11-27T09:00:00+08:00   session sess-1   pid 123   coord-1\n');
  writeFileSync(join(dir, '.scratch/pilot/batch-701.md'), BATCH);
  writeFileSync(join(dir, '.scratch/pilot/batch-650.md'), BATCH.replace('# batch 701', '# batch 650').replace(/^current: .*$/m, 'current: closed'));
  const result = run(dir, 'pause', 'owner 要先看 retro 1127a', '--by', 'owner');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n'), [
    'PAUSE_SET',
    'PAUSE_BATCH 701 dispatched 2026-11-27T10:00:00+08:00',
    'PAUSE_WORKER 701 701 running - /wt/issue-701',
    'PAUSE_WORKER 701 702 done 0123456789abcdef0123456789abcdef01234567 /wt/issue-702',
    '',
  ]);
  const value = JSON.parse(readFileSync(hold(dir), 'utf8'));
  assert.deepEqual(Object.keys(value), ['since', 'reason', 'session', 'kind', 'by']);
  assert.equal(value.kind, 'pause');
  assert.equal(value.by, 'owner');
  assert.equal(value.reason, 'owner 要先看 retro 1127a');
  const lines = readFileSync(sessions(dir), 'utf8').split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^\d{4}-\d\d-\d\dT[\d:]+([+-]\d\d:\d\d|Z)   pause session sess-1   reason owner 要先看 retro 1127a   by owner$/);
  assert.equal(run(dir, 'show').stdout, `PAUSED ${value.since}   owner 要先看 retro 1127a   by owner\n`);
});

test('pause 用法錯誤：沒有 --by、by 不是一個詞、reason 有三個空白：exit 2，不寫檔（#724）', t => {
  const dir = checkout(t);
  for (const args of [
    ['pause', 'x'],
    ['pause', 'x', '--by'],
    ['pause', 'x', '--by', 'a b'],
    ['pause', 'a   b', '--by', 'owner'],
    ['pause', '--by', 'owner'],
  ]) assert.equal(run(dir, ...args).status, 2, args.join(' '));
  assert.ok(!existsSync(hold(dir)));
  assert.ok(!existsSync(sessions(dir)));
});

test('resume --by 不在 adapter 白名單（含 coordinator 自己）時 exit 4、hold 不動；在白名單時清 hold 並附加 resume 行（#724）', t => {
  const dir = checkout(t);
  withAdapter(dir);
  run(dir, 'pause', '暫停', '--by', 'owner');
  for (const by of ['coordinator', 'someone']) {
    const refused = run(dir, 'resume', '--by', by);
    assert.equal(refused.status, 4, by);
    assert.equal(refused.stdout, `STOP resume-by ${by} allowed owner,bot,watcher\n`);
    assert.ok(existsSync(hold(dir)));
  }
  const resumed = run(dir, 'resume', '--by', 'bot');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.stdout, 'RESUMED\n');
  assert.ok(!existsSync(hold(dir)));
  const lines = readFileSync(sessions(dir), 'utf8').trimEnd().split('\n');
  assert.match(lines.at(-2), /   pause session sess-1   reason 暫停   by owner$/);
  assert.match(lines.at(-1), /^\S+   resume session sess-1   by bot$/);
});

test('adapter 沒有 Resume by 行時白名單只有 owner（#724）', t => {
  const dir = checkout(t);
  run(dir, 'pause', '暫停', '--by', 'owner');
  assert.equal(run(dir, 'resume', '--by', 'bot').status, 4);
  assert.equal(run(dir, 'resume', '--by', 'owner').stdout, 'RESUMED\n');
});

test('resume：沒有 hold 印 NO_HOLD、一般 hold 印 NOT_PAUSED，都 exit 0、不動檔（#724）', t => {
  const dir = checkout(t);
  assert.equal(run(dir, 'resume', '--by', 'owner').stdout, 'NO_HOLD\n');
  run(dir, 'set', '等 #27');
  const plain = run(dir, 'resume', '--by', 'owner');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, 'NOT_PAUSED\n');
  assert.ok(existsSync(hold(dir)));
  assert.ok(!existsSync(sessions(dir)));
  assert.equal(run(dir, 'resume').status, 2);
});

test('clear 也能清 pause，並附加 by clear 的 resume 行；一般 hold 的 clear 不寫 sessions.md（#724）', t => {
  const dir = checkout(t);
  run(dir, 'pause', '暫停', '--by', 'owner');
  assert.equal(run(dir, 'clear').stdout, 'HOLD_CLEARED\n');
  assert.ok(!existsSync(hold(dir)));
  assert.match(readFileSync(sessions(dir), 'utf8').trimEnd().split('\n').at(-1), /^\S+   resume session sess-1   by clear$/);
  const other = checkout(t);
  run(other, 'set', 'x');
  run(other, 'clear');
  assert.ok(!existsSync(sessions(other)));
});
