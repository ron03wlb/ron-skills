// #797：coordinator 每輪先讀 `adapter-line.mjs --head '<條目>'`，大條目開頭要有一句摘要（主要指令＋常見結果行怎麼做），
// 整條留給摘要沒涵蓋的結果行。這裡量本 repo 的七條與 PILOT 模板的對應條目。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { entries, sentences } from '../scripts/adapter-line.mjs';

const root = new URL('..', import.meta.url).pathname;
const script = new URL('../scripts/adapter-line.mjs', import.meta.url).pathname;
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const LIMIT = 1024;

const REPO_ENTRIES = {
  Probe: 'pilot-probe.mjs',
  Stage: 'pilot-land.mjs <key>',
  'Push gate': 'pilot-land.mjs push',
  Close: 'pilot-close.mjs',
  Pool: 'issue-pool.mjs --integration',
  Dispatch: 'pilot-dispatch.mjs',
  Handoff: 'pilot-handoff.mjs',
};

for (const [name, command] of Object.entries(REPO_ENTRIES)) {
  test(`--head '${name}' 在 1 KB 以內、含主要指令與細節查法`, () => {
    const result = spawnSync(process.execPath, [script, '--root', root, '--head', name], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    // 每處命中（`== <檔>:<行>` 開頭的一段）各自量：pilot.md 的 pointer 行不佔摘要那一條的預算（#800：Probe 合計 1019 bytes）。
    for (const block of result.stdout.split(/^(?===\s)/m).filter(Boolean)) {
      const bytes = Buffer.byteLength(block);
      assert.ok(bytes <= LIMIT, `${name} --head 的 ${block.split('\n')[0]} ${bytes} bytes`);
    }
    assert.ok(result.stdout.includes(command), `${name} --head 沒有 ${command}`);
    assert.ok(result.stdout.includes('doc-excerpt.mjs'), `${name} --head 沒寫細節查法`);
  });
}

const TEMPLATE_ENTRIES = [
  ['skills/engineering/issue-run/PILOT-ROUND-TEMPLATE.md', 'Probe', 'pilot-probe.mjs'],
  ['skills/engineering/issue-run/PILOT-ROUND-TEMPLATE.md', 'Stage, regression, integrate', 'pilot-land.mjs <key>'],
  ['skills/engineering/issue-run/PILOT-ROUND-TEMPLATE.md', 'Pool', 'issue-pool.mjs --integration'],
  ['skills/engineering/issue-run/PILOT-ROUND-TEMPLATE.md', 'Dispatch', 'pilot-dispatch.mjs'],
  ['skills/engineering/issue-run/PILOT-TEMPLATE.md', 'Push gate', 'pilot-pr-body.mjs'],
  ['skills/engineering/issue-run/PILOT-TEMPLATE.md', 'Close', 'pilot-close.mjs'],
  ['skills/engineering/issue-run/PILOT-TEMPLATE.md', 'Handoff', 'pilot-handoff.mjs'],
];

for (const [file, name, command] of TEMPLATE_ENTRIES) {
  test(`模板 ${file.split('/').pop()} 的 ${name} 開頭是摘要句`, () => {
    const entry = entries(read(file)).find(item => item.name === name);
    assert.ok(entry, `${file} 沒有 ${name}`);
    const [summary] = sentences(entry.text);
    assert.ok(Buffer.byteLength(summary) <= LIMIT, `${name} 摘要 ${Buffer.byteLength(summary)} bytes`);
    assert.ok(summary.includes(command), `${name} 摘要沒有 ${command}`);
    assert.ok(summary.includes('doc-excerpt.mjs'), `${name} 摘要沒寫細節查法`);
  });
}

test('pilot 核心、模板與 issue-pilot SKILL 的讀法寫明先 --head', () => {
  for (const file of ['docs/agents/pilot.md', 'skills/engineering/issue-run/PILOT-TEMPLATE.md',
    'skills/engineering/issue-run/PILOT-ROUND-TEMPLATE.md', 'skills/engineering/issue-pilot/SKILL.md']) {
    assert.ok(/adapter-line\.mjs --head '<[^']+>'/.test(read(file)), `${file} 沒寫先 --head`);
  }
});
