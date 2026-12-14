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

test('issue-run：worker 不走 Cascade（ADR 0005 2026-12-14 決定），開關只作用在 retro-collect', () => {
  const models = issueRun.split('\n').find(line => line.startsWith('- **Models**'));
  assert.match(models, /\*\*Unit cascade\*\* entry does not change this: it routes only `\/retro-collect`'s groups/);
  assert.ok(!section(issueRun, 'Unit cascade'), 'issue-run 還留著 Unit cascade 段');
  assert.ok(!issueRun.includes('unit-cascade.mjs'), 'issue-run 還會跑 unit-cascade.mjs');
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
  // review 3：關著時是 retro-collect 自己的模型規則（本來就把單檔群組交給 sonnet），不是一律沿用 session 模型。
  assert.match(entry, /Default: none; `\/retro-collect`'s own model rule in its Implement step applies/);
  // ADR 0005 2026-12-14：worker 試行結束，條目講明不作用在 issue-run。
  assert.match(entry, /It never routes `issue-run` workers/);
});
