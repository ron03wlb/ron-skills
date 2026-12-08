// #851：copy-templates 的「檔名＋文字 → 引用」解析曾有三份：copy-templates.mjs 的 references()（原版）、
// pilot-probe.mjs 照抄的 templateRefs()／inCode()（#845：要和 `--all --dry-run --no-tests` 的結果一致，派工三次，每輪 review 都在找兩份的差異）、
// test/script-deps.mjs 的 IMPORTS（#746 兩份都要改；它少了 inCode，檔頭註解裡的動態 import 範例就讓 scriptClosure 丟「不存在」）。
// 現在規則只在 templates/lib/template-refs.mjs。這裡守兩件事：
//   1. 結構：三個消費端的原始碼沒有自己的引用解析 regex（fixtures/template-refs/ 是 9cdc19e 當時兩份照抄的內容，守門要在它們上面失敗）。
//   2. 行為：對本 repo 真實的 templates/，三個消費端各自的走訪結果都等於「共用模組＋它宣告的範圍」的參考走訪。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { env as gitEnv, git } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { COPY_SCOPE, SCRIPT_DEPS_SCOPE, hasRefs, templateRefs } from '../skills/engineering/setup-workflow/templates/lib/template-refs.mjs';
import { templateClosure } from '../skills/engineering/setup-workflow/templates/pilot-probe.mjs';
import { scriptClosure } from '../skills/engineering/setup-workflow/templates/test/script-deps.mjs';

const SKILL = 'skills/engineering/setup-workflow';
const root = fileURLToPath(new URL('..', import.meta.url));
const TEMPLATES = join(root, SKILL, 'templates');
const COPY = join(root, SKILL, 'scripts/copy-templates.mjs');
const read = path => readFileSync(join(root, path), 'utf8');
const fixture = name => readFileSync(new URL(`fixtures/template-refs/${name}`, import.meta.url), 'utf8');

// ── 結構 ──────────────────────────────────────────────────────────────

const SHARED = `${SKILL}/templates/lib/template-refs.mjs`;
/** 消費端 → 它 import 共用模組的寫法。 */
const CONSUMERS = {
  [`${SKILL}/scripts/copy-templates.mjs`]: '../templates/lib/template-refs.mjs',
  [`${SKILL}/templates/pilot-probe.mjs`]: './lib/template-refs.mjs',
  [`${SKILL}/templates/test/script-deps.mjs`]: '../lib/template-refs.mjs',
};
/**
 * 引用解析的特徵：原始碼裡的字面片段（regex 的寫法）或定義。消費端出現任何一個，就是又抄了一份。
 * 註解裡照字面寫的範例（沒有反斜線的 `import('./…')`）不算；pilot-probe.mjs 的 scriptImports（#806：整合分支上 .py／.js 的靜態 import，
 * 另一套用途不同的規則）也不含這些片段。
 */
const PARSER_MARKS = [
  ['requires 宣告', 'copy-templates: requires ('],
  ['靜態 import', String.raw`\}\s*from`],
  ['動態 import', String.raw`import\(\s*`],
  ['new URL', String.raw`new URL\(\s*`],
  ['shell dirname', String.raw`\$\(dirname "\$0"\)`],
  ['fixtures 目錄', String.raw`fixtures\/[^`],
  ['inCode 定義', /\b(?:function|const|let|var)\s+inCode\b/],
];
const ownParsers = source => PARSER_MARKS.filter(([, mark]) => (typeof mark === 'string' ? source.includes(mark) : mark.test(source))).map(([name]) => name);

/** 消費端的原始碼只能 import 共用模組，不能有自己的解析；違反時丟出列了特徵名稱的錯誤。 */
function assertSharedOnly(name, source, specifier) {
  const own = ownParsers(source);
  assert.deepEqual(own, [], `${name} 有自己的引用解析（${own.join('、')}）：規則只寫在 ${SHARED}，改成 import 它；範圍不同就加進它的 *_SCOPE`);
  assert.ok(new RegExp(`^import \\{[^}]+\\} from '${specifier.replace(/[.\\/]/g, '\\$&')}';$`, 'm').test(source), `${name} 沒有 import '${specifier}'`);
}

test('三個消費端沒有自己的引用解析 regex 與 inCode，都 import 共用模組', () => {
  for (const [path, specifier] of Object.entries(CONSUMERS)) assertSharedOnly(path, read(path), specifier);
});

test('特徵抓得到東西：共用模組本身每一項都命中', () => {
  assert.deepEqual(ownParsers(read(SHARED)), PARSER_MARKS.map(([name]) => name));
});

test('紅的證明：9cdc19e 的 pilot-probe.mjs 照抄區塊（第 588–616 行）與 test/script-deps.mjs 全文都被擋下', () => {
  const probe = fixture('pilot-probe-9cdc19e-L588-616.mjs.txt');
  assert.deepEqual(ownParsers(probe), ['requires 宣告', '靜態 import', '動態 import', 'new URL', 'shell dirname', 'fixtures 目錄', 'inCode 定義']);
  assert.throws(() => assertSharedOnly('pilot-probe.mjs', probe, './lib/template-refs.mjs'), /有自己的引用解析（requires 宣告、靜態 import、動態 import、new URL、shell dirname、fixtures 目錄、inCode 定義）/);
  const deps = fixture('script-deps-9cdc19e.mjs.txt');
  assert.deepEqual(ownParsers(deps), ['requires 宣告', '靜態 import', '動態 import']);
  assert.throws(() => assertSharedOnly('test/script-deps.mjs', deps, '../lib/template-refs.mjs'), /有自己的引用解析（requires 宣告、靜態 import、動態 import）/);
});

// ── 行為 ──────────────────────────────────────────────────────────────

/** templates/ 下的每個檔（posix 路徑，排序）。 */
const ALL = readdirSync(TEMPLATES, { recursive: true }).map(name => String(name).split(sep).join('/')).filter(file => statSync(join(TEMPLATES, file)).isFile()).sort();
const SCRIPTS = ALL.filter(file => hasRefs(file) && !/(^|\/)fixtures\//.test(file));
/** 明列得了的正本（含 lib/、test/ 下的）與它們旁邊的測試。 */
const NAMED = SCRIPTS.filter(file => !file.endsWith('.test.mjs'));
const TESTS = SCRIPTS.filter(file => file.endsWith('.test.mjs'));

/**
 * 參考走訪：只用共用模組與指定的範圍，從工作樹的 templates/ 讀。回傳走到的檔（排序）。
 * 引用的檔不存在就丟錯（copy-templates 與 script-deps 也都不接受）；引用的 fixtures 目錄帶上裡面每個檔。
 */
function walk(names, scope) {
  const seen = new Set();
  const visit = (file, from) => {
    if (seen.has(file) || file.startsWith('..')) return;
    assert.ok(ALL.includes(file), `templates/${file} 不存在${from ? `（templates/${from} 引用）` : ''}`);
    seen.add(file);
    const { files, dirs } = templateRefs(file, readFileSync(join(TEMPLATES, file), 'utf8'), scope);
    for (const { path } of files) visit(path, file);
    for (const { path: dir } of dirs) {
      const inside = ALL.filter(path => path.startsWith(`${dir}/`));
      assert.ok(inside.length, `templates/${dir}/ 沒有檔（templates/${file} 引用）`);
      for (const path of inside) visit(path, file);
    }
  };
  for (const name of names) visit(name);
  return [...seen].sort();
}

const temp = mkdtempSync(join(realTmpdir(), 'template-refs-'));
after(() => rmSync(temp, { recursive: true, force: true }));
/** 工作樹的 templates/ commit 進暫存 repo：pilot-probe 的 templateClosure 讀 git tree，不讀工作樹。 */
const tree = join(temp, 'tree');
/** copy-templates 的空目標（不是 ron-skills 本身，所以每個走到的檔都印 COPY）。 */
const target = join(temp, 'target');
before(() => {
  mkdirSync(join(tree, SKILL), { recursive: true });
  mkdirSync(target);
  cpSync(TEMPLATES, join(tree, SKILL, 'templates'), { recursive: true });
  git(tree, 'init', '-q', '-b', 'main');
  git(tree, 'add', '-A');
  git(tree, 'commit', '-qm', 'templates');
});

/** pilot-probe 的走訪：{ reached（排序）, missing }。 */
const probeClosure = names => {
  const { reached, missing } = templateClosure(tree, 'HEAD', names, () => false);
  return { reached: [...reached.keys()].sort(), missing };
};

const run = promisify(execFile);
// 本 session 在 Orca 分頁裡跑時，不把真的 ORCA_CLI_COMMAND 傳給子行程。
const { ORCA_CLI_COMMAND: _orca, ...env } = gitEnv;
/** copy-templates.mjs 的走訪：`--dry-run` 對空目標印的 `COPY scripts/<檔>`（排序）。 */
async function copyClosure(names, flags = ['--no-tests']) {
  const { stdout } = await run(process.execPath, [COPY, target, '--dry-run', ...flags, ...names], { env, maxBuffer: 1 << 28 });
  const files = [...stdout.matchAll(/^COPY scripts\/(.+)$/gm)].map(match => match[1]).sort();
  assert.equal(stdout.trimEnd().split('\n').at(-1), `PLANNED ${files.length}`, 'copy-templates 的輸出被截斷，或有不是 COPY 的狀態行');
  return files;
}

test('copy-templates.mjs 與 pilot-probe.mjs：每支正本各自走訪的結果相同，也等於共用模組預設範圍的參考走訪', async () => {
  assert.ok(NAMED.length > 50, `templates/ 應有多支正本：${NAMED.length}`);
  const copied = new Map();
  const queue = [...NAMED];
  const worker = async () => { for (let name = queue.shift(); name; name = queue.shift()) copied.set(name, await copyClosure([name])); };
  await Promise.all(Array.from({ length: 8 }, worker));
  for (const name of NAMED) {
    const expected = walk([name], COPY_SCOPE);
    assert.deepEqual(copied.get(name), expected, `copy-templates --dry-run --no-tests ${name}`);
    assert.deepEqual(probeClosure([name]), { reached: expected, missing: [] }, `pilot-probe templateClosure ${name}`);
  }
});

test('連同測試：測試檔的 fixtures 目錄與字串裡的 import 範例，兩個消費端照樣一致', async () => {
  assert.ok(TESTS.length > 50, `templates/ 應有多支測試：${TESTS.length}`);
  for (const name of TESTS) assert.deepEqual(probeClosure([name]), { reached: walk([name], COPY_SCOPE), missing: [] }, `pilot-probe templateClosure ${name}`);
  // copy-templates 不帶 --no-tests：每支明列的正本連同旁邊的 <名稱>.test.mjs 一起走，一次跑完取聯集。
  const beside = NAMED.map(file => file.replace(/\.(mjs|sh)$/, '.test.mjs')).filter(file => existsSync(join(TEMPLATES, file)));
  assert.ok(beside.length > 50, `應有多支正本旁邊有測試：${beside.length}`);
  const expected = walk([...NAMED, ...beside], COPY_SCOPE);
  assert.ok(expected.some(file => /(^|\/)fixtures\//.test(file)), '聯集應含 fixtures 目錄的檔');
  assert.deepEqual(await copyClosure(NAMED, []), expected);
  assert.deepEqual(probeClosure([...NAMED, ...beside]), { reached: expected, missing: [] });
});

test('test/script-deps.mjs：每支正本與測試的閉包等於共用模組 SCRIPT_DEPS_SCOPE 的參考走訪', () => {
  for (const name of [...NAMED, ...TESTS]) assert.deepEqual(scriptClosure(TEMPLATES, [name]), walk([name], SCRIPT_DEPS_SCOPE), `scriptClosure ${name}`);
});

test('範圍的差異只有宣告的那幾項：script-deps 走到的檔 copy-templates 都會帶到 consumer，多帶的來自 .sh、new URL 與 fixtures 目錄', () => {
  assert.deepEqual({ COPY_SCOPE, SCRIPT_DEPS_SCOPE }, {
    COPY_SCOPE: { parent: false, js: false, sh: true, urls: true, fixtures: true },
    SCRIPT_DEPS_SCOPE: { parent: true, js: true, sh: false, urls: false, fixtures: false },
  });
  // 本 repo 的 templates/ 沒有 .js，`../` 的引用也都另有 requires 宣告：關掉 sh、urls、fixtures 三項的預設範圍就是 script-deps 的結果。
  const without = { ...COPY_SCOPE, sh: false, urls: false, fixtures: false };
  for (const name of [...NAMED, ...TESTS]) {
    const narrow = scriptClosure(TEMPLATES, [name]);
    const wide = walk([name], COPY_SCOPE);
    // 少了這一條，consumer 複製後 import 會缺檔：script-deps 跟 `../`，copy-templates 只認 `./` 與 requires 宣告。
    assert.deepEqual(narrow.filter(file => !wide.includes(file)), [], `${name}：script-deps 走到、copy-templates 不會複製的檔；在引用它的檔加 \`// copy-templates: requires <路徑>\``);
    assert.deepEqual(narrow, walk([name], without), `${name}：預設範圍關掉 sh、urls、fixtures`);
  }
  // 上面那個陷阱的實例：test/script-deps.mjs 以 `../lib/…` import 共用模組，靠 requires 宣告才帶得到。
  assert.ok(walk(['test/script-deps.mjs'], COPY_SCOPE).includes('lib/template-refs.mjs'));
  assert.ok(walk(['pilot-probe.mjs'], COPY_SCOPE).includes('lib/template-refs.mjs'));
});
