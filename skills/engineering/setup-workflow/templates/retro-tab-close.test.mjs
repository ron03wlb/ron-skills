// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import './test/isolate-orca-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeTabs, handleOf, uniqueHandles } from './retro-tab-close.mjs';
import { orcaReplySource } from './test/fake-orca.mjs';
import { scriptClosure } from './test/script-deps.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

// retro 1208a（#843 第 1 項）：/retro-collect 第 5 步的關來源分頁原本每次手寫，過期的標題記錄越積越多。
const HERE = fileURLToPath(new URL('.', import.meta.url));

/** 每個 handle 一個分頁的 visualLayouts（同 tab-sweep.test.mjs）；panes 的 first、second 都寫，免得留下樣本的 term_sample。 */
const layouts = titles => [{
  root: { first: { tabs: Object.entries(titles).map(([handle, title]) => ({
    tabId: `tab_${handle}`, title, panes: { first: { handle }, second: { handle } },
  })) } },
}];

/** 假 orca 可執行檔：list 列 `listed` 的 handle、版面標題是 `titles`；close 對 `stale` 回 terminal_handle_stale、對 `broken` 回 internal_error。 */
function fakeOrca(temp, { listed, titles, stale = [], broken = [], listFails = false }) {
  const bin = join(temp, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(temp, 'orca.log');
  const terminals = listed.map(handle => ({ handle, worktreePath: '/home/ron/code/proj', title: `✳ ${handle}` }));
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2); const [, b] = args;
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
${orcaReplySource()}
const handle = args[args.indexOf('--terminal') + 1];
if (b === 'list') ${listFails ? "fail('internal_error')" : `reply('list-visual', ${JSON.stringify({ terminals, visualLayouts: layouts(titles) })})`};
else if (b === 'close' && ${JSON.stringify(stale)}.includes(handle)) fail('terminal_handle_stale');
else if (b === 'close' && ${JSON.stringify(broken)}.includes(handle)) fail('internal_error');
else if (b === 'close') reply('close', { close: { handle } });
else fail('unknown');
`);
  chmodSync(join(bin, 'orca'), 0o755);
  return { cli: join(bin, 'orca'), calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

/** 把 retro-tab-close.mjs 與相依複製進暫存目錄的 scripts/，回傳 `run(input, env, ...args)`。 */
function setup() {
  const temp = mkdtempSync(join(realTmpdir(), 'retro-tab-close-'));
  const scripts = join(temp, 'scripts');
  for (const name of scriptClosure(HERE, ['retro-tab-close.mjs'])) {
    mkdirSync(join(scripts, name, '..'), { recursive: true });
    copyFileSync(join(HERE, name), join(scripts, name));
  }
  const titles = join(temp, 'titles');
  mkdirSync(titles);
  const record = (handle, title) => writeFileSync(join(titles, handle), title);
  const hasRecord = handle => existsSync(join(titles, handle));
  const run = (input, env, ...args) => spawnSync(process.execPath, [join(scripts, 'retro-tab-close.mjs'), ...args], {
    input, encoding: 'utf8', env: { ...process.env, TAB_STATE_DIR: titles, ...env },
  });
  return { temp, record, hasRecord, run };
}

test('CLI：待關閉的分頁關掉並刪記錄（CLOSED）、不在 list 或 close 回 stale 的刪記錄（GONE）、其他狀態不動（OPEN），只呼叫一次 terminal list', () => {
  const { temp, record, hasRecord, run } = setup();
  try {
    const orca = fakeOrca(temp, {
      listed: ['term_close', 'term_stale', 'term_work', 'term_bare', 'term_broken'],
      titles: { term_close: '待關閉｜refine 1100', term_stale: '待關閉｜問答', term_work: '處理中｜#12 worker', term_broken: '待關閉｜壞掉' },
      stale: ['term_stale'], broken: ['term_broken'],
    });
    record('term_close', '待關閉｜refine 1100');
    record('term_stale', '待關閉｜問答');
    record('term_gone', '待關閉｜早就關了');
    record('term_work', '處理中｜#12 worker');
    record('term_broken', '待關閉｜壞掉');
    const handles = ['term_close', 'term_stale', 'term_gone', 'term_work', 'term_bare', 'term_broken', 'term_never', 'term_close', 'chat:abc', ''].join('\n');
    const result = run(handles, { ORCA_CLI_COMMAND: orca.cli }, '--handles', '-');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'TAB_CLOSED term_close',
      'TAB_GONE term_stale',
      'TAB_GONE term_gone',
      'TAB_OPEN term_work 處理中｜#12 worker',
      'TAB_OPEN term_bare ✳ term_bare',
      'TAB_CLOSE_FAILED term_broken internal_error',
      'SUMMARY closed=1 gone=2 open=2 failed=1 untracked=1',
    ]);
    const calls = orca.calls();
    assert.equal(calls.match(/^terminal list/gm).length, 1, calls);
    assert.match(calls, /^terminal list --include-visual-layouts --json$/m);
    assert.deepEqual(calls.match(/^terminal close .*$/gm), [
      'terminal close --terminal term_close --tab --json',
      'terminal close --terminal term_stale --tab --json',
      'terminal close --terminal term_broken --tab --json',
    ], '不在 list、不是待關閉的不送 close；重複的 handle 只關一次');
    assert.ok(!hasRecord('term_close') && !hasRecord('term_stale') && !hasRecord('term_gone'), 'CLOSED、GONE 刪記錄');
    assert.ok(hasRecord('term_work') && hasRecord('term_broken'), 'OPEN、失敗的留著');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('CLI：terminal list 讀不到時什麼都不關、不刪，有記錄的 handle 各印 TAB_CLOSE_FAILED', () => {
  const { temp, record, hasRecord, run } = setup();
  try {
    const orca = fakeOrca(temp, { listed: [], titles: {}, listFails: true });
    record('term_a', '待關閉｜a');
    const result = run('term_a\nterm_b\n', { ORCA_CLI_COMMAND: orca.cli }, '--handles', '-');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'TAB_LIST_FAILED internal_error',
      'TAB_CLOSE_FAILED term_a terminal-list internal_error',
      'SUMMARY closed=0 gone=0 open=0 failed=1 untracked=1',
    ]);
    assert.ok(hasRecord('term_a'));
    assert.doesNotMatch(orca.calls(), /close/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('CLI：terminal list 讀不到而且 handle 都沒有記錄時仍印 TAB_LIST_FAILED（untracked 不是已不存在）', () => {
  const { temp, run } = setup();
  try {
    const orca = fakeOrca(temp, { listed: [], titles: {}, listFails: true });
    const result = run('term_a\nterm_b\n', { ORCA_CLI_COMMAND: orca.cli }, '--handles', '-');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'TAB_LIST_FAILED internal_error',
      'SUMMARY closed=0 gone=0 open=0 failed=0 untracked=2',
    ]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('CLI：沒帶 --handles 時從 gh 的已關閉 retro-candidates 取 body 第一行的 Orca: <handle>；gh 失敗印 TAB_HANDLES_FAILED、exit 1；用法錯誤 exit 2', () => {
  const { temp, record, run } = setup();
  try {
    const orca = fakeOrca(temp, { listed: ['term_a'], titles: { term_a: '待關閉｜a' } });
    record('term_a', '待關閉｜a');
    const bin = join(temp, 'gh-bin');
    mkdirSync(bin);
    const ghLog = join(temp, 'gh.log');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "$@" >> ${JSON.stringify(ghLog)}
[ -n "$GH_FAIL" ] && { echo 'gh: auth required' >&2; exit 4; }
printf '%s' '${JSON.stringify([{ body: 'Orca: term_a\n\n## 候選' }, { body: '沒有 handle' }, { body: 'Orca: term_old\nx' }])}'
`);
    chmodSync(join(bin, 'gh'), 0o755);
    const env = { ORCA_CLI_COMMAND: orca.cli, PATH: `${bin}:${process.env.PATH}` };
    const result = run('', env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), ['TAB_CLOSED term_a', 'SUMMARY closed=1 gone=0 open=0 failed=0 untracked=1']);
    assert.equal(readFileSync(ghLog, 'utf8').trim(), 'issue list --state closed --label retro-candidates --limit 50 --json body');
    const failed = run('', { ...env, GH_FAIL: '1' });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /^TAB_HANDLES_FAILED gh exit 4：gh: auth required$/m);
    assert.equal(run('', env, '--handles').status, 2);
    assert.equal(run('', env, '--bogus').status, 2);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('handleOf、uniqueHandles；closeTabs 刪不掉記錄時 stderr 說、結果行照印', async () => {
  assert.equal(handleOf('Orca: term_x\nbody'), 'term_x');
  assert.equal(handleOf('  Orca:term_y  '), 'term_y');
  assert.equal(handleOf('body\nOrca: term_z'), null, '只看第一行');
  assert.equal(handleOf(undefined), null);
  assert.deepEqual(uniqueHandles(['a', ' a ', '', 'chat:1', 'b']), ['a', 'b']);
  const warned = [];
  const { lines } = await closeTabs({
    handles: ['term_g'], orca: async () => ({ terminals: [], visualLayouts: [] }),
    recorded: () => '待關閉｜g', forget: () => { throw new Error('EACCES'); }, warn: line => warned.push(line),
  });
  assert.deepEqual(lines, ['TAB_GONE term_g', 'SUMMARY closed=0 gone=1 open=0 failed=0 untracked=0']);
  assert.deepEqual(warned, ['TAB_RECORD_KEPT term_g EACCES']);
});
