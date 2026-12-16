// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-orca-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { orcaReplySource } from './test/fake-orca.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { forgetTitleRecord, launchPrompts, recordLaunchPrompt, recordTitle, recordUnconfirmed, recordUnsupported, recordedTitle, renameOutcome, renameUnsupported, sameTopic, sessionTarget, setState, staleListing, stripState, unconfirmedRename, withState } from './tab-state.mjs';

const script = fileURLToPath(new URL('./tab-state.mjs', import.meta.url));
const SELF = 'term_self';

// 記錄呼叫的假 Orca CLI：`terminal list` 回本分頁（title 是 Claude 的自動標題；`tabTitle` 是 --include-visual-layouts 回的實際分頁標題）。
// `failing` 為真時每個呼叫都回錯。標題記錄放在 fixture 的 TAB_STATE_DIR，不碰家目錄。
// `tabTitle` 有值時 rename 會改掉回報的分頁標題；`stuck` 為真時 rename 回 ok、回報的標題不變（2026-11-02 coordinator 回報改名成功，分頁實際沒變）。
// 本分頁預設是分頁的第一個 pane（擁有者）；`splitChild` 為真時本 pane 排在別的 pane 之後（orca-session-split 的 split 模式開出來的，#378）。
// `renameReply` 覆寫 rename 回傳的欄位（例如 `{ tabId: 'other-tab' }` 是改名落在別的分頁；預設和 list 那列同一個樣本 tabId）；`resendFails` 為真時第二次 rename 失敗（字串時當錯誤碼，否則 `runtime_unavailable`）。
// `overwriteWith` 有值時每次 rename 回 ok 之後，分頁標題被別的寫入者換成它（和 `stuck` 一起用：改名送達，讀回是第三個標題）。
// `renameError` 有值時 rename 回這個錯誤碼（例如 `terminal_unsupported_for_agent_session`，#910）。
// `lagReads` 是改名後還回舊標題的讀取次數。`listDelayMs` 是每次 `terminal list --include-visual-layouts` 回應前睡的毫秒數（高負載的 Orca，#520）。`overwrittenOnce` 為真時第一次 rename 回 ok、標題隨即被別的寫入者蓋回（retro 2de453a3#6：orca-tab-title hook 較晚送出的清標題）。
function fixture(t, { autoTitle = 'Claude 自動標題', failing = false, tabTitle, slow = '', stuck = false, lagReads = 0, firstRenameFails = false, slowRenames = 0, renameLands = false, overwrittenOnce = false, splitChild = false, listDelayMs = 0, renameReply = {}, resendFails = false, overwriteWith, renameError } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-state-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const log = join(temp, 'orca.log');
  writeFileSync(log, '');
  const dir = join(temp, 'titles');
  const live = join(temp, 'live-title');
  const pending = join(temp, 'pending-title');
  const lag = join(temp, 'lag-reads');
  if (tabTitle !== undefined) writeFileSync(live, tabTitle);
  writeFileSync(lag, String(lagReads));
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs'); const [, b] = process.argv.slice(2); const arg = k => process.argv[process.argv.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
${orcaReplySource()}
if (b === ${JSON.stringify(slow)}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
if (b === 'rename' && fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('terminal rename').length - 1 <= ${slowRenames}) {
  if (${renameLands}) fs.writeFileSync(${JSON.stringify(live)}, arg('--title'));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
}
if (${failing}) fail('runtime_unavailable');
else if (${firstRenameFails} && b === 'rename' && fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('terminal rename').length === 2) fail('runtime_unavailable');
else if (${JSON.stringify(Boolean(resendFails))} && b === 'rename' && fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('terminal rename').length === 3) fail(${JSON.stringify(typeof resendFails === 'string' ? resendFails : 'runtime_unavailable')});
else if (${JSON.stringify(renameError ?? null)} !== null && b === 'rename') fail(${JSON.stringify(renameError ?? null)});
else if (b === 'list' && fs.existsSync(${JSON.stringify(live)}) && process.argv.includes('--include-visual-layouts')) {
  if (${listDelayMs}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${listDelayMs});
  const left = Number(fs.readFileSync(${JSON.stringify(lag)}, 'utf8'));
  if (fs.existsSync(${JSON.stringify(pending)})) {
    if (left > 0) fs.writeFileSync(${JSON.stringify(lag)}, String(left - 1));
    else fs.renameSync(${JSON.stringify(pending)}, ${JSON.stringify(live)});
  }
  reply('list-visual', { visualLayouts: [{ root: { second: { tabs: [{ title: fs.readFileSync(${JSON.stringify(live)}, 'utf8'), panes: ${JSON.stringify(splitChild ? { first: { handle: 'term_owner' }, second: { handle: SELF } } : { first: { handle: SELF }, second: { handle: 'term_split' } })} }] } } }] });
}
else if (b === 'list') reply('list', { terminals: [{ handle: 'term_other', title: '別人' }, { handle: ${JSON.stringify(SELF)}, title: ${JSON.stringify(autoTitle)} }], totalCount: 2 });
else if (b === 'rename') {
  const overwritten = ${overwrittenOnce} && fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('terminal rename').length === 2;
  if (!${stuck} && !overwritten && fs.existsSync(${JSON.stringify(live)})) fs.writeFileSync(${JSON.stringify(pending)}, arg('--title'));
  if (${JSON.stringify(overwriteWith ?? null)} !== null) fs.writeFileSync(${JSON.stringify(live)}, ${JSON.stringify(overwriteWith ?? null)});
  reply('rename', { rename: { handle: arg('--terminal'), title: arg('--title'), ...${JSON.stringify(renameReply)} } });
}
`);
  chmodSync(cli, 0o755);
  const record = title => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, SELF), title); };
  const recorded = () => existsSync(join(dir, SELF)) ? readFileSync(join(dir, SELF), 'utf8') : null;
  const unconfirmed = () => existsSync(join(dir, `${SELF}.unconfirmed`)) ? JSON.parse(readFileSync(join(dir, `${SELF}.unconfirmed`), 'utf8')) : null;
  const run = (args, extra = {}) => spawnSync('node', [script, ...args], {
    encoding: 'utf8', env: { ...process.env, ORCA_CLI_COMMAND: cli, ORCA_TERMINAL_HANDLE: SELF, TAB_STATE_DIR: dir, ...extra },
  });
  return { dir, log, record, recorded, unconfirmed, run, calls: () => readFileSync(log, 'utf8') };
}

// #910：Orca 聊天型 worker 不能改分頁標題（terminal_unsupported_for_agent_session）。
const UNSUPPORTED = 'terminal_unsupported_for_agent_session';

test('聊天型 worker（structworker_ handle）：不呼叫 Orca，印 TAB_STATE_FAILED 與說明行、exit 0', t => {
  const { run, calls } = fixture(t);
  const result = run(['處理中', '--topic', 'x'], { ORCA_TERMINAL_HANDLE: 'structworker_x' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  const lines = result.stderr.trim().split('\n');
  assert.equal(lines[0], `TAB_STATE_FAILED 處理中 ${UNSUPPORTED}`);
  assert.match(lines[1], /structworker_x/);
  assert.match(lines[1], /不必重跑/);
  assert.equal(calls(), '');
});

test('一般分頁 rename 回 terminal_unsupported_for_agent_session：印說明行、記下標記，之後不再呼叫 rename', t => {
  const { run, calls, dir } = fixture(t, { tabTitle: 'x', renameError: UNSUPPORTED });
  const first = run(['待關閉']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, '');
  assert.match(first.stderr, new RegExp(`^TAB_STATE_FAILED 待關閉 ${UNSUPPORTED}$`, 'm'));
  assert.match(first.stderr, /不必重跑/);
  assert.ok(existsSync(join(dir, `${SELF}.unsupported`)));
  const count = calls().split('terminal rename').length;
  const second = run(['待關閉']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(calls().split('terminal rename').length, count);
});

// Codex review（#910 第 2 輪）：讀回不符後重送才收到 UNSUPPORTED，照樣是 TAB_STATE_FAILED 與說明行、exit 0，不是 TAB_STATE_MISMATCH。
test('重送的 rename 回 terminal_unsupported_for_agent_session：印 TAB_STATE_FAILED 與說明行、exit 0、stdout 空', t => {
  const { run } = fixture(t, { tabTitle: '原標題', stuck: true, resendFails: UNSUPPORTED });
  const result = run(['處理中', '--topic', '新主題'], { TAB_STATE_VERIFY_MS: '200', TAB_STATE_VERIFY_RETRY_MS: '50', TAB_STATE_MISMATCH_RECHECK_MS: '10' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, new RegExp(`^TAB_STATE_FAILED 處理中 ${UNSUPPORTED}$`, 'm'));
  assert.match(result.stderr, /不必重跑/);
});

// 標記寫不進 TAB_STATE_DIR（路徑在一般檔案底下）：第一次就收到 UNSUPPORTED 時不重試，原因照實印出；一般改名失敗的輸出與改動前相同。
test('標記寫不進去：UNSUPPORTED 不重試、照印原因；一般改名失敗仍照舊回報還原記錄的錯', t => {
  const unsupported = fixture(t, { tabTitle: 'x', renameError: UNSUPPORTED });
  const blocker = join(unsupported.dir, '..', 'not-a-dir');
  writeFileSync(blocker, '');
  const result = unsupported.run(['處理中'], { TAB_STATE_DIR: join(blocker, 'titles') });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`^TAB_STATE_FAILED 處理中 ${UNSUPPORTED}$`, 'm'));
  assert.equal(unsupported.calls().split('terminal rename').length - 1, 1);
  const generic = fixture(t, { tabTitle: 'x', renameError: 'runtime_unavailable' });
  const blocked = join(generic.dir, '..', 'not-a-dir');
  writeFileSync(blocked, '');
  const failed = generic.run(['處理中'], { TAB_STATE_DIR: join(blocked, 'titles') });
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /^TAB_STATE_FAILED 處理中 .*ENOTDIR/m);
});

test('renameUnsupported：structworker_ 開頭或有標記才是；term_ 與 chat: 沒有標記時不是', t => {
  const { dir } = fixture(t);
  const before = process.env.TAB_STATE_DIR;
  process.env.TAB_STATE_DIR = dir;
  t.after(() => { if (before === undefined) delete process.env.TAB_STATE_DIR; else process.env.TAB_STATE_DIR = before; });
  assert.equal(renameUnsupported('structworker_abc'), true);
  assert.equal(renameUnsupported('term_abc'), false);
  assert.equal(renameUnsupported('chat:abc'), false);
});

// #939（investing#919）：`.unsupported` 標記從不刪，Orca 重用 terminal handle 時新分頁永遠被拒改名；分頁關了清標題記錄時一起刪（`.unconfirmed` 也是）。
test('forgetTitleRecord：連同 .unsupported 與 .unconfirmed 標記一起刪；structworker_ 開頭的仍不能改', t => {
  const { dir } = fixture(t);
  const before = process.env.TAB_STATE_DIR;
  process.env.TAB_STATE_DIR = dir;
  t.after(() => { if (before === undefined) delete process.env.TAB_STATE_DIR; else process.env.TAB_STATE_DIR = before; });
  for (const handle of ['term_reused', 'structworker_abc']) {
    recordTitle(handle, '處理中｜x');
    assert.equal(recordUnsupported(handle), true);
    assert.equal(recordUnconfirmed(handle, { title: '處理中｜x', before: null }), true);
    assert.equal(renameUnsupported(handle), true);
    forgetTitleRecord(handle);
    assert.equal(recordedTitle(handle), null, handle);
    assert.equal(unconfirmedRename(handle), null, handle);
  }
  assert.equal(renameUnsupported('term_reused'), false);
  assert.equal(renameUnsupported('structworker_abc'), true);
});

// split 出來的子 pane 和 coordinator 同一個分頁：子 session 的 tab-state 不蓋掉擁有者的標題（#378）。
test('split 出來的子 pane：帶不帶 --topic 都不改名，印 TAB_STATE_SKIP split、exit 0', t => {
  const { record, recorded, run, calls } = fixture(t, { tabTitle: '處理中｜[維運] issue-pilot coordinator', splitChild: true });
  record('處理中｜子 session 的舊標題');
  for (const args of [['處理中', '--topic', '#12 交付'], ['待 Retro']]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'TAB_STATE_SKIP split\n');
  }
  assert.doesNotMatch(calls(), /terminal rename/);
  assert.equal(recorded(), '處理中｜子 session 的舊標題');
});

test('分頁的第一個 pane 帶 --topic：照常改名', t => {
  const { run, calls } = fixture(t, { tabTitle: '處理中｜舊' });
  const result = run(['處理中', '--topic', '新主題']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'TAB_STATE 處理中｜新主題\n');
  assert.match(calls(), /terminal rename --terminal term_self --title 處理中｜新主題/);
});

test('分頁的第一個 pane 換成處理中（不帶 --topic）：用判斷 split 時讀到的標題，只換前綴、不再讀一次', t => {
  const { run, calls } = fixture(t, { tabTitle: '待 Retro｜#21 雙池採集｜實作' });
  const result = run(['處理中']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'TAB_STATE 處理中｜#21 雙池採集｜實作\n');
  assert.equal(calls(), 'terminal list --include-visual-layouts --json\nterminal rename --terminal term_self --title 處理中｜#21 雙池採集｜實作 --json\nterminal list --include-visual-layouts --json\n');
});

test('換狀態前綴：以 Orca 實際分頁標題為準，不用過期的記錄', t => {
  const { record, recorded, run } = fixture(t, { tabTitle: '處理中｜新主題' });
  record('處理中｜舊主題');
  assert.equal(run(['待 Retro']).status, 0);
  assert.equal(recorded(), '待 Retro｜新主題');
});

test('換成處理中：只換最前面的狀態，其他文字不動，並記下新標題', t => {
  const { record, recorded, run, calls } = fixture(t);
  record('待 Retro｜#21 雙池採集｜實作｜補 TPEx 舊版格式');
  const result = run(['處理中']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(calls(), /^terminal rename --terminal term_self --title 處理中｜#21 雙池採集｜實作｜補 TPEx 舊版格式 --json$/m);
  assert.equal(recorded(), '處理中｜#21 雙池採集｜實作｜補 TPEx 舊版格式');
});

// #334：`待 Retro` 不帶 --topic 只換前綴，`處理中｜…｜規劃｜grilling` 的階段、動作與 ⏸ 殘留；#325 第 7 項：離開處理中要拿掉 ⏸。
test('離開處理中、沒帶 --topic：只留 <狀態>｜<主題>，拿掉主題後的｜段與 ⏸', t => {
  for (const [from, state, want] of [
    ['處理中｜Map#282 時機 v2｜規劃｜grilling', '待 Retro', '待 Retro｜Map#282 時機 v2'],
    ['處理中｜Map#282 時機 v2｜實作｜等核准 ⏸', '待 Retro', '待 Retro｜Map#282 時機 v2'],
    ['處理中｜#21 雙池採集 ⏸', '待 Retro', '待 Retro｜#21 雙池採集'],
    ['處理中｜[維運] issue-pilot coordinator｜交接 ⏸', '待 Retro', '待 Retro｜[維運] issue-pilot coordinator'],
    ['待 Retro｜#21 雙池採集｜已合入 PR #130', '待關閉', '待關閉｜#21 雙池採集'],
    ['處理中｜#21 雙池採集', '待 Retro', '待 Retro｜#21 雙池採集'],
    ['處理中｜[研究] A | B', '待關閉', '待關閉｜[研究] A | B'],
  ]) {
    const { record, recorded, run } = fixture(t);
    record(from);
    const result = run([state]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `TAB_STATE ${want}`, from);
    assert.equal(recorded(), want, from);
  }
});

test('離開處理中但帶 --topic：照 --topic 設整個標題，不拿掉｜段', t => {
  const { record, recorded, run } = fixture(t);
  record('處理中｜#21 雙池採集｜收尾｜land');
  const result = run(['待 Retro', '--topic', '#21 雙池採集｜已合入 PR #130']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(recorded(), '待 Retro｜#21 雙池採集｜已合入 PR #130');
});

test('沒有前綴就補上：沒有記錄時以 Orca 的自動標題為目前標題', t => {
  const { recorded, run, calls } = fixture(t, { autoTitle: 'Issue-run 126 batch 126-128' });
  const result = run(['處理中']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜Issue-run 126 batch 126-128');
  assert.match(calls(), /^terminal rename --terminal term_self --title 處理中｜Issue-run 126 batch 126-128 --json$/m);
  assert.equal(recorded(), '處理中｜Issue-run 126 batch 126-128');
});

// #141：/clear 後的新 session 跑 `tab-state 處理中`，帶出同一個 handle 上一個 session 的主題。
test('--topic：一次設定前綴與主題，不沿用記錄裡上一個 session 的主題', t => {
  const { record, recorded, run, calls } = fixture(t);
  record('處理中｜[維運] 整理 worktree');
  const result = run(['處理中', '--topic', '[維運] retro 收集']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜[維運] retro 收集');
  // 改名前那次 list 只用來判斷是不是 split 出來的 pane（#378），標題不取自它也不取自記錄。
  assert.equal(calls(), 'terminal list --include-visual-layouts --json\nterminal rename --terminal term_self --title 處理中｜[維運] retro 收集 --json\nterminal list --include-visual-layouts --json\n');
  assert.equal(recorded(), '處理中｜[維運] retro 收集');
});

test('--topic 沒有值或是空字串：exit 2，不呼叫 Orca', t => {
  const { run, calls } = fixture(t);
  for (const args of [['處理中', '--topic'], ['處理中', '--topic', ''], ['處理中', '--topic', ' ']]) {
    assert.equal(run(args).status, 2, args.join(' '));
  }
  assert.equal(calls(), '');
});

// retro spay2 92fa93fe#7：Orca 回 ok 但分頁標題沒變，只看回傳就回報了沒發生的事。
test('setState：改名送出時記錄已是新標題（hook 靠它讓路）；改名失敗還原記錄', async t => {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-state-order-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, 'titles');
  const previousDir = process.env.TAB_STATE_DIR;
  process.env.TAB_STATE_DIR = dir;
  t.after(() => { if (previousDir === undefined) delete process.env.TAB_STATE_DIR; else process.env.TAB_STATE_DIR = previousDir; });
  const seen = join(temp, 'seen');
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/bin/sh\ncp ${JSON.stringify(join(dir, SELF))} ${JSON.stringify(seen)}\nif [ -f ${JSON.stringify(join(temp, 'fail'))} ]; then echo '{"ok":false,"error":{"code":"runtime_unavailable"}}'; else echo '{"ok":true,"result":{}}'; fi\n`);
  chmodSync(cli, 0o755);
  assert.equal(await setState({ cli }, SELF, '處理中', '新主題'), '處理中｜新主題');
  assert.equal(readFileSync(seen, 'utf8'), '處理中｜新主題');
  writeFileSync(join(temp, 'fail'), '');
  await assert.rejects(setState({ cli }, SELF, '待 Retro', '別的主題'), /runtime_unavailable/);
  assert.equal(recordedTitle(SELF), '處理中｜新主題');
  forgetTitleRecord(SELF);
  await assert.rejects(setState({ cli }, SELF, '待 Retro', '別的主題'), /runtime_unavailable/);
  assert.equal(recordedTitle(SELF), null);
});

// #939 review 第 2 輪：改名失敗的還原只刪暫寫的標題記錄；同一 handle 重疊的另一個請求剛記下的 `.unsupported` 不能被一起刪掉。
test('setState 改名失敗、原本沒有記錄：還原只刪標題記錄，重疊請求寫下的 .unsupported 留著', async t => {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-state-rollback-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, 'titles');
  const previousDir = process.env.TAB_STATE_DIR;
  process.env.TAB_STATE_DIR = dir;
  t.after(() => { if (previousDir === undefined) delete process.env.TAB_STATE_DIR; else process.env.TAB_STATE_DIR = previousDir; });
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/bin/sh\necho terminal_unsupported_for_agent_session > ${JSON.stringify(join(dir, `${SELF}.unsupported`))}\necho '{"ok":false,"error":{"code":"runtime_unavailable"}}'\n`);
  chmodSync(cli, 0o755);
  await assert.rejects(setState({ cli }, SELF, '待 Retro', '主題'), /runtime_unavailable/);
  assert.equal(recordedTitle(SELF), null);
  assert.equal(renameUnsupported(SELF), true);
});

test('改名後標題被別的寫入者蓋回：再送一次，讀回相符就是成功（retro 2de453a3#6 的假 TAB_STATE_MISMATCH）', t => {
  const { run, calls, recorded } = fixture(t, { tabTitle: '785驗收單實作處理', overwrittenOnce: true });
  const result = run(['處理中', '--topic', '確認 #785 實作狀態']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜確認 #785 實作狀態');
  assert.equal(calls().split('terminal rename').length - 1, 2);
  assert.equal(recorded(), '處理中｜確認 #785 實作狀態');
});

test('--title：Orca 讀得到印實際標題、stderr 無聲；讀不到退回記錄時 stderr 印 TAB_TITLE_FROM_RECORD（retro 2de453a3#6：把記錄讀成改名已生效）', t => {
  const live = fixture(t, { tabTitle: '785驗收單實作處理' });
  live.record('處理中｜確認 #785 實作狀態');
  const shown = live.run(['--title', SELF]);
  assert.equal(shown.stdout.trim(), '785驗收單實作處理');
  assert.equal(shown.stderr, '');
  const slow = fixture(t, { tabTitle: '785驗收單實作處理', slow: 'list' });
  slow.record('處理中｜確認 #785 實作狀態');
  const fallback = slow.run(['--title', SELF], { TAB_STATE_LIST_BUDGET_MS: '200' });
  assert.equal(fallback.stdout.trim(), '處理中｜確認 #785 實作狀態');
  assert.equal(fallback.stderr.trim(), `TAB_TITLE_FROM_RECORD ${SELF}`);
});

// #520 第 1 項：高負載時單次 `terminal list --include-visual-layouts` 實測 7.9 秒，舊的 ORCA_LIST_MS 預設 6000 讀不到，--title 退回記錄、印出舊標題。
test('--title：list 要 7 秒才回時，在預設的 list 上限內讀到實際標題，不退回記錄', t => {
  const { record, run } = fixture(t, { tabTitle: '處理中｜#407 新標題', listDelayMs: 7000 });
  record('處理中｜#407 investing retro');
  const result = run(['--title', SELF]);
  assert.equal(result.stdout.trim(), '處理中｜#407 新標題');
  assert.equal(result.stderr, '');
});

// #520（investing #640、#648、#650）：list 慢到讀回窗口內只讀得到一次，兩輪讀回都還是舊標題、之後才是新標題；舊版直接印 TAB_STATE_MISMATCH。
test('兩輪讀回都只讀到一次舊標題：等一下再讀一次，相符就印 TAB_STATE、exit 0', t => {
  const { run } = fixture(t, { tabTitle: '處理中｜#640', lagReads: 2, listDelayMs: 300 });
  const result = run(['處理中', '--topic', '#640 門檻測試｜實作'], { TAB_STATE_VERIFY_MS: '100', TAB_STATE_MISMATCH_RECHECK_MS: '50' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜#640 門檻測試｜實作');
  assert.equal(result.stderr, '');
});

const STALE = { TAB_STATE_VERIFY_RETRY_MS: '1', TAB_STATE_VERIFY_MS: '50', TAB_STATE_MISMATCH_RECHECK_MS: '1' };

// #762（investing retro 1202a）：rename 回傳新標題、tabId 和 list 那列相同，list 卻一直是舊標題：改名已送達、list 過期，不是沒改名。
// 下游專案同步時發現：UNCONFIRMED 原本只印到 stderr、exit 0，只讀 stdout 的通知 hook 漏送；現在結果行一律在 stdout。
test('改名已送達（回傳新標題、同一 tabId）但讀回一直是改名前的標題：stdout 印 TAB_STATE_UNCONFIRMED，stderr 印 rename 回傳、分頁列，exit 0，記下清單過期記錄', t => {
  const { run, unconfirmed } = fixture(t, { tabTitle: 'Loop issue-pilot command', stuck: true });
  const result = run(['處理中', '--topic', '[維運] 主題'], STALE);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'TAB_STATE_UNCONFIRMED 處理中｜[維運] 主題\n');
  assert.doesNotMatch(result.stdout, /^TAB_STATE /m);
  const [rename, tab, ...rest] = result.stderr.trim().split('\n');
  assert.match(rename, /^TAB_STATE_RENAME \{/);
  assert.equal(JSON.parse(rename.slice('TAB_STATE_RENAME '.length)).rename.title, '處理中｜[維運] 主題');
  assert.match(tab, /^TAB_STATE_TAB \{/);
  assert.equal(JSON.parse(tab.slice('TAB_STATE_TAB '.length)).title, 'Loop issue-pilot command');
  assert.deepEqual(rest, []);
  assert.deepEqual(unconfirmed(), { title: '處理中｜[維運] 主題', before: 'Loop issue-pilot command' });
});

// 改名已送達、讀回卻是第三個標題（既不是應有標題也不是改名前的）：另一個寫入者蓋掉，和清單過期分開。
test('改名已送達但讀回是第三個標題：stdout 印 TAB_STATE_OVERWRITTEN 與實際標題，exit 1，不記清單過期記錄', t => {
  const { run, unconfirmed } = fixture(t, { tabTitle: 'Loop issue-pilot command', stuck: true, overwriteWith: '別的寫入者的標題' });
  const result = run(['處理中', '--topic', '[維運] 主題'], STALE);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, 'TAB_STATE_OVERWRITTEN 處理中｜[維運] 主題 actual=別的寫入者的標題\n');
  const [rename, tab, ...rest] = result.stderr.trim().split('\n');
  assert.match(rename, /^TAB_STATE_RENAME \{/);
  assert.equal(JSON.parse(tab.slice('TAB_STATE_TAB '.length)).title, '別的寫入者的標題');
  assert.deepEqual(rest, []);
  assert.equal(unconfirmed(), null);
});

test('renameOutcome：送達（同 tabId、回傳應有標題）時讀回是改名前的標題為 unconfirmed、第三個標題為 overwritten；送達不了為 mismatch', () => {
  const reply = { rename: { tabId: 't1', title: '處理中｜新' } };
  assert.equal(renameOutcome({ reply, tab: { tabId: 't1', title: '舊' }, title: '處理中｜新', before: '舊' }), 'unconfirmed');
  assert.equal(renameOutcome({ reply, tab: { tabId: 't1', title: '別人' }, title: '處理中｜新', before: '舊' }), 'overwritten');
  assert.equal(renameOutcome({ reply, tab: { tabId: 't1', title: '別人' }, title: '處理中｜新', before: null }), 'unconfirmed');
  assert.equal(renameOutcome({ reply, tab: { tabId: 't2', title: '舊' }, title: '處理中｜新', before: '舊' }), 'mismatch');
  assert.equal(renameOutcome({ reply: null, tab: { tabId: 't1', title: '舊' }, title: '處理中｜新', before: '舊' }), 'mismatch');
  assert.equal(renameOutcome({ reply: { rename: { title: '處理中｜新' } }, tab: { title: '舊' }, title: '處理中｜新', before: '舊' }), 'mismatch');
});

test('清單過期記錄：staleListing 只在記錄的標題仍是最後設定的、讀回仍是改名前的標題時成立；setState 清掉記錄', async t => {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-state-stale-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const previousDir = process.env.TAB_STATE_DIR;
  process.env.TAB_STATE_DIR = join(temp, 'titles');
  t.after(() => { if (previousDir === undefined) delete process.env.TAB_STATE_DIR; else process.env.TAB_STATE_DIR = previousDir; });
  assert.equal(staleListing(SELF, '舊'), false);
  recordTitle(SELF, '處理中｜新');
  recordUnconfirmed(SELF, { title: '處理中｜新', before: '舊' });
  assert.deepEqual(unconfirmedRename(SELF), { title: '處理中｜新', before: '舊' });
  assert.equal(staleListing(SELF, '舊'), true);
  assert.equal(staleListing(SELF, '使用者手改的標題'), false);
  recordTitle(SELF, '處理中｜更新的');
  assert.equal(staleListing(SELF, '舊'), false);
  recordTitle(SELF, '處理中｜新');
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/bin/sh\necho '{"ok":true,"result":{}}'\n`);
  chmodSync(cli, 0o755);
  await setState({ cli }, SELF, '待關閉', '新');
  assert.equal(unconfirmedRename(SELF), null);
  assert.equal(staleListing(SELF, '舊'), false);
});

// #336 第 1 項：MISMATCH 分不出 rename 沒生效、讀回延遲或別的寫入者蓋回，附上 rename 回傳與 Orca 該分頁那一列。
for (const [name, options] of [
  ['rename 回傳的 tabId 不是本分頁', { renameReply: { tabId: 'other-tab' } }],
  ['rename 回傳的標題不是應有標題', { renameReply: { title: '別的標題' } }],
  ['重送的 rename 失敗、沒有回傳', { resendFails: true }],
]) {
  test(`讀回一直是舊標題、${name}：stdout 印 TAB_STATE_MISMATCH，stderr 印 rename 回傳、分頁列，exit 1`, t => {
    const { run } = fixture(t, { tabTitle: 'Loop issue-pilot command', stuck: true, ...options });
    const result = run(['處理中', '--topic', '[維運] 主題'], STALE);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, 'TAB_STATE_MISMATCH 處理中｜[維運] 主題 actual=Loop issue-pilot command\n');
    const [rename, tab, ...rest] = result.stderr.trim().split('\n');
    assert.match(rename, /^TAB_STATE_RENAME \{/);
    assert.match(tab, /^TAB_STATE_TAB \{/);
    const row = JSON.parse(tab.slice('TAB_STATE_TAB '.length));
    assert.equal(row.title, 'Loop issue-pilot command');
    assert.match(JSON.stringify(row.panes), /"handle":"term_self"/);
    assert.deepEqual(rest, []);
  });
}

// #362 review：讀回窗口長過共用的 TAB_STATE_BUDGET_MS 時，後段讀取被中止、讀不到分頁，舊寫法把它當成沒有不符而印 TAB_STATE。
test('讀回窗口比共用時間上限長：上限到了仍照實印 TAB_STATE_MISMATCH', t => {
  const { run } = fixture(t, { tabTitle: '舊標題', stuck: true, renameReply: { tabId: 'other-tab' } });
  const result = run(['處理中', '--topic', '主題'], { TAB_STATE_BUDGET_MS: '1500', TAB_STATE_VERIFY_MS: '3000', TAB_STATE_VERIFY_RETRY_MS: '50', TAB_STATE_MISMATCH_RECHECK_MS: '1' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, 'TAB_STATE_MISMATCH 處理中｜主題 actual=舊標題\n');
});

// #332 第 4 項：investing 高負載時 rename 生效得比 3 次 × 400 ms 晚，舊版印 MISMATCH、實際已改名。
test('讀回前幾次是舊標題、之後新標題：在 TAB_STATE_VERIFY_MS 內輪詢到就印 TAB_STATE，不重送', t => {
  const { run, calls } = fixture(t, { tabTitle: '舊標題', lagReads: 8 });
  const result = run(['處理中', '--topic', '主題'], { TAB_STATE_VERIFY_RETRY_MS: '1', TAB_STATE_VERIFY_MS: '20000' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜主題');
  assert.equal(calls().split('terminal rename').length - 1, 1);
});

test('改名後讀回的標題相符：照常印 TAB_STATE、exit 0', t => {
  const { run } = fixture(t, { tabTitle: '舊標題' });
  const result = run(['處理中', '--topic', '主題']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜主題');
  assert.equal(result.stderr, '');
});

test('改名後要過一下才讀得到新標題：重讀到相符就算成功', t => {
  const { run } = fixture(t, { tabTitle: '舊標題', lagReads: 1 });
  const result = run(['處理中', '--topic', '主題'], { TAB_STATE_VERIFY_RETRY_MS: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜主題');
});

// #407 第 1 項（investing#491、#542）：同狀態只換 topic，前三次讀回仍是上一個標題；用預設的 TAB_STATE_VERIFY_MS／RETRY_MS 也要輪詢到，不印 MISMATCH。
test('處理中→處理中只換 topic、第 4 次讀回才是新標題：預設輪詢參數下印 TAB_STATE，不重送', t => {
  const { run, calls } = fixture(t, { tabTitle: '處理中｜#537 結案拒未落地分支｜調查｜讀 landing.py', lagReads: 3 });
  const result = run(['處理中', '--topic', '#537 結案拒未落地分支｜驗證｜雙軸 review']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜#537 結案拒未落地分支｜驗證｜雙軸 review');
  assert.equal(calls().split('terminal rename').length - 1, 1);
});

test('讀不到分頁（舊版 Orca、連不上）不算不符：照常印 TAB_STATE、exit 0', t => {
  const { run } = fixture(t);
  const result = run(['處理中', '--topic', '主題']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜主題');
  assert.equal(result.stderr, '');
});

test('改名後讀回太慢：不算不符，照常印 TAB_STATE、exit 0', t => {
  const { run } = fixture(t, { slow: 'list' });
  const result = run(['處理中', '--topic', '主題'], { TAB_STATE_LIST_BUDGET_MS: '300', TAB_STATE_BUDGET_MS: '20000' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 處理中｜主題');
});

test('沒有 ORCA_TERMINAL_HANDLE：exit 0 不輸出、不改記錄', t => {
  const { recorded, run } = fixture(t);
  const result = run(['待關閉'], { ORCA_TERMINAL_HANDLE: '' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout + result.stderr, '');
  assert.equal(recorded(), null);
});

// #295：`tab-state 處理中 --topic …` 只有 exit 0、沒有 TAB_STATE 行，分不出成功或失敗。
test('Orca 呼叫失敗：exit 0、stdout 空、stderr 印 TAB_STATE_FAILED 與原因，不改記錄', t => {
  const { recorded, run } = fixture(t, { failing: true });
  const result = run(['待關閉']);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'TAB_STATE_FAILED 待關閉 runtime_unavailable');
  assert.equal(recorded(), null);
});

// 1102b：d6651f99 跑 `tab-state 待關閉` 只有 exit 0、沒有 TAB_STATE，分頁實際已改名但記錄還是待 Retro，#297 的分頁沒被關。
test('第一次改名失敗：再送一次，成功就印 TAB_STATE 並寫記錄', t => {
  const { record, recorded, run, calls } = fixture(t, { firstRenameFails: true });
  record('待 Retro｜x');
  const result = run(['待關閉']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 待關閉｜x');
  assert.equal(result.stderr, '');
  assert.equal(recorded(), '待關閉｜x');
  assert.equal(calls().split('terminal rename').length - 1, 2);
});

test('--title：有實際分頁標題時不用過期的記錄，查不到才用記錄；沒給 handle 是用法錯誤', t => {
  const live = fixture(t, { tabTitle: '待關閉｜x' });
  live.record('待 Retro｜x');
  assert.equal(live.run(['--title', SELF], { ORCA_TERMINAL_HANDLE: '' }).stdout.trim(), '待關閉｜x');
  const stale = fixture(t, { failing: true });
  stale.record('待關閉｜y');
  assert.equal(stale.run(['--title', SELF]).stdout.trim(), '待關閉｜y');
  assert.equal(stale.run(['--title']).status, 2);
});

test('改名逾時：stderr 講明逾時、改名可能已送達，不改記錄', t => {
  const { recorded, run } = fixture(t, { slow: 'rename' });
  const result = run(['待關閉', '--topic', 'x'], { TAB_STATE_BUDGET_MS: '300' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^TAB_STATE_FAILED 待關閉 逾時（300 ms），改名可能已送達$/m);
  assert.equal(recorded(), null);
});

// retro spay2 b1549391#4：逾時後由腳本自己讀回，不交給 agent 判斷。
const BUDGET = { TAB_STATE_BUDGET_MS: '2000', TAB_STATE_VERIFY_RETRY_MS: '1' };

test('改名逾時後讀回沒生效：再送一次，成功就印 TAB_STATE 並寫記錄', t => {
  const { recorded, run, calls } = fixture(t, { tabTitle: '舊標題', slowRenames: 2 });
  const result = run(['處理中', '--topic', 'x'], BUDGET);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^TAB_STATE 處理中｜x$/m);
  assert.equal(recorded(), '處理中｜x');
  assert.equal(calls().split('terminal rename').length - 1, 3);
});

test('改名逾時後讀回已生效：不再送，印 TAB_STATE 並寫記錄', t => {
  const { recorded, run, calls } = fixture(t, { tabTitle: '舊標題', slowRenames: 2, renameLands: true });
  const result = run(['處理中', '--topic', 'x'], BUDGET);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^TAB_STATE 處理中｜x$/m);
  assert.equal(recorded(), '處理中｜x');
  assert.equal(calls().split('terminal rename').length - 1, 2);
});

test('只換前綴、改名逾時後讀回已帶該前綴：算生效，記下實際標題', t => {
  const { recorded, run } = fixture(t, { tabTitle: '舊標題', slowRenames: 2, renameLands: true });
  const result = run(['處理中'], BUDGET);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^TAB_STATE 處理中｜舊標題$/m);
  assert.equal(recorded(), '處理中｜舊標題');
});

test('改名逾時、讀回沒生效、再送仍逾時：印 TAB_STATE_FAILED，共送三次', t => {
  const { recorded, run, calls } = fixture(t, { tabTitle: '舊標題', slow: 'rename' });
  const result = run(['處理中', '--topic', 'x'], BUDGET);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^TAB_STATE_FAILED 處理中 逾時（2000 ms），改名可能已送達$/m);
  assert.equal(recorded(), null);
  assert.equal(calls().split('terminal rename').length - 1, 3);
});

// #295：terminal list --include-visual-layouts 花 12.8 秒，超過共用的 10 秒，改名連帶被中止。
test('讀目前標題太慢：改用記錄的標題，改名照常完成', t => {
  const { record, recorded, run } = fixture(t, { slow: 'list' });
  record('處理中｜主題');
  const result = run(['待關閉'], { TAB_STATE_LIST_BUDGET_MS: '300', TAB_STATE_BUDGET_MS: '20000' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'TAB_STATE 待關閉｜主題');
  assert.equal(recorded(), '待關閉｜主題');
});

test('狀態不合法：exit 2，不呼叫 Orca', t => {
  const { run, calls } = fixture(t);
  for (const args of [[], ['完成'], ['待', 'retro']]) {
    assert.equal(run(args).status, 2, args.join(' '));
  }
  assert.equal(calls(), '');
});

test('withState、stripState：只認三種狀態加全形｜的前綴', () => {
  assert.equal(withState('待 Retro｜#126 分頁狀態｜已合入 PR #130', '待關閉'), '待關閉｜#126 分頁狀態｜已合入 PR #130');
  assert.equal(withState('#126 分頁狀態｜實作', '處理中'), '處理中｜#126 分頁狀態｜實作');
  assert.equal(stripState('完成｜#126'), '完成｜#126');
  assert.equal(stripState('處理中|#126'), '處理中|#126');
});

test('sameTopic：去掉狀態前綴與 [類別] 後比對', () => {
  assert.equal(sameTopic('處理中｜[維運] issue-pilot coordinator', 'issue-pilot coordinator'), true);
  assert.equal(sameTopic('待 Retro｜[維運] issue-pilot coordinator', '[維運] issue-pilot coordinator'), true);
  assert.equal(sameTopic('處理中｜#126 分頁狀態', 'issue-pilot coordinator'), false);
  assert.equal(sameTopic(null, ''), false);
});

// 真實情形：followups 395。spay2 的 retro-collect 複製了目錄與檔名規則來刪紀錄，這裡改了就靜默刪不到。
test('forgetTitleRecord：刪掉 recordTitle 寫的紀錄（含要轉換檔名的 handle），沒有紀錄時不丟錯', t => {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-state-'));
  const saved = process.env.TAB_STATE_DIR;
  process.env.TAB_STATE_DIR = join(temp, 'titles');
  t.after(() => {
    if (saved === undefined) delete process.env.TAB_STATE_DIR; else process.env.TAB_STATE_DIR = saved;
    rmSync(temp, { recursive: true, force: true });
  });
  for (const handle of ['term_a', 'term:a/b c']) {
    assert.equal(recordTitle(handle, '待關閉｜x'), true);
    assert.equal(recordedTitle(handle), '待關閉｜x');
    forgetTitleRecord(handle);
    assert.equal(recordedTitle(handle), null);
    forgetTitleRecord(handle);
  }
  forgetTitleRecord(undefined);
});

// #713：tab-sweep 拿 Orca 的 draft 比對這份記錄，分得出啟動 prompt 的殘留與真的草稿。
test('recordLaunchPrompt／launchPrompts：依 handle 記下送過的 prompt，重複的移到最後、最多 5 則；沒有或壞掉的記錄是空陣列', t => {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-state-'));
  const saved = process.env.TAB_STATE_DIR;
  process.env.TAB_STATE_DIR = join(temp, 'titles');
  t.after(() => {
    if (saved === undefined) delete process.env.TAB_STATE_DIR; else process.env.TAB_STATE_DIR = saved;
    rmSync(temp, { recursive: true, force: true });
  });
  assert.deepEqual(launchPrompts('term:a/b c'), []);
  assert.equal(recordLaunchPrompt('term:a/b c', '/loop /issue-pilot'), true);
  assert.equal(recordLaunchPrompt('term:a/b c', '/retro'), true);
  assert.equal(recordLaunchPrompt('term:a/b c', '/loop /issue-pilot'), true);
  assert.deepEqual(launchPrompts('term:a/b c'), ['/retro', '/loop /issue-pilot']);
  assert.equal(recordedTitle('term:a/b c'), null, '不和標題記錄混在一起');
  for (const n of [1, 2, 3, 4, 5, 6]) recordLaunchPrompt('term_x', `/p${n}`);
  assert.deepEqual(launchPrompts('term_x'), ['/p2', '/p3', '/p4', '/p5', '/p6']);
  writeFileSync(join(temp, 'titles', 'term_x.launch'), 'not json');
  assert.deepEqual(launchPrompts('term_x'), []);
  process.env.TAB_STATE_DIR = join(temp, 'titles', 'term_x.launch', 'nested');
  assert.equal(recordLaunchPrompt('term_y', '/x'), false, '寫不進去時回 false、不丟錯');
});

// #413 第 5 項（investing#510）：回報未加引號的 `待 Retro --topic …` 印 TAB_STATE_MISMATCH、加引號後正常。--topic 之前的參數以空白併起來當狀態，
// 兩種寫法送出同一個 rename；當時的 MISMATCH 是改名後讀回延遲（#332），不是參數被拆開。這條測試釘住兩種寫法等價。
test('未加引號的 `待 Retro --topic …` 與加引號同一個狀態：送出同一個 rename、印同一行 TAB_STATE', t => {
  const quoted = fixture(t, { tabTitle: '處理中｜舊' });
  const bare = fixture(t, { tabTitle: '處理中｜舊' });
  const a = quoted.run(['待 Retro', '--topic', '#12 交付']);
  const b = bare.run(['待', 'Retro', '--topic', '#12 交付']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(b.stdout, 'TAB_STATE 待 Retro｜#12 交付\n');
  assert.equal(b.stdout, a.stdout);
  assert.equal(bare.calls(), quoted.calls());
});

// Orca 聊天 session（#335）：沒有 ORCA_TERMINAL_HANDLE，只有 ORCA_STRUCTURED_SESSION 與 ORCA_AGENT_SESSION_ID（2026-11-23 macOS Orca 1.4.271 實測）。
// 假 Orca：`chat rename` 改 `chatTitle`；`agent list` 回本聊天那列，bot 的聊天那欄是 bot 名稱（`agentTitle`）；`bot chats` 回本聊天的實際標題。
const CHAT_ID = 'a3132cac-0000-4000-8000-000000000000';
function chatFixture(t, { chatTitle, agentTitle } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-state-chat-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const log = join(temp, 'orca.log');
  const live = join(temp, 'live-title');
  writeFileSync(log, '');
  writeFileSync(live, chatTitle);
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs'); const [a, b] = process.argv.slice(2); const arg = k => process.argv[process.argv.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
${orcaReplySource()}
const title = () => fs.readFileSync(${JSON.stringify(live)}, 'utf8');
if (a === 'chat' && b === 'rename') { fs.writeFileSync(${JSON.stringify(live)}, arg('--name')); reply('chat-rename', { name: arg('--name') }); }
else if (a === 'agent' && b === 'list') reply('agent-list', { agents: [{ orcaSessionId: 'other', title: '別人' }, { orcaSessionId: ${JSON.stringify(CHAT_ID)}, title: ${JSON.stringify(agentTitle ?? null)} ?? title() }] });
else if (a === 'bot' && b === 'chats') reply('bot-chats', { chats: [{ id: 'other', title: '別人', self: false }, { id: ${JSON.stringify(CHAT_ID)}, title: title(), self: true }] });
else fail('unexpected');
`);
  chmodSync(cli, 0o755);
  const env = { ORCA_CLI_COMMAND: cli, ORCA_TERMINAL_HANDLE: '', ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: CHAT_ID, TAB_STATE_DIR: join(temp, 'titles') };
  const run = (args, extra = {}) => spawnSync('node', [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env, ...extra } });
  return { run, calls: () => readFileSync(log, 'utf8'), title: () => readFileSync(live, 'utf8') };
}

test('sessionTarget：terminal 分頁用 handle；只有聊天的 session id 時是 chat:<id>；兩者都沒有、或只有 session id 沒有 ORCA_STRUCTURED_SESSION 時 null', () => {
  assert.equal(sessionTarget({ ORCA_TERMINAL_HANDLE: 'term_x', ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'abc' }), 'term_x');
  assert.equal(sessionTarget({ ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'abc' }), 'chat:abc');
  assert.equal(sessionTarget({ ORCA_AGENT_SESSION_ID: 'abc' }), null);
  assert.equal(sessionTarget({}), null);
});

// #335：investing 的 /retro-collect 在 Orca 聊天裡跑，ORCA_TERMINAL_HANDLE 是空的，tab-state 直接 exit 0，標題從沒改過。
test('Orca 聊天帶 --topic：以 chat rename 改本聊天的標題、從 agent list 讀回，印 TAB_STATE', t => {
  const { run, calls, title } = chatFixture(t, { chatTitle: '假日物品歸位與每日流程規劃收斂' });
  const result = run(['處理中', '--topic', '#335 聊天分頁狀態｜實作']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'TAB_STATE 處理中｜#335 聊天分頁狀態｜實作\n');
  assert.equal(title(), '處理中｜#335 聊天分頁狀態｜實作');
  assert.match(calls(), new RegExp(`^chat rename --session ${CHAT_ID} --name 處理中｜#335 聊天分頁狀態｜實作 --json$`, 'm'));
  assert.doesNotMatch(calls(), /terminal /);
});

test('bot 的聊天換狀態（不帶 --topic）：目前標題讀 bot chats，不用 agent list 那欄的 bot 名稱', t => {
  const { run, calls, title } = chatFixture(t, { chatTitle: '處理中｜看板同步｜實作｜跑同步', agentTitle: 'AI 工作流' });
  const result = run(['待 Retro'], { ORCA_BOT_TOOLS_TOKEN: 'token' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'TAB_STATE 待 Retro｜看板同步\n');
  assert.equal(title(), '待 Retro｜看板同步');
  assert.doesNotMatch(calls(), /agent list/);
});

test('不是 bot 的聊天換成處理中：目前標題讀 agent list 該 session 那列，只補前綴', t => {
  const { run, title } = chatFixture(t, { chatTitle: '假日物品歸位' });
  const result = run(['處理中']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(title(), '處理中｜假日物品歸位');
});
