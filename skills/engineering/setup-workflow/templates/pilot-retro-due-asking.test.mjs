// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// #983：收集者分頁停在輸入框、最後一句是問句（「要我重跑 … 嗎？」）時，RETRO_RUNNING 要換成 RETRO_ASKING，不等 2 小時 stuck 門檻。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAST, orcaReplySource, fakeOrcaPrelude } from './test/fake-orca.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-retro-due.mjs', import.meta.url));
const NOW = Date.parse('2026-11-23T12:00:00Z');
const HOUR = 3_600_000;
const RULE = '─'.repeat(60);

/** 收集者啟動 1 小時（未到 stuck 門檻）、標題處理中｜、畫面是 `screen`（tail 行陣列；null 時 read 失敗）。 */
function fixture(t, screen) {
  const temp = mkdtempSync(join(realTmpdir(), 'retro-asking-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  mkdirSync(join(root, 'docs/agents'), { recursive: true });
  mkdirSync(join(root, '.scratch/retro'), { recursive: true });
  writeFileSync(join(root, 'docs/agents/issue-run.md'), '# Adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n\n## Other\n');
  writeFileSync(join(root, 'docs/agents/pilot.md'), '# Pilot\n\n- **Retro.** 見 [retro.md](retro.md)。\n');
  writeFileSync(join(root, 'docs/agents/retro.md'), '# Retro\n\n- **Retro collect.** 見主 checkout。\n- **Retro trigger.** `Retro trigger: count=5 age=8h`\n');
  writeFileSync(join(root, 'docs/agents/issue-tracker.md'), 'Issues 用 `gh issue` 管理。\n');
  writeFileSync(join(root, '.scratch/retro/collector'), `${new Date(NOW - HOUR).toISOString()} term_new\n`);
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  const issues = [{ number: 1, createdAt: new Date(NOW - 9 * HOUR).toISOString(), body: '1. x' }];
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconsole.log(JSON.stringify(${JSON.stringify(issues)}));\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env node
${fakeOrcaPrelude()}
const [, b] = process.argv.slice(2);
${orcaReplySource()}
if (b === 'read') { if (${JSON.stringify(screen === null)}) fail('read_failed'); else reply('read', { terminal: { tail: ${JSON.stringify(screen ?? [])} } }); }
else if (b === 'list') reply('list-visual', { terminals: [{ handle: 'term_new' }], visualLayouts: [{ root: { second: { tabs: [{ title: '處理中｜retro-collect', panes: { first: { handle: 'term_new' } } }] } } }] });
`);
  chmodSync(join(bin, 'orca'), 0o755);
  return () => spawnSync(process.execPath, [SCRIPT, root], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ...FAST, PATH: `${bin}:${process.env.PATH}`, RETRO_DUE_NOW: new Date(NOW).toISOString(),
      ORCA_CLI_COMMAND: join(bin, 'orca'), ORCA_TERMINAL_HANDLE: '', TAB_STATE_DIR: join(temp, 'titles') },
  });
}

const prompt = ['', RULE, '❯', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];

test('閒置在輸入框、最後一句是問句：未到 stuck 門檻也印 RETRO_ASKING，問句截到 160 字', t => {
  const question = '● 報告已寫好，但 #12 的驗證失敗了。要我重跑 /retro-collect 嗎？';
  const result = fixture(t, ['❯ /retro-collect', '● 讀完了。', question, ...prompt])();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'RETRO_ASKING term_new 報告已寫好，但 #12 的驗證失敗了。要我重跑 /retro-collect 嗎？ → 讀該分頁畫面，依規則在該分頁回答\n');
  const long = `● ${'長'.repeat(200)}？`;
  const cut = fixture(t, [long, ...prompt])().stdout;
  assert.equal(cut, `RETRO_ASKING term_new ${'長'.repeat(160)} → 讀該分頁畫面，依規則在該分頁回答\n`);
});

test('半形問號結尾也算', t => {
  assert.match(fixture(t, ['● Shall I rerun it?', ...prompt])().stdout, /^RETRO_ASKING term_new Shall I rerun it\? → /);
});

test('工作中（spinner 或 esc to interrupt）：即使上一句是問句仍印 RETRO_RUNNING', t => {
  const spinner = fixture(t, ['● 要我重跑嗎？', '✶ Effecting… (19s · ↓ 209 tokens)', ...prompt])();
  assert.equal(spinner.stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
  const esc = fixture(t, ['● 要我重跑嗎？', ...prompt.slice(0, 3), '  esc to interrupt'])();
  assert.equal(esc.stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
});

test('閒置但最後一句不是問句：RETRO_RUNNING', t => {
  assert.equal(fixture(t, ['● 完成了。', ...prompt])().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
});

test('讀畫面失敗：退回 RETRO_RUNNING', t => {
  assert.equal(fixture(t, null)().stdout, 'RETRO_RUNNING term_new 1 oldest=9.0h\n');
});

test('真實畫面：問句與輸入框之間有 `✻ <動詞> for <時間> · done <時刻>` 完成行，仍印 RETRO_ASKING', t => {
  // 2026-12-19 coordinator 分頁閒置時的畫面底部（retro 1219b）：完成行在最後一句與輸入框之間，輸入框上下是整列 ─。
  const wide = '─'.repeat(180);
  const screen = [
    '● 合入 PR #976 時 checks-macos 失敗了。',
    '  要我重跑 run 50372473011 失敗的 macOS job，再用同一條 land 指令合入 PR #976 嗎？',
    '✻ Cogitated for 48s · done 6:01 PM',
    wide, '❯ ', wide, '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ];
  assert.match(fixture(t, screen)().stdout, /^RETRO_ASKING term_new 要我重跑 run 50372473011 失敗的 macOS job，再用同一條 land 指令合入 PR #976 嗎？ → /);
});
