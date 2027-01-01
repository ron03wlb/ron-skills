// #1048：測試把組出來的文字交給 shell 時要經過 noDesktop，單獨跑一個測試檔（不經 bin/check）也碰不到使用者的桌面。
// 兩條檢查：呼叫層級（unguarded）看組出來的文字有沒有直接交給 shell；檔案層級（unguardedFile）看直接啟動 shell 的檔有沒有用 noDesktop，指令寫死也算（#1080）。
// 檔案層級的檢查是啟發式的，認不出：shell 名稱來自變數、經自訂 helper 或 `heavy-slot.mjs run` 間接開 shell、exec／execSync、`shell: true`、測試寫出的 `#!/bin/sh` 假程式。
// 它只看檔案有沒有 import 並呼叫 noDesktop，不判斷每一處是否都包到。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const TEMPLATES = 'skills/engineering/setup-workflow/templates/';
const DIRS = ['tests/', TEMPLATES];

/** 直接啟動 shell 卻不包 noDesktop 的測試檔與理由。只收包了測試就不成立，或 shell 呼叫只是字串、不執行的檔。 */
const EXEMPT = {
  'tests/no-desktop-callers.test.mjs': '這支檢查自己：shell 呼叫只是被分析的字串，不執行',
  [`${TEMPLATES}no-desktop.test.mjs`]: '測保護本身，要從保護外面啟動 no-desktop.sh',
  [`${TEMPLATES}heredoc-hook-pair.test.mjs`]: '有自己的沙箱，再包一層會巢狀',
  [`${TEMPLATES}check-test-child-kill.test.mjs`]: 'shell 呼叫只是被分析的字串，不執行',
};

/**
 * 沒有經過 noDesktop、又把組出來的文字交給 shell 的呼叫，每處一行 `<行號> <原文>`。
 * 只認 `spawnSync('sh', ['-c', …])` 這種寫法（spawn、execFile、execFileSync 與 bash、zsh 相同）；整段是一個沒有插值的字串時，內容在原始碼裡看得到，不算。
 */
function unguarded(source) {
  const call = /\b(?:spawnSync|spawn|execFileSync|execFile)\(\s*(['"`])(?:\/bin\/)?(?:ba|z)?sh\1,\s*\[\s*(['"`])-l?c\2,\s*/g;
  const fixed = /^(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")\s*[,\]]/;
  return [...source.matchAll(call)]
    .filter(match => !fixed.test(source.slice(match.index + match[0].length)))
    .map(match => lineOf(source, match));
}

/** 每個直接啟動 shell 的呼叫一行，不看後面的參數；寫在字串或樣板字串裡的（假程式的原始碼）也算。 */
function shellCalls(source) {
  const call = /\b(?:spawnSync|spawn|execFileSync|execFile)\(\s*\\?(['"`])(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\\?\1/g;
  return [...source.matchAll(call)].map(match => lineOf(source, match));
}

const lineOf = (source, { index }) => `${source.slice(0, index).split('\n').length} ${source.slice(index).split('\n')[0]}`;

/** 檔案直接啟動 shell、卻沒有 import 並呼叫 noDesktop 時，回 shellCalls 的結果；整行註解裡的 noDesktop 不算用了。 */
function unguardedFile(source) {
  const code = source.replace(/^\s*\/\/.*$/gm, '');
  const imported = /^import\s*\{[^}]*\bnoDesktop\b[^}]*\}\s*from\s*['"][^'"]*\/no-desktop\.mjs['"]/m.test(code);
  return imported && /\bnoDesktop\(/.test(code) ? [] : shellCalls(source);
}

/** 例外清單裡過時的項目：沒有理由、檔案不存在（load 回 null），或已不再直接啟動 shell。 */
const staleExempt = (exempt, load) => Object.entries(exempt).flatMap(([file, reason]) => {
  const source = load(file);
  if (!reason.trim()) return [`${file}：沒有理由`];
  if (source === null) return [`${file}：檔案不存在`];
  return shellCalls(source).length ? [] : [`${file}：已不再直接啟動 shell`];
});

const read = file => readFileSync(new URL(file, root), 'utf8');

test('認得出把變數、插值與相接的文字交給 shell 的呼叫', () => {
  for (const code of ["spawnSync('sh', ['-c', command])", 'spawn("bash", ["-c", `echo ${x}`])', "execFile('/bin/zsh', ['-lc', 'echo ' + x])"]) assert.equal(unguarded(code).length, 1, code);
  for (const code of ["spawnSync('sh', ['-c', 'command -v git'])", "spawnSync('sh', ['-c', 'echo $$', 'x'])", "spawnSync(...noDesktop('sh', ['-c', command]))"]) assert.deepEqual(unguarded(code), [], code);
});

test('測試把組出來的文字交給 shell 時都經過 noDesktop', () => {
  const found = DIRS.flatMap(dir => readdirSync(new URL(dir, root)).filter(name => name.endsWith('.test.mjs') && name !== 'no-desktop-callers.test.mjs')
    .flatMap(name => unguarded(read(dir + name)).map(line => `${dir}${name}:${line}`)));
  assert.deepEqual(found, [], "改成 spawnSync(...noDesktop('sh', ['-c', text]), options)，見 docs/agents/issue-run-checks.md 的 No desktop 條目");
});

test('認得出直接啟動 shell 而沒用 noDesktop 的檔案，指令寫死也算', () => {
  const fixed = "const git = spawnSync('sh', ['-c', 'command -v git']);\n";
  const imports = "import { noDesktop } from './test/no-desktop.mjs';\n";
  assert.deepEqual(unguardedFile(`\n${fixed}`), ["2 spawnSync('sh', ['-c', 'command -v git']);"]);
  assert.deepEqual(unguardedFile(`${imports}${fixed}spawnSync(...noDesktop('sh', ['a.sh']));\n`), []);
  for (const code of ["const FAKE = `#!/usr/bin/env node\nspawn('sh', ['-c', 'sleep 1'])`;", "const FAKE = 'spawn(\\'sh\\', [])';", "execFile('/usr/bin/zsh', [script])", "execFileSync('/bin/bash', ['-ec', text])"]) assert.equal(unguardedFile(code).length, 1, code);
  // 只 import、只在註解提到，或自己定義同名函式，都不算用了保護
  for (const code of [imports, "// noDesktop('sh')\n", `${imports}// noDesktop('sh')\n`, "const noDesktop = x => x; noDesktop('sh');\n"]) assert.equal(unguardedFile(code + fixed).length, 1, code);
  for (const code of ["spawnSync('git', ['status'])", "spawnSync(shell, ['-c', 'true'])", "spawnSync('shasum', [])"]) assert.deepEqual(unguardedFile(code), [], code);
});

test('直接啟動 shell 的測試檔都用 noDesktop，或列在例外清單', () => {
  const files = DIRS.flatMap(dir => readdirSync(new URL(dir, root), { recursive: true }).filter(name => name.endsWith('.test.mjs')).map(name => dir + name));
  const found = files.filter(file => !Object.hasOwn(EXEMPT, file)).flatMap(file => unguardedFile(read(file)).map(line => `${file}:${line}`));
  assert.deepEqual(found, [], "import { noDesktop } 後改成 spawnSync(...noDesktop('sh', [...]), options)；包了測試就不成立時才列入 EXEMPT 並寫理由");
});

test('例外清單的每一項都有理由、檔案還在，而且仍直接啟動 shell', () => {
  const sources = { a: "spawn('sh', [])", b: "spawn('git', [])" };
  const load = file => sources[file] ?? null;
  assert.deepEqual(staleExempt({ a: '理由', b: '理由', c: '理由' }, load), ['b：已不再直接啟動 shell', 'c：檔案不存在']);
  assert.deepEqual(staleExempt({ a: ' ' }, load), ['a：沒有理由']);
  assert.deepEqual(staleExempt(EXEMPT, file => (existsSync(new URL(file, root)) ? read(file) : null)), []);
});
