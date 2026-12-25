// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = new URL('./adapter-line.mjs', import.meta.url).pathname;

// 假 repo：預算表列核心與拆出檔，條目、pointer、標題節都有
function fixture(t) {
  const root = mkdtempSync(join(realTmpdir(), 'adapter-line-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'docs/agents'), { recursive: true });
  writeFileSync(join(root, 'scripts/adapter-size-budget.json'), JSON.stringify({
    'docs/agents/issue-run.md': 14000,
    'docs/agents/pilot.md': 14000,
    'docs/agents/pilot-round.md': 58000,
    'docs/agents/missing.md': 58000,
  }));
  writeFileSync(join(root, 'docs/agents/issue-run.md'), [
    '# adapter', '', '## Checks', '', '只有一條：`bin/check`。', '', '- **Sub.** 子條目', '', '## Review', '', 'Skill `code-review`。', '',
  ].join('\n'));
  writeFileSync(join(root, 'docs/agents/pilot.md'), [
    '# Pilot', '',
    '- **Probe.** 見 [pilot-round.md](pilot-round.md)：Reconcile 時讀。', '',
    '- **Refine dispatch.** 細化', '',
    '- **Refine body rules.** 本文', '',
    '- **Defaults for `preferences.md`.** worker 最多 4 個',
    '  縮排的子行併入條目', '',
    '- **Watch.** 背景跑', '',
    '- **Summary.** 摘要句（括號內。不切）用 `a. b` 收尾。其餘本文 `x`. 不該印出',
    '  縮排的子行也不印',
  ].join('\n'));
  writeFileSync(join(root, 'docs/agents/pilot-round.md'), ['# 每輪', '', '- **Probe.** 在主 checkout 跑 `node scripts/pilot-probe.mjs`。', '', '- **Watch dog.** 同名前綴在另一檔', '', '- **Defaults for `preferences.md`.** 本文', '',
    // 仿 pilot-exceptions.md 的 **Probe lines.**：一行 9 KB，以 `；`<行名>` 逐行說明
    `- **Probe lines.** 各行：\`PARKED <key>\`（沒有 done 成員）不 stage；${'填充說明，不提行名。'.repeat(900)}\`UNBLOCKED <key> <n>\`（blocker 都關了，見 \`UNBLOCKED_X\`。不切）：照 Fresh redispatch 重派；原因是別的就照 \`PARKED\` 處理。\`UNBLOCKED_X\` 是別的行。\`UNPARK <n>\` 改回 done。`,
    '', '## Stage', '', 'Stage 印 `STOP conflict <n> <檔>=<來源>:<種類>` 時照 Stage conflict 處理. 其他句子不印.', ''].join('\n'));
  writeFileSync(join(root, 'docs/agents/other.md'), '- **Other.** 不在預算表，不讀\n');
  return root;
}
const run = (root, ...args) => spawnSync('node', [script, '--root', root, ...args], { encoding: 'utf8' });

test('條目名印整條（含縮排子行），每條前一行 `== <檔>:<行>`；核心的 pointer 與拆出檔的本文都印', t => {
  const root = fixture(t);
  const probe = run(root, 'Probe');
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, [
    '== docs/agents/pilot.md:3', '- **Probe.** 見 [pilot-round.md](pilot-round.md)：Reconcile 時讀。',
    '== docs/agents/pilot-round.md:3', '- **Probe.** 在主 checkout 跑 `node scripts/pilot-probe.mjs`。', '',
  ].join('\n'));
  const defaults = run(root, 'Defaults for `preferences.md`', 'Watch');
  assert.equal(defaults.status, 0, defaults.stderr);
  assert.equal(defaults.stdout, [
    '== docs/agents/pilot.md:9', '- **Defaults for `preferences.md`.** worker 最多 4 個', '  縮排的子行併入條目',
    '== docs/agents/pilot-round.md:7', '- **Defaults for `preferences.md`.** 本文',
    '== docs/agents/pilot.md:12', '- **Watch.** 背景跑', '',
  ].join('\n'));
});

test('沒有同名條目時印同名 Markdown 標題整節，到下一個同級標題前', t => {
  const root = fixture(t);
  const result = run(root, 'Checks');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, ['== docs/agents/issue-run.md:3', '## Checks', '', '只有一條：`bin/check`。', '', '- **Sub.** 子條目', ''].join('\n'));
});

test('唯一前綴印該條目並註明實際名稱；多條前綴與找不到時 exit 1、stderr 列候選，其他條目照印', t => {
  const root = fixture(t);
  const prefix = run(root, 'Defaults for');
  assert.equal(prefix.status, 0, prefix.stderr);
  // 核心 pointer 與拆出檔本文同名，算一種名稱，兩條都印
  assert.match(prefix.stdout, /^ADAPTER_LINE_PREFIX Defaults for → Defaults for `preferences\.md`\n== docs\/agents\/pilot\.md:9\n[\s\S]*== docs\/agents\/pilot-round\.md:7\n- \*\*Defaults for `preferences\.md`\.\*\* 本文\n$/);
  const watch = run(root, 'Watch');
  assert.equal(watch.status, 0, '完全相符優先，不看前綴');
  assert.doesNotMatch(watch.stdout, /Watch dog/);
  assert.equal(run(root, 'Prob').status, 1, '字首後接英數字不算前綴');
  const many = run(root, 'Refine', 'Watch');
  assert.equal(many.status, 1);
  assert.equal(many.stderr, 'ADAPTER_LINE_NOT_FOUND Refine\n  candidate docs/agents/pilot.md:5 Refine dispatch\n  candidate docs/agents/pilot.md:7 Refine body rules\n');
  assert.match(many.stdout, /^== docs\/agents\/pilot\.md:12\n- \*\*Watch\.\*\* 背景跑\n$/);
  const none = run(root, 'Other');
  assert.equal(none.status, 1, '不在預算表的檔不查');
  assert.equal(none.stderr, 'ADAPTER_LINE_NOT_FOUND Other\n');
});

test('--list 每條印 `<檔> <名稱>`；用法錯誤或沒有預算表 exit 2', t => {
  const root = fixture(t);
  const list = run(root, '--list');
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout.split('\n')[0], 'docs/agents/issue-run.md Sub');
  assert.ok(list.stdout.includes('docs/agents/pilot-round.md Probe\n'));
  assert.equal(run(root).status, 2);
  rmSync(join(root, 'scripts/adapter-size-budget.json'));
  const missing = run(root, 'Probe');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /adapter-size-budget\.json/);
});

test('全大寫的結果行名稱找不到條目時，只印各條目裡提及它的句子，不印整條（#459）', t => {
  const root = fixture(t);
  const result = run(root, 'UNBLOCKED');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    '== docs/agents/pilot-round.md:9 Probe lines',
    '`UNBLOCKED <key> <n>`（blocker 都關了，見 `UNBLOCKED_X`。不切）：照 Fresh redispatch 重派；原因是別的就照 `PARKED` 處理。', '',
  ].join('\n'));
  assert.ok(result.stdout.length < 200, '9 KB 的條目只印那一句');
  // 多字的結果行（`STOP conflict`）也行；條目外的段落行以所在標題當名稱
  const stop = run(root, 'STOP conflict');
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout, '== docs/agents/pilot-round.md:13 Stage\nStage 印 `STOP conflict <n> <檔>=<來源>:<種類>` 時照 Stage conflict 處理.\n');
  const none = run(root, 'NOT_MENTIONED', 'UNPARK');
  assert.equal(none.status, 1, '沒提及就照舊找不到');
  assert.equal(none.stderr, 'ADAPTER_LINE_NOT_FOUND NOT_MENTIONED\n');
  assert.match(none.stdout, /^== docs\/agents\/pilot-round\.md:9 Probe lines\n`UNPARK <n>` 改回 done。\n$/);
  assert.equal(run(root, 'Unblocked').status, 1, '不是全大寫就不找提及');
});

// #1067：查一個結果行要的只是「它做什麼」，把每個提到它的長句都印出來會留在 coordinator 的 context 裡。
test('結果行查詢只印說明它的句子，別行說明裡提到它的不印、末行寫另有幾句與 --full 指令（#1067）', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'docs/agents/pilot-round.md'), [
    '# 輪次', '',
    `- **Probe.** 摘要：照行處理：\`STAGEABLE\` 做 Stage，\`IN_MAIN\` 時${'很長的說明'.repeat(200)}。`,
    '- **Probe lines.** 已合入的 batch：`IN_MAIN` 做 Close（`merged` 已改成 `pushed`；不用手改）；`RESUME_PUSH`、`NOT_IN_MAIN <key>` 重跑 Push gate；原因見下；`PARKED` 見 `IN_MAIN`。',
    '', '## Close', '', 'gate 還開著就跳過 `IN_MAIN`。', '',
  ].join('\n'));
  const result = run(root, 'IN_MAIN');
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trimEnd().split('\n');
  assert.deepEqual(lines.slice(0, -1), ['== docs/agents/pilot-round.md:4 Probe lines', '`IN_MAIN` 做 Close（`merged` 已改成 `pushed`；不用手改）；']);
  assert.match(lines.at(-1), /^ADAPTER_LINE_MORE 3 ｜ node .*adapter-line\.mjs --root .* --full IN_MAIN$/);
  const full = run(root, '--full', 'IN_MAIN').stdout;
  assert.match(full, /很長的說明/);
  assert.match(full, /gate 還開著就跳過/);
  assert.doesNotMatch(full, /ADAPTER_LINE_MORE/);
  // `WORKER <n> STUCK` 的第一個字不是行名也算說明；「`MERGED` 之前」說的是別的行
  writeFileSync(join(root, 'docs/agents/pilot.md'), '- **States.** `WORKER <n> SLOPPY …`（結束了）回報人；看 `x`：`SLOPPY` 之前印的 `EARLY <n>` 要先跑。\n');
  assert.equal(run(root, 'SLOPPY').stdout.split('\n')[1], '`WORKER <n> SLOPPY …`（結束了）回報人；看 `x`：`SLOPPY` 之前印的 `EARLY <n>` 要先跑。');
  writeFileSync(join(root, 'docs/agents/pilot.md'), '- **States.** 印 `SLOPPY` 接 Push gate。`SLOPPY` 之前印的 `EARLY <n>` 要先跑。\n');
  assert.match(run(root, 'SLOPPY').stdout, /印 `SLOPPY` 接 Push gate/);
  writeFileSync(join(root, 'docs/agents/pilot.md'), '- **States.** `SLOPPY a`：甲。其他照舊，`WORKER <n> SLOPPY` 回報人，`x` 不管。\n');
  assert.equal(run(root, 'SLOPPY').stdout, '== docs/agents/pilot.md:1 States\n`SLOPPY a`：甲。\n`WORKER <n> SLOPPY` 回報人，`x` 不管。\n');
  // 並列的行名算說明；下一步的 `；` 不切
  assert.equal(run(root, 'NOT_IN_MAIN').stdout, '== docs/agents/pilot-round.md:4 Probe lines\n`RESUME_PUSH`、`NOT_IN_MAIN <key>` 重跑 Push gate；原因見下；\n');
  // 只被別行提到的名稱：沒有說明可印，照舊印提到它的句子
  writeFileSync(join(root, 'docs/agents/pilot-round.md'), '- **Probe lines.** `PARKED <key>` 要先看 `ONLY_MENTIONED`。\n');
  assert.equal(run(root, 'ONLY_MENTIONED').stdout, '== docs/agents/pilot-round.md:1 Probe lines\n- **Probe lines.** `PARKED <key>` 要先看 `ONLY_MENTIONED`。\n');
});

test('--head 只印條目開頭一句：有摘要句的條目只印摘要，不印其餘本文與縮排子行', t => {
  const root = fixture(t);
  const result = run(root, '--head', 'Summary');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '== docs/agents/pilot.md:14\n- **Summary.** 摘要句（括號內。不切）用 `a. b` 收尾。\n');
});

test('--head 對沒有摘要句的條目印整條第一句；多名稱、核心 pointer 與拆出檔同名、前綴、標題查法都適用，找不到 exit 1', t => {
  const root = fixture(t);
  const result = run(root, '--head', 'Probe', 'Defaults for', 'Nope', 'Checks');
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'ADAPTER_LINE_NOT_FOUND Nope\n');
  assert.equal(result.stdout, [
    '== docs/agents/pilot.md:3', '- **Probe.** 見 [pilot-round.md](pilot-round.md)：Reconcile 時讀。',
    '== docs/agents/pilot-round.md:3', '- **Probe.** 在主 checkout 跑 `node scripts/pilot-probe.mjs`。',
    'ADAPTER_LINE_PREFIX Defaults for → Defaults for `preferences.md`',
    '== docs/agents/pilot.md:9', '- **Defaults for `preferences.md`.** worker 最多 4 個',
    '== docs/agents/pilot-round.md:7', '- **Defaults for `preferences.md`.** 本文',
    '== docs/agents/issue-run.md:3', '## Checks', '只有一條：`bin/check`。', '',
  ].join('\n'));
  const probeLines = run(root, '--head', 'Probe lines');
  assert.equal(probeLines.status, 0, probeLines.stderr);
  assert.equal(probeLines.stdout, '== docs/agents/pilot-round.md:9\n- **Probe lines.** 各行：`PARKED <key>`（沒有 done 成員）不 stage；填充說明，不提行名。\n', '9 KB 的條目只印第一句');
});

test('--head 與 --list 同用是用法錯誤 exit 2；不帶 --head 的輸出不變', t => {
  const root = fixture(t);
  assert.equal(run(root, '--head', '--list').status, 2);
  assert.equal(run(root, '--list', '--head').status, 2);
  assert.equal(run(root, '--head').status, 2);
  assert.equal(run(root, 'Summary').stdout, '== docs/agents/pilot.md:14\n- **Summary.** 摘要句（括號內。不切）用 `a. b` 收尾。其餘本文 `x`. 不該印出\n  縮排的子行也不印\n');
});

// #1010：開頭是 `Summary:`／`摘要：` 的條目預設只印摘要，末行給取全文的指令；coordinator 不必記得加 --head。
const SUMMARIZED = {
  Zh: '- **Zh.** 摘要：跑 `a`。中文本文。\n  縮排的本文',
  En: '- **En.** Summary: run `a`. English body.',
  'Long name `x`': '- **Long name `x`.** 摘要：前綴摘要。前綴本文。',
  節: '## 節\n\n摘要：節摘要。節本文。\n\n節第二段。',
  Lines: '- **Lines.** 摘要：印 `SHOWN` 就好。本文：`HIDDEN_LINE <n>` 時重跑。',
};
function summarized(t, prefix = 'adapter-line-') {
  const root = mkdtempSync(join(realTmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'docs/agents'), { recursive: true });
  writeFileSync(join(root, 'scripts/adapter-size-budget.json'), JSON.stringify({ 'docs/agents/pilot.md': 14000 }));
  writeFileSync(join(root, 'docs/agents/pilot.md'), `${[
    SUMMARIZED.Zh, SUMMARIZED.En, SUMMARIZED['Long name `x`'], SUMMARIZED.Lines, '- **Plain.** 第一句。第二句。', SUMMARIZED.節,
  ].join('\n\n')}\n`);
  return root;
}
/** 輸出的末行提示與其餘部分；沒有提示時 command 是 undefined。 */
function split(stdout) {
  const lines = stdout.trimEnd().split('\n');
  const command = lines.at(-1).match(/^ADAPTER_LINE_SUMMARY ｜ (.*)$/)?.[1];
  return { command, body: command === undefined ? stdout : `${lines.slice(0, -1).join('\n')}\n` };
}

for (const [name, wanted, line, head] of [
  ['摘要：', 'Zh', 1, '- **Zh.** 摘要：跑 `a`。'],
  ['Summary:', 'En', 4, '- **En.** Summary: run `a`.'],
  ['前綴命中', 'Long name', 6, '- **Long name `x`.** 摘要：前綴摘要。'],
  ['標題節', '節', 12, '## 節\n摘要：節摘要。'],
]) {
  test(`有摘要的條目預設只印摘要，末行的指令執行後得到全文：${name}（#1010）`, t => {
    const root = summarized(t);
    const actual = wanted === 'Long name' ? 'Long name `x`' : wanted;
    const result = run(root, wanted);
    assert.equal(result.status, 0, result.stderr);
    const { command, body } = split(result.stdout);
    const prefix = wanted === actual ? '' : `ADAPTER_LINE_PREFIX ${wanted} → ${actual}\n`;
    assert.equal(body, `${prefix}== docs/agents/pilot.md:${line}\n${head}\n`);
    assert.match(command ?? '', / --full /);
    const full = spawnSync(...noDesktop('sh', ['-c', command]), { encoding: 'utf8' });
    assert.equal(full.status, 0, full.stderr);
    assert.equal(full.stdout, `== docs/agents/pilot.md:${line}\n${SUMMARIZED[actual]}\n`);
  });
}

test('提示只列被摘要的條目、一次輸出只有一行；--root 含空白與引號時指令照樣能跑；沒有條目被摘要時不印', t => {
  const root = summarized(t, "adapter line's ");
  const { command, body } = split(run(root, 'Zh', 'Plain', 'En', 'Zh').stdout);
  assert.ok(body.includes('- **Plain.** 第一句。第二句。\n'));
  assert.doesNotMatch(command, /Plain/);
  const full = spawnSync(...noDesktop('sh', ['-c', command]), { encoding: 'utf8' });
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stdout, `== docs/agents/pilot.md:1\n${SUMMARIZED.Zh}\n== docs/agents/pilot.md:4\n${SUMMARIZED.En}\n`);
  assert.equal(run(root, 'Plain').stdout, '== docs/agents/pilot.md:10\n- **Plain.** 第一句。第二句。\n');
});

test('--full 印全文、不加提示行；--head 照舊只印第一句、不加提示行', t => {
  const root = summarized(t);
  const full = run(root, '--full', 'Zh', 'Plain', 'Long name');
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stdout, [
    '== docs/agents/pilot.md:1', SUMMARIZED.Zh, '== docs/agents/pilot.md:10', '- **Plain.** 第一句。第二句。',
    'ADAPTER_LINE_PREFIX Long name → Long name `x`', '== docs/agents/pilot.md:6', SUMMARIZED['Long name `x`'], '',
  ].join('\n'));
  assert.equal(run(root, '--head', 'Zh', 'Plain').stdout, '== docs/agents/pilot.md:1\n- **Zh.** 摘要：跑 `a`。\n== docs/agents/pilot.md:10\n- **Plain.** 第一句。\n');
});

test('--full 與 --head、--list 併用是用法錯誤 exit 2', t => {
  const root = summarized(t);
  for (const args of [['--full', '--head', 'Zh'], ['--head', '--full', 'Zh'], ['--full', '--list'], ['--list', '--full'], ['--full']]) {
    const result = run(root, ...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /用法/);
  }
});

test('結果行只出現在有摘要條目的本文時仍查得到，從行名印起（--full 印整句）、不印提示行', t => {
  const root = summarized(t);
  for (const [args, text] of [[['HIDDEN_LINE'], ''], [['--full', 'HIDDEN_LINE'], '本文：']]) {
    const result = run(root, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `== docs/agents/pilot.md:8 Lines\n${text}\`HIDDEN_LINE <n>\` 時重跑。\n`);
  }
});

// #1010：adapter ref 較新的檔由 pilot-register 與 probe 存在 .scratch/pilot/adapter/，沒有任何一處會刪；只讀仍有效的副本。
const COPY = '.scratch/pilot/adapter/pilot.md';
const COPY_TEXT = '# 副本\n\n- **Zh.** 摘要：副本摘要。副本本文 `COPY_LINE`。\n';
/** HEAD 上 pilot.md 有 versions 各版（各一個 commit，時間是 committed 秒數）的 repo。 */
function versioned(t, versions, committed = 1_700_000_000) {
  const root = summarized(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: `${committed} +0000`, GIT_COMMITTER_DATE: `${committed} +0000` } });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '-b', 'main');
  for (const text of versions) {
    writeFileSync(join(root, 'docs/agents/pilot.md'), text);
    git('add', 'docs');
    git('commit', '-qm', 'adapter');
  }
  return { root, git };
}
function saveCopy(root, text, at) {
  mkdirSync(join(root, '.scratch/pilot/adapter'), { recursive: true });
  writeFileSync(join(root, COPY), text);
  if (at !== undefined) utimesSync(join(root, COPY), at, at);
}
const CHECKOUT_TEXT = '- **Zh.** 摘要：checkout 摘要。checkout 本文 `COPY_LINE`。\n';
const CHECKOUT_OUT = `== docs/agents/pilot.md:1\n${CHECKOUT_TEXT}`;

test('有效的副本取代 checkout 那份：標頭是副本路徑與行號，摘要、--full、--head、結果行查詢都讀它（#1010）', t => {
  const { root } = versioned(t, [CHECKOUT_TEXT]);
  saveCopy(root, COPY_TEXT);
  const { command, body } = split(run(root, 'Zh').stdout);
  assert.equal(body, `== ${COPY}:3\n- **Zh.** 摘要：副本摘要。\n`);
  assert.equal(spawnSync(...noDesktop('sh', ['-c', command]), { encoding: 'utf8' }).stdout, `== ${COPY}:3\n- **Zh.** 摘要：副本摘要。副本本文 \`COPY_LINE\`。\n`);
  assert.equal(run(root, '--head', 'Zh').stdout, body);
  assert.equal(run(root, 'COPY_LINE').stdout, `== ${COPY}:3 Zh\n副本本文 \`COPY_LINE\`。\n`);
});

test('--list 有有效副本時列副本的條目，檔案欄仍是 repo 路徑', t => {
  const { root } = versioned(t, [CHECKOUT_TEXT]);
  saveCopy(root, `${COPY_TEXT}\n- **New.** 只在副本\n`);
  assert.equal(run(root, '--list').stdout, 'docs/agents/pilot.md Zh\ndocs/agents/pilot.md New\n');
});

test('副本內容是 HEAD 歷史出現過的版本（checkout 已追上又往前走）：讀 checkout，mtime 較新也一樣', t => {
  const { root } = versioned(t, [COPY_TEXT, CHECKOUT_TEXT]);
  saveCopy(root, COPY_TEXT);
  assert.equal(run(root, '--full', 'Zh').stdout, CHECKOUT_OUT);
});

test('副本的版本只在合併進來的分支上出現過、合併結果與它不同：仍算 HEAD 歷史，讀 checkout', t => {
  const { root, git } = versioned(t, ['# base\n']);
  git('switch', '-qc', 'side');
  writeFileSync(join(root, 'docs/agents/pilot.md'), COPY_TEXT);
  git('commit', '-qam', 'side');
  git('switch', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-commit', 'side');
  writeFileSync(join(root, 'docs/agents/pilot.md'), '# base\n');
  git('commit', '-qam', 'merge');
  writeFileSync(join(root, 'docs/agents/pilot.md'), CHECKOUT_TEXT);
  git('commit', '-qam', 'next');
  saveCopy(root, COPY_TEXT);
  assert.equal(run(root, '--full', 'Zh').stdout, CHECKOUT_OUT);
});

test('副本 mtime 早於 HEAD 最後改該檔的 commit（squash 合併後 HEAD 沒有那一版）：讀 checkout；晚於才讀副本', t => {
  const { root } = versioned(t, [CHECKOUT_TEXT], 1_700_000_000);
  saveCopy(root, COPY_TEXT, 1_699_999_000);
  assert.equal(run(root, '--full', 'Zh').stdout, CHECKOUT_OUT);
  saveCopy(root, COPY_TEXT, 1_700_000_100);
  assert.match(run(root, '--full', 'Zh').stdout, /^== \.scratch\/pilot\/adapter\/pilot\.md:3\n/);
});

test('HEAD 從沒有這個路徑：不以 commit 時間擋，讀副本', t => {
  const { root, git } = versioned(t, []);
  git('commit', '-q', '--allow-empty', '-m', 'empty');
  saveCopy(root, COPY_TEXT, 1);
  assert.match(run(root, '--full', 'Zh').stdout, /^== \.scratch\/pilot\/adapter\/pilot\.md:3\n/);
});

test('不是 git repo、或 git 指令失敗（還沒有 commit）：有副本也讀 checkout', t => {
  const root = summarized(t);
  writeFileSync(join(root, 'docs/agents/pilot.md'), CHECKOUT_TEXT);
  saveCopy(root, COPY_TEXT);
  const plain = run(root, '--full', 'Zh');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, CHECKOUT_OUT);
  assert.equal(plain.stderr, '');
  const { root: unborn } = versioned(t, []);
  writeFileSync(join(unborn, 'docs/agents/pilot.md'), CHECKOUT_TEXT);
  saveCopy(unborn, COPY_TEXT);
  assert.equal(run(unborn, '--full', 'Zh').stdout, CHECKOUT_OUT);
});
