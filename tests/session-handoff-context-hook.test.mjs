import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { measure, resolveThreshold, sessionContexts } from '../skills/productivity/session-handoff/scripts/context-handoff-lib.mjs';

const scripts = new URL('../skills/productivity/session-handoff/scripts/', import.meta.url).pathname;
const hook = join(scripts, 'context-handoff-hook.mjs');
const suggest = join(scripts, 'context-handoff-suggest.mjs');

const assistant = (ctx, id, extra = {}) => JSON.stringify({
  type: 'assistant', ...extra,
  message: { id, usage: { input_tokens: 3, cache_creation_input_tokens: ctx - 1003, cache_read_input_tokens: 1000, output_tokens: 10 } },
});

/** 一個假 bot：home、transcript 目錄（~/.claude/projects/<編碼>）與目前這個 session 的 transcript。 */
function bot(t, { longSessions = 0, start = 50000, growth = 2500, config } = {}) {
  const root = mkdtempSync(join(realTmpdir(), 'ctx-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const projects = join(root, 'projects', 'bot');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(projects, { recursive: true });
  if (config !== undefined) writeFileSync(join(home, '.claude', 'context-handoff.json'), typeof config === 'string' ? config : JSON.stringify(config));
  // 長 session：40 次呼叫，從 start 起每次長 growth。
  for (let s = 0; s < longSessions; s++) {
    const lines = Array.from({ length: 40 }, (_, i) => assistant(start + growth * i, `m${s}-${i}`));
    writeFileSync(join(projects, `old-${s}.jsonl`), lines.join('\n'));
  }
  const transcript = join(projects, 'current.jsonl');
  const at = ctx => writeFileSync(transcript, [JSON.stringify({ type: 'user', message: { content: 'hi' } }), assistant(40000, 'a'), assistant(ctx, 'b')].join('\n'));
  const run = (ctx, { env = {}, input = {} } = {}) => {
    if (ctx !== undefined) at(ctx);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CONTEXT_HANDOFF_') && k !== 'CLAUDE_PROJECT_DIR'));
    const r = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ session_id: 'sess-1', transcript_path: transcript, cwd: home, hook_event_name: 'Stop', ...input }),
      env: { ...clean, CLAUDE_PROJECT_DIR: home, ...env },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : {};
  };
  return { home, projects, transcript, run, state: join(home, '.scratch', 'context-handoff') };
}

test('門檻 20 萬：19.9 萬不觸發、20 萬觸發、同一級不重複、30 萬再觸發', t => {
  const b = bot(t, { config: { threshold: 200000 } });
  assert.deepEqual(b.run(199999), {});
  const hit = b.run(200000);
  assert.equal(hit.decision, 'block');
  assert.match(hit.reason, /約 20 萬.*門檻 20 萬，來源 config/);
  assert.deepEqual(b.run(210000), {});
  assert.deepEqual(b.run(299999), {});
  assert.equal(b.run(300000).decision, 'block');
  assert.deepEqual(b.run(305000), {});
});

// CoS item 370（owner 2026-12-14）：預設 ask，到門檻只提醒，owner 決定交接時機。
for (const [name, config] of [['mode 未設', { threshold: 200000 }], ['mode ask', { threshold: 200000, mode: 'ask' }]]) {
  test(`${name}：到門檻只提醒 owner，不叫 bot 交接或換 chat`, t => {
    const b = bot(t, { config });
    const hit = b.run(203000);
    assert.equal(hit.decision, 'block');
    assert.match(hit.reason, /mode ask/);
    assert.match(hit.reason, /orca bot chats.*不是 Home.*什麼都不做/);
    assert.match(hit.reason, /回覆最後加一行提醒 owner：「context 已到約 20 萬，要交接時說一聲『換新聊天』」/);
    assert.doesNotMatch(hit.reason, /new-chat|session-handoff|359/);
    assert.equal(hit.systemMessage, undefined);
  });
}

test('mode auto：照舊叫 bot 跑 session-handoff，最後自己執行 orca bot new-chat', t => {
  const b = bot(t, { config: { threshold: 200000, mode: 'auto' } });
  const hit = b.run(203000);
  assert.equal(hit.decision, 'block');
  assert.match(hit.reason, /mode auto/);
  assert.match(hit.reason, /orca bot chats/);
  assert.match(hit.reason, /session-handoff skill/);
  assert.match(hit.reason, /自己執行 `orca bot new-chat`/);
  assert.match(hit.reason, /已寫好交接並換到新的主聊天/);
});

test('mode 寫錯：示警並退回 ask', t => {
  const b = bot(t, { config: { threshold: 200000, mode: 'always' } });
  const hit = b.run(203000);
  assert.match(hit.systemMessage, /示警（config）.*mode 不是 "ask" 或 "auto"（"always"），用預設 "ask"/);
  assert.match(hit.reason, /mode ask/);
  assert.doesNotMatch(hit.reason, /new-chat/);
});

test('stop_hook_active 時不回灌', t => {
  const b = bot(t, { config: { threshold: 200000 } });
  assert.deepEqual(b.run(300000, { input: { stop_hook_active: true } }), {});
});

test('沒設定時動態門檻生效，結果快取', t => {
  // 起始 5 萬、每次呼叫長 2500：5 萬 + √(2 × 200 萬 × 2500) = 15 萬。
  const b = bot(t, { longSessions: 5 });
  assert.deepEqual(b.run(149999), {});
  const hit = b.run(150000);
  assert.equal(hit.decision, 'block');
  assert.match(hit.reason, /門檻 15 萬，來源 dynamic/);
  const cache = JSON.parse(readFileSync(join(b.state, 'threshold.json'), 'utf8'));
  assert.equal(cache.threshold, 150000);
  assert.equal(cache.source, 'dynamic');
  // 快取有效期內不重算：改寫快取值，hook 要照快取走。
  writeFileSync(join(b.state, 'threshold.json'), JSON.stringify({ ...cache, threshold: 140000 }));
  const r = resolveThreshold({ env: {}, home: b.home, transcriptDir: b.projects, stateDir: b.state });
  assert.equal(r.threshold, 140000);
  assert.equal(r.cached, true);
  // 過期就重算。
  const later = resolveThreshold({ env: {}, home: b.home, transcriptDir: b.projects, stateDir: b.state, now: Date.now() + 25 * 3600 * 1000 });
  assert.equal(later.threshold, 150000);
  assert.equal(later.cached, undefined);
});

test('交接成本可設定，結果 clamp 在 13 萬～20 萬', t => {
  const b = bot(t, { longSessions: 5 });
  assert.equal(measure(b.projects, { handoffCost: 2e6 }).threshold, 150000);
  assert.equal(measure(b.projects, { handoffCost: 1e5 }).threshold, 130000); // 5 萬 + 2.2 萬 → 13 萬
  assert.equal(measure(b.projects, { handoffCost: 1e7 }).threshold, 200000); // 5 萬 + 22.4 萬 → 20 萬
  writeFileSync(join(b.home, '.claude', 'context-handoff.json'), JSON.stringify({ handoffCost: 1e5 }));
  assert.match(b.run(130000).reason, /門檻 13 萬，來源 dynamic/);
});

test('樣本不足（長 session 少於 5 個）退回預設 20 萬', t => {
  const b = bot(t, { longSessions: 4 });
  assert.deepEqual(b.run(199999), {});
  assert.match(b.run(200000).reason, /門檻 20 萬，來源 default/);
});

test('順序：env > config > 動態', t => {
  const b = bot(t, { longSessions: 5, config: { threshold: 190000 } });
  assert.deepEqual(b.run(160000), {}); // config 19 萬蓋過動態 15 萬
  assert.match(b.run(160000, { env: { CONTEXT_HANDOFF_THRESHOLD: '155000' } }).reason, /門檻 16 萬，來源 env/);
  assert.equal(resolveThreshold({ env: {}, home: b.home, transcriptDir: b.projects }).source, 'config');
  assert.equal(resolveThreshold({ env: { CONTEXT_HANDOFF_THRESHOLD: '155000' }, home: b.home, transcriptDir: b.projects }).source, 'env');
});

test('門檻下限以下不量 transcript', t => {
  const b = bot(t, { longSessions: 5 });
  assert.deepEqual(b.run(120000), {});
  assert.equal(existsSync(join(b.state, 'threshold.json')), false);
});

test('錯誤不靜默：設定檔壞掉、transcript 讀不到、transcript 目錄讀不到都示警', t => {
  const b = bot(t, { config: '{ not json' });
  const bad = b.run(210000);
  assert.match(bad.systemMessage, /示警（config）.*不是 JSON/);
  assert.equal(bad.decision, 'block'); // 退回下一順位（樣本不足 → 預設 20 萬）照樣觸發
  const missing = b.run(undefined, { input: { transcript_path: join(b.projects, 'nope.jsonl'), session_id: 'sess-2' } });
  assert.match(missing.systemMessage, /示警（read）.*ENOENT/);
  // 同一個 session 同一種錯誤只示警一次。
  assert.deepEqual(b.run(undefined, { input: { transcript_path: join(b.projects, 'nope.jsonl'), session_id: 'sess-2' } }), {});
  const warns = [];
  const r = resolveThreshold({ env: {}, home: undefined, transcriptDir: join(b.projects, 'gone'), warn: (k, m) => warns.push(`${k} ${m}`) });
  assert.equal(r.source, 'default');
  assert.match(warns.join('\n'), /dynamic 讀不到 transcript 目錄/);
});

test('sessionContexts 略過 sidechain、同一個 message.id 只算一次', () => {
  const text = [assistant(10000, 'x'), assistant(10000, 'x'), assistant(99999, 'side', { isSidechain: true }), assistant(20000, 'y')].join('\n');
  assert.deepEqual(sessionContexts(text), [10000, 20000]);
});

test('建議值指令印出公式與生效門檻', t => {
  const b = bot(t, { longSessions: 5, config: { threshold: 200000 } });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CONTEXT_HANDOFF_')));
  const r = spawnSync(process.execPath, [suggest, b.home, '--transcripts', b.projects], { env: clean, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /起始中位數：50k；每次呼叫成長中位數：2500 token/);
  assert.match(r.stdout, /建議 150000（15\.0 萬）/);
  assert.match(r.stdout, /生效門檻：200000（20\.0 萬，來源 config，設定檔 pin 200000）/);
  assert.match(r.stdout, /到門檻的做法：mode ask（預設）；只提醒 owner/);
  const missing = spawnSync(process.execPath, [suggest, b.home, '--transcripts', join(b.projects, 'gone')], { env: clean, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /讀不到 transcript 目錄/);
});
