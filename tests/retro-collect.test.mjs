import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const skill = readFileSync(new URL('../skills/engineering/retro-collect/SKILL.md', import.meta.url), 'utf8');

// #106：舊版依 Orca 分頁點名退役 coordinator 的本機 retro 檔，只有 L3 用得到，別台機器也看不到。
// 改成收集 tracker 上所有開著的 `retro-candidates` Issue，合入後關掉這些 Issue，不再碰分頁。
// 太複雜的候選另開 `retro` Issue 交給 pilot（使用者 2026-10-31 的範圍補充）。
test('retro-collect 收集開著的 retro-candidates Issue，合入後關掉它們，不依賴 Orca 分頁', () => {
  assert.match(skill, /open Issues labelled `retro-candidates`/);
  assert.match(skill, /blocked → #<n>/, '太複雜的候選要另開 retro Issue 並在計畫標 blocked → #<n>');
  const roster = skill.split('\n\n').find(paragraph => paragraph.includes('**Roster.**'));
  assert.doesNotMatch(skill, /retired coordinator|PENDING|CLOSE_GONE|session8/i, '不能再依退役 session 點名');
  assert.doesNotMatch(roster, /\btabs?\b|orca/i, '點名只看 tracker，不依 Orca 分頁');
  assert.match(skill, /docs\/agents\/issue-run\.md/);
  assert.match(skill, /\*\*Retro collect\*\*/, '專案事實讀 adapter 的 Retro collect 條目');
  const close = skill.split('\n\n').find(paragraph => paragraph.includes('**Close.**'));
  assert.ok(close, '沒有 Close 步驟');
  assert.match(close, /close/i);
  assert.match(close, /comment/i);
});

// #156：收完要關的來源分頁得自己比對 session 與分頁。收集單開頭記 `Orca: <handle>`，Close 只關標題還是待關閉的那些：
// 處理中的分頁代表那個 session 還在工作。
test('retro-collect 的 Close 依收集單的 Orca handle 關掉待關閉的來源分頁，其他狀態不動', () => {
  const close = skill.split('\n\n').find(paragraph => paragraph.includes('**Close.**'));
  assert.match(close, /`Orca: <handle>`/);
  assert.match(close, /`待關閉｜`/);
  assert.match(close, /"\$\{ORCA_CLI_COMMAND:-orca\}" terminal close --terminal <handle> --tab/);
  assert.match(close, /leave any other state alone/);
});

// #293：候選不在 tracker 的專案（spay2 G77）由條目宣告名單與結案，Roster、Plan、Close 三步都不能只會讀 Issue。
test('retro-collect：條目宣告名單時 Roster、Plan、Close 改用宣告，只宣告一部分就停', () => {
  const step = name => skill.split('\n\n').find(paragraph => paragraph.includes(`**${name}.**`));
  assert.match(step('Roster'), /`Roster command:`[^.]*instead of listing and claiming/);
  assert.match(step('Plan'), /declared roster/);
  assert.match(step('Close'), /`Close command:`[^.]*instead of/);
  const declared = step('Declared roster');
  assert.ok(declared, 'skill 沒有 Declared roster 段落');
  assert.match(declared, /`Roster command:`, `Collect command:`, and `Close command:`/);
  assert.match(declared, /stop and name/);
  assert.match(step('Roster'), /`Roster command:`[^.]*`\$ARGUMENTS`/, '宣告分支也要照 $ARGUMENTS 過濾');
  assert.match(step('Roster'), /nothing to read[^.]*report/, 'spay2 的 PENDING 沒有檔案：不能進計畫，也不能傳給結案指令');
  assert.match(step('Plan'), /Done when every candidate[^.]*roster item/);
  assert.match(declared, /`retro` Issue[^.]*still/, '太大的候選照樣開 retro Issue，要明寫');
  assert.match(declared, /no `retro-candidates` Issue/);
  assert.doesNotMatch(skill, /retro-collect\.mjs|--role|--mark/, 'skill 不寫死專案的腳本名');
});

test('retro-collect 宣告：ADAPTER 寫明三行與預設，ADR 0003 記下例外與代價', () => {
  const adapter = readFileSync(new URL('../skills/engineering/issue-run/ADAPTER.md', import.meta.url), 'utf8');
  const entry = adapter.split('\n').find(line => line.startsWith('- **Retro collect.**'));
  for (const name of ['Roster command:', 'Collect command:', 'Close command:']) assert.ok(entry.includes(`\`${name}\``), name);
  assert.match(entry, /`COLLECT <file>`/);
  assert.match(entry, /`NORMAL`/);
  assert.match(entry, /entry states[^.]*format/, '檔案格式由條目寫明');
  assert.match(entry, /placeholders/, '條目寫明結案指令的佔位符怎麼填');
  assert.match(entry, /Default: none; `\/retro-collect` stops and says so\./, '沒宣告的預設不變');
  const adr = readFileSync(new URL('../docs/adr/0003-tracker-shared-state.md', import.meta.url), 'utf8');
  assert.match(adr, /`Roster command:`/);
  assert.match(adr, /另一台機器看不到/);
  assert.match(adr, /預設仍是 tracker/);
});

// #301：#295-6 標了 done，Probe 檢查沒做，關單後沒有地方追蹤；#287 的分頁早就不在，沒有標題記錄就回報成「留著」。
test('retro-collect：只做一部分的候選，剩下的開 Issue；標題讀不到時查 terminal list', () => {
  const step = name => skill.split('\n\n').find(paragraph => paragraph.includes(`**${name}.**`));
  assert.match(step('Implement'), /`done <file>; blocked → #<n>`/);
  assert.match(step('Close'), /title comes back empty[^.]*terminal list --json/);
  assert.ok(step('Close').indexOf('title comes back empty') < step('Close').indexOf('terminal_handle_stale'), '先讀標題才關分頁');
});

// #909：只比整合分支自 merge-base 以來改的 adapter `.md`：checkout 領先整合分支、或只差 stamp 檔時都不算舊。
test('retro-collect 的 adapter 新舊比對用三點 diff、只看 docs/agents 的 .md', () => {
  assert.match(skill, /`git diff --quiet HEAD\.\.\.<ref> -- 'docs\/agents\/\*\.md'`/);
  assert.doesNotMatch(skill, /git diff --quiet HEAD <ref> -- docs\/agents\//);
});

// #913：認領全被搶、空手結束的收集也要寫 collect 行，否則 Probe 一直把閒置分頁當 RETRO_RUNNING。
test('retro-collect 沒認領到任何 Issue 時仍以 --log-collect 記下這次，不帶 --stopped', () => {
  const roster = skill.split('\n\n').find(paragraph => paragraph.includes('**Roster.**'));
  const empty = roster.slice(roster.indexOf('with none, report that, and'));
  assert.ok(empty.length < roster.length, '空手結束的那句不見了');
  assert.match(empty, /^[^;]*--log-collect <key> --item '#<n>=left out: claimed elsewhere'[^;]*no `--stopped`/);
});

// #1002：認領之後、關單之前補在 Issue 上的證據沒人讀，隨關單遺失（investing 同一天兩次）。起點是 Plan 記的留言數，寫在計畫檔讓接手的收集也看得到。
const stepText = name => skill.split('\n\n').find(paragraph => paragraph.includes(`**${name}.**`));

test('#1002 Plan 按 Issue 把讀到的留言數記進計畫檔，和內文同一次讀取', () => {
  const plan = stepText('Plan');
  assert.match(plan, /`comments read #<n>: <count>`/);
  assert.match(plan, /--json body,comments --jq '[^']*\.comments \| length[^']*\.body, \(\.comments \| to_entries\[\] \| "comment \\\(\.key \+ 1\):", \.value\.body\)'/, '留言數和留言要來自同一次呼叫，而且每則帶編號：沒有邊界就認不出哪些超出記錄的留言數');
  assert.match(plan, /Done when[^.]*comment count/);
});

test('#1002 Close 的順序是重讀、處理新留言、結案留言、關單、清記憶，起點是 Plan 記的留言數', () => {
  const close = stepText('Close');
  const order = ['reread its comments', 'beyond the count step 2 recorded', 'Give each new comment', 'Then comment on the Issue', 'then close it', 'delete from memory'];
  const at = order.map(phrase => close.indexOf(phrase));
  at.forEach((index, i) => assert.notEqual(index, -1, `Close 沒寫：${order[i]}`));
  assert.deepEqual(at, [...at].sort((a, b) => a - b), '順序不對：先結案再重讀等於沒讀');
  assert.match(close, /one Issue at a time/, '多張 Issue 合成一個 batch 結案，重讀就不緊接結案留言');
  assert.match(stepText('Implement'), /one file for the tracker doc's batch command[^.]*step 5's closing[^.]*one Issue at a time/, '第 3 步的 batch 規則要排除第 5 步的結案');
});

test('#1002 Close 對已被 Closes #<n> 關掉的 Issue 也重讀', () => {
  assert.match(stepText('Close'), /reread[^.]*already closed[^.]*`Closes #<n>`/);
});

test('#1002 Close 的新留言三選一，沒做完的新候選過 Issue bar 另開 retro Issue，結果進結案留言與報告', () => {
  const close = stepText('Close');
  const outcomes = close.slice(close.indexOf('Give each new comment'), close.indexOf('Then comment on the Issue'));
  assert.match(outcomes, /merged into/);
  assert.match(outcomes, /forwarded → #<n>/);
  assert.match(outcomes, /new candidate[^.]*no code change[^.]*step 3[^.]*`retro` Issue[^.]*\*\*Issue bar\*\*[^.]*tracker-duplicates/);
  assert.match(outcomes, /`dropped below issue bar: <reason>`/);
  assert.match(close, /Then comment on the Issue[^.]*each new comment/);
  assert.match(close.slice(close.indexOf('Also write the part the owner may veto')), /each new comment/);
});

test('#1002 宣告 Close command: 的專案不重讀，仍只跑宣告的指令', () => {
  assert.match(stepText('Close'), /With a declared `Close command:`, run it[^.]*instead of the rereads, comments, closes, and source-tab closing below/);
});

// #1105：改 10 行的候選各派一個 subagent，它得重讀收集者在 Plan 已讀過的背景。
// 小改動由收集者自己改；條件缺一項或無法確定就照舊派，證明與審查不因此放寬。
const selfEditRule = () => {
  const implement = stepText('Implement');
  const start = implement.indexOf('Unless `UNIT_CASCADE on` applies (below), edit an independent file set yourself');
  const end = implement.indexOf('Every other independent file set goes to a fresh `general-purpose` subagent');
  assert.notEqual(start, -1, '第 3 步沒寫收集者自己改的門檻');
  assert.ok(end > start, '門檻要寫在派 subagent 那句之前');
  return implement.slice(start, end);
};

test('#1105 Implement：四項條件都符合的小檔案組由收集者自己改，不符或無法確定就派 subagent', () => {
  const rule = selfEditRule();
  assert.match(rule, /with no subagent, when all four hold/);
  assert.match(rule, /\(1\) you already read the code or text it changes in step 2/);
  assert.match(rule, /\(2\) each check, hook, or test candidate in it is already reproduced[^;]*other candidates need no reproduction/);
  assert.match(rule, /\(3\) the fix is settled, with nothing left to explore or design/);
  assert.match(rule, /\(4\)[^.]*added plus deleted lines[^.]*at most 10[^.]*test files not counted[^.]*any number of files/);
  assert.match(rule, /When any of the four fails or you are unsure, dispatch it/);
  assert.match(rule, /estimate made before editing[^.]*past 10[^.]*finish it yourself/);
  assert.match(rule, /`self`[^.]*plan line[^.]*`done <file>`[^.]*keep their format/);
});

test('#1105 Implement：UNIT_CASCADE on 時門檻不適用，每一組仍派 sonnet subagent', () => {
  assert.match(selfEditRule(), /Unless `UNIT_CASCADE on` applies \(below\)/);
  const implement = stepText('Implement');
  const cascade = implement.slice(implement.indexOf('prints `UNIT_CASCADE on`'));
  assert.match(cascade, /spawn every group with `model: sonnet` instead \(the self-edit rule above does not apply, however small the group[^)]*ADR 0005[^)]*\)/);
});

test('#1105 Implement：自己改的檔案組照樣要新增檢查的證明、不重疊的檔案與第 4 步的檢查和審查', () => {
  const rule = selfEditRule();
  assert.match(rule, /files disjoint from every other set's/);
  assert.match(rule, /still needs the `retro` skill's proof when it adds a check/);
  assert.match(rule, /step 4's checks and `code-review`/);
});
