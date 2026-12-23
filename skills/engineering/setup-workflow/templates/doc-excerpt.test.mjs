// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = new URL('./doc-excerpt.mjs', import.meta.url).pathname;
const run = (...args) => spawnSync('node', [script, ...args], { encoding: 'utf8' });

test('長單行只印比對處前後，帶檔名與行號；同一行不相鄰的兩處以 … 串在同一行；沒相符 exit 1；用法錯誤 exit 2', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'excerpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'a.md');
  writeFileSync(file, `短行\n${'前'.repeat(100)}BEHIND_MAIN${'後'.repeat(100)}BEHIND_MAIN${'尾'.repeat(5)}\n`);

  const result = run('BEHIND_MAIN', file, '--width', '3');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${file}:2: …前前前BEHIND_MAIN後後後…後後後BEHIND_MAIN尾尾尾…\n`);
  assert.equal(run('短行', file).stdout, `${file}:1: 短行…\n`.replace('…', ''));
  assert.equal(run('NOPE', file).status, 1);
  assert.equal(run('x').status, 2);
  assert.equal(run('(', file).status, 2);
  assert.equal(run('x', join(dir, 'none.md')).status, 2);
});

test('同一行多處相符、前後文重疊或相鄰時併成一段，不重複印（#528）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'excerpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'a.md');
  // 仿 **Probe lines.**：一行裡 PARKED、UNBLOCKED 靠得很近、命中多次，遠處再一次
  writeFileSync(file, `- **Probe lines.** \`PARKED <n>\` 與 \`UNBLOCKED <n>\`：PARKED 先看${'中'.repeat(40)}UNBLOCKED 尾\n`);
  const result = run('PARKED|UNBLOCKED', file, '--width', '8');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${file}:1: …nes.** \`PARKED <n>\` 與 \`UNBLOCKED <n>\`：PARKED 先看${'中'.repeat(5)}…${'中'.repeat(8)}UNBLOCKED 尾\n`);
  // 相鄰（前一段的結尾正好是下一段的開頭）也併成一段
  writeFileSync(file, 'xxabyyyyabzz\n');
  assert.equal(run('ab', file, '--width', '2').stdout, `${file}:1: xxabyyyyabzz\n`);
});

test('目錄參數遞迴讀底下的 *.md，略過 node_modules／.git／.scratch 與非 md；舊版 EISDIR（#586）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'excerpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'docs/sub'), { recursive: true });
  mkdirSync(join(dir, 'docs/node_modules'), { recursive: true });
  mkdirSync(join(dir, 'docs/.scratch'), { recursive: true });
  writeFileSync(join(dir, 'docs/a.md'), 'x RECORDED y\n');
  writeFileSync(join(dir, 'docs/sub/b.md'), 'RECORDED\n');
  writeFileSync(join(dir, 'docs/c.txt'), 'RECORDED\n');
  writeFileSync(join(dir, 'docs/node_modules/d.md'), 'RECORDED\n');
  writeFileSync(join(dir, 'docs/.scratch/e.md'), 'RECORDED\n');
  const single = join(dir, 'one.txt');
  writeFileSync(single, 'RECORDED\n');

  const result = run('RECORDED', join(dir, 'docs'), single);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${dir}/docs/a.md:1: x RECORDED y\n${dir}/docs/sub/b.md:1: RECORDED\n${single}:1: RECORDED\n`);
});

test('pattern 以 - 開頭、-- 結束選項、\\- 跳脫與壞 regex（#729）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'excerpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'a.md');
  writeFileSync(file, 'x --pause y\n用 --width 設寬\n');
  const hit = `${file}:1: x --pause y\n`;

  // 真實過往案例：`\-\-pause` 在 u 旗標下非法，原本只印用法 exit 2
  const escaped = run('\\-\\-pause', file);
  assert.equal(escaped.status, 0, escaped.stderr);
  assert.equal(escaped.stdout, hit);
  assert.equal(run('--pause', file).stdout, hit);
  assert.equal(run('--', '--pause', file).stdout, hit);
  assert.equal(run('--width', '3', '--', '--width', file).stdout, `${file}:2: 用 --width 設寬\n`);
  assert.equal(run('--', '--width', file).stdout, `${file}:2: 用 --width 設寬\n`);

  const bad = run('(', file);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^DOC_EXCERPT_BAD_REGEX \(: /);
  const usage = run('x');
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^DOC_EXCERPT_USAGE /);
  assert.match(run('x', file, '--width', 'abc').stderr, /^DOC_EXCERPT_USAGE /);
});

test('--entry 只搜指定條目行，條目內沒相符 exit 1，沒給值 exit 2（#935）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'excerpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'a.md');
  writeFileSync(file, '- **Dispatch stops.** 提到 OVERLAP 但不是規則\n- **Probe lines.** 規則在此 OVERLAP 處理\n  - **Plain** 無句點 OVERLAP\n其他行 OVERLAP\n');

  const hit = run('--entry', 'Probe lines', 'OVERLAP', file, '--width', '3');
  assert.equal(hit.status, 0, hit.stderr);
  assert.equal(hit.stdout, `${file}:2: …在此 OVERLAP 處理\n`);
  assert.equal(run('--entry', 'Plain', 'OVERLAP', file, '--width', '3').stdout, `${file}:3: …句點 OVERLAP\n`);
  assert.equal(run('--entry', 'probe lines', 'OVERLAP', file).status, 1);
  assert.equal(run('--entry', 'Probe lines', 'NOPE', file).status, 1);
  const missing = run('OVERLAP', file, '--entry');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^DOC_EXCERPT_USAGE /);
});

test('沒相符而目錄略過了非 .md 文字檔：stderr 印略過幾個，exit 1、stdout 空（#1016）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'excerpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'sub'));
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(join(dir, 'sub/a.mjs'), 'lstart\n');
  writeFileSync(join(dir, 'b.bin'), Buffer.from([0x6c, 0, 1]));
  writeFileSync(join(dir, 'node_modules/c.mjs'), 'lstart\n');

  const result = run('lstart', dir);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^DOC_EXCERPT_SKIPPED 1 [^\n]*\*\.md[^\n]*\n$/);
  // 有相符就不印
  writeFileSync(join(dir, 'd.md'), 'lstart\n');
  const hit = run('lstart', dir);
  assert.equal(hit.status, 0);
  assert.equal(hit.stderr, '');
});

test('目錄裡只有 .md、確實沒相符：不印 DOC_EXCERPT_SKIPPED（#1016）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'excerpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.md'), '其他\n');

  const result = run('lstart', dir);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
});
