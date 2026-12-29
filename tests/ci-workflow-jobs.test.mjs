import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// macOS runner 常排不到（#87），合入前只看 ubuntu（owner 2026-12-23）：macOS job 只在每天的排程與對 main 的手動觸發（夜間檢查 automation 用 `gh workflow run --ref main`）跑。
const workflow = readFileSync(new URL('../.github/workflows/checks.yml', import.meta.url), 'utf8');

// 依 `jobs:` 底下兩格縮排的 key 切出每個 job 的文字。
function jobs(text) {
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const result = {};
  for (const [, name, block] of body.matchAll(/^ {2}([\w-]+):\n((?: {4}.*\n|\n)*)/gm)) result[name] = block;
  return result;
}

const all = Object.values(jobs(workflow));
const byRunner = runner => {
  const found = all.filter(block => new RegExp(`^ {4}runs-on: ${runner}$`, 'm').test(block));
  assert.equal(found.length, 1, `checks.yml 要剛好一個 ${runner} job`);
  return found[0];
};
// 兩個 job 只該差在 if 與 runs-on。
const shared = block => block.replace(/^ {4}(?:if|runs-on):.*\n/gm, '');

// 觸發清單少一條，等那個 run 的流程就會等到逾時：ci-run 等 ci/<sha>，pilot-land 等 pilot/stage-<key>。PR 不在 GitHub 跑（合入前看 cloud-check），多一條就會白開機器。
test('checks.yml：push 只列 main、ci/**、pilot/stage-*；schedule、workflow_dispatch 都在，PR 不觸發，而且不限路徑', () => {
  const on = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:\n'));
  assert.match(on, /^ {2}push:\n {4}branches: \[main, 'ci\/\*\*', 'pilot\/stage-\*'\]\n {2}schedule:\n/m);
  assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map(([, name]) => name), ['push', 'schedule', 'workflow_dispatch']);
  assert.doesNotMatch(on, /paths(?:-ignore)?:/);
});

test('ubuntu job 沒有 if，每種觸發都跑', () => {
  assert.doesNotMatch(byRunner('ubuntu-latest'), /^ {4}if:/m);
});

// if 只用 ==、&&、||、括號與單引號字串，這些在 JavaScript 的寫法與結果相同，所以直接求值。
const macosRuns = (event_name, ref) => {
  const [, condition] = byRunner('macos-latest').match(/^ {4}if: (.*)$/m) ?? [];
  assert.match(condition ?? '', /^(?:github\.(?:event_name|ref)|'[\w/-]*'|==|&&|\|\||[() ])+$/, '用到這個測試不會求值的語法');
  return new Function('github', `return ${condition};`)({ event_name, ref });
};

for (const [name, event, ref, runs] of [
  ['對 ci/** 的 workflow_dispatch（ci-run.mjs）', 'workflow_dispatch', 'refs/heads/ci/0123456789ab', false],
  ['對 pilot/stage-* 的 workflow_dispatch（pilot-land.mjs）', 'workflow_dispatch', 'refs/heads/pilot/stage-1', false],
  ['對名稱含 main 的其他分支的 workflow_dispatch', 'workflow_dispatch', 'refs/heads/ci/main', false],
  ['push 到 main', 'push', 'refs/heads/main', false],
  ['對 main 的 workflow_dispatch（夜間檢查 automation）', 'workflow_dispatch', 'refs/heads/main', true],
  ['schedule', 'schedule', 'refs/heads/main', true],
]) {
  test(`macOS job：${name} 時${runs ? '跑' : '不跑'}`, () => assert.equal(macosRuns(event, ref), runs));
}

test('macOS job 除了 if 與 runs-on，內容（steps、node-version）與 ubuntu job 相同', () => {
  const ubuntu = shared(byRunner('ubuntu-latest'));
  assert.match(ubuntu, /^ {4}steps:\n/m);
  assert.equal(shared(byRunner('macos-latest')), ubuntu);
});

// #840：macOS job 卡住 6 小時才被 GitHub 預設逾時取消。兩個 job 都要有上限，而且同一個值（除了 if 與 runs-on 一字不差）。
test('ubuntu 與 macOS job 都有 timeout-minutes: 45', () => {
  for (const runner of ['ubuntu-latest', 'macos-latest']) {
    assert.match(byRunner(runner), /^ {4}timeout-minutes: 45$/m, `${runner} job 沒有 timeout-minutes: 45`);
  }
});

// pilot-land 的 Stage 會沿用同一個 tree 在 ci/<sha> 上剛通過的 run（ci-run.mjs --reuse-since）：前提是 checks job 不管怎麼觸發都跑同一套完整檢查。
// 依事件、分支或輸入值少跑的寫法會讓「通過」的意思不同；要那樣寫就先改沿用的條件。
test('ubuntu job 不依觸發方式改變內容，檢查步驟是完整的 bin/check --upstream', () => {
  const block = byRunner('ubuntu-latest');
  assert.match(block, /^ {8}run: bin\/check --upstream$/m);
  assert.doesNotMatch(block, /\$\{\{|^ +if:|continue-on-error|GITHUB_(?:REF|EVENT|HEAD|BASE)|\bmatrix:/m);
  assert.doesNotMatch(workflow, /^ {4}inputs:|^env:/m);
});
