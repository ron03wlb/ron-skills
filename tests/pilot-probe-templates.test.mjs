// #845（investing#841）：consumer 的 setup-workflow 副本落後 ron-skills 正本時，probe 印 `TEMPLATES_BEHIND <n> <副本路徑,…>`。
// 合成 fixture：來源 bare repo（ron-skills 的 origin）、它的 checkout（adapter 的 `Template source:` 指向這裡）、
// 另一份 clone 推正本的新版；consumer repo 的主分支放副本、清單與 adapter。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { TEMPLATES_STAMP, templateSource, templatesBehind } from '../skills/engineering/setup-workflow/templates/pilot-probe.mjs';

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const TEMPLATES = 'skills/engineering/setup-workflow/templates';
const BEHIND = ['ci-run.mjs', 'land.mjs', 'orca-session-send.mjs', 'pilot-land.mjs', 'pilot-probe.mjs', 'worktree-overlap.mjs'];
// 清單 localExceptions 裡的副本（同樣落後）、使用者手改過的副本（DIFF），與沒變的副本（SAME）。
const EXCEPTION = 'test/fake-orca.mjs';
const HAND_EDITED = 'tab-state.mjs';
const UNCHANGED = 'adapter-line.mjs';
const ALL = [...BEHIND, EXCEPTION, HAND_EDITED, UNCHANGED];
const HOUR = 60 * 60 * 1000;

const sha256 = text => createHash('sha256').update(text).digest('hex');

function sh(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, `git ${args.join(' ')}：${result.stderr}`);
  return result.stdout.trim();
}

function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function commit(repo, message) {
  sh(repo, 'add', '-A');
  sh(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
}

/**
 * `declare(paths)` 回傳 adapter 的 `Template source:` 值（null 表示不宣告）；`update` 是推到來源 origin 的新版正本（預設 BEHIND 與 EXCEPTION）。
 * 回傳 { temp, consumer, source, origin, pilot }。
 */
function fixture({ declare = ({ source }) => source, update = [...BEHIND, EXCEPTION], manifest = true } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'probe-templates-'));
  const origin = join(temp, 'ron-skills.git');
  const source = join(temp, 'ron-skills');
  const pusher = join(temp, 'pusher');
  const consumer = join(temp, 'consumer');
  sh(temp, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(temp, 'clone', '-q', origin, pusher);
  sh(pusher, 'checkout', '-q', '-b', 'main');
  for (const file of ALL) write(pusher, `${TEMPLATES}/${file}`, `// v1 ${file}\n`);
  commit(pusher, 'v1');
  sh(pusher, 'push', '-q', 'origin', 'main');
  sh(temp, 'clone', '-q', origin, source);

  sh(temp, 'init', '-q', '-b', 'main', consumer);
  const copies = {};
  for (const file of ALL) {
    const text = file === HAND_EDITED ? '// 手改\n' : `// v1 ${file}\n`;
    write(consumer, `scripts/${file}`, text);
    // 手改的副本：清單記的是 v1，副本內容已不同（copy-templates 印 DIFF，不是 UPDATE）。
    copies[`scripts/${file}`] = { template: `${TEMPLATES}/${file}`, commit: 'a'.repeat(40), sha256: sha256(`// v1 ${file}\n`) };
  }
  if (manifest) write(consumer, 'docs/agents/workflow-templates.json', `${JSON.stringify({ source: 'ron03wlb/ron-skills', localExceptions: ['test/fake-orca.mjs'], copies }, null, 2)}\n`);
  const value = declare({ source, origin, temp });
  write(consumer, 'docs/agents/issue-run.md', `# adapter\n\n${value ? `Template source: \`${value}\`\n` : ''}\n## Pilot\n`);
  commit(consumer, 'init');

  // 正本更新：只推到 origin，來源 checkout 要 fetch 才看得到。
  for (const file of update) write(pusher, `${TEMPLATES}/${file}`, `// v2 ${file}\n`);
  if (update.length) {
    commit(pusher, 'v2');
    sh(pusher, 'push', '-q', 'origin', 'main');
  }
  return { temp, consumer, source, origin, pilot: join(consumer, '.scratch/pilot') };
}

const behindLine = `TEMPLATES_BEHIND 6 ${BEHIND.map(file => `scripts/${file}`).join(',')}`;

test('六份沒手改的副本落後 origin/main 的正本：印 TEMPLATES_BEHIND 6，localExceptions 與手改的副本不算', t => {
  const { temp, consumer } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('全部 SAME 時不印 TEMPLATES_BEHIND，也不印 TEMPLATES_SKIPPED', t => {
  const { temp, consumer } = fixture({ update: [] });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), []);
});

test('adapter 沒有 Template source: 行時沒有輸出，也不 fetch（不寫 stamp）', t => {
  const { temp, consumer, pilot } = fixture({ declare: () => null });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), []);
  assert.equal(existsSync(join(pilot, TEMPLATES_STAMP)), false);
});

test('來源路徑不存在：TEMPLATES_SKIPPED no-checkout <路徑>', t => {
  const { temp, consumer } = fixture({ declare: ({ temp }) => join(temp, 'missing') });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), [`TEMPLATES_SKIPPED no-checkout ${join(temp, 'missing')}`]);
});

test('來源路徑不是 git checkout：TEMPLATES_SKIPPED no-checkout', t => {
  const { temp, consumer } = fixture({ declare: ({ temp }) => { mkdirSync(join(temp, 'plain')); return join(temp, 'plain'); } });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const [line, ...rest] = templatesBehind(consumer);
  assert.deepEqual(rest, []);
  assert.match(line, /^TEMPLATES_SKIPPED no-checkout /);
});

test('來源的 origin 不可達：TEMPLATES_SKIPPED fetch-failed 帶錯誤', t => {
  const { temp, consumer, source } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  sh(source, 'remote', 'set-url', 'origin', join(temp, 'gone.git'));
  const [line, ...rest] = templatesBehind(consumer);
  assert.deepEqual(rest, []);
  assert.match(line, /^TEMPLATES_SKIPPED fetch-failed \S/);
});

test('consumer 主分支沒有副本清單：TEMPLATES_SKIPPED no-manifest', t => {
  const { temp, consumer } = fixture({ manifest: false });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), ['TEMPLATES_SKIPPED no-manifest docs/agents/workflow-templates.json']);
});

test('節流：一小時內重跑不 fetch、照 stamp 重印；過期後重新 fetch', t => {
  const { temp, consumer, source, pilot } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const start = Date.parse('2026-12-08T00:00:00Z');
  assert.deepEqual(templatesBehind(consumer, { now: start }), [behindLine]);
  assert.ok(existsSync(join(pilot, TEMPLATES_STAMP)));
  // origin 不可達：一小時內沒有 fetch，所以照樣印同一行。
  sh(source, 'remote', 'set-url', 'origin', join(temp, 'gone.git'));
  assert.deepEqual(templatesBehind(consumer, { now: start + HOUR - 1000 }), [behindLine]);
  // 過期：重新 fetch，這次失敗；失敗也記進 stamp，一小時內照印略過原因。
  const [failed] = templatesBehind(consumer, { now: start + HOUR + 1000 });
  assert.match(failed, /^TEMPLATES_SKIPPED fetch-failed /);
  sh(source, 'remote', 'set-url', 'origin', join(temp, 'ron-skills.git'));
  assert.deepEqual(templatesBehind(consumer, { now: start + HOUR + 2000 }), [failed]);
  assert.deepEqual(templatesBehind(consumer, { now: start + 2 * HOUR + 2000 }), [behindLine]);
});

test('stamp 記的是別的來源時不沿用，重新 fetch', t => {
  const { temp, consumer, pilot } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  mkdirSync(pilot, { recursive: true });
  writeFileSync(join(pilot, TEMPLATES_STAMP), JSON.stringify({ source: '/elsewhere', at: new Date().toISOString(), error: 'old' }));
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
  assert.equal(JSON.parse(readFileSync(join(pilot, TEMPLATES_STAMP), 'utf8')).error, undefined);
});

test('來源宣告成 remote 網址：fetch 它的 main 比對，結果相同', t => {
  const { temp, consumer } = fixture({ declare: ({ origin }) => `file://${origin}` });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('remote 來源的 fetch 不寫 consumer 的 FETCH_HEAD（使用者上一次 fetch 的結果不被換掉）', t => {
  const { temp, consumer } = fixture({ declare: ({ origin }) => `file://${origin}` });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const fetchHead = join(consumer, '.git/FETCH_HEAD');
  writeFileSync(fetchHead, 'mine\n');
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
  assert.equal(readFileSync(fetchHead, 'utf8'), 'mine\n');
});

/** consumer 以 eol=crlf 檢出 .mjs：清單記工作樹的 CRLF 位元組（copy-templates 雜湊的是工作樹），git 的 blob 仍是 LF。 */
function crlfConsumer(consumer) {
  write(consumer, '.gitattributes', '*.mjs text eol=crlf\n');
  const manifestPath = join(consumer, 'docs/agents/workflow-templates.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const file of ALL.filter(file => file !== HAND_EDITED)) manifest.copies[`scripts/${file}`].sha256 = sha256(`// v1 ${file}\r\n`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  commit(consumer, 'crlf');
  sh(consumer, 'rm', '-q', '-r', '--cached', 'scripts');
  sh(consumer, 'reset', '-q', '--hard');
  assert.equal(readFileSync(join(consumer, `scripts/${UNCHANGED}`), 'utf8'), `// v1 ${UNCHANGED}\r\n`);
}

test('consumer 以 eol=crlf 檢出副本：清單記的 CRLF 雜湊算沒手改，落後與否照 git 正規化後的內容比', t => {
  const { temp, consumer } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  crlfConsumer(consumer);
  // 沒變的 adapter-line.mjs 只差行尾：同步後 git 看不到差異，不算落後。
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('正本與副本都以 CRLF 檢出、內容相同：不算落後', t => {
  const { temp, consumer, source } = fixture({ update: [] });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  crlfConsumer(consumer);
  write(source, '.gitattributes', '*.mjs text eol=crlf\n');
  assert.deepEqual(templatesBehind(consumer), []);
});

test('工作樹多了未追蹤的 .gitattributes：主分支副本照樣以清單記的雜湊判定沒手改', t => {
  const { temp, consumer } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  write(consumer, '.git/info/attributes', '*.mjs text eol=crlf\n');
  write(consumer, '.gitattributes', '*.mjs text eol=crlf\n');
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('copy-templates --all 不會更新的副本（測試、fixtures）不算落後', t => {
  const { temp, consumer } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const manifestPath = join(consumer, 'docs/agents/workflow-templates.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const extra of ['old.test.mjs', 'fixtures/old/data.txt']) {
    write(consumer, `scripts/${extra}`, 'v1\n');
    manifest.copies[`scripts/${extra}`] = { template: `${TEMPLATES}/${extra}`, commit: 'a'.repeat(40), sha256: sha256('v1\n') };
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  commit(consumer, 'extra copies');
  // 正本有新版，但 --all --no-tests 不會列這兩份。
  const pusher = join(temp, 'pusher');
  for (const extra of ['old.test.mjs', 'fixtures/old/data.txt']) write(pusher, `${TEMPLATES}/${extra}`, 'v2\n');
  commit(pusher, 'v3');
  sh(pusher, 'push', '-q', 'origin', 'main');
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('程式副本引用的 fixture 副本（--all 會走訪到）落後時要算', t => {
  const { temp, consumer } = fixture({ update: [] });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const manifestPath = join(consumer, 'docs/agents/workflow-templates.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const appText = "read('fixtures/runtime');\n";
  write(consumer, 'scripts/app.mjs', appText);
  write(consumer, 'scripts/fixtures/runtime/config.json', '{"v":1}\n');
  manifest.copies['scripts/app.mjs'] = { template: `${TEMPLATES}/app.mjs`, commit: 'a'.repeat(40), sha256: sha256(appText) };
  manifest.copies['scripts/fixtures/runtime/config.json'] = { template: `${TEMPLATES}/fixtures/runtime/config.json`, commit: 'a'.repeat(40), sha256: sha256('{"v":1}\n') };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  commit(consumer, 'fixture copies');
  const pusher = join(temp, 'pusher');
  write(pusher, `${TEMPLATES}/app.mjs`, appText);
  write(pusher, `${TEMPLATES}/fixtures/runtime/config.json`, '{"v":2}\n');
  commit(pusher, 'fixture v2');
  sh(pusher, 'push', '-q', 'origin', 'main');
  assert.deepEqual(templatesBehind(consumer), ['TEMPLATES_BEHIND 1 scripts/fixtures/runtime/config.json']);
});

test('正本以 `copy-templates: requires` 帶入的檔、正本改換的 fixture 引用：照正本走訪', t => {
  const { temp, consumer } = fixture({ update: [] });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const manifestPath = join(consumer, 'docs/agents/workflow-templates.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const oldApp = "// copy-templates: requires data/config.json\nread('fixtures/old');\n";
  const files = { 'app.mjs': oldApp, 'data/config.json': 'c1\n', 'fixtures/old/file.txt': 'o1\n', 'fixtures/new/file.txt': 'n1\n' };
  const pusher = join(temp, 'pusher');
  for (const [file, text] of Object.entries(files)) {
    write(consumer, `scripts/${file}`, text);
    manifest.copies[`scripts/${file}`] = { template: `${TEMPLATES}/${file}`, commit: 'a'.repeat(40), sha256: sha256(text) };
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  commit(consumer, 'app copies');
  // 正本：app.mjs 改引用 fixtures/new，data 與兩個 fixtures 都有新版。
  write(pusher, `${TEMPLATES}/app.mjs`, "// copy-templates: requires data/config.json\nread('fixtures/new');\n");
  for (const file of ['data/config.json', 'fixtures/old/file.txt', 'fixtures/new/file.txt']) write(pusher, `${TEMPLATES}/${file}`, 'v2\n');
  commit(pusher, 'app v2');
  sh(pusher, 'push', '-q', 'origin', 'main');
  assert.deepEqual(templatesBehind(consumer), ['TEMPLATES_BEHIND 3 scripts/app.mjs,scripts/data/config.json,scripts/fixtures/new/file.txt']);
});

/** consumer 加副本 `files`（路徑 → 內容，清單 sha256 與內容一致），正本推 `updates`（路徑 → 內容）。 */
function addCopies({ temp, consumer }, files, updates) {
  const manifestPath = join(consumer, 'docs/agents/workflow-templates.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const [file, text] of Object.entries(files)) {
    write(consumer, `scripts/${file}`, text);
    manifest.copies[`scripts/${file}`] = { template: `${TEMPLATES}/${file}`, commit: 'a'.repeat(40), sha256: sha256(text) };
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  commit(consumer, 'more copies');
  const pusher = join(temp, 'pusher');
  for (const [file, text] of Object.entries(updates)) write(pusher, `${TEMPLATES}/${file}`, text);
  commit(pusher, 'more templates');
  sh(pusher, 'push', '-q', 'origin', 'main');
}

test('正本路徑含非 ASCII 字元：照 copy-templates 的判定計入落後', t => {
  const fx = fixture({ update: [] });
  t.after(() => rmSync(fx.temp, { recursive: true, force: true }));
  const app = "// copy-templates: requires data/繁體.json\nread('fixtures/設定');\n";
  addCopies(fx, { 'app.mjs': app, 'data/繁體.json': 'c1\n', 'fixtures/設定/檔.txt': 'f1\n' },
    { 'app.mjs': app, 'data/繁體.json': 'c2\n', 'fixtures/設定/檔.txt': 'f2\n' });
  assert.deepEqual(templatesBehind(fx.consumer), ['TEMPLATES_BEHIND 2 scripts/data/繁體.json,scripts/fixtures/設定/檔.txt']);
});

test('正本 requires 的相依在來源不存在：TEMPLATES_SKIPPED missing-source，不印 TEMPLATES_BEHIND', t => {
  const fx = fixture();
  t.after(() => rmSync(fx.temp, { recursive: true, force: true }));
  addCopies(fx, { 'app.mjs': '// v1 app\n' }, { 'app.mjs': '// copy-templates: requires data/gone.json\n' });
  assert.deepEqual(templatesBehind(fx.consumer), ['TEMPLATES_SKIPPED missing-source templates/data/gone.json（templates/app.mjs）']);
});

test('清單列的程式副本，正本已從來源刪掉：算一份落後（copy-templates --all 會印 RETIRED 並從清單拿掉）', t => {
  const fx = fixture();
  t.after(() => rmSync(fx.temp, { recursive: true, force: true }));
  sh(join(fx.temp, 'pusher'), 'rm', '-q', `${TEMPLATES}/${UNCHANGED}`);
  commit(join(fx.temp, 'pusher'), 'drop');
  sh(join(fx.temp, 'pusher'), 'push', '-q', 'origin', 'main');
  assert.deepEqual(templatesBehind(fx.consumer), [`TEMPLATES_BEHIND ${BEHIND.length + 1} ${[...BEHIND, UNCHANGED].map(file => `scripts/${file}`).sort().join(',')}`]);
});

test('正本引用的 fixtures 目錄在來源不存在：TEMPLATES_SKIPPED missing-source', t => {
  const fx = fixture();
  t.after(() => rmSync(fx.temp, { recursive: true, force: true }));
  addCopies(fx, { 'app.mjs': '// v1 app\n' }, { 'app.mjs': "read('fixtures/none');\n" });
  assert.deepEqual(templatesBehind(fx.consumer), ['TEMPLATES_SKIPPED missing-source templates/fixtures/none（templates/app.mjs）']);
});

/** 來源 checkout 的 fetch 更新 ref 時（reference-transaction 的 `state`：prepared 在寫入前、committed 在寫入後）跑一次 `script`（sh）。 */
function duringFetch(source, script, state = 'committed') {
  const hook = join(source, '.git/hooks/reference-transaction');
  write(source, '.git/hooks/reference-transaction', `#!/bin/sh\n[ "$1" = ${state} ] || exit 0\n${script}\nexit 0\n`);
  chmodSync(hook, 0o755);
}

test('fetch 期間 consumer 的 main 前進：清單與副本都以 fetch 之後的同一個 main 讀（Wait then act）', t => {
  const { temp, consumer, source } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const oldMain = sh(consumer, 'rev-parse', 'main');
  // 新的 main 不再追蹤任何副本：fetch 之後才讀清單時不印落後。
  const manifestPath = join(consumer, 'docs/agents/workflow-templates.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  sh(consumer, 'checkout', '-q', '-b', 'next');
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, copies: {} }));
  commit(consumer, 'untrack');
  const newMain = sh(consumer, 'rev-parse', 'HEAD');
  sh(consumer, 'checkout', '-q', 'main');
  duringFetch(source, `git -C '${consumer}' update-ref refs/heads/main ${newMain} ${oldMain}`);
  assert.deepEqual(templatesBehind(consumer), []);
  assert.equal(sh(consumer, 'rev-parse', 'main'), newMain);
});

test('並行的 probe：另一個 probe 正在 fetch 時不再 fetch（節流不被並行繞過）', t => {
  const { temp, consumer, source } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const log = join(temp, 'fetches.log');
  const nested = join(temp, 'nested.out');
  const probeUrl = new URL('../skills/engineering/setup-workflow/templates/pilot-probe.mjs', import.meta.url).href;
  // 每次 fetch 記一行；第一次 fetch 進行中，另一個 probe 對同一個 consumer 跑（只巢狀一層）。
  duringFetch(source, [
    `echo fetch >> '${log}'`,
    `[ -n "$NESTED_PROBE" ] && exit 0`,
    `NESTED_PROBE=1 '${process.execPath}' -e "import('${probeUrl}').then(m => console.log(JSON.stringify(m.templatesBehind('${consumer}'))))" > '${nested}'`,
  ].join('\n'), 'prepared');
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
  // ref 寫入前巢狀的 probe 還看不到任何 fetch 過的 ref：這一輪不印，下一輪照新 stamp 印。
  assert.equal(readFileSync(nested, 'utf8').trim(), '[]');
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('留下的 fetch 鎖過期（前一個 probe 被殺）時照樣 fetch', t => {
  const { temp, consumer, pilot } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  mkdirSync(pilot, { recursive: true });
  const lock = join(pilot, 'templates-source.lock');
  writeFileSync(lock, 'stale\n');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lock, old, old);
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
  assert.equal(existsSync(lock), false);
});

test('判定鎖過期之後、回收之前鎖被換成別的 probe 剛拿的新鎖：不回收也不刪，這一輪不 fetch', t => {
  const { temp, consumer, pilot } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  mkdirSync(pilot, { recursive: true });
  const lock = join(pilot, 'templates-source.lock');
  writeFileSync(lock, 'stale\n');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lock, old, old);
  // 別的 probe 在這時回收了過期鎖、拿了自己的新鎖（剛建立，未滿兩分鐘）。
  const onStaleLock = () => { rmSync(lock); writeFileSync(lock, 'other\n'); };
  assert.deepEqual(templatesBehind(consumer, { onStaleLock }), []);
  assert.equal(readFileSync(lock, 'utf8').trim(), 'other');
  assert.equal(existsSync(join(pilot, TEMPLATES_STAMP)), false);
});

test('來源 ref 在比對途中被刪：整次比對用一開始解析的 SHA，不丟錯', t => {
  const { temp, consumer, source } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const afterSourceRev = () => sh(source, 'update-ref', '-d', 'refs/remotes/origin/main');
  assert.deepEqual(templatesBehind(consumer, { afterSourceRev }), [behindLine]);
});

test('fetch 期間宣告被拿掉、fetch 又失敗：不印舊來源的 TEMPLATES_SKIPPED（Wait then act）', t => {
  const { temp, consumer, source } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const oldMain = sh(consumer, 'rev-parse', 'main');
  sh(consumer, 'checkout', '-q', '-b', 'next');
  write(consumer, 'docs/agents/issue-run.md', '# adapter\n\n## Pilot\n');
  commit(consumer, 'undeclare');
  const newMain = sh(consumer, 'rev-parse', 'HEAD');
  sh(consumer, 'checkout', '-q', 'main');
  // prepared 階段 exit 1：fetch 失敗（ref updates aborted by hook）。
  write(source, '.git/hooks/reference-transaction', `#!/bin/sh\n[ "$1" = prepared ] || exit 0\ngit -C '${consumer}' update-ref refs/heads/main ${newMain} ${oldMain}\nexit 1\n`);
  chmodSync(join(source, '.git/hooks/reference-transaction'), 0o755);
  assert.deepEqual(templatesBehind(consumer), []);
});

test('remote 來源換了：別的 probe 正在 fetch 新來源時，不拿舊來源 fetch 過的 ref 比', t => {
  const { temp, consumer, origin, pilot } = fixture({ declare: ({ origin }) => `file://${origin}` });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
  // 新來源 B：沒有任何正本更新（全部 SAME），但這一輪還沒 fetch 到它。
  const other = join(temp, 'other.git');
  sh(temp, 'clone', '-q', '--bare', origin, other);
  write(consumer, 'docs/agents/issue-run.md', `# adapter\n\nTemplate source: \`file://${other}\`\n\n## Pilot\n`);
  commit(consumer, 'switch source');
  writeFileSync(join(pilot, 'templates-source.lock'), 'busy\n');
  assert.deepEqual(templatesBehind(consumer), []);
});

test('拿到 fetch 鎖後重讀 stamp：等鎖之間別的 probe 剛 fetch 完就不再 fetch', t => {
  const { temp, consumer, source, pilot } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const now = Date.now();
  // 先 fetch 一次留下 ref，stamp 改成過期。
  assert.deepEqual(templatesBehind(consumer, { now }), [behindLine]);
  const stampFile = join(pilot, TEMPLATES_STAMP);
  writeFileSync(stampFile, JSON.stringify({ source, at: new Date(now - 2 * HOUR).toISOString() }));
  // origin 不可達：真的 fetch 就會印 fetch-failed。讀完過期 stamp、拿鎖之前，別的 probe 寫下新 stamp。
  sh(source, 'remote', 'set-url', 'origin', join(temp, 'gone.git'));
  const beforeFetchLock = () => writeFileSync(stampFile, JSON.stringify({ source, at: new Date(now).toISOString() }));
  assert.deepEqual(templatesBehind(consumer, { now, beforeFetchLock }), [behindLine]);
});

test('不以 . 開頭的相對 checkout 路徑：以 consumer checkout 為基準，照 origin/main 比', t => {
  const { temp, consumer } = fixture({ declare: ({ temp }) => {
    const consumer = join(temp, 'consumer');
    sh(temp, 'clone', '-q', join(temp, 'ron-skills.git'), join(consumer, 'vendor/ron-skills'));
    write(consumer, '.gitignore', 'vendor/\n');
    return 'vendor/ron-skills';
  } });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('拿鎖後重讀 stamp：別的 probe 在這個 probe 開始之後才寫的 stamp 也算數', t => {
  const { temp, consumer, source, pilot } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
  const stampFile = join(pilot, TEMPLATES_STAMP);
  sh(source, 'remote', 'set-url', 'origin', join(temp, 'gone.git'));
  // 這個 probe 的起始時間比別的 probe 寫 stamp 的時間早。
  const start = Date.now() - 5000;
  writeFileSync(stampFile, JSON.stringify({ source, at: new Date(start - 2 * HOUR).toISOString() }));
  const beforeFetchLock = () => writeFileSync(stampFile, JSON.stringify({ source, at: new Date().toISOString() }));
  assert.deepEqual(templatesBehind(consumer, { now: start, beforeFetchLock }), [behindLine]);
});

test('fetch 鎖只由持有者放掉：fetch 中途鎖被換成別的 probe 的，結束後不刪', t => {
  const { temp, consumer, source, pilot } = fixture();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const lock = join(pilot, 'templates-source.lock');
  duringFetch(source, `rm -f '${lock}'; echo other > '${lock}'`, 'prepared');
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
  assert.equal(readFileSync(lock, 'utf8').trim(), 'other');
});

test('與真的 copy-templates.mjs --all --dry-run --no-tests 的 UPDATE 集合一致（本 repo 的正本與副本清單）', t => {
  const temp = mkdtempSync(join(realTmpdir(), 'probe-templates-parity-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = new URL('..', import.meta.url).pathname;
  const origin = join(temp, 'src.git');
  const pusher = join(temp, 'pusher');
  const source = join(temp, 'src');
  const consumer = join(temp, 'consumer');
  sh(temp, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(temp, 'init', '-q', '-b', 'main', pusher);
  // 正本取工作樹、不取 `git archive HEAD`：清單讀的是工作樹，pre-commit 時 HEAD 還是上一個 commit，
  // 新登記的範本（#851 的 lib/template-refs.mjs）只在工作樹，copy-templates 會印「正本不存在」；要驗的也是正要 commit 的這一版。
  cpSync(join(root, 'skills/engineering/setup-workflow'), join(pusher, 'skills/engineering/setup-workflow'), { recursive: true });
  commit(pusher, 'templates');
  sh(pusher, 'push', '-q', origin, 'main');
  sh(temp, 'clone', '-q', origin, source);

  // consumer：本 repo 清單的每個副本放一份舊內容（清單 sha256 與它一致），每隔幾份放和正本相同的內容（SAME）。
  const own = JSON.parse(readFileSync(join(root, 'docs/agents/workflow-templates.json'), 'utf8'));
  const copies = {};
  Object.keys(own.copies).forEach((dest, i) => {
    const file = dest.replace(/^scripts\//, '');
    const text = i % 5 === 0 ? readFileSync(join(source, TEMPLATES, file), 'utf8') : `old ${dest}\n`;
    write(consumer, dest, text);
    copies[dest] = { template: `${TEMPLATES}/${file}`, commit: 'a'.repeat(40), sha256: sha256(text) };
  });
  sh(temp, 'init', '-q', '-b', 'main', consumer);
  write(consumer, 'docs/agents/workflow-templates.json', `${JSON.stringify({ source: 'acme/templates', localExceptions: ['test/fake-orca.mjs'], copies }, null, 2)}\n`);
  write(consumer, 'docs/agents/issue-run.md', `# adapter\n\nTemplate source: \`${source}\`\n`);
  commit(consumer, 'init');

  // maxBuffer：--dry-run 印每份副本的完整 diff，本 repo 的正本合計約 1 MB，貼著 spawnSync 預設的 1 MB 上限；暫存路徑較長的 macOS
  // 會超過，子行程被終止、status 是 null（PR #858 的 checks-macos；Linux 只剩約 4 KB 餘裕）。
  const dry = spawnSync(process.execPath, [join(source, 'skills/engineering/setup-workflow/scripts/copy-templates.mjs'), consumer, '--all', '--dry-run', '--no-tests'], { encoding: 'utf8', env, maxBuffer: 1 << 26 });
  assert.equal(dry.status, 0, dry.error ? String(dry.error) : dry.stderr);
  const expected = dry.stdout.split('\n').filter(line => line.startsWith('UPDATE ')).map(line => line.slice('UPDATE '.length)).sort();
  assert.ok(expected.length > 10, `fixture 應有多份 UPDATE：${expected.length}`);
  assert.deepEqual(templatesBehind(consumer), [`TEMPLATES_BEHIND ${expected.length} ${expected.join(',')}`]);
});

test('來源路徑含空白（包在 code span 裡）照樣比對', t => {
  const { temp, consumer } = fixture({ declare: ({ source, temp }) => { const spaced = join(temp, 'source checkout'); sh(temp, 'clone', '-q', join(temp, 'ron-skills.git'), spaced); return spaced; } });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(templatesBehind(consumer), [behindLine]);
});

test('來源路徑是某個 repo 的子目錄、不是 checkout 根：TEMPLATES_SKIPPED no-checkout', t => {
  const { temp, consumer } = fixture({ declare: ({ source }) => { mkdirSync(join(source, 'sub')); return join(source, 'sub'); } });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const [line, ...rest] = templatesBehind(consumer);
  assert.deepEqual(rest, []);
  assert.match(line, /^TEMPLATES_SKIPPED no-checkout /);
});

test('fetch 失敗的細節取 fatal 那行；stamp 寫不進去時照樣回略過行', t => {
  const { temp, consumer, pilot } = fixture({ declare: ({ temp }) => `file://${join(temp, 'gone.git')}` });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  mkdirSync(join(pilot, TEMPLATES_STAMP), { recursive: true });
  const [line, ...rest] = templatesBehind(consumer);
  assert.deepEqual(rest, []);
  assert.match(line, /^TEMPLATES_SKIPPED fetch-failed fatal: /);
});

test('templateSource：讀 adapter 的 `Template source:` 行（可包 code span、可是清單項目）', () => {
  assert.equal(templateSource('x\nTemplate source: `~/code/ron-skills`\n'), '~/code/ron-skills');
  assert.equal(templateSource('- Template source: https://github.com/ron03wlb/ron-skills.git\n'), 'https://github.com/ron03wlb/ron-skills.git');
  assert.equal(templateSource('說明裡提到 Template source: 不在行首\n'), undefined);
  assert.equal(templateSource(''), undefined);
  assert.equal(templateSource('Template source: `/a b/ron-skills`\n'), '/a b/ron-skills');
});
