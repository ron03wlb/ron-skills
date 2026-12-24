import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { applyOverlay, upstreamDir } from './helpers/apply-overlay.mjs';
import { noDesktop } from '../skills/engineering/setup-workflow/templates/test/no-desktop.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const root = new URL('..', import.meta.url).pathname;
const upstream = upstreamDir('poteto-mode');

// #342：上游 SKILL.md 要每個子代理 kickoff 第一行讀 worker.md，它的規則和 issue-run 的 review、本機 candidate、pr skill 衝突。
test('poteto-mode overlay 的 Local harness 寫明 kickoff 不帶 worker.md', t => {
  const skill = applyOverlay(t, 'poteto-mode');
  const harness = skill.split('## Local harness')[1]?.split('\n## ')[0];
  assert.ok(harness, 'overlay 沒有 Local harness 段');
  const line = harness.split('\n').find(text => text.includes('worker.md'));
  assert.ok(line, 'Local harness 沒有提到 worker.md');
  assert.match(line, /\/issue-run/);
  assert.match(line, /kickoff/);
  assert.match(line, /\b(no|not|never|without)\b/i);
});

// #342：pstack 0.15.44 刪了 playbooks/orchestrate.md，引用它的文件會叫 agent 去讀不存在的檔。
test('repo 文件引用的 poteto-mode playbook 都在上游存在', () => {
  const files = ['skills/engineering/issue-pilot/SKILL.md', 'README.md', 'docs/workflow/09-skills.md'];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const [, name] of text.matchAll(/playbooks\/([a-z0-9-]+)\.md/g)) {
      assert.ok(existsSync(join(upstream, 'playbooks', `${name}.md`)), `${file} 引用不存在的 playbooks/${name}.md`);
    }
    if (!existsSync(join(upstream, 'playbooks/orchestrate.md'))) {
      for (const line of text.split('\n').filter(candidate => /Orchestrate/.test(candidate))) {
        assert.match(line, /removed|已刪/, `${file} 仍把 Orchestrate 當成現有 playbook：${line.slice(0, 120)}`);
      }
    }
  }
});

// #826：Linked set 寫死 WSL 的 ~/code/ron-skills，主 checkout 在別處的機器（Mac、--dest 驗收目錄）找不到 pstack-skills.txt。
test('poteto-mode overlay 的 Linked set 指令在任何 checkout 位置都找得到 pstack-skills.txt', t => {
  for (const name of readdirSync(join(root, 'overlays'))) {
    assert.doesNotMatch(readFileSync(join(root, 'overlays', name), 'utf8'), /~\/code\/ron-skills/, `overlays/${name} 寫死 ~/code/ron-skills`);
  }
  const skill = applyOverlay(t, 'poteto-mode');
  const line = skill.split('\n').find(text => text.includes('**Linked set.**'));
  assert.ok(line, 'overlay 沒有 Linked set 行');
  const command = line.match(/`(\$\([^`]*\)\/pstack-skills\.txt)`/)?.[1];
  assert.ok(command, `Linked set 沒有可執行的 pstack-skills.txt 路徑指令：${line.slice(0, 160)}`);
  const skills = mkdtempSync(join(realTmpdir(), 'poteto-linked-'));
  t.after(() => rmSync(skills, { recursive: true, force: true }));
  symlinkSync(join(root, 'skills/engineering/issue-run'), join(skills, 'issue-run'));
  const run = spawnSync(...noDesktop('sh', ['-c', `printf '%s' "${command.replaceAll('~/.claude/skills', skills)}"`]), { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(run.stdout), `指令解出的 ${run.stdout} 不存在`);
  assert.equal(realpathSync(run.stdout), realpathSync(join(root, 'pstack-skills.txt')));
});
