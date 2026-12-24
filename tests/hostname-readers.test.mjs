// 寫到 GitHub 的內容不能有主機名稱（#1051）：只有 issue-pool.mjs 讀它，用來認得舊的認領留言；別處要標示機器時用 `node scripts/issue-pool.mjs machine`。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const READS_HOSTNAME = /\bhostname\(\)|\bgethostname\b|\buname -n\b|\bscutil --get\b|\$\(hostname|\$\{?HOSTNAME\b|\bprocess\.env\.(?:HOSTNAME|COMPUTERNAME)\b/;

test('程式裡只有 issue-pool.mjs 讀這台的主機名稱', () => {
  const files = execFileSync('git', ['ls-files', '-z', 'bin', 'scripts', 'skills', 'tools'], { cwd: ROOT, encoding: 'utf8' }).split('\0')
    .filter(file => /^bin\/|\.(?:mjs|js|sh|py)$/.test(file) && !/\.test\.mjs$/.test(file));
  assert.ok(files.length > 50, '沒有列到檔案');
  assert.deepEqual(files.filter(file => READS_HOSTNAME.test(readFileSync(`${ROOT}/${file}`, 'utf8'))), [
    'scripts/issue-pool.mjs',
    'skills/engineering/setup-workflow/templates/issue-pool.mjs',
  ]);
});
