import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// #864：in flight 的 worker 全都是 probe 的 `WORKER <n> WAITING until <time>`（#849）時，Report and sleep 視同 nothing in flight，
// 走 1800 秒／Idle wait 分支，不再每 2400 秒空轉（investing#863：兩個 coordinator 各 13、6 次喚醒只跑 register＋probe）。
const skill = readFileSync(new URL('../skills/engineering/issue-pilot/SKILL.md', import.meta.url), 'utf8');
const step8 = skill.split('\n').find(line => line.startsWith('8. **Report and sleep.**')) ?? '';
const schedule = step8.slice(step8.indexOf('Schedule the next wake'));
const RULE = 'every `WORKER` line the probe prints is `WORKER <n> WAITING until <time>`';
const RUNNING_BRANCH = 'workers running → the background watcher wakes you';
const IDLE_BRANCH = 'nothing in flight → 1800 seconds';
// WAITING 規則本身：從條件到 workers running 分支之前
const rule = schedule.slice(schedule.indexOf(RULE), schedule.indexOf(RUNNING_BRANCH));

test('Report and sleep：worker 全是 WAITING until 時算 nothing in flight，引用 #849 的 probe 行', () => {
  assert.ok(step8.includes('Schedule the next wake'), '缺少排程句');
  assert.ok(schedule.includes(RULE), '缺少 WAITING 視同閒置的條件');
  assert.match(schedule, /#849/);
  assert.match(schedule, /counts as nothing in flight/);
});

test('Report and sleep：有 RUNNING／STUCK、待 Land 的 batch 或 regression 在跑時不適用', () => {
  assert.match(rule, /`RUNNING`/);
  assert.match(rule, /`STUCK`/);
  assert.match(rule, /no batch awaits Land/);
  assert.match(rule, /no regression is running/);
});

test('Report and sleep：照順序讀，WAITING 的判斷排在 workers running 與 nothing in flight 兩個分支之前', () => {
  for (const branch of [RUNNING_BRANCH, IDLE_BRANCH]) assert.ok(schedule.includes(branch), `缺少分支：${branch}`);
  assert.ok(schedule.indexOf(RULE) < schedule.indexOf(RUNNING_BRANCH), 'WAITING 的判斷要先於 workers running 分支');
  assert.ok(schedule.indexOf(RUNNING_BRANCH) < schedule.indexOf(IDLE_BRANCH));
});

test('Report and sleep：watcher 照舊在背景，worker 回報仍會喚醒', () => {
  assert.match(rule, /watcher stays in the background and still wakes you/);
});

test('Report and sleep：probe 印 ORCA_UNAVAILABLE（有 worker 讀不到）時不算全在 WAITING', () => {
  assert.match(rule, /no `ORCA_UNAVAILABLE` line/);
});

test('Report and sleep：等待時點在 1800 秒內不起 idle wait（它的第一輪 probe 是基準，到期後的 STUCK 行會被當成基準）', () => {
  assert.match(rule, /start the idle wait only when every such `<time>` is more than 1800 seconds ahead/);
  assert.match(rule, /schedule 1800 seconds otherwise/);
  assert.match(rule, /its first probe is its baseline/);
});

test('Handoff 的 STOP 分支：nothing in flight 照 Report and sleep 的算法', () => {
  const stop = skill.split('\n').find(line => line.startsWith("3. Run the adapter's handoff command")) ?? '';
  assert.match(stop, /with nothing in flight as Report and sleep counts it, schedule 1800 seconds/);
});
