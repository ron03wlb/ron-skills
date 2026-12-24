// #1048：測試把組出來的文字交給 shell 時要經過 noDesktop，單獨跑一個測試檔（不經 bin/check）也碰不到使用者的桌面。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const DIRS = ['tests/', 'skills/engineering/setup-workflow/templates/'];

/**
 * 沒有經過 noDesktop、又把組出來的文字交給 shell 的呼叫，每處一行 `<行號> <原文>`。
 * 只認 `spawnSync('sh', ['-c', …])` 這種寫法（spawn、execFile、execFileSync 與 bash、zsh 相同）；整段是一個沒有插值的字串時，內容在原始碼裡看得到，不算。
 */
function unguarded(source) {
  const call = /\b(?:spawnSync|spawn|execFileSync|execFile)\(\s*(['"`])(?:\/bin\/)?(?:ba|z)?sh\1,\s*\[\s*(['"`])-l?c\2,\s*/g;
  const fixed = /^(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")\s*[,\]]/;
  return [...source.matchAll(call)]
    .filter(match => !fixed.test(source.slice(match.index + match[0].length)))
    .map(match => `${source.slice(0, match.index).split('\n').length} ${source.slice(match.index).split('\n')[0]}`);
}

test('認得出把變數、插值與相接的文字交給 shell 的呼叫', () => {
  for (const code of ["spawnSync('sh', ['-c', command])", 'spawn("bash", ["-c", `echo ${x}`])', "execFile('/bin/zsh', ['-lc', 'echo ' + x])"]) assert.equal(unguarded(code).length, 1, code);
  for (const code of ["spawnSync('sh', ['-c', 'command -v git'])", "spawnSync('sh', ['-c', 'echo $$', 'x'])", "spawnSync(...noDesktop('sh', ['-c', command]))"]) assert.deepEqual(unguarded(code), [], code);
});

test('測試把組出來的文字交給 shell 時都經過 noDesktop', () => {
  const found = DIRS.flatMap(dir => readdirSync(new URL(dir, root)).filter(name => name.endsWith('.test.mjs') && name !== 'no-desktop-callers.test.mjs')
    .flatMap(name => unguarded(readFileSync(new URL(dir + name, root), 'utf8')).map(line => `${dir}${name}:${line}`)));
  assert.deepEqual(found, [], "改成 spawnSync(...noDesktop('sh', ['-c', text]), options)，見 docs/agents/issue-run-checks.md 的 No desktop 條目");
});
