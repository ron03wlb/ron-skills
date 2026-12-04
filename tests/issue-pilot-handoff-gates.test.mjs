import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 交接到期時，本 session 開的 product-decision gate 不再用阻塞的 AskUserQuestion 問：
// 照常交接、交接訊息第一行列出 gate，由下一任依 Notify 處理（#340，investing#423 停約 6.5 小時）。
const skill = readFileSync(new URL('../skills/engineering/issue-pilot/SKILL.md', import.meta.url), 'utf8');
const section = heading => {
  const start = skill.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `缺少 ## ${heading}`);
  const end = skill.indexOf('\n## ', start + 1);
  return skill.slice(start, end < 0 ? undefined : end);
};
const step7 = skill.split('\n').find(line => line.startsWith('8. **Report and sleep.**'));

test('第 7 步：有可做的事時不發阻塞提問，交接也不例外', () => {
  assert.ok(step7, '缺少第 7 步');
  assert.match(step7, /Ask with `AskUserQuestion` only on a tick with nothing actionable/);
  assert.match(step7, /never on a tick where a \[Handoff\]\(#handoff\) is due/);
});

test('Handoff：product-decision gate 不延後交接、不在交接的 tick 阻塞提問', () => {
  const handoff = section('Handoff');
  assert.doesNotMatch(handoff, /ask it with `AskUserQuestion` in that tick even while work is in flight/);
  assert.doesNotMatch(handoff, /or a product-decision gate this session opened\) still awaiting/);
  assert.match(handoff, /Hand off as usual over a product-decision gate this session opened: it never defers the handoff/);
  // 照順序讀：不阻塞提問的句子要排在交接指令（第 3 步）之前
  assert.ok(handoff.indexOf('never defers the handoff') < handoff.indexOf("3. Run the adapter's handoff command"));
});

test('Handoff：交接訊息第一行列出未回覆的 gate，回答由下一任寫進 gates.md', () => {
  const handoff = section('Handoff');
  assert.ok(handoff.includes('`OPEN_GATES <G…> → <new coordinator tab>`'), '缺少交接訊息第一行的格式');
  assert.match(handoff, /first line of the handoff message \(what you tell the human in step 3\)/);
  assert.match(handoff, /resolves each in `gates\.md`/);
  assert.match(handoff, /never relayed from this retired session/);
  // 第 3 步告訴人交接結果時，也要把這一行放在最前面
  assert.match(handoff, /after the `OPEN_GATES` line when a gate is still unanswered/);
});

// HANDOFF_DUE 時沒有前景工作就交接；背景工作不算不安全點；最多延後一輪；延後時照常 Stage 與派工
// （CoS item 134：spay2-7a 把 push gate、regression 當成不安全點一再延後，19 張 ready、0 個 worker）。
test('Handoff：沒有前景工作就交接，背景工作不延後，最多延後一輪且不停工', () => {
  const handoff = section('Handoff');
  assert.match(handoff, /no foreground work, you MUST hand off at the end of this tick/);
  assert.match(handoff, /Background tasks are never foreground work/);
  assert.match(handoff, /NEVER defer a handoff for one/);
  assert.match(handoff, /On the next tick where the handoff is still due, you MUST hand off/);
  assert.match(handoff, /NEVER defer a second time/);
  assert.match(handoff, /deferring tick runs Pick, Dispatch, and Land \(staging included\)/);
  assert.match(handoff, /handle \(task id and output file\), command, and expected result/);
  assert.doesNotMatch(handoff, /until it exits this is not a safe point/);
  assert.doesNotMatch(handoff, /restart that deferral whenever/);
  const land = skill.split('\n').find(line => line.startsWith('7. **Land.**'));
  assert.match(land, /On a tick that defers the handoff, Land exactly as below/);
  const adapter = readFileSync(new URL('../docs/agents/pilot-after-merge.md', import.meta.url), 'utf8');
  assert.match(adapter, /背景工作 NEVER 算不安全點/);
  assert.match(adapter, /下一輪仍是 `HANDOFF_DUE` 就 MUST 交接/);
});

// adapter 的 Pilot 可設 `Ask: notify-only`：第 8 步對所有 gate 只通知、從不用 AskUserQuestion；
// 任何提問的答案回來先重讀 coordinator 檔與 gates.md（#807，investing#813 凍住約 20 小時）。
test('第 8 步：Ask notify-only 只通知，未設時行為不變', () => {
  assert.match(step7, /When the adapter's Pilot has an \*\*Ask\*\* entry set to `notify-only`, never use `AskUserQuestion` on any tick/);
  assert.match(step7, /notification naming each open gate and the \*\*Decisions command\*\*/);
  assert.match(step7, /Without that entry, or with any other value, ask as follows/);
  // 照順序讀：notify-only 的分支要排在「何時可以問」之前
  assert.ok(step7.indexOf('set to `notify-only`') < step7.indexOf('Ask with `AskUserQuestion` only on a tick'));
  const adapter = readFileSync(new URL('../skills/engineering/issue-run/ADAPTER.md', import.meta.url), 'utf8');
  assert.match(adapter, /^- \*\*Ask\.\*\* Optional: `notify-only`/m);
  const docs = readFileSync(new URL('../docs/workflow/05-level3.md', import.meta.url), 'utf8');
  assert.match(docs, /^\| Ask \| 選用：`notify-only`/m);
});

test('第 8 步：答案回來先重讀 coordinator 檔與 gates.md 再套用', () => {
  assert.match(step7, /When an answer comes back, [^.]*re-read the coordinator file .* and `gates\.md` before applying it/);
  assert.match(step7, /already resolved elsewhere gets no second comment or push/);
  // 照順序讀：重讀要排在 Reconcile 套用之前
  assert.ok(step7.indexOf('re-read the coordinator file') < step7.indexOf('apply the answers as in Reconcile'));
});

test('第 8 步：notify-only 的回覆套用也排在重讀之後', () => {
  assert.match(step7, /apply the reply as in Reconcile once the re-read below finds the gate still open/);
});
