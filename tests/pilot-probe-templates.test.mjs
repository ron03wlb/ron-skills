// #845（investing#841）：consumer 的 setup-workflow 副本落後 ron-skills 正本時，probe 印 `TEMPLATES_BEHIND <n> <副本路徑,…>`。
// 合成 fixture：來源 bare repo（ron-skills 的 origin）、它的 checkout（adapter 的 `Template source:` 指向這裡）、
// 另一份 clone 推正本的新版；consumer repo 的主分支放副本、清單與 adapter。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const appText = "const dir = new URL('./x', import.meta.url); read('fixtures/runtime');\n";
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
  const archive = spawnSync('sh', ['-c', 'git -C "$1" archive HEAD -- skills/engineering/setup-workflow | tar -x -C "$2"', 'sh', root, pusher], { encoding: 'utf8', env });
  assert.equal(archive.status, 0, archive.stderr);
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

  const dry = spawnSync(process.execPath, [join(source, 'skills/engineering/setup-workflow/scripts/copy-templates.mjs'), consumer, '--all', '--dry-run', '--no-tests'], { encoding: 'utf8', env });
  assert.equal(dry.status, 0, dry.stderr);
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
