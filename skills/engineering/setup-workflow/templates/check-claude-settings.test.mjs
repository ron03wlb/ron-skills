// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invalidRules } from './check-claude-settings.mjs';

test('工具名大寫開頭、mcp__ 開頭與帶 (...) 的規則都合法', () => {
  const settings = { permissions: {
    allow: ['Bash(git status:*)', 'Bash(orca terminal create *)', 'WebFetch', 'mcp__claude_ai_Linear__authenticate'],
    deny: ['Edit(.claude/settings*.json)'],
  } };
  assert.deepEqual(invalidRules(settings), []);
});
test('漏寫 Bash() 外層、小寫工具名與非字串規則列出所在清單與索引', () => {
  const settings = { permissions: {
    allow: ['Bash(ok)', 'python3 -B scripts/publish-docs.py --publish'],
    ask: ['bash(ls)'],
    deny: [42],
  } };
  assert.deepEqual(invalidRules(settings), [
    { list: 'allow', index: 1, rule: 'python3 -B scripts/publish-docs.py --publish' },
    { list: 'ask', index: 0, rule: 'bash(ls)' },
    { list: 'deny', index: 0, rule: 42 },
  ]);
});
test('沒有 permissions 時不報錯', () => {
  assert.deepEqual(invalidRules({}), []);
});
// repo 根由 git 找：本檔不論放在 scripts/ 或更深的目錄都檢查所在 repo 的設定。
// 還沒有設定檔的 repo（剛把這支範本單獨帶進來）沒有規則可查，跳過而不是失敗（#877）。
const settings = join(execFileSync('git', ['-C', fileURLToPath(new URL('.', import.meta.url)), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), '.claude/settings.json');
test('repo 的 .claude/settings.json 規則格式皆合法', { skip: !existsSync(settings) && 'repo 還沒有 .claude/settings.json' }, () => {
  assert.deepEqual(invalidRules(JSON.parse(readFileSync(settings, 'utf8'))), []);
});
