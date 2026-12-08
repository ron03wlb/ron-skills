// scripts/check-adapter-script-paths.mjs 以真實錯誤當 fixture（#854）：fixtures/adapter-script-paths/ 是兩條修正前的 adapter 條目原文（各一行），
// 都把 skills/engineering/setup-workflow/scripts/copy-templates.mjs 寫成裸檔名，session 照著跑 `node scripts/copy-templates.mjs` 得到 MODULE_NOT_FOUND：
//   pilot-conflict-fresh-redispatch-before-854.md：9cdc19e 的 docs/agents/pilot-conflict.md **Fresh redispatch.**（coordinator 7f4f727d）
//   pilot-retro-collect-before-843.md：cd2334e（retro 1208a 的 6aca1c6 修正前）的 docs/agents/pilot-retro-collect.md **Retro collect.**（retro-collect 1206a、1206b）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bareCommands, codeSpans, missingScripts } from '../scripts/check-adapter-script-paths.mjs';
import { plan } from '../scripts/check-subset.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const script = fileURLToPath(new URL('../scripts/check-adapter-script-paths.mjs', import.meta.url));
const fixture = name => fileURLToPath(new URL(`fixtures/adapter-script-paths/${name}`, import.meta.url));
const run = (...files) => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' });
const COPY_TEMPLATES = 'skills/engineering/setup-workflow/scripts/copy-templates.mjs';
const BARE = '`copy-templates.mjs ';
const FIXTURES = [
  ['pilot-conflict-fresh-redispatch-before-854.md', '- **Fresh redispatch.**', 'copy-templates.mjs . --staged --no-tests <名稱>'],
  ['pilot-retro-collect-before-843.md', '- **Retro collect.**', 'copy-templates.mjs . --no-tests --yes --staged <名稱>'],
];

for (const [name, entry, span] of FIXTURES) {
  test(`修正前的 ${entry} 條目（${name}）：報裸寫的 copy-templates 指令與它實際的路徑、exit 1`, () => {
    const text = readFileSync(fixture(name), 'utf8');
    assert.ok(text.startsWith(entry), 'fixture 是條目原文');
    assert.deepEqual(bareCommands(text).filter(hit => hit.name === 'copy-templates.mjs'), [{ line: 1, span, name: 'copy-templates.mjs' }]);
    const result = run(fixture(name));
    assert.equal(result.status, 1, result.stdout);
    const fails = result.stdout.split('\n').filter(line => line.startsWith('CHECK_FAIL '));
    assert.deepEqual(fails, [`CHECK_FAIL adapter-script-path ${fixture(name)}:1 \`${span}\` → ${COPY_TEMPLATES}`]);
    assert.match(result.stdout.trimEnd().split('\n').at(-1), /^修正：/);
  });

  test(`${name} 只把那個片段改成完整路徑：通過`, t => {
    const dir = mkdtempSync(join(realTmpdir(), 'adapter-script-paths-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const text = readFileSync(fixture(name), 'utf8');
    assert.equal(text.split(BARE).length, 2, '條目裡只有一處裸寫');
    writeFileSync(join(dir, name), text.replace(BARE, `\`node ${COPY_TEMPLATES} `));
    const result = run(join(dir, name));
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.stdout, 'adapter 指令路徑檢查通過（1 份）。\n');
  });
}

test('現在的 docs/agents/*.md 全部通過，而且真的看到 scripts/ 下的裸檔名指令（不是什麼都沒比到）', () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^adapter 指令路徑檢查通過（\d+ 份）。\n$/);
  // 用行內樣本證明偵測得到裸檔名指令，不從 repo 根讀個別的 adapter 檔：那樣寫會讓這支測試進「只改 pilot.md」的子集，超過 #628 的 10 支上限。
  assert.equal(bareCommands("整條用 `adapter-line.mjs 'Stage'` 取，或 `node pilot-land.mjs push --title x`。").length, 2, '行內樣本沒比到裸檔名指令，檢查可能失效');
});

// 反例用假的 repo 狀態：scripts/ 只有 check-workflow-sync.mjs、build-workflow-site.mjs 與 pilot-unbare.sh，copy-templates.mjs 在 setup-workflow 底下。
const repo = {
  exists: name => ['check-workflow-sync.mjs', 'build-workflow-site.mjs', 'pilot-unbare.sh'].includes(name),
  locate: name => (name === 'copy-templates.mjs' ? [COPY_TEMPLATES] : []),
};
const missing = text => missingScripts(text, repo).map(({ line, span, paths }) => `${line} ${span} → ${paths.join(',')}`);

test('不報：scripts/ 下存在的裸檔名指令、只有檔名沒有引數、已寫完整路徑', () => {
  assert.deepEqual(missing('跑 `check-workflow-sync.mjs --restamp` 與 `node build-workflow-site.mjs --check`，再 `pilot-unbare.sh <repo>`。\n'), []);
  assert.deepEqual(missing('改正本後以 `copy-templates.mjs` 複製（`node copy-templates.mjs` 也只是提到）。\n'), []);
  assert.deepEqual(missing(`跑 \`node ${COPY_TEMPLATES} . --staged --no-tests <名稱>\`，或 \`${COPY_TEMPLATES} --all\`。\n`), []);
});

test('子集以外不報：帶目錄的路徑、佔位檔名、node 的旗標在前、不是第一個詞、反引號外的文字、fenced code block', () => {
  assert.deepEqual(missing('`scripts/copy-templates.mjs . --all`、`./copy-templates.mjs . --all`\n'), []);
  assert.deepEqual(missing('`<名稱>.mjs --register`、`node --check copy-templates.mjs`、`cd x && copy-templates.mjs . --all`\n'), []);
  assert.deepEqual(missing('跑 copy-templates.mjs . --all 就好\n'), []);
  assert.deepEqual(missing('```sh\ncopy-templates.mjs . --all\n`copy-templates.mjs . --all`\n```\n'), []);
  assert.deepEqual(missing('~~~\n`copy-templates.mjs . --all`\n```\n~~~\n在 fence 之後：`copy-templates.mjs . --all`\n'), ['5 copy-templates.mjs . --all → ' + COPY_TEMPLATES]);
});

test('報：裸的 .mjs 與 .sh 指令（可先有 node）、雙反引號片段、同一行多處各報一次；repo 裡找不到時 paths 是空的', () => {
  assert.deepEqual(missing('第一行\n跑 `copy-templates.mjs <repo> --all`（或 `node copy-templates.mjs --all`）\n'),
    [`2 copy-templates.mjs <repo> --all → ${COPY_TEMPLATES}`, `2 node copy-templates.mjs --all → ${COPY_TEMPLATES}`]);
  assert.deepEqual(missing('`` copy-templates.mjs . `--all` ``\n'), [`1  copy-templates.mjs . \`--all\`  → ${COPY_TEMPLATES}`]);
  assert.deepEqual(missing('`setup-site.sh --deploy`\n'), ['1 setup-site.sh --deploy → ']);
});

test('codeSpans：成對的等長反引號串才是片段，落單的當字面', () => {
  assert.deepEqual(codeSpans('a `b c` d ``e ` f`` g'), ['b c', 'e ` f']);
  assert.deepEqual(codeSpans('落單 ` 與 ``沒結尾'), []);
  assert.deepEqual(codeSpans('`a``b` 與 `c`'), ['a``b', 'c']);
});

test('CLI：repo 裡找不到的檔名印 `repo 裡找不到 <檔名>`；scripts/ 下真的存在的放行', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'adapter-script-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'x.md');
  writeFileSync(file, '- **X.** 跑 `check-workflow-sync.mjs --restamp`。\n- **Y.** 跑 `node no-such-script-854.mjs --flag`。\n');
  const result = run(file);
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('CHECK_FAIL ')),
    [`CHECK_FAIL adapter-script-path ${file}:2 \`node no-such-script-854.mjs --flag\` → repo 裡找不到 no-such-script-854.mjs`]);
});

test('bin/check 掛著這支檢查，docs/agents/** 或 scripts/** 變更時 --changed 的子集會跑到它所在的步驟群組', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const source = readFileSync(join(root, 'bin/check'), 'utf8');
  const at = source.search(/^node scripts\/check-adapter-script-paths\.mjs$/m);
  assert.ok(at >= 0, 'bin/check 沒有跑 check-adapter-script-paths.mjs');
  const before = source.slice(0, at);
  const group = [...before.matchAll(/^if want ([\w-]+); then$/gm)].at(-1)?.[1];
  assert.ok(group && !/^fi$/m.test(before.slice(before.lastIndexOf(`if want ${group}; then`))), `不在 want 群組裡：${group}`);
  const table = JSON.parse(readFileSync(join(root, 'scripts/check-subset.json'), 'utf8'));
  for (const changed of ['docs/agents/pilot-conflict.md', 'docs/agents/issue-run-checks.md', 'scripts/copy-templates.mjs']) {
    const result = plan({ changed: [changed], files: [], read: () => '', table });
    assert.ok(result.steps?.includes(group), `${changed}：${JSON.stringify(result)}`);
  }
});
