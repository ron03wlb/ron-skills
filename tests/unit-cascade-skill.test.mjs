import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// #902（ADR 0005）：單位層級 Cascade 的文字契約。開關的三種狀態由 scripts/unit-cascade.mjs 的範本測試驗；
// 這裡驗 skill 與 adapter 契約指向那支腳本，而且開關關著時原本的規則一字不動。
const root = fileURLToPath(new URL('..', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');
const issueRun = read('skills/engineering/issue-run/SKILL.md');
const retroCollect = read('skills/engineering/retro-collect/SKILL.md');
const adapter = read('skills/engineering/issue-run/ADAPTER.md');

/** `## <heading>` 段的內文（到下一個 `## ` 之前）。 */
const section = (text, heading) => text.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';

test('開關關著：issue-run 的 Models 條與 retro-collect 的分流原句都在', () => {
  assert.ok(issueRun.includes('Code-change, conflict-fix, and tooling-fix units inherit your model: a cheaper model writing production code costs more in review cycles than it saves.'));
  assert.ok(retroCollect.includes('spawn it with `model: sonnet` when the group owns a single file plus its tests and adds no check, that is no lint, test gate, hook, or script gate; leave `model` unset otherwise'));
});

test('issue-run：Models 條指向 Unit cascade 段，該段先看開關、off 或沒有腳本就照 Models', () => {
  const models = issueRun.split('\n').find(line => line.startsWith('- **Models**'));
  assert.match(models, /\[Unit cascade\]\(#unit-cascade\)/);
  const cascade = section(issueRun, 'Unit cascade');
  assert.ok(cascade, '沒有 Unit cascade 段');
  const [gate] = cascade.trim().split('\n');
  assert.match(gate, /`node scripts\/unit-cascade\.mjs`/);
  assert.match(gate, /`UNIT_CASCADE on`/);
  assert.match(gate, /`UNIT_CASCADE off`, or a repo without the script/);
  // 照順序讀：開關的判斷要排在派子代理之前。
  assert.ok(cascade.indexOf('UNIT_CASCADE off') < cascade.indexOf('`model: sonnet`'), '開關判斷排在派 sonnet 子代理之後');
});

test('issue-run 的 Cascade：sonnet 先寫、judge 檢查加 review、沒過只升級一次、conflict-fix 不走、每個單位記一行', () => {
  const cascade = section(issueRun, 'Unit cascade');
  assert.match(cascade, /code-change and tooling-fix unit/);
  assert.match(cascade, /`general-purpose` subagent with `model: sonnet`/);
  assert.match(cascade, /\[Review rules\]\(#review-rules\)/);
  assert.match(cascade, /`escalated`: record it at once, as \*\*Record\*\* says, then redo it yourself/);
  // review 2：adapter 說要重跑的結果（排隊、忙碌）先重跑，歸給 base 或別的單位的失敗不算這個單位的。
  assert.match(cascade, /rerun a result the adapter says to rerun/);
  assert.match(cascade, /a failure the adapter attributes to the base or to another unit/);
  assert.ok(!cascade.includes('Any other unit'), '「Any other unit」會把還沒有結論的檢查算成升級');
  // review 2（重派）：check 沒過就升級時沒跑 review，重做後仍要跑 check 與既有 review。
  assert.match(cascade, /Your redo then passes the same check and the review step 3 calls for, like any unit of yours/);
  // review 3（重派）：判定一出就記，排在重做之前，重做撞上停止條件也不漏記。
  const rule = cascade.split('\n').find(line => line.startsWith('3. **Rule.**'));
  assert.ok(rule.includes('record it at once'), 'Rule 沒寫判定後立刻記錄');
  assert.ok(rule.indexOf('record it at once') < rule.indexOf('redo it yourself'), '記錄要排在重做之前');
  assert.match(cascade, /Conflict-fix units stay yours/);
  // review 4：多張 ticket（implement-spec）時，每個單位在它的 ticket 合併、相依 ticket 開工之前就判完，升級的單位重做通過後才合併。
  const timing = cascade.split('\n').find(line => line.includes('several tickets'));
  assert.ok(timing, '沒寫多張 ticket 時的 Judge 時機');
  assert.match(timing, /before that branch merges into the run's branch and before any ticket it blocks starts/);
  assert.match(timing, /`escalated` unit merges only after your redo passes/);
  // review 1（重派）：逐票把關是合併前多的一道，合併後的整合 review 照舊。
  assert.match(timing, /adds to the review of the run's branch after every ticket merges, which still runs/);
  assert.match(cascade, /`node scripts\/unit-cascade\.mjs record <Issue number> <unit> accepted\|escalated/);
});

test('retro-collect：同一個開關，每個群組 sonnet 先寫、session 把關、沒過自己重做並記一行', () => {
  const implement = retroCollect.split('\n').find(line => line.startsWith('3. **Implement.**'));
  assert.match(implement, /`node scripts\/unit-cascade\.mjs` prints `UNIT_CASCADE on`/);
  assert.match(implement, /spawn every group with `model: sonnet`/);
  assert.match(implement, /`escalated`: redo it yourself/);
  // review 1：沒指名檢查時用 adapter 的 Checks 段（Retro collect 條目的檢查要等 commit 後才跑）。
  assert.match(implement, /without one, the adapter's Checks command for the files the groups changed/);
  // review 2、3：把關在 Implement 就下結論（Issue 第 3 項「現在多一道 Opus 把關」），不等 step 4：
  // 子代理都回報後才判、失敗依造成它的修改歸責（不看報錯的檔）、每組判完就記，step 4 不改已記的行。
  assert.match(implement, /once every subagent has reported/);
  assert.match(implement, /attribute each failure to the group whose change causes it/);
  assert.ok(!implement.includes('no group owns'), '依報錯檔歸責會漏掉跨檔的回歸');
  assert.match(implement, /Record each group as soon as it is judged: `node scripts\/unit-cascade\.mjs record retro-<key> <group> accepted\|escalated \[<what failed>\]`/);
  assert.match(implement, /Step 4's checks and review run as before and change no recorded line/);
});

test('ADAPTER.md 的 Pilot 段有 Unit cascade 條目：宣告、讀法、WARN、紀錄格式與還原方式', () => {
  const entry = section(adapter, 'Pilot').split('\n').find(line => line.startsWith('- **Unit cascade.**'));
  assert.ok(entry, 'Pilot 段沒有 Unit cascade 條目');
  for (const text of ['`Unit cascade: on`', '`node scripts/unit-cascade.mjs`', '`WARN unit-cascade-invalid <value>`', '`WARN unit-cascade-conflict <values>`', '`.scratch/unit-cascade/results.md`', '`<time>   <ref>   <unit>   <accepted|escalated>   <reason>`', 'delete the line', 'Default: none']) {
    assert.ok(entry.includes(text), `條目少了 ${text}`);
  }
  // review 4：只認行首或條目開頭的宣告，其他句子提到的不算。
  assert.match(entry, /a mention inside another sentence does not count/);
  // review 3：關著時是各 skill 自己的模型規則（retro-collect 本來就把單檔群組交給 sonnet），不是一律沿用 session 模型。
  assert.match(entry, /Default: none; each skill's own model rule applies/);
});
