// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnHook, unfinishedExports } from './test/hook-timeout.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { orcaReplySource } from './test/fake-orca.mjs';
import { git } from './test/repo-fixture.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { isCoordinator, matchedTrigger, triggers } from './claude-hook-tab-state.mjs';

const script = fileURLToPath(new URL('./claude-hook-tab-state.mjs', import.meta.url));
const tabStateScript = fileURLToPath(new URL('./tab-state.mjs', import.meta.url));
const SELF = 'term_self';
const SHA = '4b14f45a922942987473d3a1b9358740c2409777';

// 專案目錄（放 docs/agents/tab-state.json）、記錄呼叫的假 Orca CLI 與 TAB_STATE_DIR。
// `terminal list` 回本分頁，title 是 Claude 的自動標題；`tabTitle` 是 Orca 分頁資料（--include-visual-layouts）裡的實際標題；`failing` 為真時每個 Orca 呼叫都回錯；`renameFails` 只讓改名回錯（true 回 `rename_failed`，字串則當錯誤碼，例如 `terminal_unsupported_for_agent_session`，#910）；`stuckTab` 時改名回 ok、分頁實際不變；`markOnList` 時每次 `terminal list` 先寫下本分頁的 `.unsupported` 標記（別的行程在 Stop 讀標題期間記下，#910）；
// `renameReply` 覆寫 rename 回傳的欄位（預設和 list 那列同一個樣本 tabId，`stuckTab` 時就是改名已送達、清單過期；`{ tabId: 'other-tab' }` 是落在別的分頁）。
// 本分頁放在 panes.first：與樣本合併後放 second 的話 first 是樣本的 term_sample，tab-state.mjs 的 isSplitChild 會當成 split pane 而不改名（#421）。
function fixture(t, { autoTitle = 'Claude 自動標題', failing = false, config, tabTitle, renameFails = false, stuckTab = false, renameReply = {}, markOnList = false } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'claude-hook-tab-state-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const project = join(temp, 'project');
  mkdirSync(join(project, 'docs/agents'), { recursive: true });
  if (config) writeFileSync(join(project, 'docs/agents/tab-state.json'), JSON.stringify(config));
  const log = join(temp, 'orca.log');
  writeFileSync(log, '');
  const dir = join(temp, 'titles');
  const cli = join(temp, 'orca');
  const tab = join(temp, 'tab-title');
  if (tabTitle !== undefined) writeFileSync(tab, tabTitle);
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs'); const [, b] = process.argv.slice(2); const arg = k => process.argv[process.argv.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
${orcaReplySource()}
if (${markOnList} && b === 'list') { fs.mkdirSync(${JSON.stringify(dir)}, { recursive: true }); fs.writeFileSync(${JSON.stringify(join(dir, `${SELF}.unsupported`))}, 'x'); }
if (${failing}) fail('runtime_unavailable');
else if (b === 'list' && fs.existsSync(${JSON.stringify(tab)}) && process.argv.includes('--include-visual-layouts')) reply('list-visual', { visualLayouts: [{ root: { second: { tabs: [{ title: fs.readFileSync(${JSON.stringify(tab)}, 'utf8'), panes: { first: { handle: ${JSON.stringify(SELF)} } } }] } } }] });
else if (b === 'list') reply('list', { terminals: [{ handle: ${JSON.stringify(SELF)}, title: ${JSON.stringify(autoTitle)} }], totalCount: 1 });
else if (b === 'rename' && ${JSON.stringify(Boolean(renameFails))}) fail(${JSON.stringify(typeof renameFails === 'string' ? renameFails : 'rename_failed')});
else if (b === 'rename') {
  if (!${stuckTab} && fs.existsSync(${JSON.stringify(tab)})) fs.writeFileSync(${JSON.stringify(tab)}, arg('--title'));
  reply('rename', { rename: { handle: arg('--terminal'), title: arg('--title'), ...${JSON.stringify(renameReply)} } });
}
`);
  chmodSync(cli, 0o755);
  const transcript = join(temp, 'transcript.jsonl');
  const record = (title, handle = SELF) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, handle), title); };
  const recorded = (handle = SELF) => existsSync(join(dir, handle)) ? readFileSync(join(dir, handle), 'utf8') : null;
  const env = extra => ({ ...process.env, ORCA_CLI_COMMAND: cli, ORCA_TERMINAL_HANDLE: SELF, TAB_STATE_DIR: dir, CLAUDE_PROJECT_DIR: project, ...extra });
  const hook = (input, extra = {}) => spawnHook('node', [script], {
    input: typeof input === 'string' ? input : JSON.stringify({ cwd: project, transcript_path: transcript, ...input }), encoding: 'utf8', env: env(extra),
  });
  // agent 自己跑的 `node scripts/tab-state.mjs <狀態>`（/retro 最後一步切待關閉、回頭再做時切處理中）；讀回輪詢縮短，不符時不必等 5 秒。
  const tabState = (...args) => spawnHook('node', [tabStateScript, ...args], {
    encoding: 'utf8', env: env({ TAB_STATE_VERIFY_MS: '300', TAB_STATE_VERIFY_RETRY_MS: '50' }),
  });
  // 預設是 worker session：使用者指令是 `/issue-run <文字裡 DONE 的號碼，沒有就 126> --worker x`；`prompt` 換成別的 session 的指令（例如 coordinator 的 /issue-pilot）。
  const say = (text, prompt = `/issue-run ${text.match(/^DONE (\d+) /m)?.[1] ?? 126} --worker x`) => writeFileSync(transcript, [
    { type: 'user', message: { role: 'user', content: prompt } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
  ].map(entry => JSON.stringify(entry)).join('\n'));
  const unconfirmed = () => existsSync(join(dir, `${SELF}.unconfirmed`)) ? JSON.parse(readFileSync(join(dir, `${SELF}.unconfirmed`), 'utf8')) : null;
  return { project, transcript, record, recorded, unconfirmed, hook, tabState, say, tabFile: tab, calls: () => readFileSync(log, 'utf8'), tabNow: () => readFileSync(tab, 'utf8') };
}

const bash = (command, stdout) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '' } });

test('Bash 輸出 LANDED：分頁轉成待 Retro，其他文字不動', t => {
  const { record, recorded, hook, calls } = fixture(t);
  record('處理中｜#21 雙池採集｜收尾｜land');
  const result = hook(bash('node scripts/land.mjs issue/21-pool --title x --body-file b.md', `PUSHED\nPR 130\nLANDED 130 ${SHA}\n`));
  assert.equal(result.status, 0, result.stderr);
  assert.match(calls(), /^terminal rename --terminal term_self --title 待 Retro｜#21 雙池採集｜收尾｜land --json$/m);
  assert.equal(recorded(), '待 Retro｜#21 雙池採集｜收尾｜land');
});

for (const line of ['HANDED_OFF term_new', 'HANDED_OFF term_new name ron-skills-ac']) {
  test(`pilot-handoff 印 ${line}：舊 coordinator 分頁轉成待 Retro`, t => {
    const { record, recorded, hook } = fixture(t);
    record('處理中｜[維運] issue-pilot coordinator');
    assert.equal(hook(bash('node scripts/pilot-handoff.mjs --session s --pid 1 --reason x', `${line}\n`)).status, 0);
    assert.equal(recorded(), '待 Retro｜[維運] issue-pilot coordinator');
  });
}

test('其他 Bash 輸出、其他工具：不呼叫 Orca', t => {
  const { record, hook, calls } = fixture(t);
  record('處理中｜#21 雙池採集｜實作｜測試');
  for (const input of [
    bash('node scripts/land.mjs x', 'STOP ci-failed\n'),
    bash('echo', 'see LANDED 130 abc1234 above\n'),
    { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: `LANDED 130 ${SHA}` },
  ]) assert.equal(hook(input).status, 0);
  assert.equal(calls(), '');
});

test('Stop：worker 最後一段文字是 DONE 結果行就轉成待 Retro，之後不再要求改名', t => {
  const { record, recorded, hook, say } = fixture(t);
  record('處理中｜#126 分頁狀態｜收尾｜候選');
  say(`摘要……\n\nDONE 126 ${SHA}`);
  const result = hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(recorded(), '待 Retro｜#126 分頁狀態｜收尾｜候選');
});

// #650：現任 coordinator 只會是處理中，直到 HANDED_OFF。被 push gate 通知叫醒的一輪，回報裡單獨一行轉述 worker 的 DONE 結果行（中間或結尾），
// Stop 不能把 coordinator 的分頁換成待 Retro；只有這個 session 自己是該 Issue 的 worker（`/issue-run <n> --worker`）才算。
test('Stop：coordinator 轉述 worker 的 DONE 結果行不換成待 Retro；HANDED_OFF 才換', t => {
  const COORDINATOR = '<command-message>issue-pilot</command-message>\n<command-name>/issue-pilot</command-name>\n<command-args></command-args>';
  const { record, recorded, hook, say, calls } = fixture(t);
  record('處理中｜[維運] issue-pilot coordinator');
  for (const text of [`Push gate：batch 649 已落地。\n\nDONE 649 ${SHA}\n\n下一輪 30 分鐘後。`, `worker 回報：\n\nDONE 649 ${SHA}`]) {
    say(text, COORDINATOR);
    const result = hook({ hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(recorded(), '處理中｜[維運] issue-pilot coordinator', text);
  }
  // 別的 Issue 的 worker 轉述別張單的 DONE 也不算
  say(`DONE 649 ${SHA}`, '/issue-run 650 --worker x');
  assert.equal(hook({ hook_event_name: 'Stop', stop_hook_active: false }).status, 0);
  assert.equal(recorded(), '處理中｜[維運] issue-pilot coordinator');
  assert.doesNotMatch(calls(), /rename/);
  assert.equal(hook(bash('node scripts/pilot-handoff.mjs --session s --pid 1 --reason x', 'HANDED_OFF term_new\n')).status, 0);
  assert.equal(recorded(), '待 Retro｜[維運] issue-pilot coordinator');
});

test('Stop：worker 以 slash command 格式（<command-args>）開工時，自己的 DONE 結果行照常轉成待 Retro', t => {
  const { record, recorded, hook, say } = fixture(t);
  record('處理中｜#650 分頁狀態');
  say(`摘要……\n\nDONE 650 ${SHA}`, '<command-message>issue-run</command-message>\n<command-name>/issue-run</command-name>\n<command-args>650 --worker /x/.scratch/pilot/batch-649-650.md</command-args>');
  assert.equal(hook({ hook_event_name: 'Stop', stop_hook_active: false }).status, 0);
  assert.equal(recorded(), '待 Retro｜#650 分頁狀態');
});

test('Stop：別的 hook 蓋掉標題時，以 Orca 實際分頁標題為準：記錄有前綴也要補處理中；實際標題有前綴時不動', t => {
  const clobbered = fixture(t, { tabTitle: 'Claude 自動標題' });
  clobbered.say('還在跑測試。');
  clobbered.record('處理中｜Codex review 預設模型');
  const healed = clobbered.hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(healed.status, 0, healed.stderr);
  assert.equal(clobbered.tabNow(), '處理中｜Claude 自動標題');
  const live = fixture(t, { tabTitle: '處理中｜Codex review 預設模型' });
  live.say('還在跑測試。');
  assert.equal(live.hook({ hook_event_name: 'Stop', stop_hook_active: false }).status, 0);
  assert.doesNotMatch(live.calls(), /rename/);
});

// retro e87d365c#5：Stop hook exit 2 只為要 agent 跑一次 tab-state.mjs 處理中，多花一輪。
test('Stop：標題沒有前綴時 hook 自行補處理中、exit 0 不輸出；stop_hook_active 為 true 時不動；有前綴時不動', t => {
  const auto = fixture(t, { autoTitle: 'Issue-run 126 batch 126-128' });
  auto.say('還在跑測試。');
  assert.equal(auto.hook({ hook_event_name: 'Stop', stop_hook_active: true }).status, 0);
  assert.doesNotMatch(auto.calls(), /rename/);
  const healed = auto.hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(healed.status, 0, healed.stderr);
  assert.equal(healed.stdout + healed.stderr, '');
  assert.equal(auto.recorded(), '處理中｜Issue-run 126 batch 126-128');
  const { record, hook, say, calls } = fixture(t);
  say('還在跑測試。');
  record('處理中｜#126 分頁狀態｜實作｜hook');
  const allowed = hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout + allowed.stderr, '');
  assert.doesNotMatch(calls(), /rename/);
});

test('Stop：補前綴蓋不掉既有狀態：前綴格式錯、記錄是待 Retro／待關閉時不改名，exit 2 交回 agent；Stop 觸發條件優先', t => {
  for (const title of ['處理中|#126', '待 Retro|#126']) {
    const malformed = fixture(t);
    malformed.say('還在跑測試。');
    malformed.record(title);
    const denied = malformed.hook({ hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(denied.status, 2, title);
    assert.match(denied.stderr, /tab-state\.mjs/);
    assert.doesNotMatch(malformed.calls(), /rename/);
    assert.equal(malformed.recorded(), title);
  }
  for (const state of ['待 Retro', '待關閉']) {
    const clobbered = fixture(t, { tabTitle: 'Claude 自動標題' });
    clobbered.say('還在跑測試。');
    clobbered.record(`${state}｜#126 分頁狀態`);
    const denied = clobbered.hook({ hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(denied.status, 2, state);
    assert.doesNotMatch(clobbered.calls(), /rename/);
    assert.equal(clobbered.recorded(), `${state}｜#126 分頁狀態`);
  }
  const worker = fixture(t, { tabTitle: 'Claude 自動標題' });
  worker.say(`DONE 126 ${SHA}`);
  assert.equal(worker.hook({ hook_event_name: 'Stop', stop_hook_active: false }).status, 0);
  assert.equal(worker.tabNow(), '待 Retro｜Claude 自動標題');
  assert.equal(worker.calls().match(/rename/g).length, 1, 'Stop 觸發條件已換狀態，不再補處理中');
  const stuckWorker = fixture(t, { tabTitle: 'Claude 自動標題', stuckTab: true });
  stuckWorker.say(`DONE 126 ${SHA}`);
  assert.equal(stuckWorker.hook({ hook_event_name: 'Stop', stop_hook_active: false }).status, 2);
  assert.equal(stuckWorker.recorded(), '待 Retro｜Claude 自動標題', '分頁沒跟上時也不把待 Retro 蓋成處理中');
});

test('Stop：改名失敗，或回 ok 但落在別的分頁、讀回仍沒有前綴：exit 2 交回 agent', t => {
  for (const options of [{ renameFails: true }, { stuckTab: true, renameReply: { tabId: 'other-tab' } }]) {
    const { hook, say } = fixture(t, { tabTitle: 'Claude 自動標題', ...options });
    say('還在跑測試。');
    const denied = hook({ hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(denied.status, 2, JSON.stringify(options));
    assert.match(denied.stderr, /Claude 自動標題/);
    assert.match(denied.stderr, /tab-state\.mjs/);
  }
});

// #910：Orca 聊天型 worker（structworker_…）不能改分頁標題，rename 回 terminal_unsupported_for_agent_session；Stop 不能每輪都要求 agent 改名。
const UNSUPPORTED = 'terminal_unsupported_for_agent_session';

test('聊天型 worker（structworker_ handle）：Stop 不補前綴也不要求改名、不呼叫 rename；PostToolUse 也略過', t => {
  const { hook, say, calls } = fixture(t, { tabTitle: 'Claude 自動標題', renameFails: UNSUPPORTED });
  say('還在跑測試。');
  const stop = hook({ hook_event_name: 'Stop', stop_hook_active: false }, { ORCA_TERMINAL_HANDLE: 'structworker_x' });
  assert.equal(stop.status, 0, stop.stderr);
  assert.doesNotMatch(stop.stderr, /分頁狀態/);
  assert.doesNotMatch(calls(), /rename/);
  const landed = hook(bash('node scripts/land.mjs x', `LANDED 130 ${SHA}`), { ORCA_TERMINAL_HANDLE: 'structworker_x' });
  assert.equal(landed.status, 0, landed.stderr);
  assert.doesNotMatch(calls(), /rename/);
});

test('一般分頁第一次 rename 回 terminal_unsupported_for_agent_session：Stop exit 0，記下標記，之後不再呼叫 rename', t => {
  const { hook, say, calls } = fixture(t, { tabTitle: 'Claude 自動標題', renameFails: UNSUPPORTED });
  say('還在跑測試。');
  const renames = () => calls().split('\n').filter(line => /terminal rename/.test(line)).length;
  const first = hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stderr, /分頁狀態/);
  const count = renames();
  assert.ok(count >= 1);
  const second = hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stderr, /分頁狀態/);
  assert.equal(renames(), count);
});

// Codex review（#910 第 1 輪）：標記寫不進 TAB_STATE_DIR 時，當次 Stop 仍要依 Orca 回的錯誤碼略過，不要求改名。
test('rename 回 terminal_unsupported_for_agent_session 但標記寫不進去：當次 Stop 仍 exit 0、不要求改名', t => {
  const { hook, say, project } = fixture(t, { tabTitle: 'Claude 自動標題', renameFails: UNSUPPORTED });
  say('還在跑測試。');
  const blocker = join(project, 'not-a-dir');
  writeFileSync(blocker, '');
  const result = hook({ hook_event_name: 'Stop', stop_hook_active: false }, { TAB_STATE_DIR: join(blocker, 'titles') });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /分頁狀態/);
});

// 下游專案同步時發現：清單過期時 Stop 仍要求重跑改名，和 TAB_STATE_UNCONFIRMED「不必重跑」矛盾。
// Codex review（#910 第 3 輪）：Stop 讀標題期間別的行程（例如 agent 的 tab-state）剛記下改不了的標記，標題又是分隔符不對的狀態名：不要求改名。
test('Stop 讀標題時才出現 UNSUPPORTED 標記：分隔符不對也不要求改名、exit 0', t => {
  const { hook, say } = fixture(t, { tabTitle: '處理中 缺少分隔符', markOnList: true });
  say('還在跑測試。');
  const result = hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /分頁狀態/);
});

test('Stop 自己補前綴：改名已送達（同 tabId、回傳應有標題）但讀回仍是原標題，算補上、exit 0，記下清單過期記錄', t => {
  const { hook, say, recorded, unconfirmed } = fixture(t, { tabTitle: 'Claude 自動標題', stuckTab: true });
  say('還在跑測試。');
  const result = hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(recorded(), '處理中｜Claude 自動標題');
  assert.deepEqual(unconfirmed(), { title: '處理中｜Claude 自動標題', before: 'Claude 自動標題' });
});

test('Stop：tab-state 印 TAB_STATE_UNCONFIRMED 後清單仍是改名前的無前綴標題：不補前綴、不要求重跑；分頁之後換成別的標題就照常處理', t => {
  const f = fixture(t, { tabTitle: 'Claude 自動標題', stuckTab: true });
  const started = f.tabState('處理中', '--topic', '#9 清單過期');
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.stdout, 'TAB_STATE_UNCONFIRMED 處理中｜#9 清單過期\n');
  f.say('還在跑測試。');
  const renames = f.calls().match(/rename/g).length;
  const result = f.hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(f.recorded(), '處理中｜#9 清單過期', '不把過期的標題寫回去');
  assert.equal(f.calls().match(/rename/g).length, renames, 'Stop 不再改名');
  // 使用者在 Orca 介面手改成別的無前綴標題：不是清單過期，照常補前綴。
  writeFileSync(f.tabFile, '使用者手改');
  assert.equal(f.hook({ hook_event_name: 'Stop', stop_hook_active: false }).status, 0);
  assert.equal(f.recorded(), '處理中｜使用者手改');
});

test('沒有 ORCA_TERMINAL_HANDLE、Orca 呼叫失敗、輸入不合法：exit 0 不輸出', t => {
  const quiet = fixture(t);
  quiet.say('還在跑測試。');
  const failing = fixture(t, { failing: true });
  failing.say('還在跑測試。');
  for (const [{ hook }, input, extra] of [
    [quiet, { hook_event_name: 'Stop', stop_hook_active: false }, { ORCA_TERMINAL_HANDLE: '' }],
    [quiet, bash('node scripts/land.mjs x', `LANDED 130 ${SHA}`), { ORCA_TERMINAL_HANDLE: '' }],
    [failing, { hook_event_name: 'Stop', stop_hook_active: false }, {}],
    [failing, bash('node scripts/land.mjs x', `LANDED 130 ${SHA}`), {}],
    [quiet, 'not json', {}],
  ]) {
    const result = hook(input, extra);
    assert.equal(result.status, 0, JSON.stringify(input));
    assert.equal(result.stdout + result.stderr, '', JSON.stringify(input));
  }
  assert.equal(quiet.calls(), '');
});

test('PostToolUse：記下改本分頁標題的 orca terminal rename，別的分頁與要展開的標題不記', t => {
  const { recorded, hook } = fixture(t);
  const cases = [
    ['orca terminal rename --terminal "$ORCA_TERMINAL_HANDLE" --title "處理中｜#21 雙池採集｜實作｜補 TPEx 舊版格式"', '處理中｜#21 雙池採集｜實作｜補 TPEx 舊版格式'],
    [`"$ORCA_CLI_COMMAND" terminal rename --terminal ${SELF} --title '待 Retro｜#21 雙池採集｜已合入 PR #130' --json >/dev/null 2>&1`, '待 Retro｜#21 雙池採集｜已合入 PR #130'],
    ['orca terminal rename --terminal term_other --title "處理中｜別人"', '待 Retro｜#21 雙池採集｜已合入 PR #130'],
    ['orca terminal rename --terminal "$ORCA_TERMINAL_HANDLE" --title "處理中｜$TOPIC"', '待 Retro｜#21 雙池採集｜已合入 PR #130'],
  ];
  for (const [command, expected] of cases) {
    assert.equal(hook(bash(command, '')).status, 0, command);
    assert.equal(recorded(), expected, command);
  }
  assert.equal(recorded('term_other'), null);
});

test('docs/agents/tab-state.json：同名覆寫、null 停用、新增觸發條件', t => {
  const { record, recorded, hook } = fixture(t, { config: { triggers: {
    landed: null,
    'pilot-handoff': { event: 'PostToolUse', match: '^HANDED_OFF ', state: '待關閉' },
    deployed: { event: 'PostToolUse', match: '^DEPLOYED ', state: '待 Retro' },
  } } });
  record('處理中｜#21 雙池採集｜收尾｜land');
  hook(bash('node scripts/land.mjs x', `LANDED 130 ${SHA}`));
  assert.equal(recorded(), '處理中｜#21 雙池採集｜收尾｜land');
  hook(bash('deploy', 'DEPLOYED prod'));
  assert.equal(recorded(), '待 Retro｜#21 雙池採集｜收尾｜land');
  hook(bash('node scripts/pilot-handoff.mjs', 'HANDED_OFF term_new'));
  assert.equal(recorded(), '待關閉｜#21 雙池採集｜收尾｜land');
});

// 呼叫端（例如記 log 要寫 `trigger=<名稱>` 的 hook）要知道命中的是哪個觸發條件，專案自訂的也要有名稱（investing#529）。
test('triggers() 保留觸發條件名稱，matchedTrigger 傳回 { state, name, text }', t => {
  const { project } = fixture(t, { config: { triggers: {
    deployed: { event: 'PostToolUse', match: '^DEPLOYED \\S+$', state: '待 Retro' },
  } } });
  const list = triggers(project);
  assert.deepEqual(list.map(trigger => trigger.name), ['landed', 'pilot-handoff', 'worker-done', 'deployed']);
  assert.deepEqual(matchedTrigger(list, 'PostToolUse', `ok\nLANDED 130 ${SHA}\n`, 'node scripts/land.mjs x'),
    { state: '待 Retro', name: 'landed', text: `LANDED 130 ${SHA}` });
  assert.deepEqual(matchedTrigger(list, 'PostToolUse', 'DEPLOYED prod'), { state: '待 Retro', name: 'deployed', text: 'DEPLOYED prod' });
  assert.equal(matchedTrigger(list, 'PostToolUse', `LANDED 140 ${SHA}`, 'node scripts/land.mjs pilot/integration --keep-branch'), null);
  assert.equal(matchedTrigger(list, 'Stop', 'DEPLOYED prod'), null);
});

// pilot 底下是 coordinator 以 `land.mjs pilot/integration --keep-branch` 落地，還在運作的 coordinator 分頁不能被切成待 Retro。
test('landed：帶 --keep-branch 的 land.mjs（pilot coordinator 落地）不觸發', t => {
  const { record, hook, calls } = fixture(t);
  record('處理中｜[維運] issue-pilot coordinator');
  const result = hook(bash('node scripts/land.mjs pilot/integration --keep-branch --title x --body-file .scratch/pilot/pr-body.md', `LANDED 140 ${SHA}\n`));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(), '');
});

test('landed：Push gate 入口 pilot-land.mjs push（內部以 --keep-branch 落地）不觸發', t => {
  const { record, hook, calls } = fixture(t);
  record('處理中｜[維運] issue-pilot coordinator');
  const result = hook(bash("node scripts/pilot-land.mjs push --title 'batch 1：x' --check-command 'bin/check --upstream'", `LANDED 140 ${SHA}\n`));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(), '');
});

// #650：coordinator Dispatch 時認領已落地的單，issue-pool.mjs claim 印 `LANDED <n> <sha>`（exit 4，「別重派」），那不是落地動作。
test('landed：issue-pool.mjs（claim 回報既有落地）印的 LANDED 不觸發，現任 coordinator 維持處理中', t => {
  const { record, recorded, hook, calls } = fixture(t);
  record('處理中｜[維運] issue-pilot coordinator');
  for (const command of ['node scripts/issue-pool.mjs claim 649', 'cd /x && node scripts/issue-pool.mjs claim 649 --integration pilot/integration']) {
    const result = hook(bash(command, `LANDED 649 ${SHA}\n`));
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(calls(), '');
  assert.equal(recorded(), '處理中｜[維運] issue-pilot coordinator');
});

test('landed：以引號帶的 --keep-branch 選項照樣不觸發；引號裡含空白的標題、訊息才不算（spay2 #1159 Codex 發現）', t => {
  const { record, hook, calls } = fixture(t);
  record('處理中｜[維運] issue-pilot coordinator');
  for (const flag of ["'--keep-branch'", '"--keep-branch"', "--keep-'branch'"]) {
    const result = hook(bash(`node scripts/land.mjs pilot/integration ${flag} --title 'batch 1：x' --body-file b.md`, `LANDED 140 ${SHA}\n`));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls(), '', flag);
  }
});

test('landed：一般 land.mjs 的標題或內文提到 pilot-land.mjs push 時照常觸發（spay2 #1159 Codex 發現）', t => {
  const { record, recorded, hook } = fixture(t);
  record('處理中｜#21 文件｜收尾｜land');
  for (const title of ["'補上 pilot-land.mjs push 文件'", "'補上文件 (node scripts/pilot-land.mjs push)'", '"x; node scripts/pilot-land.mjs push"', "'用 --keep-branch 的說明'"]) {
    record('處理中｜#21 文件｜收尾｜land');
    const result = hook(bash(`node scripts/land.mjs issue/21-doc --title ${title} --body-file b.md`, `LANDED 130 ${SHA}\n`));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(recorded(), '待 Retro｜#21 文件｜收尾｜land', title);
  }
});

// #815：現任 coordinator 以 `tail -c 1500 …/tasks/<id>.output` 讀背景 `pilot-land.mjs push` 的輸出，最後一行 LANDED 命中 landed，
// 分頁被換成待 Retro。landed 帶 notCoordinator：專案 `.scratch/pilot/coordinator` 的 pid 是本 session（hook 的祖先程序或 $CLAUDE_PID）時不套；HANDED_OFF 照套。
const TAIL = 'tail -c 1500 /tmp/claude-1001/x/tasks/bv7h9svk7.output';
const TAIL_OUTPUT = 'PID_EXITED 1\nLANDED 809 6bf82def431fb8b509730779b3d9b2a3018bc97f\n\n[exited with code 0]';
// 測試行程是 hook 子行程的父程序，等同 coordinator 的 Claude 程序；99999999 超過 pid_max，不會是任何祖先。
const coordinatorFile = (project, pid) => {
  mkdirSync(join(project, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(project, '.scratch/pilot/coordinator'), `pid ${pid}   loop yes   since 2026-12-05T08:26:42+08:00   name ron-skills-f8\n`);
};

test('landed：現任 coordinator 讀背景 pilot-land 輸出（tail …output）看到 LANDED 不換狀態；HANDED_OFF 照換（#815）', t => {
  const { project, record, recorded, hook, calls } = fixture(t);
  record('處理中｜[維運] issue-pilot coordinator');
  coordinatorFile(project, process.pid);
  const result = hook(bash(TAIL, TAIL_OUTPUT));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(), '');
  assert.equal(recorded(), '處理中｜[維運] issue-pilot coordinator');
  assert.equal(hook(bash('node scripts/pilot-handoff.mjs --session s --pid 1 --reason x', 'HANDED_OFF term_new name ron-skills-f9\n')).status, 0);
  assert.equal(recorded(), '待 Retro｜[維運] issue-pilot coordinator');
});

test('landed：coordinator 檔是別的 pid、或沒有 coordinator 檔時照舊換成待 Retro（#815）', t => {
  for (const pid of [99999999, null]) {
    const { project, record, recorded, hook } = fixture(t);
    record('處理中｜#809 x｜收尾｜land');
    if (pid !== null) coordinatorFile(project, pid);
    assert.equal(hook(bash(TAIL, TAIL_OUTPUT)).status, 0);
    assert.equal(recorded(), '待 Retro｜#809 x｜收尾｜land', String(pid));
  }
});

test('matchedTrigger：coordinator 為真時略過 notCoordinator 的觸發條件；專案觸發條件也能帶 notCoordinator（#815）', t => {
  const { project } = fixture(t, { config: { triggers: {
    deployed: { event: 'PostToolUse', match: '^DEPLOYED \\S+$', notCoordinator: true, state: '待 Retro' },
  } } });
  const list = triggers(project);
  assert.equal(matchedTrigger(list, 'PostToolUse', TAIL_OUTPUT, TAIL, undefined, true), null);
  assert.equal(matchedTrigger(list, 'PostToolUse', TAIL_OUTPUT, TAIL, undefined, () => true), null);
  assert.equal(matchedTrigger(list, 'PostToolUse', TAIL_OUTPUT, TAIL, undefined, false)?.name, 'landed');
  assert.equal(matchedTrigger(list, 'PostToolUse', TAIL_OUTPUT, TAIL)?.name, 'landed');
  assert.equal(matchedTrigger(list, 'PostToolUse', 'DEPLOYED prod', '', undefined, true), null);
  assert.equal(matchedTrigger(list, 'PostToolUse', 'HANDED_OFF term_new', '', undefined, true)?.name, 'pilot-handoff');
  // 沒命中 notCoordinator 的觸發條件時不必判斷 coordinator
  assert.equal(matchedTrigger(list, 'PostToolUse', 'HANDED_OFF term_new', '', undefined, () => { throw new Error('不該判斷'); })?.name, 'pilot-handoff');
});

test('isCoordinator：coordinator 檔的 pid 在 session pid 裡才算；檔不存在、handoff 行、讀不到都不算（#815）', t => {
  const { project } = fixture(t);
  assert.equal(isCoordinator(project, ['123']), false);
  coordinatorFile(project, 123);
  assert.equal(isCoordinator(project, ['456', '123']), true);
  assert.equal(isCoordinator(project, ['1234']), false);
  coordinatorFile(project, process.ppid);
  assert.equal(isCoordinator(project), true, '預設的 session pid 含父程序鏈');
  coordinatorFile(project, 123);
  writeFileSync(join(project, '.scratch/pilot/coordinator'), 'handoff   from-session s   from-pid 123   at x   reason y\n');
  assert.equal(isCoordinator(project, ['123']), false);
  assert.equal(isCoordinator(undefined, ['123']), false);
});

test('PostToolUse：標題在引號裡含 & ; | 時照樣記下完整標題', t => {
  const { recorded, hook } = fixture(t);
  for (const title of ['處理中｜[研究] A & B', '處理中｜#21 x; y', '處理中｜#21 a | b']) {
    hook(bash(`orca terminal rename --terminal "$ORCA_TERMINAL_HANDLE" --title "${title}" && echo ok`, ''));
    assert.equal(recorded(), title);
  }
});

// 本 repo 的 commit 訊息常提到 rename：引號裡的 `terminal rename` 不是改名。
test('PostToolUse：只認作為指令開頭的 terminal rename，引號裡提到的不記', t => {
  const { record, recorded, hook } = fixture(t);
  record('處理中｜#126 分頁狀態｜實作｜hook');
  for (const command of [
    'git commit -m "fix: terminal rename --title 處理中｜x"',
    "echo 'orca terminal rename --terminal \"$ORCA_TERMINAL_HANDLE\" --title 處理中｜y'",
  ]) {
    hook(bash(command, ''));
    assert.equal(recorded(), '處理中｜#126 分頁狀態｜實作｜hook', command);
  }
});

// #327：worker 在 DONE 之後的同一輪跑 /retro，retro 最後一步已把分頁切成待關閉；
// Stop 時最後一段文字仍以 DONE 結果行收尾（coordinator 的 watcher 讀它），worker-done 不能再把分頁降回待 Retro。
test('Stop：分頁已是待關閉（retro 已跑完）時，DONE 結果行與 LANDED 都不降回待 Retro', t => {
  const { record, recorded, hook, say, calls } = fixture(t);
  record('待關閉｜#327 自動 retro');
  say(`retro：開了 #900。\n\nDONE 327 ${SHA}`);
  const result = hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(recorded(), '待關閉｜#327 自動 retro');
  assert.equal(hook(bash('node scripts/land.mjs issue/327-x --title x --body-file b.md', `LANDED 130 ${SHA}\n`)).status, 0);
  assert.equal(recorded(), '待關閉｜#327 自動 retro');
  assert.doesNotMatch(calls(), /rename/);
});

// #421（investing#515）：retro 結束那一輪，Stop hook 讀到的最後一段文字仍是先前的 DONE 結果行（retro 總結還沒寫進 transcript）。
// 待 Retro → /retro 切待關閉 → Stop 讀到過時的 DONE：標題維持待關閉；讀回落後（UNCONFIRMED，list 仍回舊標題）時也一樣。
test('Stop：待 Retro → 待關閉之後，過時的 DONE 結果行不改回待 Retro（含讀回落後）', t => {
  for (const stuckTab of [false, true]) {
    const f = fixture(t, { tabTitle: '處理中｜#421 分頁狀態｜收尾｜候選', stuckTab });
    f.record('處理中｜#421 分頁狀態｜收尾｜候選');
    f.say(`摘要……\n\nDONE 421 ${SHA}`);
    assert.equal(f.hook({ hook_event_name: 'Stop', stop_hook_active: false }).status, 0);
    assert.equal(f.recorded(), '待 Retro｜#421 分頁狀態｜收尾｜候選', `stuckTab=${stuckTab}`);
    const closed = f.tabState('待關閉');
    assert.equal(closed.status, 0, closed.stderr);
    // 讀回落後：改名已送達但 list 停在舊標題（#762）。
    assert.equal(closed.stdout, stuckTab ? 'TAB_STATE_UNCONFIRMED 待關閉｜#421 分頁狀態\n' : 'TAB_STATE 待關閉｜#421 分頁狀態\n');
    assert.equal(f.recorded(), '待關閉｜#421 分頁狀態', `stuckTab=${stuckTab}`);
    const renames = f.calls().match(/rename/g).length;
    const result = f.hook({ hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.recorded(), '待關閉｜#421 分頁狀態', `stuckTab=${stuckTab}`);
    assert.equal(f.calls().match(/rename/g).length, renames, `Stop 不再改名，stuckTab=${stuckTab}`);
  }
});

// 經過處理中才可以再轉待 Retro：待關閉的分頁回頭再做（切回處理中）之後，新的 DONE 照常轉成待 Retro。
test('Stop：待關閉 → 處理中 → DONE 結果行：照常轉成待 Retro', t => {
  const f = fixture(t, { tabTitle: '待關閉｜#421 分頁狀態' });
  f.record('待關閉｜#421 分頁狀態');
  const working = f.tabState('處理中');
  assert.equal(working.status, 0, working.stderr);
  assert.equal(f.recorded(), '處理中｜#421 分頁狀態');
  f.say(`摘要……\n\nDONE 421 ${SHA}`);
  const result = f.hook({ hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.recorded(), '待 Retro｜#421 分頁狀態');
  assert.equal(f.tabNow(), '待 Retro｜#421 分頁狀態');
});

// #399：只回答問題的 session（工作區乾淨、session 沒有 commit）不該被引去待 Retro，等於要使用者為一則問答跑 /retro。
test('Stop exit 2：乾淨工作區、沒有 commit 的 session，訊息指向待關閉；有改動或有 commit 的 session 訊息不變', t => {
  const QA = /只回答問題.*`node scripts\/tab-state\.mjs 待關閉`/;
  const session = (t, { dirty = false, commits = false, repo = true } = {}) => {
    const f = fixture(t);
    if (repo) git(f.project, 'init', '-q', '--initial-branch=main');
    if (repo) git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
    if (dirty) writeFileSync(join(f.project, 'note.md'), 'x');
    writeFileSync(f.transcript, [
      { type: 'user', message: { role: 'user', content: 'Orca bot 怎麼連 Claude？' } },
      ...(commits ? [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git add -A && git commit -m x' } }] } }] : []),
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '設定在 settings.json。' }] } },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    f.record('處理中|#126');
    const result = f.hook({ cwd: f.project, hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(result.status, 2, result.stderr);
    return result.stderr;
  };
  const qa = session(t);
  assert.match(qa, QA);
  const dirty = session(t, { dirty: true });
  const committed = session(t, { commits: true });
  const unknown = session(t, { repo: false });
  for (const stderr of [dirty, committed, unknown]) {
    assert.doesNotMatch(stderr, QA);
    assert.match(stderr, /工作已交付、等使用者跑 \/retro 用待 Retro，\/retro 已結束用待關閉。\n$/);
  }
  assert.equal(dirty, committed);
  assert.equal(dirty, unknown, '不是 git repo（判斷不了）時訊息不變');
  assert.ok(qa.startsWith(dirty.replace(/\n$/, '')), '問答 session 只在原訊息後補一句');
});

// #335：Orca 聊天 session 沒有 ORCA_TERMINAL_HANDLE，hook 以前一律 exit 0，聊天標題從不帶狀態前綴。
test('Orca 聊天：LANDED 以 chat rename 轉成待 Retro；Stop 時標題沒有前綴就補處理中', t => {
  const temp = mkdtempSync(join(realTmpdir(), 'claude-hook-tab-state-chat-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const id = 'a3132cac-0000-4000-8000-000000000000';
  const log = join(temp, 'orca.log');
  const live = join(temp, 'chat-title');
  const cli = join(temp, 'orca');
  writeFileSync(log, '');
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs'); const [a, b] = process.argv.slice(2); const arg = k => process.argv[process.argv.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
${orcaReplySource()}
if (a === 'chat' && b === 'rename') { fs.writeFileSync(${JSON.stringify(live)}, arg('--name')); reply('chat-rename', { name: arg('--name') }); }
else if (a === 'agent' && b === 'list') reply('agent-list', { agents: [{ orcaSessionId: ${JSON.stringify(id)}, title: fs.readFileSync(${JSON.stringify(live)}, 'utf8') }] });
else fail('unexpected');
`);
  chmodSync(cli, 0o755);
  const hook = input => spawnHook('node', [script], {
    input: JSON.stringify({ cwd: temp, ...input }), encoding: 'utf8',
    env: { ...process.env, ORCA_CLI_COMMAND: cli, ORCA_TERMINAL_HANDLE: '', ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: id, TAB_STATE_DIR: join(temp, 'titles'), CLAUDE_PROJECT_DIR: temp },
  });

  writeFileSync(live, '處理中｜#21 雙池採集｜收尾｜land');
  let result = hook(bash('node scripts/land.mjs issue/21-pool --title x --body-file b.md', `LANDED 130 ${SHA}\n`));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(live, 'utf8'), '待 Retro｜#21 雙池採集｜收尾｜land');
  assert.match(readFileSync(log, 'utf8'), new RegExp(`^chat rename --session ${id} --name 待 Retro｜#21 雙池採集｜收尾｜land --json$`, 'm'));

  writeFileSync(live, '假日物品歸位');
  rmSync(join(temp, 'titles'), { recursive: true, force: true });
  result = hook({ hook_event_name: 'Stop' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(live, 'utf8'), '處理中｜假日物品歸位');
  assert.doesNotMatch(readFileSync(log, 'utf8'), /terminal /);
});

// #687-1：切字迴圈不前進時 hook 會卡死（git-bypass 3dae65e）；解析指令的 renamedTitle 以 shell 形狀語料跑過，必須在逾時內結束。
test('shell 形狀語料：renamedTitle 在逾時內結束', () => {
  assert.deepEqual(unfinishedExports(new URL('./claude-hook-tab-state.mjs', import.meta.url), { renamedTitle: ['term_1'] }), []);
});
