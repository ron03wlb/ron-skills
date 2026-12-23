// #985-2：templates/<名稱>.test.mjs 旁沒有 <名稱>.mjs 或 <名稱>.sh 時，bin/check --changed --light 照過，到 CI 的 template-standalone 才紅。
// 只讀檔名（import 僅限 node 內建的讀檔模組），bin/check 的 docs-rules 會自動併入這支。
// 名稱與 copy-templates.mjs 一致：<名稱>.mjs 與 <名稱>.sh 的測試都是 <名稱>.test.mjs。只看 templates/ 第一層。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

const TEMPLATES = new URL('../skills/engineering/setup-workflow/templates/', import.meta.url);

/** 回傳沒有正本的測試檔，每個一行訊息。 */
function orphanTests(files) {
  const names = new Set(files);
  return files.filter(file => file.endsWith('.test.mjs')).flatMap(file => {
    const name = file.slice(0, -'.test.mjs'.length);
    if (names.has(`${name}.mjs`) || names.has(`${name}.sh`)) return [];
    return [`templates/${file} 沒有正本 ${name}.mjs 或 ${name}.sh：併進既有的 <名稱>.test.mjs，或補上正本`];
  });
}

test('沒有同名正本的測試檔被點名，.mjs 與 .sh 正本都算', () => {
  const files = ['pilot-retro-due.mjs', 'pilot-retro-due.test.mjs', 'pilot-retro-due-asking.test.mjs', 'pilot-unbare.sh', 'pilot-unbare.test.mjs'];
  assert.deepEqual(orphanTests(files), [
    'templates/pilot-retro-due-asking.test.mjs 沒有正本 pilot-retro-due-asking.mjs 或 pilot-retro-due-asking.sh：併進既有的 <名稱>.test.mjs，或補上正本',
  ]);
});

test('setup-workflow 的 templates/ 沒有孤兒測試檔', () => {
  const orphans = orphanTests(readdirSync(TEMPLATES));
  assert.equal(orphans.length, 0, orphans.join('\n'));
});
