// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-decision.mjs', import.meta.url));
const HEADER = '| time | decision | reason | evidence | result |\n|---|---|---|---|---|\n';
const checkout = t => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-decision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  return dir;
};
// 測試本身可能跑在 Claude Code 的 Bash 底下：先拿掉 session 相關變數，task id 檢查只在測試明確給 env 時才跑。
const { CLAUDE_CODE_SESSION_ID: _session, CLAUDE_CODE_TMPDIR: _tmp, ...BARE_ENV } = process.env;
const runEnv = (env, dir, ...args) => spawnSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8', env: { ...BARE_ENV, ...env } });
const run = (dir, ...args) => runEnv({}, dir, ...args);
const file = dir => join(dir, '.scratch/pilot/decisions.md');
const add = (dir, extra = []) => run(dir, '--time', '2026-10-31T06:00:00+08:00', '--decision', '派出 batch 56', '--reason', 'pool 最小', '--evidence', '.scratch/pilot/batch-56.md', '--result', 'ok', ...extra);

test('沒有檔案：建出 # Decisions 標題與表頭，附加一列，印 DECISION <time>', t => {
  const dir = checkout(t);
  const result = add(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'DECISION 2026-10-31T06:00:00+08:00\n');
  assert.equal(readFileSync(file(dir), 'utf8'), `# Decisions\n\n${HEADER}| 2026-10-31T06:00:00+08:00 | 派出 batch 56 | pool 最小 | .scratch/pilot/batch-56.md | ok |\n`);
});

test('既有檔案只附加一列；檔尾沒有換行時先補', t => {
  const dir = checkout(t);
  writeFileSync(file(dir), `# Decisions\n\n${HEADER}| a | b | c | d | e |`);
  assert.equal(add(dir).status, 0);
  assert.equal(readFileSync(file(dir), 'utf8'), `# Decisions\n\n${HEADER}| a | b | c | d | e |\n| 2026-10-31T06:00:00+08:00 | 派出 batch 56 | pool 最小 | .scratch/pilot/batch-56.md | ok |\n`);
});

test('沒給 --time 用現在時間（帶時差）', t => {
  const dir = checkout(t);
  const result = run(dir, '--decision', 'd', '--reason', 'r', '--evidence', 'e', '--result', 'ok');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^DECISION \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d\n$/);
});

test('欄位含 | 或換行、缺欄位：exit 2，不寫檔', t => {
  const dir = checkout(t);
  assert.equal(add(dir, ['--reason', 'a | b']).status, 2);
  assert.equal(add(dir, ['--result', 'a\nb']).status, 2);
  assert.equal(run(dir, '--decision', 'd').status, 2);
  assert.equal(add(dir, ['--time', 'yesterday']).status, 2);
  assert.throws(() => readFileSync(file(dir)));
});

// pilot-unbare.sh 在檔案不存在時只附加列，表格前就沒有標題與表頭；空行也會把表格切成兩段。
test('--repair 補上標題與表頭、移除表格中間的空行與重複表頭，印 REPAIRED', t => {
  const dir = checkout(t);
  writeFileSync(file(dir), `| a | 還原 core.bare | b | c | d |\n\n${HEADER}| e | f | g | h | i |\n`);
  const result = run(dir, '--repair');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'REPAIRED\n');
  assert.equal(readFileSync(file(dir), 'utf8'), `# Decisions\n\n${HEADER}| a | 還原 core.bare | b | c | d |\n| e | f | g | h | i |\n`);
  assert.equal(run(dir, '--repair').stdout, 'OK\n');
});

test('--repair 認得手寫的 `| --- |` 分隔列與多空白的表頭，換成標準表頭', t => {
  const dir = checkout(t);
  writeFileSync(file(dir), '# Decisions\n\n|  time | decision | reason | evidence | result |\n| --- | --- | --- | --- | --- |\n| a | b | c | d | e |\n');
  assert.equal(run(dir, '--repair').stdout, 'REPAIRED\n');
  assert.equal(readFileSync(file(dir), 'utf8'), `# Decisions\n\n${HEADER}| a | b | c | d | e |\n`);
});

test('--repair 遇到不存在的檔案：印 OK、不建檔', t => {
  const dir = checkout(t);
  assert.equal(run(dir, '--repair').stdout, 'OK\n');
  assert.throws(() => readFileSync(file(dir)));
});

test('--repair 遇到不是表格列或欄數不對的行：印 MALFORMED <行號> <行>、exit 1、不改檔', t => {
  const dir = checkout(t);
  const text = `# Decisions\n\n${HEADER}| a | b | c | d | e |\n隨手寫的備註\n| x | y |\n`;
  writeFileSync(file(dir), text);
  const result = run(dir, '--repair');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'MALFORMED 6 隨手寫的備註\nMALFORMED 7 | x | y |\n');
  assert.equal(readFileSync(file(dir), 'utf8'), text);
});

// task id 檢查（#863）。fixture 是 decisions.md 的真實列（專案名稱換成 repo，正本不帶專案字樣）：#863 那列寫了猜的 bv4w1qx3s（真的是 bxhmu1g1c），#823 那列寫了 bxpm（真的是 b83t2xjkq）。
const SESSION = '35d8912b-9501-4a60-ba43-7d71f2491370';
const OTHER_SESSION = '0aa5650b-0000-4000-8000-000000000000';
const PROJECT = '-work-repo';
const ROW_863 = id => ['--decision', 'Stage batch 857（fresh 重派後）', '--reason', 'WORKER 857 DONE，Probe 不再印 CONFLICT', '--evidence', '27dec39；STAGEABLE 857', '--result', `pilot-land 857 背景 ${id} 待回；合入後 HANDOFF 2/2 到期`];
const ROW_823 = id => ['--decision', 'triage #818 #819（bug、agent brief）並派出 batch 818', '--reason', 'idle wait WAKE POOL_TRIAGE 818 819；repo 名額 1，#819 等下一個名額', '--evidence', 'issuecomment-7439330623、7439331715；pilot-dispatch DISPATCHED 818 term_ca205725', '--result', `watcher ${id}（pilot-watch --batch 818）；#819 選延長等待一次、不做 PENDING_REGISTER；Stage 前先 sync-main（BEHIND_MAIN 3）`];
const CORRECTION_863 = ['--decision', '更正上一列的 task id', '--reason', '上一列和啟動放同一則訊息，id 是猜的（#823）', '--evidence', '啟動結果：Background ID bxhmu1g1c', '--result', 'pilot-land 857 背景 task id 是 bxhmu1g1c，不是 bv4w1qx3s'];
const ROW = result => ['--decision', 'd', '--reason', 'r', '--evidence', 'e', '--result', result];
// 假的 Claude Code 暫存樹 <tmp>/claude-<uid>/<專案>/<session>/tasks/<id>.output；本 session 的 tasks/ 一開始就有跑這支腳本的那次 Bash 的 output。
const tasks = t => {
  const tmp = mkdtempSync(join(realTmpdir(), 'pilot-decision-tmp-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const put = (ids, session = SESSION, project = PROJECT) => {
    const dir = join(tmp, `claude-${process.getuid()}`, project, session, 'tasks');
    mkdirSync(dir, { recursive: true });
    for (const id of ids) writeFileSync(join(dir, `${id}.output`), '');
  };
  put(['bdelkg9f2']);
  return { tmp, put, env: { CLAUDE_CODE_TMPDIR: tmp, CLAUDE_CODE_SESSION_ID: SESSION } };
};
const refused = (result, ...ids) => {
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, ids.map(id => `STOP task-id ${id} missing\n`).join(''));
};

test('#863 那列（猜的 bv4w1qx3s，沒有這個 task）：STOP task-id bv4w1qx3s missing、exit 4、不寫列', t => {
  const dir = checkout(t);
  const { env } = tasks(t);
  const result = runEnv(env, dir, ...ROW_863('bv4w1qx3s'));
  refused(result, 'bv4w1qx3s');
  assert.match(result.stderr, /--missing-ok bv4w1qx3s/);
  assert.throws(() => readFileSync(file(dir)));
  const text = `# Decisions\n\n${HEADER}| a | b | c | d | e |\n`;
  writeFileSync(file(dir), text);
  refused(runEnv(env, dir, ...ROW_863('bv4w1qx3s')), 'bv4w1qx3s');
  assert.equal(readFileSync(file(dir), 'utf8'), text);
});

test('#823 那列（watcher bxpm，長度不對的代號）：STOP task-id bxpm missing、exit 4、不寫列', t => {
  const dir = checkout(t);
  const { env } = tasks(t);
  refused(runEnv(env, dir, ...ROW_823('bxpm')), 'bxpm');
  assert.throws(() => readFileSync(file(dir)));
});

test('同樣兩列換成真的 id、tasks/ 底下有 <id>.output：照常寫入', t => {
  const dir = checkout(t);
  const { env, put } = tasks(t);
  put(['bxhmu1g1c', 'b83t2xjkq']);
  for (const row of [ROW_863('bxhmu1g1c'), ROW_823('b83t2xjkq')]) {
    const result = runEnv(env, dir, '--time', '2026-12-08T15:04:13+08:00', ...row);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, 'DECISION 2026-12-08T15:04:13+08:00\n');
  }
  const text = readFileSync(file(dir), 'utf8');
  assert.match(text, /pilot-land 857 背景 bxhmu1g1c 待回/);
  assert.match(text, /watcher b83t2xjkq（pilot-watch --batch 818）/);
});

test('真的 id 只在別的 session、別的專案目錄底下（交接後引用前任的 task）：照常寫入', t => {
  const dir = checkout(t);
  const { env, put } = tasks(t);
  put(['b83t2xjkq'], OTHER_SESSION);
  put(['bxhmu1g1c'], OTHER_SESSION, '-work-worktrees-repo-issue-857');
  assert.equal(runEnv(env, dir, ...ROW_863('bxhmu1g1c')).status, 0);
  assert.equal(runEnv(env, dir, ...ROW_823('b83t2xjkq')).status, 0);
});

test('不是 task id 的 token 不擋：commit SHA 片段、字加編號、一般英文字、路徑與檔名', t => {
  const dir = checkout(t);
  const { env } = tasks(t);
  for (const result of [
    'MERGED b1ed8188c；b1ed818 已推', // 只有 hex：SHA 片段
    '背景 b1ed8188c 的 push 還在跑',
    'Stage batch857x；watcher batch857x 待回', // 字加編號
    '背景 base64 解碼；task build2024',
    'bootstrap 完成、benchmark 未跑', // 9 個字母的一般英文字
    'watcher batch 725（push 結束後跑 pilot-close 724）；背景 bash 還在；task brief 已寫',
    '輸出 .scratch/pilot/bu1ld9x2z.out 與 docs/bq3yksnlp/x.md、origin/b3yto9eow、b9p4jr78q.mjs、pilot-b6nfe9lmz、b4z0135t6_x',
    'push 背景 task，輸出 .../tasks/<id>.output；batch 806 push task b7?',
  ]) {
    const run = runEnv(env, dir, ...ROW(result));
    assert.equal(run.status, 0, `${result}\n${run.stdout}${run.stderr}`);
  }
});

test('9 個字元的 id 不看前文；tasks/<id>.output 路徑裡的也算；每個查不到的 id 各印一行', t => {
  const dir = checkout(t);
  const { env, put, tmp } = tasks(t);
  put(['b62umacue']);
  refused(runEnv(env, dir, ...ROW('push 646 b1f9du8ni；sync-main b2mtop00v、b1f9du8ni')), 'b1f9du8ni', 'b2mtop00v');
  refused(runEnv(env, dir, ...ROW(`輸出 ${tmp}/claude-1001/${PROJECT}/${SESSION}/tasks/b5ef9jnrc.output`)), 'b5ef9jnrc');
  refused(runEnv(env, dir, ...ROW('Background ID bq7x、task id 是 bzzz9')), 'bq7x', 'bzzz9');
  assert.throws(() => readFileSync(file(dir)));
  assert.equal(runEnv(env, dir, ...ROW(`push 747 實際 task b62umacue，輸出 /tmp/claude-1001/${PROJECT}/${SESSION}/tasks/b62umacue.output`)).status, 0);
});

test('更正列刻意引用寫錯的 id：沒有 --missing-ok 被擋，每個 id 加一個 --missing-ok <id> 才寫入', t => {
  const dir = checkout(t);
  const { env, put } = tasks(t);
  put(['bxhmu1g1c']);
  refused(runEnv(env, dir, ...CORRECTION_863), 'bv4w1qx3s');
  assert.throws(() => readFileSync(file(dir)));
  const result = runEnv(env, dir, ...CORRECTION_863, '--missing-ok', 'bv4w1qx3s');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(readFileSync(file(dir), 'utf8'), /task id 是 bxhmu1g1c，不是 bv4w1qx3s \|\n$/);
  // 只放行點名的那個 id
  const both = ROW('上一列的 watcher bxpm 與背景 bkf8zfa6x 都是猜的，實際是 task bxhmu1g1c');
  refused(runEnv(env, dir, ...both, '--missing-ok', 'bkf8zfa6x'), 'bxpm');
  assert.equal(runEnv(env, dir, ...both, '--missing-ok', 'bkf8zfa6x', '--missing-ok', 'bxpm').status, 0);
  // #823 的更正列：bxpm 前面不是 cue 詞，長度也不是 9，不算自稱 task id，不必加旗標
  put(['b83t2xjkq']);
  assert.equal(runEnv(env, dir, '--decision', '更正上一列 watcher 代號', '--reason', '上一列寫成 bxpm，實際 task id 是 b83t2xjkq', '--evidence', 'pilot-watch --batch 818 背景 task b83t2xjkq', '--result', '—').status, 0);
});

test('--missing-ok 點名的 id 這一列沒有、或它的 output 找得到：exit 2，不寫列', t => {
  const dir = checkout(t);
  const { env, put } = tasks(t);
  put(['bxhmu1g1c']);
  assert.equal(runEnv(env, dir, ...ROW_863('bxhmu1g1c'), '--missing-ok', 'bxhmu1g1c').status, 2);
  assert.equal(runEnv(env, dir, ...ROW_863('bxhmu1g1c'), '--missing-ok', 'bv4w1qx3s').status, 2);
  assert.equal(runEnv(env, dir, ...ROW_863('bxhmu1g1c'), '--missing-ok').status, 2);
  assert.throws(() => readFileSync(file(dir)));
});

test('找不到本 session 的 tasks 目錄就不檢查：沒有 CLAUDE_CODE_SESSION_ID、暫存根目錄不存在、本 session 沒有 tasks/', t => {
  const dir = checkout(t);
  const { env, tmp, put } = tasks(t);
  put(['b83t2xjkq'], OTHER_SESSION);
  for (const skipped of [
    { CLAUDE_CODE_TMPDIR: tmp },
    { ...env, CLAUDE_CODE_TMPDIR: join(tmp, 'absent') },
    { ...env, CLAUDE_CODE_SESSION_ID: 'ffffffff-0000-4000-8000-000000000000' },
  ]) {
    const result = runEnv(skipped, dir, ...ROW_863('bv4w1qx3s'));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^DECISION /);
    // 不檢查時 --missing-ok 也不驗
    assert.equal(runEnv(skipped, dir, ...ROW_863('bv4w1qx3s'), '--missing-ok', 'bv4w1qx3s').status, 0);
  }
  assert.equal(readFileSync(file(dir), 'utf8').match(/bv4w1qx3s/g).length, 6);
});

test('--repair 不檢查 task id：既有列有查不到的 id 也照樣整理', t => {
  const dir = checkout(t);
  const { env } = tasks(t);
  const row = '| 2026-12-08T15:04:13+08:00 | Stage batch 857 | r | e | pilot-land 857 背景 bv4w1qx3s 待回 |';
  writeFileSync(file(dir), `${row}\n`);
  const result = runEnv(env, dir, '--repair');
  assert.equal(result.stdout, 'REPAIRED\n');
  assert.equal(readFileSync(file(dir), 'utf8'), `# Decisions\n\n${HEADER}${row}\n`);
  assert.equal(runEnv(env, dir, '--repair').stdout, 'OK\n');
});
