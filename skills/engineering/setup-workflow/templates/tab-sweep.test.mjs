// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import './test/isolate-orca-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDLE_MS, STATE_FILE, coordinatorHandle, inMain, landingOf, lastDoneAt, releaseSession, rosterRows, screenBusy, sweep } from './tab-sweep.mjs';
import { ORCA_SAMPLES, mergeSample, orcaReplySource } from './test/fake-orca.mjs';
import { scriptClosure } from './test/script-deps.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

// CoS item 91 D／item 153：上游化 spay2 2958c8ac7 的 Tab sweep；判斷要比看守的 TAB_DONE 保守（前綴、lastOutputAt、畫面閒置、現任 coordinator）。
const HERE = fileURLToPath(new URL('.', import.meta.url));
const NOW = Date.parse('2026-11-25T06:00:00Z');
const MAIN = '/home/ron/code/proj';
const idle = NOW - IDLE_MS - 60_000;
const busy = NOW - 3 * 60_000;
const IDLE_SCREEN = ['● 報告完了', '✻ Cogitated for 46s', '', '╭──────────╮', '│ ❯        │', '╰──────────╯', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
const BUSY_SCREEN = ['● 跑測試中', '✻ Brewing… (12s · ↓ 1.2k tokens · esc to interrupt)', '❯'];

const term = (handle, extra = {}) => ({ handle, worktreePath: MAIN, tabId: `tab_${handle}`, lastOutputAt: idle, ...extra });
const TERMINALS = [
  term('term_retro'),
  term('term_close'),
  term('term_working'),
  term('term_coord'),
  term('term_self'),
  term('term_retro_recent', { lastOutputAt: busy }),
  term('term_close_busy'),
  term('term_worker', { worktreePath: '/home/ron/orca/workspaces/proj/feature-1' }),
];
const TITLES = {
  term_retro: '待 Retro｜refine 1100',
  term_close: '待關閉｜issue-queue 1125',
  term_working: '處理中｜#12 worker',
  term_coord: '待 Retro｜coordinator proj-2c',
  term_self: '處理中｜coordinator proj-2d',
  term_retro_recent: '待 Retro｜問答',
  term_close_busy: '待關閉｜retro collect 1125a',
  term_worker: '待 Retro｜#1 worker',
};
const SCREENS = { term_close_busy: BUSY_SCREEN };

/** 每個 handle 一個分頁的 visualLayouts（形狀照 list-visual 樣本：root.first.tabs[]）；panes 的 first 與 second 都寫，免得留下樣本的 term_sample。
 *  panes[handle] 給了時它是分頁的第一個 pane，handle 是 split 出來的。 */
const layouts = (titles, panes = {}) => [{
  root: { first: { tabs: Object.entries(titles).map(([handle, title]) => ({
    tabId: `tab_${handle}`, title, panes: { first: { handle: panes[handle] ?? handle }, second: { handle } },
  })) } },
}];

/** 注入的 async Orca：回應由真實樣本合出（mergeSample 不讓替身自創欄位）。 */
function fakeOrca({ terminals = TERMINALS, titles = TITLES, screens = SCREENS, drafts = {}, panes = {}, fail = {} } = {}) {
  const calls = [];
  const at = main => terminals.map(t => (t.worktreePath === MAIN ? { ...t, worktreePath: main } : t));
  const orca = main => async (...args) => {
    calls.push(args.join(' '));
    const [, sub] = args;
    if (fail[sub]) throw new Error(fail[sub]);
    if (sub === 'list') return mergeSample(ORCA_SAMPLES['list-visual'], { terminals: at(main), visualLayouts: layouts(titles, panes) }, 'list-visual');
    if (sub === 'read') {
      const handle = args[args.indexOf('--terminal') + 1];
      return mergeSample(ORCA_SAMPLES.read, { terminal: { handle, tail: screens[handle] ?? IDLE_SCREEN, draft: drafts[handle] ?? '' } }, 'read');
    }
    if (sub === 'send') return ORCA_SAMPLES.send;
    if (sub === 'close') return ORCA_SAMPLES.close;
    throw new Error(`unexpected ${sub}`);
  };
  return { orca, calls };
}

function fixture(state) {
  const main = mkdtempSync(join(realTmpdir(), 'tab-sweep-'));
  mkdirSync(join(main, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(main, '.scratch/pilot/sessions.md'), '2026-11-25T00:56:25Z   handoff from-session abc → terminal term_coord   reason HANDOFF_DUE\n');
  if (state) writeFileSync(join(main, STATE_FILE), JSON.stringify(state));
  return main;
}

const run = (main, extra = {}) => {
  const recorded = [];
  const fake = extra.fake ?? fakeOrca();
  return sweep({ main, orca: fake.orca(main), self: 'term_self', now: NOW, record: (line, reason) => recorded.push(`${line} — ${reason}`), ...extra })
    .then(result => ({ ...result, recorded, calls: fake.calls }));
};
const sendsAndCloses = calls => calls.filter(c => /^terminal (send|close) /.test(c));

test('待關閉的分頁被關、待 Retro 的分頁送 /retro；處理中、現任 coordinator、自己、其他 worktree 不動', async () => {
  const main = fixture();
  try {
    const { lines, calls, recorded } = await run(main);
    assert.deepEqual(sendsAndCloses(calls), [
      'terminal send --terminal term_retro --text /retro --enter',
      'terminal close --terminal term_close --tab',
    ]);
    assert.ok(lines.includes('TAB_RETRO_SENT term_retro 待 Retro｜refine 1100'));
    assert.ok(lines.includes('TAB_CLOSED term_close 待關閉｜issue-queue 1125'));
    assert.ok(lines.includes('TAB_SKIP term_working working'));
    assert.ok(lines.includes('TAB_SKIP term_coord coordinator'));
    assert.ok(lines.includes('TAB_SKIP term_self self'));
    assert.ok(lines.includes('TAB_SKIP term_retro_recent not-idle 3m'));
    assert.equal(lines.at(-1), 'SUMMARY sent=1 closed=1 skipped=5 failed=0 other=1');
    assert.ok(!calls.some(c => /term_(worker|coord|self|working)\b/.test(c)), '不讀、不送、不關這些分頁的畫面');
    assert.equal(recorded.length, 3, '動作各記一筆 decisions，最後再記一筆 SUMMARY');
    assert.match(recorded.at(-1), /^SUMMARY sent=1 closed=1 skipped=5 failed=0 other=1 — /);
    const state = JSON.parse(readFileSync(join(main, STATE_FILE), 'utf8'));
    assert.deepEqual(Object.keys(state.sent), ['term_retro']);
    const again = await run(main);
    assert.ok(again.lines.some(l => l.startsWith('TAB_SKIP term_retro already-sent ')), '同一 handle 只送一次');
    assert.ok(!again.calls.some(c => c.startsWith('terminal send')));
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

// #649：retro-collect 收完、report 已落地，分頁標題卻留在處理中｜，狀態列殘留「1 shell still running」或「← 1 agent」，
// 這裡每輪 TAB_SKIP working，分頁 12 小時沒人關。收集者（.scratch/retro/collector）啟動後已有 report 或 collect 紀錄時當待關閉處理。
test('收完的收集者分頁停在處理中｜、狀態列殘留 shell／agent 計數：當待關閉關掉；還沒收完的仍是 working', async () => {
  const main = fixture();
  try {
    const started = NOW - 3 * 3_600_000;
    mkdirSync(join(main, '.scratch/retro/reports'), { recursive: true });
    writeFileSync(join(main, '.scratch/retro/collector'), `${new Date(started).toISOString()} term_collect\n`);
    const old = join(main, '.scratch/retro/reports/2026-11-24-1124a.md');
    writeFileSync(old, 'x');
    utimesSync(old, (started - 3_600_000) / 1000, (started - 3_600_000) / 1000);
    const residue = ['✻ Baked for 20m 9s · done 3:34 PM', '', '│ ❯        │', '  ⏵⏵ auto mode on · 1 shell still running · ← 1 agent'];
    const fake = () => fakeOrca({
      terminals: [term('term_collect'), term('term_working')],
      titles: { term_collect: '處理中｜retro-collect', term_working: '處理中｜#12 worker' },
      screens: { term_collect: residue },
    });
    const before = await run(main, { fake: fake() });
    assert.ok(before.lines.includes('TAB_SKIP term_collect working'), '啟動前的舊 report 不算收完');
    const report = join(main, '.scratch/retro/reports/2026-11-25-1125a.md');
    writeFileSync(report, 'x');
    utimesSync(report, (NOW - 3_600_000) / 1000, (NOW - 3_600_000) / 1000);
    const after = await run(main, { fake: fake() });
    assert.deepEqual(sendsAndCloses(after.calls), ['terminal close --terminal term_collect --tab']);
    assert.ok(after.lines.includes('TAB_CLOSED term_collect 處理中｜retro-collect'));
    assert.ok(after.lines.includes('TAB_SKIP term_working working'), '不是收集者的處理中｜照舊不動');
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

// #907（retro 1211a）：落地失敗時 collect 行（帶 stopped）與報告都已寫，收集者還在等 CI；分頁不能被當成待關閉關掉。
test('收集者啟動後最新 collect 行帶 stopped:true（報告也在）：分頁仍是 working 不關；沒有 stopped 的行照舊算收完', async () => {
  const main = fixture();
  try {
    const started = NOW - 3 * 3_600_000;
    const retro = join(main, '.scratch/retro');
    mkdirSync(join(retro, 'reports'), { recursive: true });
    writeFileSync(join(retro, 'collector'), `${new Date(started).toISOString()} term_collect\n`);
    const report = join(retro, 'reports/2026-12-11-1211a.md');
    writeFileSync(report, 'x');
    utimesSync(report, (NOW - 3_600_000) / 1000, (NOW - 3_600_000) / 1000);
    const line = extra => `${JSON.stringify({ time: new Date(NOW - 3_600_000).toISOString(), event: 'collect', key: '1211a', collected: 2, items: [{ ref: '#903', result: 'landing stopped: ci-not-started, PR #906 open' }], ...extra })}\n`;
    writeFileSync(join(retro, 'triggers.log'), line({ stopped: true }));
    const residue = ['✻ Baked for 20m 9s · done 3:34 PM', '', '│ ❯        │', '  ⏵⏵ auto mode on · 1 shell still running'];
    const fake = () => fakeOrca({ terminals: [term('term_collect')], titles: { term_collect: '處理中｜retro-collect' }, screens: { term_collect: residue } });
    const stopped = await run(main, { fake: fake() });
    assert.deepEqual(sendsAndCloses(stopped.calls), []);
    assert.ok(stopped.lines.includes('TAB_SKIP term_collect working'));
    writeFileSync(join(retro, 'triggers.log'), line({}));
    const old = await run(main, { fake: fake() });
    assert.deepEqual(sendsAndCloses(old.calls), ['terminal close --terminal term_collect --tab']);
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

test('畫面不閒置就跳過：工作中、有草稿、看不到空的 ❯；看不清楚的記一筆且只記一次', async () => {
  const main = fixture();
  try {
    const screens = { term_retro: ['● 想一下', '✶ Pondering…', '❯'], term_close: ['● 報告', '❯ /retro 打到一半'], term_close_busy: BUSY_SCREEN };
    const { lines, calls, recorded } = await run(main, { fake: fakeOrca({ screens }) });
    assert.deepEqual(sendsAndCloses(calls), []);
    assert.ok(lines.includes('TAB_SKIP term_retro screen-busy'));
    assert.ok(lines.includes('TAB_SKIP term_close screen-no-prompt'));
    assert.ok(lines.includes('TAB_SKIP term_close_busy screen-busy'));
    const notSummary = rows => rows.map(r => r.split(' — ')[0]).filter(r => !r.startsWith('SUMMARY '));
    assert.deepEqual(notSummary(recorded), ['TAB_SKIP term_close screen-no-prompt']);
    const again = await run(main, { fake: fakeOrca({ screens }) });
    assert.deepEqual(notSummary(again.recorded), [], '同一分頁同一原因不重記');
    const unreadable = await run(main, { fake: fakeOrca({ fail: { read: 'timeout terminal read 15000ms' } }) });
    assert.ok(unreadable.lines.includes('TAB_SKIP term_retro screen-unreadable timeout terminal read 15000ms'));
    assert.deepEqual(sendsAndCloses(unreadable.calls), []);
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

// #646：coordinator 漏跑第 4 步時 decisions.md 沒有任何 Tab sweep 列，看守分不出「跑了但沒事」與「沒跑」；每輪都記一筆 SUMMARY。
test('全是 TAB_SKIP 的一輪也在 decisions 記一筆 SUMMARY；dry-run 不記', async () => {
  const main = fixture();
  try {
    const terminals = [term('term_w'), term('term_self')];
    const titles = { term_w: '處理中｜w', term_self: '處理中｜self' };
    const { lines, recorded } = await run(main, { fake: fakeOrca({ terminals, titles }) });
    assert.ok(lines.every(l => l.startsWith('TAB_SKIP ') || l.startsWith('SUMMARY ')), lines.join('\n'));
    assert.deepEqual(recorded.map(r => r.split(' — ')[0]), [lines.at(-1)]);
    assert.match(lines.at(-1), /^SUMMARY sent=0 closed=0 skipped=2 failed=0 /);
    const dry = await run(main, { dryRun: true, fake: fakeOrca({ terminals, titles }) });
    assert.deepEqual(dry.recorded, []);
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

// #660：sessions.md 讀不到（例如是目錄，EISDIR）時直接拋錯，CLI exit 1、stdout 空、decisions.md 沒有列，看守會判成沒跑。
test('sessions.md 讀不到：印 TAB_SWEEP_FAILED sessions 再印 SUMMARY，兩列都記，不動任何分頁', async () => {
  const main = fixture();
  try {
    rmSync(join(main, '.scratch/pilot/sessions.md'));
    mkdirSync(join(main, '.scratch/pilot/sessions.md'));
    const { lines, recorded, calls } = await run(main);
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], /^TAB_SWEEP_FAILED sessions \S/);
    assert.equal(lines[1], 'SUMMARY sent=0 closed=0 skipped=0 failed=0 other=0');
    assert.deepEqual(recorded.map(r => r.split(' — ')[0]), lines);
    assert.deepEqual(sendsAndCloses(calls), []);
    assert.ok(!calls.some(c => c.startsWith('terminal read')), '不讀任何分頁的畫面');
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

test('screenBusy：esc to interrupt、spinner、…ing…、草稿、沒有空提示列都不算閒置；框線內的空 ❯ 算', () => {
  assert.equal(screenBusy(IDLE_SCREEN), null);
  assert.equal(screenBusy(['❯']), null);
  assert.equal(screenBusy(['● x', '❯\u00a0']), null);
  assert.equal(screenBusy(BUSY_SCREEN), 'screen-busy');
  assert.equal(screenBusy(['  Running tests (esc to interrupt)', '❯']), 'screen-busy');
  assert.equal(screenBusy(['✻ Compacting conversation…', '❯']), 'screen-busy');
  assert.equal(screenBusy(['❯'], '/retro', ['/loop /issue-pilot']), 'screen-draft');
  assert.equal(screenBusy(['❯'], '打一半'), 'screen-draft');
  assert.equal(screenBusy(['❯ 打一半']), 'screen-no-prompt');
  assert.equal(screenBusy([]), 'screen-no-prompt');
});

// #813：scrollback 的一般內文「OVERLAY_FAILED grilling：…/overlays/grilling.patch」被 `\w+ing…` 當成狀態行，閒置的待關閉分頁 159 分鐘清不掉。
test('screenBusy：內文裡的 xxxing… 不算工作中；只認行首 spinner 字元的 …ing… 狀態行', () => {
  const retroText = ['● 回報', '  OVERLAY_FAILED grilling：…/overlays/grilling.patch', '  - Pending checks: running… later', ''];
  assert.equal(screenBusy([...retroText, '❯']), null);
  assert.equal(screenBusy([...retroText, ...IDLE_SCREEN]), null);
  assert.equal(screenBusy([...retroText, '✻ Baking… (12s)', '❯']), 'screen-busy');
  assert.equal(screenBusy([...retroText, '· Thinking…', '❯']), 'screen-busy');
  assert.equal(screenBusy([...retroText, '✶ Pondering…', '❯']), 'screen-busy');
  assert.equal(screenBusy([...retroText, '  Running tests (esc to interrupt)', '❯']), 'screen-busy');
});

// #713：Orca 的 draft 留著分頁啟動時送的 prompt（`/loop /issue-pilot`），畫面輸入框卻是空的 `❯`，每輪 TAB_SKIP screen-draft、分頁 193 分鐘沒關。
// G51 定案：draft 等於這個分頁已記下的啟動 prompt、最後一行 ❯ 提示列是空的，才當殘留；沒有記錄時退到「`/` 開頭的單行」加空提示列。
test('screenBusy：draft 是已記下的啟動 prompt、最後一行 ❯ 是空的才當殘留；沒有記錄時只放過 / 開頭的單行', () => {
  const launch = ['/loop /issue-pilot'];
  assert.equal(screenBusy(IDLE_SCREEN, '/loop /issue-pilot', launch), null);
  assert.equal(screenBusy(IDLE_SCREEN, '  /loop /issue-pilot\n', launch), null, '前後空白不算差別');
  assert.equal(screenBusy(IDLE_SCREEN, '/loop /issue-pilot 再補一句', launch), 'screen-draft', '不等於啟動 prompt');
  assert.equal(screenBusy(['❯', '❯ /loop /issue-pilot'], '/loop /issue-pilot', launch), 'screen-draft', '最後一行 ❯ 有字：真的打在輸入框');
  assert.equal(screenBusy(BUSY_SCREEN, '/loop /issue-pilot', launch), 'screen-busy');
  assert.equal(screenBusy(IDLE_SCREEN, '/loop /issue-pilot'), null, '沒有記錄：/ 開頭的單行放過');
  assert.equal(screenBusy(IDLE_SCREEN, '/retro', []), null);
  assert.equal(screenBusy(IDLE_SCREEN, '打一半的話'), 'screen-draft', '沒有記錄：不是 / 開頭');
  assert.equal(screenBusy(IDLE_SCREEN, '/loop\n/issue-pilot'), 'screen-draft', '沒有記錄：多行');
  assert.equal(screenBusy(['❯ /retro'], '/retro'), 'screen-draft', '沒有記錄：提示列有字');
});

test('殘留的啟動 prompt 不擋關分頁，真的草稿仍 TAB_SKIP screen-draft；送 /retro 後記下它；lastOutputAt 晚於現在不印負分鐘', async () => {
  const main = fixture();
  try {
    const terminals = [term('term_launch'), term('term_typed'), term('term_bare'), term('term_retro'), term('term_future', { lastOutputAt: NOW + 30_000 })];
    const titles = { term_launch: '待關閉｜Loop issue-pilot command', term_typed: '待關閉｜typed', term_bare: '待關閉｜bare', term_retro: '待 Retro｜r', term_future: '待關閉｜future' };
    const drafts = { term_launch: '/loop /issue-pilot', term_typed: '/loop /issue-pilot', term_bare: '/issue-run 12 --worker x' };
    const launches = { term_launch: ['/loop /issue-pilot'], term_typed: ['/issue-run 9 --worker y'] };
    const remembered = [];
    const { lines, calls } = await run(main, {
      fake: fakeOrca({ terminals, titles, drafts }), launched: handle => launches[handle] ?? [],
      remember: (handle, prompt) => remembered.push(`${handle} ${prompt}`),
    });
    assert.ok(lines.includes('TAB_CLOSED term_launch 待關閉｜Loop issue-pilot command'), lines.join('\n'));
    assert.ok(lines.includes('TAB_SKIP term_typed screen-draft /loop /issue-pilot'), '有記錄但 draft 不等於它；結果行帶 draft 前 40 字（#734）');
    assert.ok(lines.includes('TAB_CLOSED term_bare 待關閉｜bare'), '沒有記錄：/ 開頭單行加空提示列');
    assert.ok(lines.includes('TAB_SKIP term_future not-idle 0m'));
    assert.ok(!lines.some(line => /not-idle -/.test(line)));
    assert.deepEqual(sendsAndCloses(calls), [
      'terminal close --terminal term_launch --tab',
      'terminal close --terminal term_bare --tab',
      'terminal send --terminal term_retro --text /retro --enter',
    ]);
    assert.deepEqual(remembered, ['term_retro /retro'], '送出的 /retro 也算這個分頁的已知 prompt');
    const dry = await run(main, { dryRun: true, fake: fakeOrca({ terminals: [term('term_r2')], titles: { term_r2: '待 Retro｜r2' } }), remember: (handle, prompt) => remembered.push(`${handle} ${prompt}`) });
    assert.ok(dry.lines.includes('TAB_RETRO_SENT term_r2 待 Retro｜r2 dry-run'));
    assert.deepEqual(remembered, ['term_retro /retro'], 'dry-run 不記');
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

test('認不出現任 coordinator 時整輪不動；split pane、同分頁其他 pane、roster 未收、roster 失敗都不關', async () => {
  const blind = fixture();
  try {
    writeFileSync(join(blind, '.scratch/pilot/sessions.md'), '');
    const { lines, calls, recorded } = await run(blind, { self: null });
    assert.deepEqual(lines, ['TAB_SWEEP_FAILED coordinator-unknown']);
    assert.deepEqual(calls, ['terminal list --include-visual-layouts']);
    assert.equal(recorded.length, 1);
  } finally {
    rmSync(blind, { recursive: true, force: true });
  }
  const main = fixture();
  try {
    const terminals = [term('term_a'), term('term_b'), term('term_c'), term('term_d'), term('term_e', { tabId: 'tab_term_d' })];
    const titles = { term_a: '待關閉｜a', term_b: '待關閉｜b', term_c: '待 Retro｜c', term_d: '待關閉｜d' };
    const roster = () => 'DONE 5d9e6069aa term_a /x.md\nCOLLECTED 11111111 term_b /y.md\nSUMMARY done=1\n';
    const { lines, calls } = await run(main, { roster, fake: fakeOrca({ terminals, titles, panes: { term_c: 'term_c2' } }) });
    assert.ok(lines.includes('TAB_SKIP term_a retro-uncollected DONE 5d9e6069'));
    assert.ok(lines.includes('TAB_CLOSED term_b 待關閉｜b'));
    assert.ok(lines.includes('TAB_SKIP term_c split-pane'));
    assert.ok(lines.includes('TAB_SKIP term_d shared-tab term_e'));
    assert.deepEqual(sendsAndCloses(calls), ['terminal close --terminal term_b --tab']);
    const broken = await run(main, { roster: () => { throw new Error('exit 1'); }, fake: fakeOrca({ terminals, titles, panes: { term_c: 'term_c2' } }) });
    assert.ok(broken.lines.includes('TAB_SWEEP_FAILED roster exit 1'));
    assert.ok(broken.lines.includes('TAB_SKIP term_a roster-failed'));
    assert.deepEqual(sendsAndCloses(broken.calls), []);
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

test('送出失敗記 TAB_FAILED 不記 sent；enabled false 不呼叫 Orca；dry-run 不送不寫；list 失敗只記錄', async () => {
  const main = fixture();
  try {
    const { lines } = await run(main, { fake: fakeOrca({ fail: { send: 'send refused' } }) });
    assert.ok(lines.includes('TAB_FAILED term_retro retro-send send refused'));
    assert.deepEqual(JSON.parse(readFileSync(join(main, STATE_FILE), 'utf8')).sent, {});
    const down = await run(main, { fake: fakeOrca({ fail: { list: 'orca down' } }) });
    assert.deepEqual(down.lines, ['TAB_SWEEP_FAILED terminal-list orca down']);
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
  const off = fixture({ enabled: false, sent: {} });
  try {
    const { lines, calls, recorded } = await run(off);
    assert.deepEqual(lines, ['TAB_SWEEP_OFF']);
    assert.deepEqual(calls, []);
    assert.deepEqual(recorded.map(r => r.split(' — ')[0]), ['TAB_SWEEP_OFF'], '暫停中也記一筆，看守分得出沒跑與暫停');
  } finally {
    rmSync(off, { recursive: true, force: true });
  }
  const dry = fixture();
  try {
    const { lines, calls, recorded } = await run(dry, { dryRun: true });
    assert.ok(lines.includes('TAB_RETRO_SENT term_retro 待 Retro｜refine 1100 dry-run'));
    assert.deepEqual(sendsAndCloses(calls), []);
    assert.deepEqual(recorded, []);
    assert.throws(() => readFileSync(join(dry, STATE_FILE)));
  } finally {
    rmSync(dry, { recursive: true, force: true });
  }
});

test('關成功、close 回 terminal_handle_stale 時刪標題記錄（forget），其他失敗與 dry-run 不刪', async () => {
  const main = fixture();
  try {
    const forgotten = [];
    const forget = handle => forgotten.push(handle);
    const closed = await run(main, { forget });
    assert.ok(closed.lines.includes('TAB_CLOSED term_close 待關閉｜issue-queue 1125'));
    assert.deepEqual(forgotten, ['term_close']);
    forgotten.length = 0;
    const stale = await run(main, { forget, fake: fakeOrca({ fail: { close: 'terminal_handle_stale' } }) });
    assert.ok(stale.lines.includes('TAB_FAILED term_close close terminal_handle_stale'), stale.lines.join('\n'));
    assert.deepEqual(forgotten, ['term_close']);
    forgotten.length = 0;
    const other = await run(main, { forget, fake: fakeOrca({ fail: { close: 'internal_error' } }) });
    assert.ok(other.lines.includes('TAB_FAILED term_close close internal_error'));
    assert.deepEqual(forgotten, []);
    await run(main, { forget, dryRun: true });
    assert.deepEqual(forgotten, []);
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

// retro 930ce448#2：關掉 retro 收集分頁後帳本仍算它一格，派工印 STOP capacity 4/3 spay2=2 spay2:retro=1 +1。
test('關成功或 stale 時釋出帳本的 session 列；其他關閉失敗與 dry-run 不釋出；沒有列時不寫不印；帳本失敗只印 WARN', async t => {
  const main = fixture();
  const file = join(main, 'state/pilot-workers.tsv');
  t.after(() => rmSync(main, { recursive: true, force: true }));
  const time = new Date().toISOString();
  const others = `spay2\t2\t${time}\nron-skills\t1\t${time}\nsession\tspay2\tretro\tterm_retro\t${time}\n`;
  const full = `${others}session\tspay2\tretro\tterm_close\t${time}\n`;
  const release = handle => releaseSession(handle, file);
  assert.equal(release('term_close'), false);
  assert.ok(!existsSync(join(main, 'state')), '沒有這一列時不建帳本');
  mkdirSync(join(main, 'state'));
  const cases = [
    { name: '關成功', fake: fakeOrca(), left: others, line: 'TAB_CLOSED term_close 待關閉｜issue-queue 1125' },
    { name: 'stale', fake: fakeOrca({ fail: { close: 'terminal_handle_stale' } }), left: others, line: 'TAB_FAILED term_close close terminal_handle_stale' },
    { name: '其他失敗：分頁還在跑', fake: fakeOrca({ fail: { close: 'internal_error' } }), left: full, line: 'TAB_FAILED term_close close internal_error' },
    { name: 'dry-run', fake: fakeOrca(), dryRun: true, left: full, line: 'TAB_CLOSED term_close 待關閉｜issue-queue 1125 dry-run' },
  ];
  for (const { name, left, line, ...extra } of cases) {
    writeFileSync(file, full);
    const { lines, recorded } = await run(main, { release, ...extra });
    assert.equal(readFileSync(file, 'utf8'), left, name);
    const at = lines.indexOf(line);
    assert.ok(at >= 0, `${name}\n${lines.join('\n')}`);
    assert.equal(lines[at + 1] === 'SESSION_CLOSED term_close', left === others, name);
    assert.ok(!recorded.some(row => row.startsWith('SESSION_CLOSED')), '不記進 decisions');
  }
  writeFileSync(file, others);
  assert.ok(!(await run(main, { release })).lines.some(line => line.startsWith('SESSION_CLOSED')), '沒有這一列時不印');
  const errors = t.mock.method(console, 'error', () => {});
  const broken = await run(main, { release: () => { throw new Error('EACCES: 帳本寫不進去'); } });
  assert.ok(broken.lines.includes('TAB_CLOSED term_close 待關閉｜issue-queue 1125'));
  assert.match(broken.lines.at(-1), /^SUMMARY sent=0 closed=1 .* failed=0 /);
  assert.deepEqual(errors.mock.calls.map(call => call.arguments[0]),
    ['WARN capacity term_close EACCES: 帳本寫不進去 → node scripts/pilot-capacity.mjs close term_close']);
});

/** 假的 /proc：每個程序一個 pid 目錄，cmdline 與 environ 以 NUL 分隔；comm 含空白與括號，確認狀態欄取得對。argv 是 null 時目錄還在、檔案已讀不到。 */
function fakeProc(root, processes) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'uptime'), '1 1\n');
  for (const [pid, { argv, handle = 'term_close', state = 'S' }] of Object.entries(processes)) {
    mkdirSync(join(root, pid));
    if (!argv) continue;
    writeFileSync(join(root, pid, 'stat'), `${pid} (node (x) Z) ${state} 1 1 1 0\n`);
    writeFileSync(join(root, pid, 'cmdline'), argv.map(arg => `${arg}\0`).join(''));
    writeFileSync(join(root, pid, 'environ'), `PATH=/usr/bin\0ORCA_TERMINAL_HANDLE=${handle}\0`);
  }
  return root;
}
const MERGE = ['node', 'scripts/batch-merge.mjs', 'tooling', '/x/state.md', '--wait'];

// retro spay2 31e709b6#1：#1488 的合入（batch-merge.mjs tooling … --wait）掛在退役 coordinator 的待關閉分頁底下兩小時以上，清掃會關掉該分頁。
test('待關閉分頁底下有活著的落地程序：TAB_SKIP landing 不關，dry-run 也是；程序結束後的下一輪照常關', async () => {
  const main = fixture();
  try {
    const cases = [
      ['batch-merge.mjs', MERGE],
      ['batch-land.mjs', ['/opt/node/bin/node', '--no-warnings', '/x/scripts/batch-land.mjs', 'a']],
      ['fix-land.mjs', ['node', 'scripts/fix-land.mjs']],
      ['land.mjs', ['node', './land.mjs', '--wait']],
    ];
    for (const [index, [script, argv]] of cases.entries()) {
      const proc = fakeProc(join(main, `proc-${index}`), { 31: { argv: ['bash', '-c', MERGE.join(' ')] }, 979848: { argv } });
      const landing = handle => landingOf(handle, proc);
      for (const dryRun of [true, false]) {
        const { lines, calls } = await run(main, { landing, dryRun });
        assert.ok(lines.includes(`TAB_SKIP term_close landing ${script} pid=979848`), lines.join('\n'));
        assert.ok(!calls.some(call => call.startsWith('terminal close')), script);
        assert.match(lines.at(-1), / closed=0 .* failed=0 /);
      }
      rmSync(join(proc, '979848'), { recursive: true });
      const after = await run(main, { landing, dryRun: true });
      assert.ok(after.lines.includes('TAB_CLOSED term_close 待關閉｜issue-queue 1125 dry-run'), after.lines.join('\n'));
    }
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

test('不是這個分頁的落地就照常關：別的 handle、程序已不在、只提到檔名、node --check、殭屍、沒有 /proc', async () => {
  const main = fixture();
  try {
    const cases = {
      別的分頁: { argv: MERGE, handle: 'term_other' },
      handle只是字首相同: { argv: MERGE, handle: 'term_close_busy' },
      程序已不在: { argv: null },
      grep: { argv: ['grep', '-n', 'x', 'scripts/batch-merge.mjs'] },
      bash文字: { argv: ['/bin/bash', '-c', 'node scripts/batch-merge.mjs tooling'] },
      檢查語法: { argv: ['node', '--check', 'scripts/batch-merge.mjs'] },
      檔名是別支腳本的參數: { argv: ['node', 'scripts/issue-queue.mjs', 'scripts/batch-merge.mjs'] },
      檔名只是結尾相同: { argv: ['node', 'scripts/pilot-land.mjs'] },
      殭屍: { argv: MERGE, state: 'Z' },
    };
    const roots = Object.entries(cases).map(([name, item], index) => [name, fakeProc(join(main, `proc-${index}`), { 42: item })]);
    for (const [name, proc] of [...roots, ['沒有 /proc', join(main, 'missing')]]) {
      const { lines, calls } = await run(main, { landing: handle => landingOf(handle, proc) });
      assert.ok(lines.includes('TAB_CLOSED term_close 待關閉｜issue-queue 1125'), `${name}\n${lines.join('\n')}`);
      assert.ok(calls.includes('terminal close --terminal term_close --tab'), name);
    }
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

test('inMain、coordinatorHandle、rosterRows', () => {
  assert.ok(inMain(MAIN, MAIN));
  assert.ok(inMain(`${MAIN}/`, MAIN));
  assert.ok(inMain('\\\\wsl.localhost\\Ubuntu\\home\\ron\\code\\proj', MAIN));
  assert.ok(!inMain('\\\\wsl.localhost\\Ubuntu\\home\\ron\\code\\proj-x', MAIN));
  assert.ok(!inMain('/mnt/x/home/ron/code/proj', MAIN));
  assert.ok(!inMain('', MAIN));
  assert.equal(coordinatorHandle('a → terminal term_a reason x\nb → terminal term_b reason y'), 'term_b');
  assert.equal(coordinatorHandle(''), null);
  assert.deepEqual(rosterRows('DONE a term_x\nPENDING b -\nX y\n').map(r => [r.state, r.handle]), [['DONE', 'term_x'], ['PENDING', null]]);
});

test('CLI：經假 Orca 送 /retro、關分頁，decisions.md 由 pilot-decision.mjs 記列；沒有 ORCA_CLI_COMMAND 時不動', () => {
  const temp = mkdtempSync(join(realTmpdir(), 'tab-sweep-cli-'));
  try {
    const main = join(temp, 'main');
    mkdirSync(join(main, 'scripts'), { recursive: true });
    for (const name of scriptClosure(HERE, ['tab-sweep.mjs'])) {
      mkdirSync(join(main, 'scripts', name, '..'), { recursive: true });
      copyFileSync(join(HERE, name), join(main, 'scripts', name));
    }
    mkdirSync(join(main, '.scratch/pilot'), { recursive: true });
    const bin = join(temp, 'bin');
    mkdirSync(bin);
    const log = join(temp, 'orca.log');
    const terminals = [term('term_r', { worktreePath: main }), term('term_c', { worktreePath: main })];
    writeFileSync(join(bin, 'orca'), `#!/usr/bin/env node
const fs = require('fs'); const [, b] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
${orcaReplySource()}
if (b === 'list') reply('list-visual', ${JSON.stringify({ terminals, visualLayouts: layouts({ term_r: '待 Retro｜r', term_c: '待關閉｜c' }) })});
else if (b === 'read') reply('read', { terminal: { tail: ['❯'], draft: '' } });
else if (b === 'send') reply('send');
else if (b === 'close') reply('close');
else fail('unknown');
`);
    chmodSync(join(bin, 'orca'), 0o755);
    const cli = (env, ...args) => spawnSync(process.execPath, [join(main, 'scripts/tab-sweep.mjs'), main, ...args], {
      encoding: 'utf8', env: { ...process.env, TAB_SWEEP_NOW: new Date(NOW).toISOString(), TAB_STATE_DIR: join(temp, 'titles'),
        PILOT_WORKERS_LEDGER: join(temp, 'state/pilot-workers.tsv'), ...env },
    });
    const none = cli({});
    assert.equal(none.status, 0, none.stderr);
    assert.equal(none.stdout.trim(), 'TAB_SWEEP_FAILED no-orca');
    // 關掉的分頁連標題記錄一起刪（retro 1208a）；送 /retro 的分頁記錄留著。
    mkdirSync(join(temp, 'titles'));
    writeFileSync(join(temp, 'titles/term_c'), '待關閉｜c');
    writeFileSync(join(temp, 'titles/term_r'), '待 Retro｜r');
    // 全機名額帳本（retro 930ce448#2）：關掉的分頁釋出它的 session 列，其他列一字不動。
    const ledger = join(temp, 'state/pilot-workers.tsv');
    const time = new Date().toISOString();
    const kept = `spay2\t2\t${time}\nsession\tspay2\tretro\tterm_r\t${time}\n`;
    mkdirSync(join(temp, 'state'));
    writeFileSync(ledger, `${kept}session\tspay2\tretro\tterm_c\t${time}\n`);
    // CLI 有接上 landingOf（retro spay2 31e709b6#1）。
    const proc = fakeProc(join(temp, 'proc'), { 77: { argv: MERGE, handle: 'term_c' } });
    const landing = cli({ ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: 'term_me', TAB_SWEEP_PROC_ROOT: proc }, '--dry-run');
    assert.match(landing.stdout, /^TAB_SKIP term_c landing batch-merge\.mjs pid=77$/m, landing.stderr);
    const result = cli({ ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: 'term_me' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(ledger, 'utf8'), kept);
    assert.match(result.stdout, /^TAB_CLOSED term_c 待關閉｜c\nSESSION_CLOSED term_c$/m);
    assert.match(result.stdout, /^TAB_RETRO_SENT term_r 待 Retro｜r$/m);
    assert.match(result.stdout, /^TAB_CLOSED term_c 待關閉｜c$/m);
    assert.ok(!existsSync(join(temp, 'titles/term_c')), '關掉的分頁標題記錄已刪');
    assert.ok(existsSync(join(temp, 'titles/term_r')), '送 /retro 的分頁記錄留著');
    const calls = readFileSync(log, 'utf8');
    assert.match(calls, /^terminal send --terminal term_r --text \/retro --enter --json$/m);
    assert.match(calls, /^terminal close --terminal term_c --tab --json$/m);
    const decisions = readFileSync(join(main, '.scratch/pilot/decisions.md'), 'utf8');
    assert.match(decisions, /\| Tab sweep：TAB_SWEEP_FAILED no-orca \|/);
    assert.match(decisions, /\| Tab sweep：TAB_RETRO_SENT term_r 待 Retro｜r \|/);
    assert.match(decisions, /\| Tab sweep：TAB_CLOSED term_c 待關閉｜c \|/);
    assert.match(decisions, /\| Tab sweep：SUMMARY sent=1 closed=1 skipped=0 failed=0 other=0 \|/);
    assert.equal(cli({}, '--roster').status, 2);
    // #646 review：decisions.md 寫不進去時不能只在 stderr 說，否則看守的「有 tick 沒這一列就是沒跑」會誤判。
    rmSync(join(main, '.scratch/pilot/decisions.md'));
    mkdirSync(join(main, '.scratch/pilot/decisions.md'));
    const unrecorded = cli({ ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: 'term_me' });
    assert.notEqual(unrecorded.status, 0, unrecorded.stdout);
    assert.match(unrecorded.stdout, /^SUMMARY sent=\d+ closed=\d+ skipped=\d+ failed=\d+ other=\d+$/m, 'SUMMARY 照印');
    assert.match(unrecorded.stdout.trim().split('\n').at(-1), /^TAB_RECORD_FAILED \d+ \S/);
    const unrecordedOff = cli({});
    assert.notEqual(unrecordedOff.status, 0);
    assert.match(unrecordedOff.stdout, /^TAB_SWEEP_FAILED no-orca\nTAB_RECORD_FAILED \d+ \S/);
    // tab-sweep.json 也寫不進去時不拋錯中斷：印 TAB_SWEEP_FAILED state、SUMMARY 照印，最後仍是 TAB_RECORD_FAILED。
    rmSync(join(main, '.scratch/pilot/tab-sweep.json'), { force: true });
    mkdirSync(join(main, '.scratch/pilot/tab-sweep.json'));
    const bothFailed = cli({ ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: 'term_me' });
    assert.equal(bothFailed.status, 1, bothFailed.stderr);
    assert.match(bothFailed.stdout, /(^|\n)TAB_SWEEP_FAILED state \S[^\n]*\nSUMMARY [^\n]*\nTAB_RECORD_FAILED \d+ \S[^\n]*\n$/);
    // 只有 tab-sweep.json 寫不進去：TAB_SWEEP_FAILED state 與 SUMMARY 都記進 decisions.md，exit 0。
    rmSync(join(main, '.scratch/pilot/decisions.md'), { recursive: true });
    const stateFailed = cli({ ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: 'term_me' });
    assert.equal(stateFailed.status, 0, stateFailed.stderr);
    const rows = readFileSync(join(main, '.scratch/pilot/decisions.md'), 'utf8');
    assert.match(rows, /\| Tab sweep：TAB_SWEEP_FAILED state \S/);
    assert.match(rows, /\| Tab sweep：SUMMARY sent=/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// #728：Orca 的 lastOutputAt 被狀態列重繪不斷刷新（not-idle 0..9m），畫面其實閒置、done 時刻已超過 10 分鐘：照常處理。
const DONE_SCREEN = [
  '✻ Brewed for 2m 4s · done 4:43 PM', '  ...', '  分頁標題已改為 待關閉｜retro-collect，可以關了。', '✻ Churned for 59s · done 5:08 PM',
  '                                       new task? /clear to save 148.1k tokens', '──────────────', '❯', '──────────────', '  ⏵⏵ auto mode on (shift+tab to cycle)',
];
const localNow = (hour, minute) => new Date(2026, 10, 25, hour, minute).getTime();

test('lastOutputAt 不到 10 分鐘但畫面閒置、最後一行 done 已 ≥10 分鐘：關掉；done 不到 10 分鐘、忙碌畫面、沒有 done 行都維持 not-idle', async () => {
  for (const minutes of [0, 5, 9]) {
    const now = localNow(17, 30);
    const main = fixture();
    try {
      const terminals = [term('term_c', { lastOutputAt: now - minutes * 60_000 })];
      const titles = { term_c: '待關閉｜retro-collect' };
      const closed = await run(main, { now, fake: fakeOrca({ terminals, titles, screens: { term_c: DONE_SCREEN } }) });
      assert.ok(closed.lines.includes('TAB_CLOSED term_c 待關閉｜retro-collect'), closed.lines.join('\n'));
      const early = await run(main, { now: localNow(17, 12), fake: fakeOrca({ terminals: [term('term_c', { lastOutputAt: localNow(17, 12) - minutes * 60_000 })], titles, screens: { term_c: DONE_SCREEN } }) });
      assert.ok(early.lines.includes(`TAB_SKIP term_c not-idle ${minutes}m`), early.lines.join('\n'));
      assert.deepEqual(sendsAndCloses(early.calls), []);
      const busyScreen = ['✻ Churned for 59s · done 4:00 PM', 'esc to interrupt', '❯'];
      const busy = await run(main, { now, fake: fakeOrca({ terminals, titles, screens: { term_c: busyScreen } }) });
      assert.ok(busy.lines.includes(`TAB_SKIP term_c not-idle ${minutes}m screen-busy`), busy.lines.join('\n'));
      const noDone = await run(main, { now, fake: fakeOrca({ terminals, titles, screens: { term_c: IDLE_SCREEN } }) });
      assert.ok(noDone.lines.includes(`TAB_SKIP term_c not-idle ${minutes}m`), noDone.lines.join('\n'));
    } finally {
      rmSync(main, { recursive: true, force: true });
    }
  }
});

test('lastDoneAt：取最後一行 done、12 AM／12 PM、晚於 now 當昨天、沒有 done 行回 null', () => {
  const at = (h, m, d = 25) => new Date(2026, 10, d, h, m).getTime();
  assert.equal(lastDoneAt(DONE_SCREEN, at(17, 30)), at(17, 8));
  assert.equal(lastDoneAt(['✻ Worked for 3s · done 12:05 AM'], at(0, 30)), at(0, 5), '剛過午夜：今天 00:05');
  assert.equal(lastDoneAt(['✻ Worked for 3s · done 12:05 AM'], at(0, 2)), at(0, 5, 24), '00:05 晚於 now：昨天');
  assert.equal(lastDoneAt(['✻ Worked for 3s · done 12:20 PM'], at(13, 0)), at(12, 20));
  assert.equal(lastDoneAt(['✻ Cogitated for 46s', '❯'], at(13, 0)), null);
});

// #734：#728 落地後，收集完的收集者分頁（處理中｜、已有 report）done 12:30 已過 57 分鐘，13:27 仍印 `not-idle 3m`。
// 存檔畫面本身會判閒置；被畫面擋下時原因被 `not-idle` 蓋掉，看不出是哪個。畫面取自該分頁的真實 tail（節錄）。
const COLLECTOR_SCREEN = [
  '✻ Churned for 2m 44s · done 12:28 PM',
  '● 三張 Issue 都已收完並合入 main：commit ef570b1，PR #733。PR 用 Closes 關掉了 #729、#728、#726，三張都留言寫了結果。合入前完整 bin/check 通過，CI 的 4',
  '  項檢查也都過了。',
  '  - 記錄： 這次收集已寫進 triggers.log（RETRO_LOGGED 1129c 3）。',
  '  報告檔：/home/ron/code/ron-skills/.scratch/retro/reports/2026-11-29-1129c.md',
  '✻ Sautéed for 42s · done 12:30 PM',
  '                                                                                                                    new task? /clear to save 121.1k tokens',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
];

test('收集者分頁（處理中｜、有 report）lastOutputAt 3 分鐘前、done 12:30、now 13:27：draft 空或是記下的 /retro-collect 就關；其他草稿印 not-idle 3m screen-draft <前 40 字>', async () => {
  const now = new Date(2026, 10, 29, 13, 27).getTime();
  const collector = drafts => fakeOrca({
    terminals: [term('term_collect', { lastOutputAt: now - 3 * 60_000 })],
    titles: { term_collect: '處理中｜retro-collect 1129c' }, screens: { term_collect: COLLECTOR_SCREEN }, drafts,
  });
  const main = fixture();
  try {
    mkdirSync(join(main, '.scratch/retro/reports'), { recursive: true });
    writeFileSync(join(main, '.scratch/retro/collector'), `${new Date(now - 2 * 3_600_000).toISOString()} term_collect\n`);
    const report = join(main, '.scratch/retro/reports/2026-11-29-1129c.md');
    writeFileSync(report, 'x');
    utimesSync(report, (now - 3_600_000) / 1000, (now - 3_600_000) / 1000);
    const launched = () => ['/retro-collect'];
    const empty = await run(main, { now, launched, fake: collector({}) });
    assert.deepEqual(sendsAndCloses(empty.calls), ['terminal close --terminal term_collect --tab'], empty.lines.join('\n'));
    assert.ok(empty.lines.includes('TAB_CLOSED term_collect 處理中｜retro-collect 1129c'));
    const residue = await run(main, { now, launched, fake: collector({ term_collect: '/retro-collect' }) });
    assert.ok(residue.lines.includes('TAB_CLOSED term_collect 處理中｜retro-collect 1129c'), residue.lines.join('\n'));
    const typed = '先別關這個分頁，我還要看一下報告\n第二行：再對照 decisions.md 的那幾列';
    const drafted = await run(main, { now, launched, fake: collector({ term_collect: typed }) });
    assert.deepEqual(sendsAndCloses(drafted.calls), []);
    const excerpt = Array.from(typed.replace(/\s+/g, ' ')).slice(0, 40).join('');
    assert.ok(drafted.lines.includes(`TAB_SKIP term_collect not-idle 3m screen-draft ${excerpt}`), drafted.lines.join('\n'));
    const rows = result => result.recorded.map(r => r.split(' — ')[0]).filter(r => !r.startsWith('SUMMARY '));
    assert.deepEqual(rows(drafted), [`TAB_SKIP term_collect not-idle 3m screen-draft ${excerpt}`], '草稿摘要記進 decisions');
    const again = await run(main, { now, launched, fake: collector({ term_collect: typed }) });
    assert.deepEqual(rows(again), [], '同一分頁同一原因只記一次');
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});

test('recent 分頁被畫面擋下時兩個原因都印；screen-no-prompt 照 UNCLEAR 記進 decisions，不被 not-idle 吃掉', async () => {
  const now = localNow(17, 30);
  const main = fixture();
  try {
    const terminals = [term('term_n', { lastOutputAt: now - 2 * 60_000 }), term('term_b', { lastOutputAt: now - 2 * 60_000 })];
    const titles = { term_n: '待關閉｜n', term_b: '待關閉｜b' };
    const screens = { term_n: ['✻ Churned for 59s · done 5:08 PM', '❯ 打一半'], term_b: ['✻ Churned for 59s · done 5:08 PM', 'esc to interrupt', '❯'] };
    const { lines, recorded } = await run(main, { now, fake: fakeOrca({ terminals, titles, screens }) });
    assert.ok(lines.includes('TAB_SKIP term_n not-idle 2m screen-no-prompt'), lines.join('\n'));
    assert.ok(lines.includes('TAB_SKIP term_b not-idle 2m screen-busy'), lines.join('\n'));
    assert.deepEqual(recorded.map(r => r.split(' — ')[0]).filter(r => !r.startsWith('SUMMARY ')), ['TAB_SKIP term_n not-idle 2m screen-no-prompt']);
    assert.deepEqual(JSON.parse(readFileSync(join(main, STATE_FILE), 'utf8')).noted, { term_n: 'screen-no-prompt' });
  } finally {
    rmSync(main, { recursive: true, force: true });
  }
});
