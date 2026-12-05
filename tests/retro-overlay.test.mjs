import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOverlay } from './helpers/apply-overlay.mjs';

// #73／#76、#74／#75：兩個退役 coordinator 的 retro 各開一張重複單。查重要在開單前做，有沒有收集器都一樣（#95）。
test('retro overlay 在開 tracker Issue 前依候選提到的名稱查開著的 Issue', t => {
  const skill = applyOverlay(t, 'retro');
  const step = skill.split('\n\n').find(paragraph => paragraph.includes('gh issue list --state open --search'));
  assert.ok(step, 'overlay 沒有查開著 Issue 的段落');
  assert.match(step, /in:title,body/);
  assert.match(step, /gets a comment/);
  assert.match(step, /blocked_by/);
  assert.doesNotMatch(step, /retro-collect\.mjs/, '查重不能只在收集模式裡');
});

// #126：/retro 結束時由該分頁自己切成待關閉；收集模式略過步驟 5、6，但這一步不能跟著略過。
test('retro overlay 的最後一步呼叫 tab-state 待關閉，一般模式與收集模式都要', t => {
  const skill = applyOverlay(t, 'retro');
  const steps = skill.split('## Reference')[0].split('\n\n');
  const last = steps.findLast(paragraph => /^\d+\. /.test(paragraph));
  assert.match(last, /node scripts\/tab-state\.mjs 待關閉/);
  assert.match(last, /collect mode/i);
  const collect = steps.find(paragraph => paragraph.includes('**Collect mode.**'));
  assert.match(collect, /tab-state/, '收集模式的段落要指向切成待關閉的那一步');
});

// #106：收集模式綁在 `scripts/retro-collect.mjs` 與 Orca 分頁點名，只有退役 coordinator 用得到，候選也只寫在本機檔。
// 改成任何 session 都把候選開成一張 `retro-candidates` Issue，不自己實作，另一台機器也看得到（ADR 0003）。
test('retro overlay 收集模式：每個 session 把候選開成一張 retro-candidates Issue，不實作', t => {
  const skill = applyOverlay(t, 'retro');
  const step = skill.split('\n\n').find(paragraph => paragraph.includes('**Collect mode.**'));
  assert.ok(step, 'overlay 沒有 Collect mode 段落');
  assert.doesNotMatch(step, /retro-collect\.mjs|--role/, '收集模式不能再依賴收集腳本');
  // #156：handle 只是給 /retro-collect 收完關分頁的記錄，沒有 Orca 也照樣開單。
  assert.match(step, /starts with an `Orca: <handle>` line when `ORCA_TERMINAL_HANDLE` is set/);
  // #369：從聊天視窗開的 retro 單沒有可對應的行，收集端只能印 NO_ORCA（investing#382）。
  assert.match(step, /`Chat: <\$CLAUDE_CODE_SESSION_ID>` line when it is not/, '沒有 handle 時第一行要寫 Chat: 行');
  assert.ok(step.indexOf('`Orca: <handle>`') < step.indexOf('`Chat: <$CLAUDE_CODE_SESSION_ID>`'), '有 handle 時仍寫 Orca: 行，Chat: 只是退路');
  assert.match(step, /one Issue labelled `retro-candidates`/, '候選清單不能掛 retro：pilot 會把 retro 單當一般 Issue 派出去');
  // #824：coordinator 開分頁跑 `/retro <session id>` 補檢討 STOP session，pilot-stop-retro.mjs 以被檢討 session 的前 8 碼查重；
  // 標題用跑 retro 那個分頁的 session 時認不出已補過，另一個 checkout 會再補一次。
  assert.match(step, /titled `retro <first 8 characters of the reviewed session's id>: <one-line summary>`/);
  assert.match(step, /the id `\/retro <session id>` names, else `\$CLAUDE_CODE_SESSION_ID`/);
  assert.match(step, /Implement nothing/);
  assert.match(step, /\/retro-collect/);
  assert.match(step, /Tracker duplicates/, '開單前要照查重段落');
  assert.match(step, /\*\*Retro collect\*\* entry/, '沒有收集器的 repo 不能進收集模式，否則候選沒人收');
  const dedupe = skill.split('\n\n').find(paragraph => paragraph.includes('**Tracker duplicates.**'));
  assert.doesNotMatch(dedupe, /`retro` Issue in collect mode/, '收集模式開的是 retro-candidates，不是 retro');
});

// #293：spay2 選本機檔案（G77），它的收集指令還會回 NORMAL（不是退役 coordinator 就照常實作），所以開單不能是唯一路線。
test('retro overlay：條目宣告 Collect command 時照它的第一行走路線，不開 retro-candidates Issue', t => {
  const skill = applyOverlay(t, 'retro');
  const collect = skill.split('\n\n').find(paragraph => paragraph.includes('**Collect mode.**'));
  assert.match(collect, /declares none of those lines/, '三行都沒宣告才走開單的收集模式');
  assert.ok(skill.indexOf('**Declared collect.**') < skill.indexOf('**Collect mode.**'), '先判斷宣告完不完整：只宣告一部分時，照順序讀不能先開單才停');
  assert.match(collect, /With no \*\*Retro collect\*\* entry at all/);
  const declared = skill.split('\n\n').find(paragraph => paragraph.includes('**Declared collect.**'));
  assert.ok(declared, 'overlay 沒有 Declared collect 段落');
  assert.match(declared, /opens no `retro-candidates` Issue/);
  assert.match(declared, /format the entry states/, 'spay2 的檔案首行有固定格式，少了它 --close 關不到分頁');
  assert.match(declared, /first line/, 'spay2 的第二行是換待關閉的提示，只能讀第一行');
  assert.match(declared, /`COLLECT <file>`[^.]*implement nothing/);
  assert.match(declared, /`NORMAL`[^.]*implement/);
  assert.match(declared, /any other first line[^.]*stop/i);
  assert.match(declared, /Step 7 runs once/);
  assert.match(declared, /`Roster command:`[^.]*`Close command:`[^.]*stop/, '只宣告一部分會寫一邊讀另一邊，要停下');
  assert.doesNotMatch(declared, /retro-collect\.mjs|--role/, 'overlay 不寫死專案的腳本名');
});

// #327：retro 是 disable-model-invocation，coordinator 交接後、worker DONE 後都沒辦法以 Skill tool 跑，
// 分頁停在「待 Retro」等 Operator 一個個打 /retro（investing session cf6ac0fd：26 個分頁）。拿掉之後 description 要限定觸發時機。
test('retro overlay 拿掉 disable-model-invocation，description 限定只在使用者輸入或 issue-pilot／issue-run 指示時跑', t => {
  const skill = applyOverlay(t, 'retro');
  const frontmatter = skill.split('\n---\n')[0];
  assert.doesNotMatch(frontmatter, /disable-model-invocation/);
  const description = frontmatter.match(/^description:\s*(.*)$/m)?.[1] ?? '';
  assert.match(description, /Use only when the user runs \/retro/);
  assert.match(description, /issue-pilot/);
  assert.match(description, /issue-run/);
  assert.match(description, /never on your own initiative/);

  // 由 Skill tool 啟動時沒有人在畫面前挑採用項：會實作的路線只列候選。
  const started = skill.split('\n\n').find(paragraph => paragraph.includes('**Started by a skill.**'));
  assert.ok(started, 'overlay 沒有 Started by a skill 段落');
  assert.match(started, /implement nothing/);
  assert.match(started, /NORMAL/);
  // 順序：Declared collect 先說 NORMAL 照常實作、步驟 7 一定跑，要在那兩句就指向例外（#327 review）。
  const declared = skill.split('\n\n').find(paragraph => paragraph.includes('**Declared collect.**'));
  assert.match(declared, /`NORMAL`: [^.]*unless \*\*Started by a skill\*\* below applies/);
  assert.match(declared, /Step 7 runs once on either route \(except under \*\*Started by a skill\*\*\)/);
  // 防遞迴：收集者自己的 retro 單帶標記，coordinator 的 Retro trigger 不算它。
  const collect = skill.split('\n\n').find(paragraph => paragraph.includes('**Collect mode.**'));
  assert.match(collect, /`From: retro-collect` line when this session ran `\/retro-collect`/);
});

// #358（#340 第 1 項）：main 暫停時 hook 跑主 checkout 的舊版 script，retro 把整合分支早已修好的 hook 問題重複回報（investing#407、#424）。
// 重現要排在列出候選之前（步驟 4），否則照順序讀會先回報才重現。
test('retro overlay：候選牽涉 HOOK_BEHIND 的 hook script 時，先在整合分支版重現再列出', t => {
  const skill = applyOverlay(t, 'retro');
  const behind = skill.split('\n\n').find(paragraph => paragraph.includes('**Hook behind.**'));
  assert.ok(behind, 'overlay 沒有 Hook behind 段落');
  assert.match(behind, /`HOOK_BEHIND <file>`/);
  assert.match(behind, /\.claude\/settings\.json/);
  assert.match(behind, /integration branch's version/);
  assert.match(behind, /reproduce/);
  assert.ok(skill.indexOf('**Hook behind.**') < skill.indexOf('4. Present these candidates'), '重現要排在步驟 4 列出候選之前');
});

// CoS item 209（owner 2026-11-27）：只有代碼品質、降低 token、流程穩定三類候選開單；影響小又只發生一次的先寫進記憶，重複出現再開。
// 門檻要排在 Collect mode 開單之前，照順序讀才不會先開單才篩。
test('retro overlay：Issue bar 只讓三類候選開單，影響小的一次性候選先寫進記憶', t => {
  const skill = applyOverlay(t, 'retro');
  const bar = skill.split('\n\n').find(paragraph => paragraph.includes('**Issue bar.**'));
  assert.ok(bar, 'overlay 沒有 Issue bar 段落');
  assert.match(bar, /\*\*code quality\*\*/);
  assert.match(bar, /\*\*token cost\*\*/);
  assert.match(bar, /\*\*flow stability\*\*/);
  assert.match(bar, /opens no Issue: at most it goes into memory, otherwise drop it/);
  assert.match(bar, /small and that has happened only once opens no Issue yet/);
  assert.match(bar, /--state all/, '判斷重複出現要連已關閉的 Issue 一起查');
  assert.match(bar, /\.scratch\/retro\/reports\//);
  assert.match(bar, /MEMORY\.md/);
  assert.ok(skill.indexOf('**Issue bar.**') < skill.indexOf('**Collect mode.**'), '門檻要排在收集模式開單之前');
  const collect = skill.split('\n\n').find(paragraph => paragraph.includes('**Collect mode.**'));
  assert.match(collect, /hold back each one under \*\*Issue bar\*\*/);
  const dedupe = skill.split('\n\n').find(paragraph => paragraph.includes('**Tracker duplicates.**'));
  assert.match(dedupe, /passed \*\*Issue bar\*\*/);
});
