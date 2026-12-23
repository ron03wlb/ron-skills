import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOverlay } from './helpers/apply-overlay.mjs';

// owner 2026-12-23 R1-Q1：可逆的小決定由 AI 自決，其餘照舊問使用者；上游「決定全歸使用者、結束前要確認」的句子不能留著互相矛盾。
test('grilling overlay：可逆小決定自決並列摘要，保留的決定仍問使用者', t => {
  const skill = applyOverlay(t, 'grilling');
  const section = skill.split('\n## Who decides\n')[1]?.split('\n## ')[0] ?? '';
  const [yours, users] = section.split('**The user decides**');
  assert.match(yours, /inside the scope the user agreed to.*undoing it is cheap.*evidence supports it/);
  for (const reserved of [/overall goal or the business meaning/, /architecture direction, a module or system boundary, an external interface, or trust or authorization/,
    /table DDL.*data correction.*destructive or expensive SQL/, /any migration cost/, /beyond the agreed scope or the permissions/, /irreversible or costly commitment/]) {
    assert.match(users ?? '', reserved);
  }
  assert.match(skill, /\*\*R1-D1\*\* <decision>: <evidence>\. Undo: <how>/);
});

test('grilling overlay：不留和自決矛盾的上游句子，結束後仍不自動開工', t => {
  const skill = applyOverlay(t, 'grilling');
  assert.doesNotMatch(skill, /The _decisions_ are the user's/);
  assert.doesNotMatch(skill, /Ask the whole frontier in one round/);
  assert.doesNotMatch(skill, /until the user confirms/);
  assert.match(skill, /Once the \[opening checks\]\(#opening-checks\) are done, settle/);
  assert.match(skill, /\n## Opening checks\n\nDo both before you settle or ask anything\./);
  assert.match(skill, /reopen it only when the user overrules it or new evidence undercuts it/);
  assert.match(skill, /start on the work only where the user has already asked for it/);
});
