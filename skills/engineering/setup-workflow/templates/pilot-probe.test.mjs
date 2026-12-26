// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// Retro trigger 的測試要 pilot-retro-due.mjs 在旁邊；pilot-probe.mjs 只把它當選用檔，所以宣告在測試檔（#746）。
// copy-templates: requires pilot-retro-due.mjs
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FAST, fakeOrcaPrelude, orcaReplySource } from './test/fake-orca.mjs';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { copyScripts } from './test/script-deps.mjs';
import { ALWAYS_LINES, applyResults, changedUnits, externalFixLines, parseBatch, restageLines, resultMatch, savedResult, stageLines, stateResult, workerState, unparkLines } from './pilot-probe.mjs';

const script = new URL('./pilot-probe.mjs', import.meta.url).pathname;
// pre-commit hook 匯出的 GIT_DIR 等會讓暫存 repo 的 git 指令寫到本 repo。
// CLAUDE_CODE_SESSION_ID 等：在 Claude Code 裡跑測試時 probe 會讀到這個 session 的 transcript（HANDOFF_CONTEXT），測試自己給。
// CLAUDE_CODE_REMOTE、GH_TRACKER_REST：gh-tracker.mjs 看到就改走 REST，假 gh 只認得 `gh issue …`（#1116）。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'PILOT_TRANSCRIPT', 'CLAUDE_CODE_REMOTE', 'GH_TRACKER_REST'].includes(key)));

const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const SHA = 'a'.repeat(40);

// 主 checkout（origin 是暫存的 bare repo，不碰網路）＋ `.scratch/pilot/` ＋ 假 Orca CLI。
// `screens` 是 handle → `terminal read --screen` 的 `{ status, tail }`；不在表裡的 handle 回 terminal_handle_stale。
// 假 Orca 會把 stdin 讀光並記錄讀到的內容：真實 Orca CLI 會吃掉 stdin，逐一讀成員時後面的成員就讀不到。
// `guard` 是 Bare guard（pilot-unbare.sh）的內容：有給時把 probe 複製到暫存的 scripts/，guard 放在它旁邊。
// PATH 上的假 gh：`repo view` 回 acme/app，`api graphql` 回一頁 `issues`（GraphQL 的 issue 節點），`issues` 是 null 時 gh 失敗；每次呼叫記進 gh.log。
// `world` 是 tracker 上的 Issue（{ number, state, labels, parent, body }）：給了它時假 gh 從它算出 GraphQL 節點（parent、subIssuesSummary），
// 並把 `issue edit <n> --add-label/--remove-label`、`issue reopen <n>` 寫回同一份檔，所以 --apply 之後再跑會看到改過的狀態。
// `onOrca` 是 `[{ call, batch, replace: [from, to] }]`（或 `{ call, result: [handle, 結果行] }`：存下 watch 的結果）：第一次以 call 開頭的 orca 呼叫（例如 `terminal list`）時改 batch 檔，模擬等 Orca 期間別的指令改了列。
function fixture(t, { screens = {}, terminals, onOrca = [], guard, issues = [], world, tracker } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-probe-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const origin = join(temp, 'origin.git');
  const repo = join(temp, 'checkout');
  const git = (...args) => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  spawnSync('git', ['init', '-q', '-b', 'main', repo], { env });
  writeFileSync(join(repo, '.gitignore'), '.scratch/\n');
  git('add', '.gitignore');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  const pilot = join(repo, '.scratch/pilot');
  mkdirSync(pilot, { recursive: true });

  const log = join(temp, 'orca.log');
  writeFileSync(log, '');
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
${fakeOrcaPrelude()}
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + (stdin ? ' STDIN ' + JSON.stringify(stdin) : '') + '\\n');
${orcaReplySource()}
const screens = ${JSON.stringify(screens)};
for (const [i, hook] of ${JSON.stringify(onOrca)}.entries()) {
  const mark = ${JSON.stringify(log)} + '.hook' + i;
  if (!process.argv.slice(2).join(' ').startsWith(hook.call) || fs.existsSync(mark)) continue;
  fs.writeFileSync(mark, '');
  if (hook.result) {
    fs.mkdirSync(${JSON.stringify(pilot)} + '/results', { recursive: true });
    fs.writeFileSync(${JSON.stringify(pilot)} + '/results/' + hook.result[0], new Date().toISOString() + ' ' + hook.result[1] + '\\n');
    continue;
  }
  const file = ${JSON.stringify(pilot)} + '/batch-' + hook.batch + '.md';
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(...hook.replace));
}
// \`terminal list --worktree path:<p>\`：terminals 是全部分頁 \`{ handle, worktreePath }\`；沒給時清單讀不到（同沒登記的 worktree）。
if (process.argv[3] === 'list') {
  const terminals = ${JSON.stringify(terminals ?? null)};
  if (!terminals) { fail('selector_not_found'); process.exit(1); }
  reply('list', { terminals, totalCount: terminals.length }); process.exit(0);
}
const { scrollback, ...screen } = screens[arg('--terminal')] ?? {};
if (!screens[arg('--terminal')]) { fail('terminal_handle_stale'); process.exit(1); }
// pilot-batch resume 送 note（orca-session-send）：wait 一律就緒，send 收下的文字之後以 \`> <text>\` 接在畫面最後。
const sentFile = ${JSON.stringify(log)} + '.sent';
const sent = fs.existsSync(sentFile) ? fs.readFileSync(sentFile, 'utf8').split('\\n').filter(Boolean) : [];
if (process.argv[3] === 'wait') reply('wait', { wait: { satisfied: true } });
else if (process.argv[3] === 'send') { fs.appendFileSync(sentFile, arg('--text') + '\\n'); reply('send'); }
else if (screen.raw !== undefined) process.stdout.write(screen.raw);
// Orca CLI 本身失敗（例如自動更新期間找不到 Orca.exe，#665 第 3 項）：訊息印到 stderr、exit 1。
else if (screen.stderr !== undefined) { process.stderr.write(screen.stderr); process.exit(1); }
// 不帶 --screen 的讀取（累積輸出，#537）：有 scrollback 時回它，沒有時同畫面。
else if (!process.argv.includes('--screen') && scrollback) reply('read', { terminal: { ...screen, tail: [...scrollback, ...sent.map(text => '> ' + text)] } });
else reply('read', { terminal: { ...screen, tail: [...(screen.tail ?? []), ...sent.map(text => '> ' + text)] } });
`);
  chmodSync(cli, 0o755);

  const bin = join(temp, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(temp, 'gh.log'))}, JSON.stringify([process.cwd(), ...args]) + '\\n');
const worldFile = ${JSON.stringify(join(temp, 'world.json'))};
let issues = ${JSON.stringify(issues)};
if (fs.existsSync(worldFile)) {
  const world = JSON.parse(fs.readFileSync(worldFile, 'utf8'));
  const find = n => world.find(issue => issue.number === Number(n));
  if (args[0] === 'issue' && ['edit', 'reopen'].includes(args[1])) {
    const target = find(args[2]);
    if (!target || target.failEdit) { process.stderr.write('HTTP 403: Resource not accessible\\n'); process.exit(1); }
    if (args[1] === 'reopen') target.state = 'OPEN';
    for (let i = 3; i < args.length; i++) {
      const [flag, inline] = args[i].split(/=(.*)/s);
      const value = inline ?? args[++i];
      if (flag === '--add-label' && !target.labels.includes(value)) target.labels.push(value);
      if (flag === '--remove-label') target.labels = target.labels.filter(name => name !== value);
    }
    fs.writeFileSync(worldFile, JSON.stringify(world));
    process.exit(0);
  }
  issues = world.filter(issue => issue.state === 'OPEN').map(issue => ({
    number: issue.number, body: issue.body ?? '',
    labels: { nodes: issue.labels.map(name => ({ name })) },
    blockedBy: { nodes: [] },
    subIssuesSummary: { total: world.filter(child => child.parent === issue.number).length },
    parent: issue.parent ? { number: issue.parent, state: find(issue.parent).state, repository: { nameWithOwner: 'acme/app' }, labels: { nodes: find(issue.parent).labels.map(name => ({ name })) } } : null,
  }));
}
if (issues === null) { process.stderr.write('HTTP 502: Bad Gateway\\n'); process.exit(1); }
// issue-pool 的分桶（POOL_*）要的欄位，fixture 沒寫的補成沒指派、沒有 blocking、沒有子單。
const node = issue => ({ title: '', assignees: { nodes: [] }, blocking: { nodes: [] }, comments: { nodes: [] }, timelineItems: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] }, subIssuesSummary: { total: 0 }, ...issue });
if (args[0] === 'repo' && args[1] === 'view') process.stdout.write('acme/app\\n');
else if (args[0] === 'api' && args[1] === 'graphql') process.stdout.write(JSON.stringify({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues.map(node) } } } }));
else process.exit(1);
`);
  chmodSync(join(bin, 'gh'), 0o755);
  if (world) writeFileSync(join(temp, 'world.json'), JSON.stringify(world));
  // HEAVY_CHECK_DIR：heavy-slot 的 slot 目錄指到暫存目錄，Probe 判 STUCK 前讀的排隊者與持有者（#644 第 3 項）不受這台機器真的 slot 影響。
  const probeEnv = { ...env, PATH: `${bin}:${env.PATH}`, HEAVY_CHECK_DIR: join(temp, 'heavy-slot'), HEAVY_CHECK_SLOTS: '2' };

  const batch = (key, current, members) => writeFileSync(join(pilot, `batch-${key}.md`), `# batch ${key}
current: ${current}
integration: pilot/integration @ 1234567

| Issue | branch | worktree | handle | started | stuck-after | state | candidate |
|---|---|---|---|---|---|---|---|
${members.map(m => `| ${m.n} | issue/${m.n}-x | ${m.worktree ?? `/w/issue-${m.n}`} | ${m.handle ?? `term_${m.n}`} | ${m.started ?? ago(5)} | ${m.stuckAfter ?? '90m'} | ${m.state ?? 'running'} | ${m.candidate ?? ''} |`).join('\n')}
`);
  // guard、world、tracker 都在暫存的 scripts/ 跑副本：templates/ 裡同目錄就有 gh-tracker.mjs 正本，--apply 會經它寫入（#244）。
  // tracker 是 adapter 內文：給了才連 gh-tracker.mjs 一起複製、寫 docs/agents/issue-run.md，否則 --apply 直接跑 gh issue。
  let probeScript = script;
  if (guard !== undefined || world !== undefined || tracker !== undefined) {
    const scripts = join(temp, 'scripts');
    // 依 import 相依閉包複製（test/script-deps.mjs），probe 多了相依不必回來補清單（#473）。
    copyScripts(new URL('.', import.meta.url).pathname, scripts, ['pilot-probe.mjs', ...(tracker === undefined ? [] : ['gh-tracker.mjs'])]);
    if (guard !== undefined) {
      writeFileSync(join(scripts, 'pilot-unbare.sh'), guard);
      chmodSync(join(scripts, 'pilot-unbare.sh'), 0o755);
    }
    if (tracker !== undefined) {
      mkdirSync(join(temp, 'docs', 'agents'), { recursive: true });
      writeFileSync(join(temp, 'docs', 'agents', 'issue-run.md'), tracker);
    }
    probeScript = join(scripts, 'pilot-probe.mjs');
  }
  const probe = ({ input = 'stdin 不該被 orca 讀到\n', args = [], extraEnv = {}, checkout = repo } = {}) =>
    spawnSync('node', [probeScript, checkout, ...args], { encoding: 'utf8', input, env: { ...probeEnv, ORCA_CLI_COMMAND: cli, ...extraEnv } });
  const pilotBatch = (...args) => spawnSync('node', [new URL('./pilot-batch.mjs', import.meta.url).pathname, repo, ...args], { encoding: 'utf8', env: { ...probeEnv, ORCA_CLI_COMMAND: cli, ...FAST, CLAUDE_CONFIG_DIR: join(repo, '.no-claude') } });
  return { repo, pilot, origin, git, log, batch, probe, probeEnv, cli, temp, pilotBatch, ghLog: join(temp, 'gh.log') };
}

// 池子摘要與 HANDOFF_COUNT 每次都印一行（probe 匯出的 ALWAYS_LINES）；其他測試只看自己的行，比對前去掉它們，
// 池子與交接計數的測試另外看 stdout。
const rest = result => result.stdout.split('\n').filter(line => !ALWAYS_LINES.test(line)).join('\n');
const lines = result => rest(result).trim().split('\n');

// 重現過的錯：TUI 畫了框線時結果行尾端帶空白和 `│`，不先去掉就比對不到 DONE。
test('結果行帶 TUI 框線時仍讀出 DONE 與 STOP', t => {
  const { batch, probe } = fixture(t, { screens: {
    term_23: { status: 'running', tail: ['● 報告', `  DONE 23 ${SHA}      │`, '╰──────╯', '❯'] },
    term_46: { status: 'running', tail: ['│ STOP 46 findings after two review cycles      │', '❯'] },
  } });
  batch('23-46', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 23 }, { n: 46 }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes(`WORKER 23 DONE ${SHA}`), result.stdout);
  assert.ok(lines(result).includes('WORKER 46 STOP findings after two review cycles'), result.stdout);
});

// #537：watcher 啟動前 worker 的 `DONE <n> <sha>` 已捲出 40 行的畫面，Probe 與 watch 都報 RUNNING，分頁標題卻已是 `待關閉｜`。
test('結果行已捲出畫面、畫面不是工作中：往回讀累積輸出找到 DONE；工作中不讀（#537）', t => {
  const filler = Array.from({ length: 45 }, (_, i) => `  報告第 ${i + 1} 行`);
  const { batch, probe, log } = fixture(t, { screens: {
    term_526: { status: 'running', tail: [...filler.slice(-38), '❯'], scrollback: ['● 完成', `  DONE 526 ${SHA}`, ...filler, '❯'] },
    term_527: { status: 'running', tail: ['✳ Fiddle-faddling… (1m 32s · ↓ 1.2k tokens)'], scrollback: [`DONE 527 ${SHA}`] },
  } });
  batch('526-527', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 526 }, { n: 527 }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes(`WORKER 526 DONE ${SHA}`), result.stdout);
  assert.ok(lines(result).some(line => /^WORKER 527 (RUNNING|STUCK)/.test(line)), result.stdout);
  const calls = readFileSync(log, 'utf8');
  assert.match(calls, /^terminal read --terminal term_526 --limit \d+ --json$/m);
  assert.doesNotMatch(calls, /^terminal read --terminal term_527 --limit/m);
});

// 過去手拼 probe 時漏掉的情況：worker 的 terminal 已經 exited，畫面卻沒有 DONE／STOP 行。
test('terminal exited 但沒有結果行時印 STUCK', t => {
  const { batch, probe } = fixture(t, { screens: { term_23: { status: 'exited', tail: ['● 還在想', 'Bye!'] } } });
  batch('23', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 23 }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes('WORKER 23 STUCK exited'), result.stdout);
});

// #466 第 2 項（investing#445）：worker 分頁已結束、畫面沒有結果行，但它的 checkpoint 已寫 `State: done, candidate <sha>`，
// Probe 只印 STUCK exited，coordinator 手讀 state.md 後用 sed 改 batch 檔。SHA 等於 worktree HEAD 時照 DONE 讀，--apply 寫回。
test('terminal exited 而 worker checkpoint 寫了 done 且 SHA 等於 worktree HEAD 時印 DONE from-state，--apply 寫回', t => {
  const { repo, pilot, git, batch, probe } = fixture(t, { screens: {
    term_445: { status: 'exited', tail: [] },
    term_446: { status: 'exited', tail: [] },
    term_447: { status: 'exited', tail: [] },
  } });
  const head = git('rev-parse', 'HEAD');
  const state = (n, text) => {
    mkdirSync(join(repo, `.scratch/issue-run-${n}`), { recursive: true });
    writeFileSync(join(repo, `.scratch/issue-run-${n}/state.md`), text);
  };
  state(445, `# issue-run 445\nState: running\n\nfull gate pytest 7830 passed\nState: done, candidate ${head}\n`);
  // SHA 不是 worktree HEAD：worker 之後又 commit 了，不能當結果。
  state(446, `State: done, candidate ${SHA}\n`);
  // 最後一行 State 不是 done。
  state(447, `State: done, candidate ${head}\nState: stop, review findings\n`);
  batch('445-447', 'dispatched 2026-11-21T15:00:00+08:00', [445, 446, 447].map(n => ({ n, worktree: repo })));
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(out.includes(`WORKER 445 DONE ${head} from-state`), result.stdout);
  assert.ok(out.includes('WORKER 446 STUCK exited'), result.stdout);
  assert.ok(out.includes('WORKER 447 STUCK exited'), result.stdout);
  const text = readFileSync(join(pilot, 'batch-445-447.md'), 'utf8');
  assert.match(text, new RegExp(`^\\| 445 \\|.*\\| done \\| ${head} \\|$`, 'm'));
  assert.match(text, /^\| 446 \|.*\| running \|/m);
});

test('--worker-state：checkpoint 路徑照 <worktree>、<n> 佔位符展開（investing 放在資料目錄）', t => {
  const { repo, temp, git, batch, probe } = fixture(t, { screens: { term_445: { status: 'exited', tail: [] } } });
  const head = git('rev-parse', 'HEAD');
  mkdirSync(join(temp, 'notes/issue-445'), { recursive: true });
  writeFileSync(join(temp, 'notes/issue-445/state.md'), `State: done, candidate ${head}\n`);
  batch('445', 'dispatched 2026-11-21T15:00:00+08:00', [{ n: 445, worktree: repo }]);
  assert.ok(lines(probe()).includes('WORKER 445 STUCK exited'));
  const result = probe({ args: ['--worker-state', join(temp, 'notes/issue-<n>/state.md')] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes(`WORKER 445 DONE ${head} from-state`), result.stdout);
});

// #943（investing#970）：worker 的 worktree 目錄已被刪、分支還在，checkpoint（--worker-state 放在 worktree 外）記著 candidate，
// stateResult 一見 worktree 不在就回 undefined，probe 印 STUCK exited，coordinator 得手動 accept。worktree 不在時改比主 checkout 的成員分支 tip。
test('worktree 不在：分支 tip 等於 checkpoint 的 candidate 時印 DONE from-state 並寫回；tip 不符或分支不在仍 STUCK exited', t => {
  const { repo, temp, pilot, git, batch, probe } = fixture(t, { screens: {
    term_950: { status: 'exited', tail: [] },
    term_951: { status: 'exited', tail: [] },
    term_952: { status: 'exited', tail: [] },
  } });
  const head = git('rev-parse', 'HEAD');
  git('branch', 'issue/950-x', head);
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'later');
  // 951 的分支在 checkpoint 記錄之後又 commit 了：tip 不等於 candidate。
  git('branch', 'issue/951-x', 'HEAD');
  for (const n of [950, 951, 952]) {
    mkdirSync(join(temp, `notes/issue-${n}`), { recursive: true });
    writeFileSync(join(temp, `notes/issue-${n}/state.md`), `State: done, candidate ${head.slice(0, 8)}\n`);
  }
  // worktree 欄是不存在的 /w/issue-<n>（fixture 預設）；952 沒有分支。
  batch('950-952', 'dispatched 2026-12-16T15:00:00+08:00', [950, 951, 952].map(n => ({ n })));
  const result = probe({ args: ['--apply', '--worker-state', join(temp, 'notes/issue-<n>/state.md')] });
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(out.includes(`WORKER 950 DONE ${head} from-state`), result.stdout);
  assert.ok(out.includes('WORKER 951 STUCK exited'), result.stdout);
  assert.ok(out.includes('WORKER 952 STUCK exited'), result.stdout);
  const text = readFileSync(join(pilot, 'batch-950-952.md'), 'utf8');
  assert.match(text, new RegExp(`^\\| 950 \\|.*\\| done \\| ${head} \\|$`, 'm'));
  assert.match(text, /^\| 951 \|.*\| running \|/m);
});

test('stateResult：worktree 不在時比主 checkout 的分支 tip；沒給 checkout、成員沒有 branch 時 undefined；worktree 在時仍比 HEAD 不比分支', t => {
  const { repo, temp, git } = fixture(t);
  const head = git('rev-parse', 'HEAD');
  git('branch', 'issue/960-x', head);
  mkdirSync(join(temp, 'notes'), { recursive: true });
  const pattern = join(temp, 'notes/<n>.md');
  writeFileSync(join(temp, 'notes/960.md'), `State: done, candidate ${head}\n`);
  const gone = { n: '960', branch: 'issue/960-x', worktree: join(temp, 'gone') };
  assert.equal(stateResult(gone, pattern, repo), head);
  assert.equal(stateResult(gone, pattern), undefined);
  assert.equal(stateResult({ ...gone, branch: undefined }, pattern, repo), undefined);
  assert.equal(stateResult({ ...gone, branch: '-' }, pattern, repo), undefined);
  // worktree 在（repo 本身），分支 tip 是 candidate 但 HEAD 已前進：照舊以 HEAD 為準。
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'later');
  assert.equal(stateResult({ ...gone, worktree: repo }, pattern, repo), undefined);
});

// #743（investing retro 1201b）：issue-run 的 checkpoint 常只有表格列（`| 707 | … | candidate | <sha> |`）、沒有 `State:` 行，
// stateResult 讀不到，probe 只印 STUCK exited。表格列第一格是成員號碼、某格恰為 candidate／done 時取下一格當 SHA，仍要等於 worktree HEAD。
test('stateResult：沒有 State 行時讀表格列的 candidate／done 欄；HEAD 不同時 undefined；兩種並存取最後出現者', t => {
  const { repo, git } = fixture(t);
  const head = git('rev-parse', 'HEAD');
  const file = join(repo, '.scratch/issue-run-707/state.md');
  mkdirSync(join(repo, '.scratch/issue-run-707'), { recursive: true });
  const read = text => { writeFileSync(file, text); return stateResult({ n: '707', worktree: repo }); };
  const header = '| ticket | kind | blockers | branch | notes | state | candidate |\n|---|---|---|---|---|---|---|\n';
  assert.equal(read(`${header}| 707 | code (docs) | none | issue/707-x | … | candidate | ${head} |\n`), head);
  assert.equal(read(`${header}| 707 | code | none | issue/707-x | … | done | ${head.slice(0, 8)} |\n`), head);
  // worker 之後又 commit：表格的 SHA 不是 HEAD。
  assert.equal(read(`${header}| 707 | code (docs) | none | issue/707-x | … | candidate | ${SHA} |\n`), undefined);
  // 別張單的列、還沒有 candidate 的列、SHA 格不是十六進位都不算。
  assert.equal(read(`${header}| 708 | code | none | issue/708-x | … | candidate | ${head} |\n`), undefined);
  assert.equal(read(`${header}| 707 | code | none | issue/707-x | … | building | |\n`), undefined);
  assert.equal(read(`${header}| 707 | code | none | issue/707-x | … | candidate | 3220f4be… |\n`), undefined);
  // 既有 State 行不變；並存時以最後出現者為準。
  assert.equal(read(`State: done, candidate ${head}\n`), head);
  // Windows 寫出的 CRLF 檔：State 行與表格列都照讀。
  assert.equal(read(`# x\r\nState: done, candidate ${head}\r\n`), head);
  assert.equal(read(`${header}| 707 | code | none | issue/707-x | … | candidate | ${head} |\r\n`.replaceAll('\n', '\r\n')), head);
  assert.equal(read(`${header}| 707 | code | none | issue/707-x | … | candidate | ${head} |\n\nState: stop, review findings\n`), undefined);
  assert.equal(read(`State: stop, review findings\n\n${header}| 707 | code | none | issue/707-x | … | candidate | ${head} |\n`), head);
  assert.equal(read(`${header}| 707 | code | none | issue/707-x | … | candidate | ${SHA} |\nState: done, candidate ${head}\n`), head);
  assert.equal(read(`State: done, candidate ${head}\n${header}| 707 | code | none | issue/707-x | … | building | |\n`), undefined);
  assert.equal(read('| 707 | 壞掉的列\n'), undefined);
});

test('超過 stuck-after 印 STUCK，還沒超過印 RUNNING <分鐘>；讀不到 terminal 也算 STUCK', t => {
  const { batch, probe, repo } = fixture(t, { screens: {
    term_1: { status: 'running', tail: ['❯'] },
    term_2: { status: 'running', tail: ['❯'] },
  } });
  batch('1-2', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 1, started: ago(120) }, { n: 2, started: ago(7), stuckAfter: '30m' }]);
  batch('3', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 3 }]);
  const out = lines(probe());
  assert.ok(out.some(line => /^WORKER 1 STUCK stuck-after 1[12]\d$/.test(line)), out.join('\n'));
  assert.ok(out.some(line => /^WORKER 2 RUNNING [78]$/.test(line)), out.join('\n'));
  assert.ok(out.includes(`WORKER 3 STUCK worktree-gone /w/issue-3 → node scripts/pilot-batch.mjs ${repo} gone 3 3`), out.join('\n'));
});

// #994（investing#1048）：重開機後 handle 全部換掉，「session 還在、換了 handle」與「worktree 已不在」都印 STUCK orca terminal_handle_stale。
const AGENT = { status: 'running', tail: ['❯', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'] };
const SHELL = { status: 'running', tail: ['ron@NB:~/w$ '] };
const PROMPTING = { status: 'running', tail: ['Bash command', '  ls', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'] };
const unc = path => `\\\\wsl.localhost\\Ubuntu${path.replaceAll('/', '\\')}`;
/** #996 的 worktree 在、舊 handle 失效；`tabs` 是 handle → 畫面，分頁路徑用 `spell` 寫，另有一個別的 worktree 的 agent 分頁。 */
function staleFixture(t, tabs, { spell = path => path, list = true } = {}) {
  const tree = mkdtempSync(join(realTmpdir(), 'pilot-stale-'));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const fx = fixture(t, {
    screens: { ...Object.fromEntries(Object.entries(tabs).filter(([, screen]) => screen)), term_far: AGENT },
    terminals: list ? [...Object.keys(tabs).map(handle => ({ handle, worktreePath: spell(tree) })), { handle: 'term_far', worktreePath: spell('/elsewhere') }] : undefined,
  });
  fx.batch('996', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 996, worktree: tree, handle: 'term_old' }]);
  const file = join(fx.pilot, 'batch-996.md');
  const before = readFileSync(file, 'utf8');
  const line = () => {
    const result = fx.probe({ args: ['--apply'] });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(file, 'utf8'), before);
    return lines(result).find(line => line.startsWith('WORKER 996 '));
  };
  return { ...fx, tree, line };
}

for (const [name, spell] of [['POSIX', path => path], ['WSL UNC', unc]]) {
  test(`handle 失效、worktree 還在（${name} 路徑）：空 shell 旁剛好一個 agent 分頁時印新 handle 與 rehandle 指令，--apply 不改列`, t => {
    const { line, repo } = staleFixture(t, { term_shell: SHELL, term_new: AGENT }, { spell });
    assert.equal(line(), `WORKER 996 STUCK stale-handle term_new → node scripts/pilot-batch.mjs ${repo} rehandle 996 996 term_new`);
  });
}

test('handle 失效：checkout 路徑含空格時，箭頭後的指令引用後仍是同一組參數', t => {
  const { batch, probe, repo } = fixture(t);
  batch('946', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 946 }]);
  const spaced = join(repo, '..', "main check'out");
  renameSync(repo, spaced);
  const line = lines(probe({ checkout: spaced })).find(line => line.startsWith('WORKER 946 '));
  const printed = spawnSync(...noDesktop('sh', ['-c', `printf '%s\\n' ${line.split('→ ')[1]}`]), { encoding: 'utf8' }).stdout.split('\n');
  assert.deepEqual(printed.slice(0, 6), ['node', 'scripts/pilot-batch.mjs', spaced, 'gone', '946', '946']);
});

test('handle 失效、分不出是哪個分頁：印原因與候選，不印指令', t => {
  const at = (tabs, options) => staleFixture(t, tabs, options).line();
  const head = 'WORKER 996 STUCK orca terminal_handle_stale';
  assert.equal(at({ term_a: AGENT, term_b: AGENT }), `${head} many-agents term_a=agent term_b=agent`);
  assert.equal(at({ term_a: AGENT, term_b: PROMPTING }), `${head} many-agents term_a=agent term_b=agent`);
  assert.equal(at({ term_shell: SHELL, term_done: { ...AGENT, status: 'exited' } }), `${head} no-agent term_shell=shell term_done=exited`);
  assert.equal(at({ term_a: AGENT, term_b: { stderr: 'boom\n' } }), `${head} unreadable-tab term_a=agent term_b=unreadable`);
  assert.equal(at({}), `${head} no-agent`);
  assert.equal(at({}, { list: false }), `${head} list selector_not_found`);
});

test('handle 失效但 watch 已存下結果：照舊印結果，不印 stale 判斷', t => {
  const fx = fixture(t);
  fx.batch('946', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 946 }]);
  mkdirSync(join(fx.pilot, 'results'), { recursive: true });
  writeFileSync(join(fx.pilot, 'results/term_946'), `${new Date().toISOString()} STOP 946 decision x\n`);
  const out = lines(fx.probe());
  assert.ok(out.includes('WORKER 946 STOP decision x'), out.join('\n'));
  assert.ok(!out.some(line => line.includes('worktree-gone')), out.join('\n'));
});

// fresh-994：Probe 讀分頁、讀畫面的等待期間，`gone` 等指令已改列並更新帳本時，不能以等待前讀到的 running 把舊值寫回去，也不能再印舊的下一步指令。
test('--capacity：等 Orca 期間列被改成 stop、換了 handle 或派了新的，帳本照最新的列數，那一列改印 CHANGED、不印舊指令', t => {
  const tree = mkdtempSync(join(realTmpdir(), 'pilot-stale-'));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const at = '2026-10-30T17:31:36+08:00';
  const cases = [
    // 列分頁期間 #996 自己被改。
    { call: 'terminal list', replace: ['| running |', '| stop |'], line: 'WORKER 996 CHANGED stop', running: 1 },
    { call: 'terminal list', replace: ['term_old', 'term_newer'], line: 'WORKER 996 CHANGED running', running: 2 },
    // 逐一讀分頁畫面、讀後面成員的畫面期間，前面已判好的 #996 被改。
    { call: 'terminal read --terminal term_new', replace: ['| running |', '| stop |'], line: 'WORKER 996 CHANGED stop', running: 1 },
    { call: 'terminal read --terminal term_997', replace: ['| running |', '| done |'], line: 'WORKER 996 CHANGED done', running: 1 },
    { call: 'terminal read --terminal term_997', replace: [/^\| 996 .*\n/m, ''], line: 'WORKER 996 CHANGED missing', running: 1 },
  ];
  for (const { call, replace, line, running } of cases) {
    const [from, to] = replace;
    const fx = fixture(t, {
      screens: { term_new: AGENT, term_997: SHELL },
      terminals: [{ handle: 'term_new', worktreePath: tree }],
      onOrca: [{ call, batch: '996', replace: from instanceof RegExp ? [`| 996 | issue/996-x | ${tree} | term_old | ${at} | 90m | running |  |\n`, to] : replace }],
    });
    fx.batch('996', `dispatched ${at}`, [{ n: 996, worktree: tree, handle: 'term_old', started: at }]);
    fx.batch('997', `dispatched ${at}`, [{ n: 997 }]);
    const ledger = join(fx.temp, 'workers.tsv');
    const result = fx.probe({ args: ['--apply', '--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '9' } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(lines(result).filter(row => row.startsWith('WORKER 996 ')), [line], call);
    assert.match(readFileSync(ledger, 'utf8'), new RegExp(`^acme\\t${running}\\t`), `${call} → ${line}`);
  }
});

test('--capacity：讀後面成員期間 watch 存下前面成員的結果：不算容量，那一列印 CHANGED result，下一輪才寫回', t => {
  const fx = fixture(t, { screens: { term_996: SHELL, term_997: SHELL }, onOrca: [{ call: 'terminal read --terminal term_997', result: ['term_996', `DONE 996 ${SHA}`] }] });
  for (const n of [996, 997]) fx.batch(String(n), 'dispatched 2026-10-30T17:31:36+08:00', [{ n }]);
  const ledger = join(fx.temp, 'workers.tsv');
  const probe = () => lines(fx.probe({ args: ['--apply', '--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '9' } }));
  assert.ok(probe().includes('WORKER 996 CHANGED result'));
  assert.match(readFileSync(ledger, 'utf8'), /^acme\t1\t/);
  assert.ok(probe().includes(`WORKER 996 DONE ${SHA}`));
});

test('handle 失效、列分頁期間 watch 存下結果：同一輪就印結果、寫回列、不算容量', t => {
  const tree = mkdtempSync(join(realTmpdir(), 'pilot-stale-'));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const fx = fixture(t, { screens: { term_new: AGENT }, terminals: [{ handle: 'term_new', worktreePath: tree }], onOrca: [{ call: 'terminal list', result: ['term_old', `DONE 996 ${SHA}`] }] });
  fx.batch('996', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 996, worktree: tree, handle: 'term_old' }]);
  const ledger = join(fx.temp, 'workers.tsv');
  const out = lines(fx.probe({ args: ['--apply', '--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '9' } }));
  assert.ok(out.includes(`WORKER 996 DONE ${SHA}`), out.join('\n'));
  assert.match(readFileSync(join(fx.pilot, 'batch-996.md'), 'utf8'), /\| done \|/);
  assert.match(readFileSync(ledger, 'utf8'), /^acme\t0\t/);
});

// 全機上限（#178）：--capacity <repo> 把這一輪還在跑的成員數（running 列扣掉這一輪讀到 DONE、STOP 的）寫進全機帳本自己那一列，
// 合計超過 $PILOT_MACHINE_WORKER_CAP 時印 OVER_CAP <合計> <上限>；只回報，不改派工。沒帶旗標時不碰帳本。
test('--capacity <repo> 把在跑的成員數寫進帳本，合計超過上限印 OVER_CAP', t => {
  const { batch, probe, repo } = fixture(t, { screens: {
    term_1: { status: 'running', tail: ['❯'] },
    term_2: { status: 'running', tail: ['DONE 2 ' + SHA] },
    term_3: { status: 'running', tail: ['❯'] },
  } });
  batch('1-2', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 1 }, { n: 2 }]);
  batch('3', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 3, started: ago(500) }, { n: 4, state: 'done', candidate: SHA }]);
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  const extraEnv = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '3' };
  assert.equal(probe({ extraEnv }).status, 0);
  assert.throws(() => readFileSync(ledger), /ENOENT/, '沒帶 --capacity 不該寫帳本');
  let out = lines(probe({ args: ['--capacity', 'acme'], extraEnv }));
  assert.match(readFileSync(ledger, 'utf8'), /^acme\t2\t\d{4}-/);
  assert.ok(!out.some(line => line.startsWith('OVER_CAP')), out.join('\n'));
  writeFileSync(ledger, `${readFileSync(ledger, 'utf8')}investing\t2\t${new Date().toISOString()}\n`);
  out = lines(probe({ args: ['--capacity', 'acme'], extraEnv }));
  assert.equal(out.at(-1), 'OVER_CAP 4 3', out.join('\n'));
  assert.equal(probe({ args: ['--capacity'], extraEnv }).status, 2);
  assert.equal(probe({ args: ['--capacity', 'a\tb'], extraEnv }).status, 2);
  assert.equal(probe({ args: ['--capacity', 'acme'], extraEnv: { ...extraEnv, PILOT_MACHINE_WORKER_CAP: 'x' } }).status, 2);
});

// #685 第 1 項：全機名額剛好滿（合計＝上限，再派 1 個就超過）時 Probe 什麼都不印，coordinator 每輪先 issue-pool claim
// 再 pilot-dispatch --capacity 才得到 STOP capacity 4/3 other=3 +1 並 RELEASED，#632 累積 9 則認領／釋放留言。
test('--capacity：合計剛好等於上限印 CAPACITY_FULL <合計>/<上限> <repo>=<n>…；未滿不印，超過只印 OVER_CAP', t => {
  const { batch, probe, repo } = fixture(t, { screens: { term_1: { status: 'running', tail: ['❯'] } } });
  batch('1', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 1 }]);
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  const extraEnv = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' };
  // 帳本順序：other 佔 3、idle 是 0（不列），acme 這一輪報 1，合計 4/4。
  writeFileSync(ledger, `other\t3\t${new Date().toISOString()}\nidle\t0\t${new Date().toISOString()}\n`);
  let out = lines(probe({ args: ['--capacity', 'acme'], extraEnv }));
  assert.equal(out.at(-1), 'CAPACITY_FULL 4/4 other=3 acme=1', out.join('\n'));
  assert.ok(!out.some(line => line.startsWith('OVER_CAP')), out.join('\n'));
  // 未滿：3/4 不印。
  writeFileSync(ledger, `other\t2\t${new Date().toISOString()}\n`);
  out = lines(probe({ args: ['--capacity', 'acme'], extraEnv }));
  assert.ok(!out.some(line => /^(CAPACITY_FULL|OVER_CAP)\b/.test(line)), out.join('\n'));
  // 超過：5/4 只印 OVER_CAP（格式不變）。
  writeFileSync(ledger, `other\t4\t${new Date().toISOString()}\n`);
  out = lines(probe({ args: ['--capacity', 'acme'], extraEnv }));
  assert.equal(out.at(-1), 'OVER_CAP 5 4', out.join('\n'));
  assert.ok(!out.some(line => line.startsWith('CAPACITY_FULL')), out.join('\n'));
});

// #665 第 3 項：Orca 自動更新期間（安裝目錄只剩 Uninstall Orca.exe）terminal read 失敗，Probe 印
// WORKER 646 STUCK orca Unable to locate Orca.exe next to "C:\Users\…\orca\resources"，coordinator 照 STUCK 規則可能回報人或重派。
test('Orca 更新中（Unable to locate Orca.exe）：只印一行 ORCA_UNAVAILABLE，不印 WORKER STUCK、--apply 不寫、仍算容量', t => {
  const message = 'Unable to locate Orca.exe next to "C:\\Users\\ron\\AppData\\Local\\Programs\\orca\\resources"';
  const { batch, probe, pilot, repo } = fixture(t, { screens: {
    term_646: { stderr: `${message}\n` },
    term_647: { stderr: `${message}\n` },
  } });
  batch('646-647', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 646, started: ago(500) }, { n: 647 }]);
  const before = readFileSync(join(pilot, 'batch-646-647.md'), 'utf8');
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  const result = probe({ args: ['--apply', '--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' } });
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.deepEqual(out.filter(line => line.startsWith('ORCA_UNAVAILABLE')), [`ORCA_UNAVAILABLE ${message}`], result.stdout);
  assert.ok(!out.some(line => /^WORKER 64[67] /.test(line)), result.stdout);
  assert.ok(!out.some(line => /^(STAGEABLE|PARKED|MOVE) /.test(line)), result.stdout);
  assert.equal(readFileSync(join(pilot, 'batch-646-647.md'), 'utf8'), before);
  // worker 可能仍在跑：照 running 算進帳本，不因 Orca 暫時讀不到就放出名額。
  assert.match(readFileSync(ledger, 'utf8'), /^acme\t2\t/);
});

// #408（investing#500 第 2 項）：Probe 印 WORKER 437 STUCK exited，帳本仍把它算成在跑，接著派工印 STOP capacity 4/3，實際只有 2 個 worker。
test('--capacity：terminal 已 exited 的成員不算進帳本', t => {
  const { batch, probe, repo } = fixture(t, { screens: {
    term_437: { status: 'exited', tail: ['Bye!'] },
    term_493: { status: 'running', tail: ['❯'] },
    term_494: { status: 'running', tail: ['❯'] },
  } });
  batch('437-494', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 437 }, { n: 493 }, { n: 494 }]);
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  const out = lines(probe({ args: ['--capacity', 'investing'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '3' } }));
  assert.ok(out.includes('WORKER 437 STUCK exited'), out.join('\n'));
  assert.match(readFileSync(ledger, 'utf8'), /^investing\t2\t/);
});

// #622：fix unit／retro 收集者的 session 列由 Probe 每輪維護：terminal 已 exited 或已不在就清掉，還在跑就刷新時間；別的 repo 的不碰。
test('--capacity：自己 repo 的 session 列，exited 與分頁已不在的清掉、還在跑的刷新時間，別的 repo 的不碰', t => {
  const { probe, repo } = fixture(t, { screens: {
    term_fix: { status: 'running', tail: ['❯'] },
    term_retro: { status: 'exited', tail: ['Bye!'] },
    term_other: { status: 'exited', tail: ['Bye!'] },
  } });
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  const old = new Date(Date.now() - 90 * 60000).toISOString();
  writeFileSync(ledger, [
    `session\tacme\tfix\tterm_fix\t${old}`, `session\tacme\tretro\tterm_retro\t${old}`,
    `session\tacme\tfix\tterm_gone\t${old}`, `session\tother\tfix\tterm_other\t${old}`, `session\tacme\tfix\tpending:1.x\t${old}`, 'session\tacme\tfix', ''].join('\n'));
  const result = probe({ args: ['--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' } });
  assert.equal(result.status, 0, result.stderr);
  const rows = readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
  const fix = rows.find(row => row.includes('\tterm_fix\t'));
  assert.ok(fix && Date.parse(fix.split('\t')[4]) > Date.parse(old), rows.join('\n'));
  assert.ok(!rows.some(row => /\tterm_(retro|gone)\t/.test(row)), rows.join('\n'));
  assert.ok(rows.includes(`session\tother\tfix\tterm_other\t${old}`), rows.join('\n'));
  // 預留中（split 還在開分頁）的 pending 列沒有 terminal 可讀，不碰。
  assert.ok(rows.includes(`session\tacme\tfix\tpending:1.x\t${old}`), rows.join('\n'));
  // 合計：acme 0 個成員 + term_fix + term_other + pending = 3，未滿不印 CAPACITY_FULL。
  assert.ok(!lines(result).some(line => /^(CAPACITY_FULL|OVER_CAP)/.test(line)), result.stdout);
});

// #736：收集者已收完（reports 有檔或 triggers.log 有 collect 行）但分頁還活著，retro session 列不能繼續佔容量。
for (const [name, done] of [['已收完', true], ['還沒收完', false]]) {
  test(`--capacity：retro session 列，collector 紀錄的 handle 相符且${name}時${done ? '清掉（即使 terminal 還在跑）' : '保留'}（#736）`, t => {
    const { probe, repo } = fixture(t, { screens: { term_retro: { status: 'running', tail: ['❯'] } } });
    const ledger = join(repo, '..', 'pilot-workers.tsv');
    const started = new Date(Date.now() - 30 * 60000).toISOString();
    mkdirSync(join(repo, '.scratch/retro/reports'), { recursive: true });
    writeFileSync(join(repo, '.scratch/retro/collector'), `${started} term_retro\n`);
    if (done) writeFileSync(join(repo, '.scratch/retro/reports/2026-11-29-1129a.md'), 'x\n');
    writeFileSync(ledger, `session\tacme\tretro\tterm_retro\t${new Date(Date.parse(started) + 60000).toISOString()}\n`);
    const result = probe({ args: ['--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '1' } });
    assert.equal(result.status, 0, result.stderr);
    const rows = readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
    assert.equal(rows.some(row => row.includes('\tterm_retro\t')), !done, rows.join('\n'));
    assert.equal(lines(result).some(line => /^CAPACITY_FULL/.test(line)), !done, result.stdout);
  });
}

test('--capacity：session 列算進合計，剛好滿時 CAPACITY_FULL 列出 <repo>:<kind>', t => {
  const { probe, repo } = fixture(t, { screens: { term_fix: { status: 'running', tail: ['❯'] } } });
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  writeFileSync(ledger, `other\t1\t${new Date().toISOString()}\nsession\tacme\tfix\tterm_fix\t${new Date().toISOString()}\n`);
  const out = lines(probe({ args: ['--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '2' } }));
  assert.ok(out.includes('CAPACITY_FULL 2/2 other=1 acme:fix=1'), out.join('\n'));
});

// #1025：Probe 只看全機上限，repo 名額已滿仍印 POOL_READY，coordinator 多跑一次注定 STOP capacity repo 2/1 的派工。
// 帶 --repo-cap <n> 時合計這一輪還占名額的成員，另帶 --repo-cap-sessions 時加上帳本裡 acme、kind 在清單內的 session 列；合計 >= n 印 REPO_CAP_FULL。
const REPO_CAP_ARGS = ['--capacity', 'acme', '--repo-cap', '1', '--repo-cap-sessions', 'fix,retro'];
const repoCapProbe = (t, { screens = {}, rows = [], members = [], args = REPO_CAP_ARGS, hold } = {}) => {
  const { batch, probe, repo, pilot } = fixture(t, { screens });
  if (members.length) batch(members.map(({ n }) => n).join('-'), 'dispatched 2026-12-23T10:00:00+08:00', members);
  if (hold) writeFileSync(join(pilot, 'hold'), hold);
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  writeFileSync(ledger, rows.map(([name, kind, handle]) => `session\t${name}\t${kind}\t${handle}\t${new Date().toISOString()}\n`).join(''));
  const result = probe({ args, extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' } });
  assert.equal(result.status, 0, result.stderr);
  return lines(result);
};
const repoCapLines = out => out.filter(line => line.startsWith('REPO_CAP_FULL'));
const ALIVE = { status: 'running', tail: ['❯'] };

for (const kind of ['fix', 'retro']) {
  test(`--repo-cap --repo-cap-sessions：本 repo 有 ${kind} session 列、沒有成員在跑時印 REPO_CAP_FULL 1/1`, t => {
    const out = repoCapProbe(t, { screens: { term_bot: ALIVE }, rows: [['acme', kind, 'term_bot']] });
    assert.deepEqual(repoCapLines(out), ['REPO_CAP_FULL 1/1'], out.join('\n'));
  });
}

test('--repo-cap：在跑的成員占滿名額時印 REPO_CAP_FULL，加上 session 列時合計相加', t => {
  const members = [{ n: 1 }];
  const screens = { term_1: ALIVE, term_bot: ALIVE };
  const alone = repoCapProbe(t, { members, screens, args: ['--capacity', 'acme', '--repo-cap', '1'] });
  assert.deepEqual(repoCapLines(alone), ['REPO_CAP_FULL 1/1'], alone.join('\n'));
  const both = repoCapProbe(t, { members, screens, rows: [['acme', 'fix', 'term_bot']] });
  assert.deepEqual(repoCapLines(both), ['REPO_CAP_FULL 2/1'], both.join('\n'));
});

test('--repo-cap --repo-cap-sessions：還有空名額時不印 REPO_CAP_FULL', t => {
  const out = repoCapProbe(t, { screens: { term_bot: ALIVE }, rows: [['acme', 'fix', 'term_bot']], args: ['--capacity', 'acme', '--repo-cap', '2', '--repo-cap-sessions', 'fix,retro'] });
  assert.deepEqual(repoCapLines(out), [], out.join('\n'));
});

test('--repo-cap-sessions：清單外的 kind 與別的 repo 的 session 列不算', t => {
  const out = repoCapProbe(t, { screens: { term_retro: ALIVE }, rows: [['acme', 'retro', 'term_retro'], ['other', 'fix', 'term_other']], args: ['--capacity', 'acme', '--repo-cap', '1', '--repo-cap-sessions', 'fix'] });
  assert.deepEqual(repoCapLines(out), [], out.join('\n'));
});

test('--repo-cap --repo-cap-sessions：分頁已結束的 session 列在同一輪清掉，不算進 REPO_CAP_FULL', t => {
  const out = repoCapProbe(t, { screens: { term_bot: { status: 'exited', tail: ['Bye!'] } }, rows: [['acme', 'fix', 'term_bot']] });
  assert.deepEqual(repoCapLines(out), [], out.join('\n'));
});

test('--capacity 沒帶 --repo-cap：本 repo 有 session 列也不印 REPO_CAP_FULL', t => {
  const out = repoCapProbe(t, { screens: { term_bot: ALIVE }, rows: [['acme', 'fix', 'term_bot']], args: ['--capacity', 'acme'] });
  assert.deepEqual(repoCapLines(out), [], out.join('\n'));
});

test('--repo-cap：PAUSED 時不印 REPO_CAP_FULL', t => {
  const out = repoCapProbe(t, { screens: { term_bot: ALIVE }, rows: [['acme', 'fix', 'term_bot']], hold: PAUSE_HOLD });
  assert.ok(out.some(line => line.startsWith('PAUSED ')), out.join('\n'));
  assert.deepEqual(repoCapLines(out), [], out.join('\n'));
});

for (const [name, args] of [
  ['未知的 kind', ['--capacity', 'acme', '--repo-cap', '1', '--repo-cap-sessions', 'fix,worker']],
  ['重複的 kind', ['--capacity', 'acme', '--repo-cap', '1', '--repo-cap-sessions', 'fix,fix']],
  ['空值', ['--capacity', 'acme', '--repo-cap', '1', '--repo-cap-sessions', '']],
  ['清單裡有空的一項', ['--capacity', 'acme', '--repo-cap', '1', '--repo-cap-sessions', 'fix,']],
  ['--repo-cap 缺 --capacity', ['--repo-cap', '1']],
  ['兩個旗標都帶卻缺 --capacity', ['--repo-cap', '1', '--repo-cap-sessions', 'fix']],
  ['--repo-cap-sessions 沒有同時帶 --repo-cap', ['--capacity', 'acme', '--repo-cap-sessions', 'fix']],
  ['--repo-cap 不是正整數', ['--capacity', 'acme', '--repo-cap', '0']],
]) {
  test(`--repo-cap 用法錯誤：${name}，exit 2`, t => {
    const { probe, repo } = fixture(t, {});
    const result = probe({ args, extraEnv: { PILOT_WORKERS_LEDGER: join(repo, '..', 'pilot-workers.tsv'), PILOT_MACHINE_WORKER_CAP: '4' } });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /--repo-cap-sessions <kind>/);
  });
}

// #396：$PILOT_MACHINE_WORKER_CAP 空白時照預設 4 寫帳本，但先印 CAPACITY_ENV_MISSING，不再默默用預設值。
test('--capacity 時 $PILOT_MACHINE_WORKER_CAP 空白印 CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP；有值時不印', t => {
  const { batch, probe, repo } = fixture(t, { screens: { term_1: { status: 'running', tail: ['❯'] } } });
  batch('1', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 1 }]);
  const ledger = join(repo, '..', 'pilot-workers.tsv');
  const blank = probe({ args: ['--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '' } });
  assert.equal(blank.status, 0, blank.stderr);
  assert.ok(lines(blank).includes('CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP default 4 → 告訴人：設在 ~/.claude/settings.json 的 env'), blank.stdout);
  assert.match(readFileSync(ledger, 'utf8'), /^acme\t1\t/);
  const set = probe({ args: ['--capacity', 'acme'], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' } });
  assert.ok(!lines(set).some(line => line.startsWith('CAPACITY_ENV_MISSING')), set.stdout);
  const plain = probe({ extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '' } });
  assert.ok(!lines(plain).some(line => line.startsWith('CAPACITY_ENV_MISSING')), '沒帶 --capacity 不檢查');
});

// 真實 Orca CLI 會吃掉 stdin；呼叫時 stdin 一律接 /dev/null，假 Orca 讀光 stdin 也只會讀到空的。
test('呼叫 orca 時不把 stdin 交給它，每個成員都讀得到', t => {
  const { batch, probe, log } = fixture(t, { screens: {
    term_23: { status: 'running', tail: [`DONE 23 ${SHA}`] },
    term_46: { status: 'running', tail: [`DONE 46 ${SHA}`] },
  } });
  batch('23-46', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 23 }, { n: 46 }]);
  const out = lines(probe({ input: 'term_46\n' }));
  assert.ok(out.includes(`WORKER 46 DONE ${SHA}`), out.join('\n'));
  assert.doesNotMatch(readFileSync(log, 'utf8'), /STDIN/);
  assert.match(readFileSync(log, 'utf8'), /^terminal read --terminal term_46 --screen --json$/m);
});

// 這一輪剛讀到 DONE 的成員與 checkpoint 已記成 done 的成員都算 done；stop 的成員要先移走（#163：照跑 pilot-land 只得到 STOP member）；
// #295：batch-53-55 已 closed，兩列 state 還是 running，Probe 印 WORKER 53 STUCK orca terminal_handle_stale，帳本記 2。
test('closed batch 殘留的 running 列：不印 WORKER、不讀 terminal、不算容量', t => {
  const ledger = join(realTmpdir(), `probe-ledger-${process.pid}-closed.tsv`);
  t.after(() => rmSync(ledger, { force: true }));
  const { batch, probe } = fixture(t, { screens: {} });
  batch('53-55', 'closed 2026-10-30T13:38:21+08:00', [{ n: 53, state: 'running', handle: 'term_53', started: ago(5), stuckAfter: '60m' }]);

  const result = probe({ args: ['--capacity', 'app'], extraEnv: { PILOT_WORKERS_LEDGER: ledger } });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /^WORKER 53 /m);
  assert.match(readFileSync(ledger, 'utf8'), /^app\t0\b/m);
});

// #204、#355：tail 帶反斜線時 Orca 的 JSON 有不成立的跳脫；Probe 與 pilot-watch 共用 orca() 的修復，WORKER 照樣讀出結果行。
test('screen JSON 帶不成立的反斜線跳脫：WORKER 照樣讀出 DONE', t => {
  const raw = String.raw`{"ok":true,"result":{"terminal":{"handle":"term_61","status":"running","tail":["C:\Users\ron","  DONE 61 ${SHA}","❯"]}}}` + '\n';
  const { batch, probe } = fixture(t, { screens: { term_61: { raw } } });
  batch('61', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 61, handle: 'term_61' }]);
  const out = lines(probe());
  assert.ok(out.includes(`WORKER 61 DONE ${SHA}`), out.join('\n'));
});

test('--tail：印 worker 畫面的最後 n 行，不需要 jq', t => {
  const { cli, temp } = fixture(t, { screens: { term_9: { tail: ['a', 'b', 'c', 'DONE 9 abc'] } } });
  const run = (...args) => spawnSync('node', [script, ...args], { encoding: 'utf8', env: { ...env, ORCA_CLI_COMMAND: cli }, cwd: temp });
  const two = run('--tail', 'term_9', '--lines', '2');
  assert.equal(two.status, 0, two.stderr);
  assert.equal(two.stdout, 'c\nDONE 9 abc\n');
  assert.equal(run('--tail', 'term_9').stdout, 'a\nb\nc\nDONE 9 abc\n');
  assert.equal(run('--tail').status, 2);
  assert.equal(run('--tail', 'term_9', '--lines', '0').status, 2);
});

// 已經 staged、merged、closed 的 batch 不再印（它們的成員也都是 done）。
test('dispatched 的 batch 每個成員都 done 時才印 STAGEABLE <key>；有 done 也有 stop 時印 MOVE <key> <stop 成員>', t => {
  const { batch, probe } = fixture(t, { screens: {
    term_23: { status: 'running', tail: [`DONE 23 ${SHA}`] },
    term_30: { status: 'running', tail: ['❯'] },
  } });
  batch('22-23', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 22, state: 'done', candidate: 'abc1234' }, { n: 23 }]);
  batch('24-25', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 24, state: 'stop' }, { n: 25, state: 'done', candidate: 'abc1234' }]);
  batch('30-31', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 30 }, { n: 31, state: 'done', candidate: 'abc1234' }]);
  batch('8', 'closed 2026-10-30T13:38:21+08:00', [{ n: 8, state: 'done', candidate: 'abc1234' }]);
  const out = lines(probe());
  assert.ok(out.includes('STAGEABLE 22-23'), out.join('\n'));
  assert.ok(!out.some(line => /^STAGEABLE (24-25|30-31|8)$/.test(line)), out.join('\n'));
  assert.ok(out.includes('MOVE 24-25 24'), out.join('\n'));
});

// #367（investing#320 等 G28）：成員都 done，但 G28 開著、hold 住 #320，舊版照印 STAGEABLE 320，coordinator 就 stage 了等人決定的成員。
test('done 成員被開著的 gate hold 住時印 HELD <n> G<k>、不印 STAGEABLE；gate resolved 後恢復 STAGEABLE', t => {
  const { batch, probe, pilot } = fixture(t);
  batch('320', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 320, state: 'done', candidate: 'abc1234' }]);
  batch('321-322', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 321, state: 'done', candidate: 'abc1234' }, { n: 322, state: 'stop' }]);
  const gate = (id, n, resolved = '') => `## ${id} #${n} 等人決定\n- Issue：#${n}\n- question：選哪個？\n- options：1. A；2. B\n- default：A\n- parked：batch ${n} 的 Stage\n- hold：#${n}\n- opened：2026-11-18T11:00:00+08:00\n${resolved}`;
  writeFileSync(join(pilot, 'gates.md'), `# Gates\n\n${gate('G28', 320)}\n${gate('G29', 321)}`);
  let out = lines(probe());
  assert.ok(out.includes('HELD 320 G28'), out.join('\n'));
  assert.ok(!out.includes('STAGEABLE 320'), out.join('\n'));
  assert.ok(out.includes('HELD 321 G29') && out.includes('MOVE 321-322 322'), out.join('\n'));
  writeFileSync(join(pilot, 'gates.md'), `# Gates\n\n${gate('G28', 320, '- resolved 2026-11-18T12:00:00+08:00 選 A\n')}`);
  out = lines(probe());
  assert.ok(out.includes('STAGEABLE 320'), out.join('\n'));
  assert.ok(!out.some(line => line.startsWith('HELD ')), out.join('\n'));
});

// #881（investing #892、#827、#875、#882）：worker 回報 DONE 時 checkpoint 已有 `[confirm]` ruling，probe 只印 WORKER <n> DONE、STAGEABLE，
// 要等 pilot-land 才 `STOP operator-questions <n> <count>`（exit 4），coordinator 開 gate 後再重跑一次 land。
test('done 成員的 checkpoint 有 [confirm] ruling、gates.md 沒有它的 gate：印 CONFIRM_OPEN <n> <筆數>，排在 STAGEABLE 之前；有 gate、沒有 [confirm]、讀不到 checkpoint 時不印', t => {
  const { batch, probe, pilot, temp } = fixture(t, { screens: {
    term_434: { status: 'running', tail: [`DONE 434 ${SHA}`, '❯'] },
    term_435: { status: 'running', tail: ['✳ Fiddle-faddling… (1m 32s · ↓ 1.2k tokens)'] },
  } });
  const worktree = (n, rulings) => {
    const dir = join(temp, `issue-${n}`);
    mkdirSync(join(dir, `.scratch/issue-run-${n}`), { recursive: true });
    writeFileSync(join(dir, `.scratch/issue-run-${n}/state.md`), `# issue-run ${n}\n\n## rulings\n${rulings}`);
    return dir;
  };
  // 432 的 rulings 與 pilot-land.test.mjs 的 operator-questions 測試同一份（那邊是 `STOP operator-questions 432 2`）。
  const two = '- [confirm] 來源用 A；Issue 沒指定；source 驗收 2；rejected B\n[confirm] budgets.yaml 額度 300；沿用舊值；source ADR 0002；rejected 500\n'
    + '- [reversible] 測試放 tests/；慣例；source 驗收 1；rejected 無\n';
  batch('432-433', 'dispatched 2026-11-18T10:00:00+08:00', [
    { n: 432, state: 'done', candidate: 'abc1234', worktree: worktree(432, two) },
    { n: 433, state: 'done', candidate: 'abc1234', worktree: worktree(433, '- [reversible] 只有可逆的；慣例；source 驗收 1；rejected 無\n') },
  ]);
  // 434 這一輪才讀到 DONE（列還是 running）、435 還在跑：不等整批 done 就印。436 的 worktree 不在（checkpoint 讀不到）。
  batch('434-435', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 434, worktree: worktree(434, '* [confirm] 對外欄位改名；沿用既有；source 驗收 3；rejected 不改\n') }, { n: 435 }]);
  batch('436', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 436, state: 'done', candidate: 'abc1234' }]);
  // stop 的成員、不是 dispatched 的 batch 不印。
  batch('437', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 437, state: 'stop', worktree: worktree(437, '- [confirm] x；y；source z；rejected w\n') }]);
  batch('438', 'merged ' + SHA, [{ n: 438, state: 'done', candidate: 'abc1234', worktree: worktree(438, '- [confirm] x；y；source z；rejected w\n') }]);
  writeFileSync(join(pilot, 'gates.md'), '# Gates\n\n## G7 #77 別張單\n- Issue：#77\n- opened：2026-11-18T11:00:00+08:00\n');
  const confirms = out => out.filter(line => line.startsWith('CONFIRM_OPEN '));
  let out = lines(probe());
  assert.deepEqual(confirms(out), ['CONFIRM_OPEN 432 2', 'CONFIRM_OPEN 434 1'], out.join('\n'));
  assert.ok(out.includes('STAGEABLE 432-433'), '只多印提示行，STAGEABLE 照印');
  assert.ok(out.indexOf('CONFIRM_OPEN 432 2') < out.indexOf('STAGEABLE 432-433'), out.join('\n'));
  assert.ok(out.indexOf(`WORKER 434 DONE ${SHA}`) < out.indexOf('CONFIRM_OPEN 434 1'), out.join('\n'));
  // 有 gate 指向（開著或已 resolved 都算，同 pilot-land 的關卡）就不印。
  writeFileSync(join(pilot, 'gates.md'), '# Gates\n\n## G29 #432 來源與額度\n- Issue：#432\n- opened：2026-11-19T11:00:00+08:00\n- resolved 2026-11-19T12:00:00+08:00 照 ruling\n'
    + '\n## G30 #434 欄位改名\n- Issue：#434\n- opened：2026-11-19T11:00:00+08:00\n');
  out = lines(probe());
  assert.deepEqual(confirms(out), [], out.join('\n'));
  assert.ok(out.includes('STAGEABLE 432-433'), out.join('\n'));
});

// #191：batch 94 停在 `current: staged`，兩次 Regression 都 exit 1（計時測試在高負載下 flake），成員 done；
// probe 對 staged 的 batch 什麼都不印，接手的 coordinator 照 probe 行動就漏掉它。最後一行 regression 不是 staged SHA 的 exit 0
// （exit 不是 0、沒寫 exit、SHA 是先前那次 stage 的，或根本沒有這行）時印 RESTAGE <key> regression-failed <code 或 none>。
test('staged 的 batch 最後一行 regression 不是 staged SHA 的 exit 0：印 RESTAGE，通過的不印', t => {
  const { batch, probe, pilot } = fixture(t);
  const staged = 'd4a2f71' + '0'.repeat(33);
  const earlier = '0b8077b' + '0'.repeat(33);
  const onto = 'bb1f9d6' + '0'.repeat(33);
  const regress = (key, rows) => writeFileSync(join(pilot, `batch-${key}.md`), readFileSync(join(pilot, `batch-${key}.md`), 'utf8') + rows.map(row => `${row}\n`).join(''));
  batch('94', `staged ${staged} onto ${onto}`, [{ n: 94, state: 'done', candidate: 'abc1234' }]);
  regress('94', [`regression: ${earlier} exit 1`, `regression: ${staged} exit 1`]);
  batch('95', `staged ${staged} onto ${onto}`, [{ n: 95, state: 'done', candidate: 'abc1234' }]);
  regress('95', [`regression: ${earlier} exit 1`, `regression: ${staged} exit 0 CHECK_PASS tests 1+2+3`]);
  batch('96', `staged ${staged} onto ${onto}`, [{ n: 96, state: 'done', candidate: 'abc1234' }]);
  batch('97', `staged ${staged} onto ${onto}`, [{ n: 97, state: 'done', candidate: 'abc1234' }]);
  regress('97', [`regression: ${earlier} exit 0 CHECK_PASS tests 1+2+3`]);
  batch('98', `staged ${staged.slice(0, 7)} onto ${onto}`, [{ n: 98, state: 'done', candidate: 'abc1234' }]);
  regress('98', [`regression: ${staged} exit 0`]);
  batch('99', `staged ${staged} onto ${onto}`, [{ n: 99, state: 'done', candidate: 'abc1234' }]);
  regress('99', [`regression: ${staged} bin/check --upstream`]);
  const out = lines(probe());
  assert.deepEqual(out.filter(line => /^RESTAGE /.test(line)), [
    'RESTAGE 94 regression-failed 1',
    'RESTAGE 96 regression-failed none',
    'RESTAGE 97 regression-failed none',
    'RESTAGE 99 regression-failed none',
  ], out.join('\n'));
  assert.ok(!out.some(line => /^STAGEABLE 9\d$/.test(line)), out.join('\n'));
});

// #361：pilot-land 寫了 staged、Regression 還在跑（6 次再現），沒有 regression 行時 RESTAGE … none 分不出 land 還活著。
// land 在 checkpoint 留 `regressing: <staged sha> pid <pid>`：那個 pid 還是 pilot-land 時印 REGRESSING <key> <sha>，不印 RESTAGE；
// pid 已不在（land 被中斷）、標記的 SHA 是先前那次 stage 的時照舊 RESTAGE … none；regression 非 0 仍 RESTAGE，exit 0 不印。
test('staged、沒有 regression 行、land 還活著：印 REGRESSING，land 不在時仍 RESTAGE none', async t => {
  const { batch, probe, pilot, temp } = fixture(t);
  const staged = 'd4a2f71' + '0'.repeat(33);
  const earlier = '0b8077b' + '0'.repeat(33);
  const onto = 'bb1f9d6' + '0'.repeat(33);
  // 活著的 land：命令列帶 pilot-land 的 node 行程；不是 land 的活行程：同一支 node 但命令列沒有 pilot-land。
  const sleeper = name => {
    const file = join(temp, name);
    writeFileSync(file, 'setTimeout(() => {}, 60000);\n');
    const child = spawn(process.execPath, [file], { stdio: 'ignore' });
    t.after(() => child.kill());
    return child.pid;
  };
  const land = sleeper('pilot-land.mjs');
  const other = sleeper('other.mjs');
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  const append = (key, rows) => writeFileSync(join(pilot, `batch-${key}.md`), readFileSync(join(pilot, `batch-${key}.md`), 'utf8') + rows.map(row => `${row}\n`).join(''));
  const staging = (key, rows) => {
    batch(key, `staged ${staged} onto ${onto}`, [{ n: Number(key), state: 'done', candidate: 'abc1234' }]);
    append(key, rows);
  };
  staging('91', [`regressing: ${staged} pid ${land}`]);
  staging('92', [`regression: ${earlier} exit 1`, `regressing: ${staged} pid ${land}`]);
  staging('93', [`regressing: ${staged} pid ${gone}`]);
  staging('94', [`regressing: ${staged} pid ${other}`]);
  staging('95', [`regressing: ${earlier} pid ${land}`]);
  staging('96', [`regression: ${staged} exit 1`, `regressing: ${staged} pid ${land}`]);
  staging('97', [`regression: ${staged} exit 0 CHECK_PASS tests 1`]);
  const out = lines(probe());
  // 93、94：標記是這個 staged SHA、land 已不在（pid 死了或被別的行程重用）、沒有 reg log：land 被中斷，不是 Regression 沒過（#844）。
  assert.deepEqual(out.filter(line => /^(RESTAGE|REGRESSING) /.test(line)), [
    `REGRESSING 91 ${staged}`,
    `REGRESSING 92 ${staged}`,
    'RESTAGE 93 regression-killed',
    'RESTAGE 94 regression-killed',
    'RESTAGE 95 regression-failed none',
    'RESTAGE 96 regression-failed 1',
  ], out.join('\n'));
});

// #844（investing batch-447）：前任 coordinator 交接時，它背景跑的 pilot-land 被 session 收尾殺掉（exit 144），
// checkpoint 停在 `staged`、留著 `regressing: <sha> pid 59059`，pid 已不存在，reg-447.log 最後寫入超過 10 分鐘、沒有失敗行；
// probe 印 `RESTAGE 447 regression-failed none`，看起來像測試失敗。這種情況改印 `RESTAGE <key> regression-killed`；
// reg log 有失敗行（CHECK_FAIL、CI_FAIL）時照舊 regression-failed none。
test('staged、沒有 regression 行、regressing 標記的 land 已死、reg log 舊了而且沒有失敗行：印 RESTAGE regression-killed', t => {
  const { batch, probe, pilot } = fixture(t);
  const staged = '4c7817d9' + '0'.repeat(32);
  const onto = 'c038dec6' + '0'.repeat(32);
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  const append = (key, rows) => writeFileSync(join(pilot, `batch-${key}.md`), readFileSync(join(pilot, `batch-${key}.md`), 'utf8') + rows.map(row => `${row}\n`).join(''));
  const old = new Date(Date.now() - 3600_000);
  const log = (key, text) => {
    writeFileSync(join(pilot, `reg-${key}.log`), text);
    utimesSync(join(pilot, `reg-${key}.log`), old, old);
  };
  for (const key of ['447', '448', '449', '450', '451']) {
    batch(key, `staged ${staged} onto ${onto}`, [{ n: Number(key), state: 'done', candidate: 'abc1234' }]);
    append(key, [`regressing: ${staged} pid ${gone}`]);
  }
  // 447：batch-447 的形狀，log 停在跑到一半。448：log 有 CHECK_FAIL。449：log 有 CI_FAIL。
  log('447', 'SLOT_ACQUIRED investing:regression\n▶ tests/a.test.mjs\n.... [ 61%]\n');
  log('448', '.... [ 89%]\nCHECK_FAIL tests a.test.mjs\n');
  log('449', 'CI_FAIL https://example.invalid/run/1 tests\n');
  // 450：log 剛寫過（10 分鐘內），但標記的 pid 確定不在（kill 0 失敗）：log 新舊不再當成 land 還在跑的依據（#844 review）。
  writeFileSync(join(pilot, 'reg-450.log'), '.... [ 61%]\n');
  // 451：log 有 CHECK_FAIL 但讀不了（權限）：讀不到不能斷定沒失敗，照舊 regression-failed none（#844 review）。root 讀得到，只在非 root 時驗。
  log('451', 'CHECK_FAIL tests a.test.mjs\n');
  chmodSync(join(pilot, 'reg-451.log'), 0o000);
  const out = lines(probe());
  assert.deepEqual(out.filter(line => /^(RESTAGE|REGRESSING) /.test(line)), [
    'RESTAGE 447 regression-killed',
    'RESTAGE 448 regression-failed none',
    'RESTAGE 449 regression-failed none',
    'RESTAGE 450 regression-killed',
    ...(process.getuid?.() === 0 ? [] : ['RESTAGE 451 regression-failed none']),
  ].concat(process.getuid?.() === 0 ? out.filter(line => line.startsWith('RESTAGE 451 ')) : []), out.join('\n'));
});

// #563（investing coordinator 2f87d255）：670 回歸期間（STAGED 之後、MERGED 之前）probe 印 RESTAGE 670 regression-failed none，
// 標記的 pid 沒認出 land。reg-<key>.log 還在寫（10 分鐘內有寫入）、這個 staged SHA 還沒有 regression 行時也印 REGRESSING；log 舊了或已有 regression 行照舊。
test('staged、沒有 regression 行、標記判斷不出 land，但 reg-<key>.log 還在寫：印 REGRESSING；log 舊了照舊 RESTAGE none', t => {
  const { batch, probe, pilot } = fixture(t);
  const staged = 'd4a2f71' + '0'.repeat(33);
  const onto = 'bb1f9d6' + '0'.repeat(33);
  const append = (key, rows) => writeFileSync(join(pilot, `batch-${key}.md`), readFileSync(join(pilot, `batch-${key}.md`), 'utf8') + rows.map(row => `${row}\n`).join(''));
  const old = new Date(Date.now() - 3600_000);
  for (const key of ['81', '82', '83', '84']) batch(key, `staged ${staged} onto ${onto}`, [{ n: Number(key), state: 'done', candidate: 'abc1234' }]);
  // 81：沒有標記、log 正在寫。82：log 一小時沒動。83：log 正在寫，但這個 SHA 已有失敗的 regression 行。84：沒有 log。
  writeFileSync(join(pilot, 'reg-81.log'), '.... [ 89%]\n');
  writeFileSync(join(pilot, 'reg-82.log'), '.... [ 89%]\n');
  utimesSync(join(pilot, 'reg-82.log'), old, old);
  writeFileSync(join(pilot, 'reg-83.log'), 'FAILED\n');
  append('83', [`regression: ${staged} exit 1`]);
  const out = lines(probe());
  assert.deepEqual(out.filter(line => /^(RESTAGE|REGRESSING) /.test(line)), [
    `REGRESSING 81 ${staged}`,
    'RESTAGE 82 regression-failed none',
    'RESTAGE 83 regression-failed 1',
    'RESTAGE 84 regression-failed none',
  ], out.join('\n'));
});

// 舊格式 `pushed` 的 batch 在 checkpoint 只剩 `regression: <sha>` 指出合入的內容（Integrate 是 ff-only，staged SHA 就是 pilot/integration 的 tip）；
// `pushed <sha>`（#37）帶著同一個 SHA，還沒進 origin/main（PR 還開著）時印 NOT_IN_MAIN，coordinator 重跑 Push gate 接著合併。
// 判斷的是 fetch 之後的 origin/main：另一個 clone 推上去、本機還沒 fetch 的合入也要算 IN_MAIN。
test('pushed 的 batch fetch 後印 IN_MAIN 或 NOT_IN_MAIN', t => {
  const { batch, probe, git, origin, repo, pilot } = fixture(t);
  const commit = message => {
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('switch', '-q', '-c', 'pilot/integration');
  const landed = commit('landed');
  const other = join(origin, '..', 'other');
  spawnSync('git', ['clone', '-q', origin, other], { env });
  spawnSync('git', ['-C', other, 'fetch', '-q', repo, `${landed}:refs/heads/landed`], { env });
  spawnSync('git', ['-C', other, 'push', '-q', 'origin', 'landed:main'], { env });
  const pending = commit('pending');
  git('switch', '-q', 'main');
  batch('8', 'pushed', [{ n: 8, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-8.md'), readFileSync(join(pilot, 'batch-8.md'), 'utf8') + `regression: ${landed.slice(0, 7)} bin/check --upstream exit 0\n`);
  batch('9', `pushed ${pending}`, [{ n: 9, state: 'done', candidate: 'abc1234' }]);
  batch('10', 'pushed', [{ n: 10, state: 'done', candidate: 'abc1234' }]);
  const out = lines(probe());
  assert.ok(out.includes('IN_MAIN 8'), out.join('\n'));
  assert.ok(out.includes('NOT_IN_MAIN 9'), out.join('\n'));
  assert.ok(out.includes('NOT_IN_MAIN 10 no-sha'), out.join('\n'));
});

// #268：retro 直接合進 main 之後，整合分支落後 origin/main，Probe 沒報，coordinator 自己算 rev-list 才知道要 sync-main。
test('整合分支沒有包含 origin/main 時印 BEHIND_MAIN <落後數> <SHA>，跟上之後不印', t => {
  const { probe, git, origin, repo } = fixture(t);
  git('branch', 'pilot/integration', 'main');
  assert.ok(!lines(probe()).some(line => line.startsWith('BEHIND_MAIN')));
  const other = join(origin, '..', 'other');
  spawnSync('git', ['clone', '-q', origin, other], { env });
  spawnSync('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'retro'], { env });
  spawnSync('git', ['-C', other, 'push', '-q', 'origin', 'HEAD:main'], { env });
  git('fetch', '-q', 'origin');
  const upstream = git('rev-parse', 'origin/main');
  const out = lines(probe());
  assert.ok(out.includes(`BEHIND_MAIN 1 ${upstream}`), out.join('\n'));
  git('branch', '-f', 'pilot/integration', upstream);
  assert.ok(!lines(probe()).some(line => line.startsWith('BEHIND_MAIN')), repo);
});

// #37：Integrate 設成 `merged <sha>` 之後、Push gate 做完之前中斷的 batch 沒人接手。
// pilot/integration 的 tip 等於最後一次 Regression SHA 才符合 Push gate 的前提，印 RESUME_PUSH 讓 coordinator 從第 1 步接著做；
// tip 不等於（Integrate 之後又有 commit）或沒有 regression 行時不能直接推，印 NOT_IN_MAIN 帶出原因交給人。
test('merged 的 batch 還沒進 origin/main：tip 等於 Regression SHA 印 RESUME_PUSH，否則印 NOT_IN_MAIN 與原因', t => {
  const { batch, probe, git, pilot } = fixture(t);
  const commit = message => {
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('switch', '-q', '-c', 'pilot/integration');
  const staged = commit('staged');
  const regression = key => writeFileSync(join(pilot, `batch-${key}.md`), readFileSync(join(pilot, `batch-${key}.md`), 'utf8')
    + `regression: ${staged} exit 0 CHECK_PASS tests 1+2\n`);
  batch('11', `merged ${staged}`, [{ n: 11, state: 'done', candidate: 'abc1234' }]);
  regression('11');
  batch('12', `merged ${staged}`, [{ n: 12, state: 'done', candidate: 'abc1234' }]);
  let out = lines(probe());
  assert.ok(out.includes('RESUME_PUSH 11'), out.join('\n'));
  assert.ok(out.includes('NOT_IN_MAIN 12 no-regression'), out.join('\n'));

  // 合入、還沒設成 pushed 就中斷：已經進 origin/main 的 merged batch 直接做 Close。
  git('push', '-q', 'origin', `${staged}:main`);
  assert.ok(lines(probe()).includes('IN_MAIN 11'));
  git('push', '-q', '-f', 'origin', `${staged}~1:main`);

  const moved = commit('after integrate');
  git('switch', '-q', 'main');
  out = lines(probe());
  assert.ok(out.includes(`NOT_IN_MAIN 11 tip ${moved.slice(0, 7)}`), out.join('\n'));
});

// #130：batch-96 第一次 stage 的 Regression 是 exit 1 卻被當成通過 ff 進整合分支，checkpoint 是 `merged <sha>` 加 `regression: <sha> exit 1`、
// tip 等於那個 SHA。只比 tip 會印 RESUME_PUSH，下一任 coordinator 照 Push gate 把沒通過的內容推進 PR；最後一行 regression 的 exit 不是 0
// 或 SHA 後面沒緊接 `exit <code>`（同 pilot-pr-body.mjs 的認定）時改印 NOT_IN_MAIN <key> regression-failed <code 或 none>。
test('merged 的 batch 最後一行 regression 沒通過或沒寫 exit：印 NOT_IN_MAIN regression-failed，不印 RESUME_PUSH', t => {
  const { batch, probe, git, pilot } = fixture(t);
  git('switch', '-q', '-c', 'pilot/integration');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'staged');
  const staged = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  const regression = (key, ...rows) => writeFileSync(join(pilot, `batch-${key}.md`), readFileSync(join(pilot, `batch-${key}.md`), 'utf8')
    + rows.map(row => `regression: ${staged} ${row}\n`).join(''));
  batch('96', `merged ${staged}`, [{ n: 96, state: 'done', candidate: 'abc1234' }]);
  regression('96', 'exit 1');
  batch('97', `merged ${staged}`, [{ n: 97, state: 'done', candidate: 'abc1234' }]);
  regression('97', 'exit 0 CHECK_PASS tests 1+2', 'exit 2');
  batch('98', `merged ${staged}`, [{ n: 98, state: 'done', candidate: 'abc1234' }]);
  regression('98', 'note only');
  batch('95', `merged ${staged}`, [{ n: 95, state: 'done', candidate: 'abc1234' }]);
  regression('95', 'bin/check --upstream exit 0');
  batch('99', `merged ${staged}`, [{ n: 99, state: 'done', candidate: 'abc1234' }]);
  regression('99', 'exit 1', 'exit 0 CHECK_PASS tests 1+2');
  const out = lines(probe());
  assert.ok(out.includes('NOT_IN_MAIN 96 regression-failed 1'), out.join('\n'));
  assert.ok(out.includes('NOT_IN_MAIN 97 regression-failed 2'), out.join('\n'));
  assert.ok(out.includes('NOT_IN_MAIN 98 regression-failed none'), out.join('\n'));
  assert.ok(out.includes('NOT_IN_MAIN 95 regression-failed none'), out.join('\n'));
  assert.ok(out.includes('RESUME_PUSH 99'), out.join('\n'));
  assert.deepEqual(out.filter(line => /^RESUME_PUSH (95|96|97|98)$/.test(line)), []);
});

// #136：G4（GitHub Actions 帳務）擋住所有 push 時，每輪 probe 對每個沒進 origin/main 的 batch 各印一行 NOT_IN_MAIN／RESUME_PUSH，
// coordinator 要逐行判斷「還在 gate 底下」，RESUME_PUSH 還可能被誤當成要接著做 Push gate。開著的 gate 的 parked 以 `all-push` 開頭時，
// 這些行合成一行 PUSH_PARKED <gate id> <batch 數> batches；IN_MAIN 照印（Close 不 push），gate resolved 後恢復原本的各行。
test('有 parked all-push 的開著 gate 時只印 PUSH_PARKED，resolved 後恢復 NOT_IN_MAIN／RESUME_PUSH', t => {
  const { batch, probe, git, pilot } = fixture(t);
  git('switch', '-q', '-c', 'pilot/integration');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'staged');
  const staged = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  batch('11', `merged ${staged}`, [{ n: 11, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-11.md'), readFileSync(join(pilot, 'batch-11.md'), 'utf8') + `regression: ${staged} exit 0 CHECK_PASS tests 1+2\n`);
  batch('12', `merged ${staged}`, [{ n: 12, state: 'done', candidate: 'abc1234' }]);
  batch('13', `pushed ${staged}`, [{ n: 13, state: 'done', candidate: 'abc1234' }]);
  batch('14', `pushed ${git('rev-parse', 'main')}`, [{ n: 14, state: 'done', candidate: 'abc1234' }]);
  const gates = resolved => `# Gates

| id | Issue | question | options | default | parks | opened | status |
|---|---|---|---|---|---|---|---|
| G2 | #12 | 要不要拆？ | 拆｜不拆 | 拆 | all-push | 2026-10-30T13:40:00+08:00 | resolved 2026-10-30T13:50:00+08:00 拆 |

## G3 只擋 batch 13
- Issue：batch 13
- parked：batch 13 的 Push gate
- opened：2026-10-31T09:00:00+08:00

## G4 GitHub Actions 帳務
- Issue：batch 120
- parked：all-push（帳務恢復前不 push）
- opened：2026-10-31T10:00:00+08:00
${resolved ? '- resolved 2026-10-31T12:00:00+08:00 帳務已恢復\n' : ''}`;
  writeFileSync(join(pilot, 'gates.md'), gates(false));
  let out = lines(probe());
  assert.deepEqual(out.filter(line => /^(PUSH_PARKED|NOT_IN_MAIN|RESUME_PUSH|IN_MAIN) /.test(line)), ['IN_MAIN 14', 'PUSH_PARKED G4 3 batches'], out.join('\n'));
  assert.ok(out.includes('GATE G4 GitHub Actions 帳務'), out.join('\n'));

  // 表格形式的 gate 讀 parks 欄；`all-pushes` 不是固定寫法，不算。
  writeFileSync(join(pilot, 'gates.md'), `${gates(true)}
| id | Issue | question | options | default | parks | opened | status |
|---|---|---|---|---|---|---|---|
| G5 | batch 11 | 改名？ | 改｜不改 | 改 | all-pushes | 2026-10-31T11:00:00+08:00 | open |
| G6 | batch 120 | 帳務？ | 等｜不等 | 等 | all-push | 2026-10-31T11:30:00+08:00 | open |
`);
  out = lines(probe());
  assert.deepEqual(out.filter(line => /^(PUSH_PARKED|NOT_IN_MAIN|RESUME_PUSH|IN_MAIN) /.test(line)), ['IN_MAIN 14', 'PUSH_PARKED G6 3 batches'], out.join('\n'));

  writeFileSync(join(pilot, 'gates.md'), gates(true));
  out = lines(probe());
  assert.deepEqual(out.filter(line => /^(PUSH_PARKED|NOT_IN_MAIN|RESUME_PUSH|IN_MAIN) /.test(line)),
    ['RESUME_PUSH 11', 'NOT_IN_MAIN 12 no-regression', 'NOT_IN_MAIN 13', 'IN_MAIN 14'], out.join('\n'));
});

// #379（#330 第 3 項，investing#251）：main 依決定暫停推送期間，每 tick 印所有 NOT_IN_MAIN／RESUME_PUSH（investing 約 150 行），
// 已在整合分支的也印。`pilot-hold set-main` 的旗標（.scratch/pilot/main-paused）有效時收成一行 MAIN_PAUSED，過期後恢復原輸出；
// IN_MAIN 照印；開著的 all-push gate 仍印 PUSH_PARKED（gate 要人處理）。
test('main 暫停旗標有效時 NOT_IN_MAIN／RESUME_PUSH 收成一行 MAIN_PAUSED，過期恢復原輸出', t => {
  const { batch, probe, git, pilot } = fixture(t);
  git('switch', '-q', '-c', 'pilot/integration');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'staged');
  const staged = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  // 三批在整合分支、不在 main：一批 merged（RESUME_PUSH），一批 merged 但 tip 已不是 Regression SHA（NOT_IN_MAIN tip），一批 pushed（NOT_IN_MAIN）；另一批已進 main。
  batch('11', `merged ${staged}`, [{ n: 11, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-11.md'), readFileSync(join(pilot, 'batch-11.md'), 'utf8') + `regression: ${staged} exit 0 CHECK_PASS tests 1+2\n`);
  batch('12', `merged ${staged}`, [{ n: 12, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-12.md'), readFileSync(join(pilot, 'batch-12.md'), 'utf8') + `regression: ${git('rev-parse', 'main')} exit 0 CHECK_PASS tests 1+2\n`);
  batch('13', `pushed ${staged}`, [{ n: 13, state: 'done', candidate: 'abc1234' }]);
  batch('14', `pushed ${git('rev-parse', 'main')}`, [{ n: 14, state: 'done', candidate: 'abc1234' }]);
  const pushLines = out => out.filter(line => /^(MAIN_PAUSED|PUSH_PARKED|NOT_IN_MAIN|RESUME_PUSH|IN_MAIN) /.test(line));
  const flag = until => writeFileSync(join(pilot, 'main-paused'), `${JSON.stringify({ since: '2026-11-21T10:00:00+08:00', reason: '等 #246 過渡期', until, session: 's' })}\n`);

  flag('2999-12-01');
  let out = lines(probe());
  assert.deepEqual(pushLines(out), ['IN_MAIN 14', 'MAIN_PAUSED 等 #246 過渡期 until 2999-12-01 pending 3 batches'], out.join('\n'));

  // 過期：恢復各行。
  flag('2000-01-01');
  out = lines(probe());
  assert.deepEqual(pushLines(out), ['RESUME_PUSH 11', `NOT_IN_MAIN 12 tip ${staged.slice(0, 7)}`, 'NOT_IN_MAIN 13', 'IN_MAIN 14'], out.join('\n'));

  // 讀不懂的旗標不收合：寧可多印，也不藏住待推的 batch。
  writeFileSync(join(pilot, 'main-paused'), 'not json\n');
  assert.deepEqual(pushLines(lines(probe())), ['RESUME_PUSH 11', `NOT_IN_MAIN 12 tip ${staged.slice(0, 7)}`, 'NOT_IN_MAIN 13', 'IN_MAIN 14']);

  // 異常（regression 沒過、沒有 regression 行、沒有 SHA）照印：main 暫停不會有人來處理，收進 pending 就看不到了。
  flag('2999-12-01');
  batch('15', `merged ${staged}`, [{ n: 15, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-15.md'), readFileSync(join(pilot, 'batch-15.md'), 'utf8') + `regression: ${staged} exit 1\n`);
  batch('16', `merged ${staged}`, [{ n: 16, state: 'done', candidate: 'abc1234' }]);
  batch('17', 'pushed', [{ n: 17, state: 'done', candidate: 'abc1234' }]);
  assert.deepEqual(pushLines(lines(probe())), ['IN_MAIN 14', 'NOT_IN_MAIN 15 regression-failed 1', 'NOT_IN_MAIN 16 no-regression', 'NOT_IN_MAIN 17 no-sha',
    'MAIN_PAUSED 等 #246 過渡期 until 2999-12-01 pending 3 batches']);
  for (const key of ['15', '16', '17']) rmSync(join(pilot, `batch-${key}.md`));

  // 有開著的 all-push gate 時印 PUSH_PARKED。
  writeFileSync(join(pilot, 'gates.md'), '# Gates\n\n## G4 帳務\n- Issue：batch 120\n- parked：all-push\n- opened：2026-10-31T10:00:00+08:00\n');
  assert.deepEqual(pushLines(lines(probe())), ['IN_MAIN 14', 'PUSH_PARKED G4 3 batches']);
});

// 主 checkout 的狀態沒問題時不印任何一行，有問題才各印一行：Bare guard 印的行、不在 main、有 hold 檔、
// `git status --short` 有內容（每行一個 DIRTY，帶 status 原文）。
test('主 checkout 正常時不印狀態行；沒有 Bare guard 時略過', t => {
  const { probe } = fixture(t);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(rest(result), '');
});

test('Bare guard 先跑（時機 probe），不在 main、有 hold、有改動時各印一行', t => {
  const { repo, pilot, git, probe } = fixture(t, { guard: '#!/bin/sh\necho "UNBARE $1 $2"\n' });
  git('switch', '-q', '-c', 'pilot/stage-8');
  writeFileSync(join(repo, 'stray.txt'), 'x');
  writeFileSync(join(pilot, 'hold'), '');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), [`UNBARE ${repo} probe`, 'NOT_MAIN pilot/stage-8', 'HOLD', 'DIRTY ?? stray.txt']);
});

test('Bare guard 失敗時 exit 1，不印狀態行', t => {
  const { probe } = fixture(t, { guard: '#!/bin/sh\necho 壞了 >&2\nexit 3\n' });
  const result = probe();
  assert.equal(result.status, 1);
  assert.equal(rest(result), '');
  assert.match(result.stderr, /pilot-unbare\.sh exit 3：壞了/);
});

// hold 檔是一行 JSON（PILOT-STORE.md）；舊的空檔仍然合法，代表「有 hold、沒有原因」（#55）。
for (const [name, content] of [['空檔', ''], ['JSON 行', '{"since":"2026-10-30T21:00:00+08:00","reason":"等 #27 合入","session":"1d6719b0-c957-4d42-84bc-8474ba2fa7c7"}\n']]) {
  test(`hold 檔是${name}時判定為 hold`, t => {
    const { pilot, probe } = fixture(t);
    writeFileSync(join(pilot, 'hold'), content);
    const result = probe();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(lines(result), ['HOLD']);
  });
}

// 開著的列：requests.md 沒標 `applied`／`declined` 的行；gates.md 表格 status 不是 `resolved` 的列，
// 以及 `## G<n>` 段落裡沒有 `resolved` 那一行的 gate。只印開著的，applied 的請求動輒數 KB（retro 7b74eb0b#2）。
test('requests.md 與 gates.md 只印還開著的列', t => {
  const { pilot, probe } = fixture(t);
  writeFileSync(join(pilot, 'requests.md'), `2026-10-30T16:54:31+08:00  request: 整理 preferences  source ab  applied 2026-10-30T17:00:43+08:00
2026-10-30T17:10:00+08:00  request: 先做 #46  source ac  declined 已在 batch
2026-10-30T17:26:01+08:00   hold 到 #27 合入   source ad
`);
  writeFileSync(join(pilot, 'gates.md'), `# Gates

| id | Issue | question | options | default | parks | opened | status |
|---|---|---|---|---|---|---|---|
| G1 | #9 | 試跑誰指定？ | (a)｜(b) | (b) | #10 | 2026-10-30T13:23:09+08:00 | resolved 2026-10-30T13:29:27+08:00 選 (b) |
| G2 | #12 | 要不要拆？ | 拆｜不拆 | 拆 | #12 | 2026-10-30T13:40:00+08:00 | open |

## G3 handoff 連續兩次 STOP create
- Issue：#38
- opened：2026-10-30T15:58:09+08:00
- resolved 2026-10-30T16:03:46+08:00 Operator 選「先合 #38 再交接」

## G5 #44 Node 22.19 沒有 node.test tracing channel
- Issue：#44
- opened：2026-10-30T17:01:03+08:00
`);
  const out = lines(probe());
  assert.deepEqual(out, [
    'REQUEST 2026-10-30T17:26:01+08:00   hold 到 #27 合入   source ad',
    'GATE G2 #12 要不要拆？',
    'GATE G5 #44 Node 22.19 沒有 node.test tracing channel',
  ]);
});

// 寫錯格式的 resolved（retro a6：G8 寫成 `- status：resolved …`）不算解除，gate 會一直被當成開著，
// 下一任 coordinator 再問一次人已經回答過的問題；另印 GATE_MALFORMED 指出那一行。
test('段落 gate 的 resolved 寫進別的欄位時印 GATE_MALFORMED', t => {
  const { pilot, probe } = fixture(t);
  writeFileSync(join(pilot, 'gates.md'), `# Gates

## G8 #31 consolidated 重派後仍有 findings
- Issue：#31（batch-31）
- question：resolved 以前的做法要不要沿用？
- opened：2026-10-30T19:13:47+08:00
- status：resolved 2026-10-30T19:21:18+08:00 Operator 選預設
`);
  assert.deepEqual(lines(probe()), [
    'GATE G8 #31 consolidated 重派後仍有 findings',
    'GATE_MALFORMED G8 - status：resolved 2026-10-30T19:21:18+08:00 Operator 選預設',
  ]);
});

// #453 第 2 項（#367 Spec review (c)）：openGates 讀 `- hold：` 只認 `#<n>`，手寫成 `- hold：320` 或 `- hold：#320（等 G28）`
// 會被靜默忽略，Probe 又印回 STAGEABLE 320（#367 修掉的錯）。有 hold 欄卻解析不出號碼時印 GATE_MALFORMED 指出那一行。
test('段落 gate 的 hold 欄解析不出號碼時印 GATE_MALFORMED', t => {
  const { pilot, probe } = fixture(t);
  const gate = (id, hold) => `## ${id} #320 等人決定\n- Issue：#320\n- question：選哪個？\n- parked：batch 320 的 Stage\n${hold}\n- opened：2026-11-18T11:00:00+08:00\n\n`;
  writeFileSync(join(pilot, 'gates.md'), `# Gates\n\n${gate('G28', '- hold：320')}${gate('G29', '- hold：#320（等 G28）')}${gate('G30', '- hold：#320')}`);
  assert.deepEqual(lines(probe()), [
    'GATE G28 #320 等人決定',
    'GATE_MALFORMED G28 - hold：320',
    'GATE G29 #320 等人決定',
    'GATE_MALFORMED G29 - hold：#320（等 G28）',
    'GATE G30 #320 等人決定',
  ]);
});

// review 第一、二輪：標記只認最後一個 `source` 欄之後的 `applied`／`declined`，請求內文提到這兩個字（連同 source）不算已處理。
test('請求內文出現 applied 但沒有標記時仍是開著的', t => {
  const { pilot, probe } = fixture(t);
  writeFileSync(join(pilot, 'requests.md'), `2026-10-30T18:00:00+08:00  request: 撤回昨天 applied 的 preferences   source ad
2026-10-30T18:01:00+08:00  request: 刪掉 source 表裡 declined 的那幾列  source ae
`);
  assert.deepEqual(lines(probe()), [
    'REQUEST 2026-10-30T18:00:00+08:00  request: 撤回昨天 applied 的 preferences   source ad',
    'REQUEST 2026-10-30T18:01:00+08:00  request: 刪掉 source 表裡 declined 的那幾列  source ae',
  ]);
});

// checkpoint 的 started、stuck-after 寫壞時算不出是否卡住，不能默默印 RUNNING NaN 或退回 90 分鐘。
test('started 或 stuck-after 解析不了時印 STUCK checkpoint', t => {
  const { batch, probe } = fixture(t, { screens: { term_1: { status: 'running', tail: ['❯'] }, term_2: { status: 'running', tail: ['❯'] } } });
  batch('1-2', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 1, started: '17:31' }, { n: 2, stuckAfter: '2h' }]);
  const out = lines(probe());
  assert.ok(out.includes('WORKER 1 STUCK checkpoint started 17:31'), out.join('\n'));
  assert.ok(out.includes('WORKER 2 STUCK checkpoint stuck-after 2h'), out.join('\n'));
});

// 沒有 ORCA_CLI_COMMAND 時主 checkout、gate 等與 Orca 無關的檢查照跑，只有 running 成員讀不到。
test('沒有 ORCA_CLI_COMMAND 時其他檢查照跑，running 成員印 STUCK no-orca', t => {
  const { repo, pilot, batch, probeEnv } = fixture(t);
  writeFileSync(join(pilot, 'hold'), '');
  batch('23', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 23 }]);
  const result = spawnSync('node', [script, repo], { encoding: 'utf8', env: Object.fromEntries(Object.entries(probeEnv).filter(([key]) => key !== 'ORCA_CLI_COMMAND')) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['HOLD', 'WORKER 23 STUCK no-orca']);
});

// coordinator 讀主 checkout 的 adapter，pilot/integration 上的版本比較新時會照過時的規則 stage。
// issue-run.md 與它 Pilot 段連到的檔案 都比；只有 integration 有也算，兩邊相同或沒有 pilot/integration 時不印。
// review 第一輪：main 自己改了 adapter、integration 還沒跟上時，integration 的版本比較舊，不印（否則 coordinator 會改讀舊規則）。
const PILOT_SECTION = '# adapter\n\n## Pilot\n\n設定整份在 [pilot-rules.md](pilot-rules.md)。\n';
// ADAPTER_AHEAD 行：檔名、改動的條目名稱，與讀整合分支那份的指令（#357）：存進 `.scratch/pilot/adapter/<檔名>` 再 Read，
// 不直接印到輸出（#333：`git show` 印 35 KB、67 KB，被存檔後又進 context 一次）；遠端 ref 先 fetch。
const aheadLine = (repo, path, names = '', ref = 'pilot/integration', fetch = '') =>
  `ADAPTER_AHEAD ${path}${names && ` ${names}`} ｜ mkdir -p ${repo}/.scratch/pilot/adapter && ${fetch && `git -C ${repo} fetch ${fetch} && `}` +
  `git -C ${repo} show ${ref}:${path} > ${repo}/.scratch/pilot/adapter/${path.slice(path.lastIndexOf('/') + 1)}`;

test('pilot/integration 的 adapter 比 main 新時印 ADAPTER_AHEAD <檔案>', t => {
  const { repo, git, probe } = fixture(t);
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  commit({ 'docs/agents/issue-run.md': '# adapter\n' }, 'adapter');
  assert.equal(rest(probe()), '');
  git('branch', 'pilot/integration');
  assert.equal(rest(probe()), '');

  git('switch', '-q', 'pilot/integration');
  commit({ 'docs/agents/issue-run.md': PILOT_SECTION + '- Stage worktree\n', 'docs/agents/pilot-rules.md': '# pilot\n' }, 'newer adapter');
  git('switch', '-q', 'main');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), [aheadLine(repo, 'docs/agents/issue-run.md'), aheadLine(repo, 'docs/agents/pilot-rules.md')]);

  // main 跟上 integration 之後只剩 integration 新改的 pilot-rules.md。
  git('merge', '-q', '--ff-only', 'pilot/integration');
  git('switch', '-q', 'pilot/integration');
  commit({ 'docs/agents/pilot-rules.md': '# pilot\n- Probe\n' }, 'newer pilot');
  git('switch', '-q', 'main');
  assert.deepEqual(lines(probe()), [aheadLine(repo, 'docs/agents/pilot-rules.md')]);

  // main 直接合入新的 issue-run.md：integration 那份比較舊，不印。
  commit({ 'docs/agents/issue-run.md': PILOT_SECTION + '- Push gate\n' }, 'main adapter');
  assert.deepEqual(lines(probe()), [aheadLine(repo, 'docs/agents/pilot-rules.md')]);

  // review 第二輪：integration 刪掉的檔讀不到（`git show pilot/integration:<檔案>` 會失敗），不印。
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', 'pilot/integration');
  git('switch', '-q', 'pilot/integration');
  git('merge', '-q', '--ff-only', 'main');
  git('rm', '-q', 'docs/agents/pilot-rules.md');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'drop pilot');
  git('switch', '-q', 'main');
  assert.equal(rest(probe()), '');
});

test('沒有本機 main 時不比 adapter，其他檢查照跑', t => {
  const { repo, git, probe } = fixture(t);
  git('switch', '-q', '-c', 'pilot/integration');
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n');
  git('add', 'docs/agents/issue-run.md');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'adapter');
  git('branch', '-q', '-D', 'main');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['NOT_MAIN pilot/integration']);
});

// `moved` 的成員已經移到別的 batch（如 batch-21-27 的 #27），不再擋這個 batch；Claude Code 的結果 bullet 也可能是 `⏺`。
test('moved 成員不擋 STAGEABLE，⏺ 開頭的結果行也讀得到', t => {
  const { batch, probe } = fixture(t, { screens: { term_21: { status: 'running', tail: [`⏺ DONE 21 ${SHA}`] } } });
  batch('21-27', 'dispatched 2026-10-30T15:06:42+08:00', [{ n: 21 }, { n: 27, state: 'moved', candidate: '→ batch-27' }]);
  const out = lines(probe());
  assert.ok(out.includes(`WORKER 21 DONE ${SHA}`), out.join('\n'));
  assert.ok(out.includes('STAGEABLE 21-27'), out.join('\n'));
});

// adapter 的 Stage 條目把移走的成員寫成 `moved batch-<n>`；只認全等的 `moved` 時，batch-126-128 剩下 done 的 #128 一直不是 STAGEABLE。
test('moved batch-<n> 的成員同樣不擋 STAGEABLE', t => {
  const { batch, probe } = fixture(t);
  batch('126-128', 'dispatched 2026-10-31T09:07:00+08:00', [{ n: 126, state: 'moved batch-126' }, { n: 128, state: 'done', candidate: SHA }]);
  const out = lines(probe());
  assert.ok(out.includes('STAGEABLE 126-128'), out.join('\n'));
});

// #357（#330 第 4 項）：batch 151 的 #151 stop、#235 done，舊判斷印 `MOVE 151 151`，照做 `pilot-batch.mjs move 151 151` 得 `STOP 151 same-batch`；
// 改 `move 151 235` 才能 stage。沒 done 的成員裡有 batch key 那張時，改列可以移走的 done 成員。batch 383 的 #383 stop、#389 done 是第二組（investing retro 1119b）。
test('沒 done 的成員就是 batch key 時印 MOVE <key> <done 成員…>，不印走不通的 MOVE <key> <key>', t => {
  const { batch, probe } = fixture(t, { screens: { term_389: { status: 'running', tail: [`DONE 389 ${SHA}`] } } });
  batch('151', 'dispatched 2026-11-16T10:00:00+08:00', [{ n: 151, state: 'stop' }, { n: 235, state: 'done', candidate: SHA }]);
  batch('383', 'dispatched 2026-11-19T10:00:00+08:00', [{ n: 383, state: 'stop' }, { n: 389 }]);
  batch('400', 'dispatched 2026-11-19T10:00:00+08:00', [{ n: 400, state: 'stop' }, { n: 401, state: 'parked after #9' }, { n: 402, state: 'done', candidate: SHA }, { n: 403, state: 'done', candidate: SHA }]);
  const out = lines(probe());
  assert.ok(out.includes('MOVE 151 235'), out.join('\n'));
  assert.ok(out.includes('MOVE 383 389'), out.join('\n'));
  assert.ok(out.includes('MOVE 400 402 403'), out.join('\n'));
  assert.ok(!out.some(line => /^MOVE (151 151|383 383|400 400)\b/.test(line)), out.join('\n'));
});

// #163：batch-131 只剩一個 stop 成員，舊判斷印 STAGEABLE 131，照跑 pilot-land 只得到 `STOP member 131 stop`。
test('只有 stop 成員的 batch 不印 STAGEABLE，改印 PARKED <key> <n…>', t => {
  const { batch, probe } = fixture(t);
  batch('131', 'dispatched 2026-10-31T13:49:54+08:00', [{ n: 131, state: 'stop' }]);
  const out = lines(probe());
  assert.ok(!out.includes('STAGEABLE 131'), out.join('\n'));
  assert.ok(out.includes('PARKED 131 131'), out.join('\n'));
});

// #163：#94 與 #123 改同一列，#94 暫緩到 #123 合入；#123 所在的 batch closed 之後才印 UNPARK，#123 被移走的舊 batch 關了不算。
test('parked after #m 的成員在 #m 以 done 留在 closed 的 batch 後印 UNPARK <n>', t => {
  const { batch, probe } = fixture(t);
  batch('94', 'dispatched 2026-10-31T13:57:05+08:00', [{ n: 94, state: 'parked after #123', candidate: SHA }]);
  batch('88', 'dispatched 2026-10-31T13:57:05+08:00', [{ n: 88, state: 'parked after #124', candidate: SHA }]);
  batch('123-131', 'closed moved', [{ n: 123, state: 'moved batch-123' }, { n: 131, state: 'moved batch-131' }]);
  batch('123', 'closed', [{ n: 123, state: 'done', candidate: SHA }]);
  batch('124', 'dispatched 2026-10-31T13:57:05+08:00', [{ n: 124, state: 'done', candidate: SHA }]);
  // review：#125 的 batch 關了卻沒合入（stop），不算 #125 合入。
  batch('77', 'dispatched 2026-10-31T13:57:05+08:00', [{ n: 77, state: 'parked after #125', candidate: SHA }]);
  batch('125', 'closed not dispatchable', [{ n: 125, state: 'stop' }]);
  const out = lines(probe());
  assert.ok(!out.includes('UNPARK 77'), out.join('\n'));
  assert.ok(out.includes('PARKED 94 94'), out.join('\n'));
  assert.ok(out.includes('UNPARK 94'), out.join('\n'));
  assert.ok(!out.includes('UNPARK 88'), out.join('\n'));
});

// #482：原因是要 fresh 重派的成員，UNPARK 之後 unpark、stage 必然撞同一個整合衝突（#361、#356）；fresh 標記的成員改印 UNPARK_FRESH。
test('parked after #m fresh 的成員在 #m 合入後印 UNPARK_FRESH <n>，不印 UNPARK <n>', t => {
  const { batch, probe } = fixture(t);
  batch('361', 'dispatched 2026-11-20T10:00:00+08:00', [{ n: 361, state: 'parked after #123 fresh', candidate: SHA }]);
  batch('362', 'dispatched 2026-11-20T10:00:00+08:00', [{ n: 362, state: 'parked after #124 fresh', candidate: SHA }]);
  batch('123', 'closed', [{ n: 123, state: 'done', candidate: SHA }]);
  const out = lines(probe());
  assert.ok(out.includes('UNPARK_FRESH 361'), out.join('\n'));
  assert.ok(!out.includes('UNPARK 361'), out.join('\n'));
  assert.ok(!out.some(line => / 362$/.test(line) && /^UNPARK/.test(line)), out.join('\n'));
});

// 整合分支與主分支是專案的值：由參數傳入，預設 pilot/integration 與 main。
test('--integration、--main 換掉整合分支與主分支', t => {
  const { repo, git, pilot, probe } = fixture(t);
  const commit = (path, text, message) => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
    git('add', path);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('branch', '-q', '-m', 'trunk');
  git('switch', '-q', '-c', 'feature-int');
  const staged = commit('docs/agents/issue-run.md', PILOT_SECTION, 'adapter');
  git('switch', '-q', 'trunk');
  writeFileSync(join(pilot, 'batch-5.md'), `# batch 5\ncurrent: merged ${staged}\nintegration: feature-int @ 1234567\n\n`
    + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n'
    + `| 5 | issue/5-x | /w/issue-5 | term_5 | ${ago(5)} | 90m | done | abc1234 |\nregression: ${staged} exit 0\n`);
  git('push', '-q', 'origin', 'trunk');
  assert.deepEqual(lines(probe()), ['NOT_MAIN trunk', 'NOT_IN_MAIN 5 tip none']);
  assert.deepEqual(lines(probe({ args: ['--integration', 'feature-int', '--main', 'trunk'] })),
    [aheadLine(repo, 'docs/agents/issue-run.md', '', 'feature-int'), 'RESUME_PUSH 5']);
});

test('參數錯誤時 exit 2', t => {
  const { probe } = fixture(t);
  for (const args of [['--integration'], ['--bogus', 'x'], ['constructor', 'x'], ['--toString', 'x'], ['--main', 'a', '--main', 'b'], ['--integration', '--main']]) {
    const result = probe({ args });
    assert.equal(result.status, 2, `${args.join(' ')}：${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /^用法：/);
  }
});

// Pilot 段指向的同目錄檔案才算 adapter；其他段落的連結（Tracker 的 issue-tracker.md）與其他目錄的契約、skill 不算。
test('ADAPTER_AHEAD 只比 adapter 與它 Pilot 段連到的同目錄檔案', t => {
  const { repo, git, probe } = fixture(t);
  const files = {
    'docs/agents/issue-run.md': '# adapter\n\n## Tracker\n\n[issue-tracker.md](issue-tracker.md)\n\n## Pilot\n\n見 [pilot-rules.md](./pilot-rules.md#probe)、[契約](../../skills/x/PILOT-STORE.md)。\n\n## Permissions\n\n[perms.md](perms.md)\n',
    'docs/agents/issue-tracker.md': 'v1\n', 'docs/agents/pilot-rules.md': 'v1\n', 'docs/agents/perms.md': 'v1\n', 'skills/x/PILOT-STORE.md': 'v1\n',
  };
  const commit = (changes, message) => {
    for (const [path, text] of Object.entries(changes)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  commit(files, 'adapter');
  git('switch', '-q', '-c', 'pilot/integration');
  commit(Object.fromEntries(Object.keys(files).filter(path => path !== 'docs/agents/issue-run.md').map(path => [path, 'v2\n'])), 'newer');
  git('switch', '-q', 'main');
  assert.deepEqual(lines(probe()), [aheadLine(repo, 'docs/agents/pilot-rules.md')]);
});

// #144：pilot.md 的 Close 條目單行約 3 KB，coordinator 讀整份 diff 被截斷。改動都在 `- **<名稱>.**` 條目裡時，檔名後面附
// 改動的條目名稱（依名稱排序、以 `,` 分隔，名稱可能有空格）；有任何條目以外的改動時省略名稱欄，表示要讀整份。
test('ADAPTER_AHEAD 附改動的條目名稱，有條目以外的改動時省略', t => {
  const { repo, git, probe } = fixture(t);
  const commit = (changes, message) => {
    for (const [path, text] of Object.entries(changes)) {
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  const rules = entries => `# pilot\n\n前言。\n\n${entries.join('\n\n')}\n`;
  const base = ['- **Stage.** v1', '- **Scripts ahead.** v1', '- **Close.** v1\n  續行 v1'];
  commit({ 'docs/agents/issue-run.md': PILOT_SECTION, 'docs/agents/pilot-rules.md': rules(base) }, 'adapter');
  git('branch', 'pilot/integration');
  const ahead = (entries, message) => {
    git('switch', '-q', 'pilot/integration');
    git('reset', '-q', '--hard', 'main');
    commit({ 'docs/agents/pilot-rules.md': entries }, message);
    git('switch', '-q', 'main');
    const result = probe();
    assert.equal(result.status, 0, result.stderr);
    return lines(result);
  };

  assert.deepEqual(ahead(rules(['- **Stage.** v2', base[1], '- **Close.** v1\n  續行 v2']), 'stage+close'),
    [aheadLine(repo, 'docs/agents/pilot-rules.md', 'Close,Stage')]);
  assert.deepEqual(ahead(rules([...base, '- **New entry.** v1']), 'new entry'),
    [aheadLine(repo, 'docs/agents/pilot-rules.md', 'New entry')]);
  // 刪掉的條目取改動前的名稱，整合分支那份讀不到。
  assert.deepEqual(ahead(rules([base[0], base[2]]), 'drop entry'), [aheadLine(repo, 'docs/agents/pilot-rules.md', 'Scripts ahead')]);
  assert.deepEqual(ahead(rules(base).replace('前言。', '前言 v2。'), 'prose'), [aheadLine(repo, 'docs/agents/pilot-rules.md')]);
  assert.deepEqual(ahead(rules(['- **Stage.** v2', ...base.slice(1)]).replace('前言。', '前言 v2。'), 'mixed'),
    [aheadLine(repo, 'docs/agents/pilot-rules.md')]);
});

// #537：主 checkout 有一條未提交、缺 `Bash(...)` 外層的放行規則，probe 每輪只印 DIRTY，新開的 Claude 卡在 Settings Warning 對話框。
test('.claude/settings.json 的規則格式錯或 JSON 壞掉時印 SETTINGS_INVALID；全部合格不印（#537）', t => {
  const { repo, probe } = fixture(t);
  mkdirSync(join(repo, '.claude'), { recursive: true });
  const settings = allow => writeFileSync(join(repo, '.claude/settings.json'), JSON.stringify({ permissions: { allow, deny: ['Bash(rm -rf /)'] } }));
  const invalid = () => lines(probe()).filter(line => line.startsWith('SETTINGS_INVALID'));
  settings(['Bash(node scripts/gh-tracker.mjs:*)', 'Read', 'mcp__orca__x']);
  assert.deepEqual(invalid(), []);
  settings(['Bash(node scripts/gh-tracker.mjs:*)', 'gh issue close -R acme/app']);
  assert.deepEqual(invalid(), ['SETTINGS_INVALID .claude/settings.json allow[1] "gh issue close -R acme/app"']);
  writeFileSync(join(repo, '.claude/settings.local.json'), '{ "permissions": ');
  assert.equal(invalid().filter(line => line.startsWith('SETTINGS_INVALID .claude/settings.local.json json ')).length, 1);
});

// #544：main 暫停期間每輪都印 ADAPTER_AHEAD 加 21 個條目（相對 main 的差異），coordinator 得手動 cmp 已存的 `.scratch/pilot/adapter/*.md`
// 才知道只改了一條。已存副本等於整合分支那份時印 ADAPTER_AHEAD_SEEN；不同時名稱欄只列相對已存副本變動的條目。
test('ADAPTER_AHEAD 比對已存副本：相同印 ADAPTER_AHEAD_SEEN，不同只列相對副本的條目（#544）', t => {
  const { repo, git, probe } = fixture(t);
  const commit = (changes, message) => {
    for (const [path, text] of Object.entries(changes)) {
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  const rules = entries => `# pilot\n\n前言。\n\n${entries.join('\n\n')}\n`;
  commit({ 'docs/agents/issue-run.md': PILOT_SECTION, 'docs/agents/pilot-rules.md': rules(['- **Stage.** v1', '- **Watch.** v1', '- **Close.** v1']) }, 'adapter');
  git('branch', 'pilot/integration');
  git('switch', '-q', 'pilot/integration');
  const v2 = rules(['- **Stage.** v2', '- **Watch.** v2', '- **Close.** v2']);
  commit({ 'docs/agents/pilot-rules.md': v2 }, 'three entries');
  git('switch', '-q', 'main');
  const ahead = () => lines(probe()).filter(line => line.startsWith('ADAPTER_AHEAD'));
  // 還沒存過：照舊相對 main 列三條。
  assert.deepEqual(ahead(), [aheadLine(repo, 'docs/agents/pilot-rules.md', 'Close,Stage,Watch')]);
  // 照指令存過之後：已讀過，只印 SEEN。
  const saved = join(repo, '.scratch/pilot/adapter/pilot-rules.md');
  mkdirSync(join(saved, '..'), { recursive: true });
  writeFileSync(saved, v2);
  assert.deepEqual(ahead(), ['ADAPTER_AHEAD_SEEN docs/agents/pilot-rules.md']);
  // 整合分支再改一條：只列相對已存副本變動的 Watch。
  git('switch', '-q', 'pilot/integration');
  commit({ 'docs/agents/pilot-rules.md': rules(['- **Stage.** v2', '- **Watch.** v3', '- **Close.** v2']) }, 'watch');
  git('switch', '-q', 'main');
  assert.deepEqual(ahead(), [aheadLine(repo, 'docs/agents/pilot-rules.md', 'Watch')]);
  // 條目以外也變了：省略名稱欄。
  git('switch', '-q', 'pilot/integration');
  commit({ 'docs/agents/pilot-rules.md': rules(['- **Stage.** v2', '- **Watch.** v3', '- **Close.** v2']).replace('前言。', '前言 v2。') }, 'prose');
  git('switch', '-q', 'main');
  assert.deepEqual(ahead(), [aheadLine(repo, 'docs/agents/pilot-rules.md')]);
});

// #357（#325 第 3 項）：investing 每輪都印 `ADAPTER_AHEAD docs/agents/issue-run.md`，改的卻是 Review、Permissions 段；coordinator 用整檔
// `git diff` 讀，輸出 43.9 KB／51 KB。issue-run.md 只在 `## Pilot` 段變動時印，每行附 `git -C <主 checkout> show <整合分支>:<檔案>` 的讀取提示。
test('issue-run.md 只有 Pilot 段以外變動時不印 ADAPTER_AHEAD；Pilot 段變動時印，並附 git show 的讀取提示', t => {
  const { repo, git, probe } = fixture(t);
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  const adapter = ({ review = 'v1', pilot = 'v1', permissions = 'v1' }) =>
    `# adapter\n\n## Review\n\nreview ${review}\n\n## Pilot\n\npilot ${pilot}，見 [pilot-rules.md](pilot-rules.md)。\n\n## Permissions\n\nperms ${permissions}\n`;
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), adapter({}));
  writeFileSync(join(repo, 'docs/agents/pilot-rules.md'), '# pilot\n\n- **Stage.** v1\n\n- **Push gate.** v1\n');
  git('add', 'docs');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'adapter');
  git('branch', 'pilot/integration');
  const ahead = files => {
    git('switch', '-q', 'pilot/integration');
    git('reset', '-q', '--hard', 'main');
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'ahead');
    git('switch', '-q', 'main');
    const result = probe();
    assert.equal(result.status, 0, result.stderr);
    return lines(result).filter(line => line.startsWith('ADAPTER_AHEAD'));
  };
  assert.deepEqual(ahead({ 'docs/agents/issue-run.md': adapter({ review: 'v2', permissions: 'v2' }) }), []);
  assert.deepEqual(ahead({ 'docs/agents/issue-run.md': adapter({ review: 'v2', pilot: 'v2' }) }),
    [aheadLine(repo, 'docs/agents/issue-run.md')]);
  assert.deepEqual(ahead({ 'docs/agents/pilot-rules.md': '# pilot\n\n- **Stage.** v2\n\n- **Push gate.** v2\n' }),
    [aheadLine(repo, 'docs/agents/pilot-rules.md', 'Push gate,Stage')]);
});

// #333：investing 的 adapter 規定讀 `origin/develop`，本機 `develop` 落後 origin 9 個 commit；probe 比本機分支就讀到舊 adapter。
// adapter 的 Pilot 條目 **Adapter ref.** 宣告遠端 ref 時，probe 比那個 ref，指令先 `git fetch <remote> <branch>` 再 show 存檔；印出的指令可以直接跑。
test('Pilot 段宣告 Adapter ref 為遠端 ref 時，ADAPTER_AHEAD 比那個 ref，指令含 fetch＋show 存檔', t => {
  const { repo, git, probe } = fixture(t);
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  const rules = stage => `# pilot\n\n- **Adapter ref.** \`origin/develop\`：本機 develop 會落後。\n\n- **Stage.** ${stage}\n`;
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), PILOT_SECTION);
  writeFileSync(join(repo, 'docs/agents/pilot-rules.md'), rules('v1'));
  git('add', 'docs');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'adapter');
  git('push', '-q', 'origin', 'main');
  git('switch', '-q', '-c', 'develop');
  writeFileSync(join(repo, 'docs/agents/pilot-rules.md'), rules('v2'));
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'newer');
  git('push', '-q', 'origin', 'develop');
  git('switch', '-q', 'main');
  // 本機 develop 落後 origin/develop：比本機分支會讀不到新版。追蹤 ref 也停在舊版（別台機器 push 之後還沒 fetch），probe 要自己 fetch（review P2）。
  git('branch', '-f', 'develop', 'main');
  git('update-ref', 'refs/remotes/origin/develop', 'main');
  const result = probe({ args: ['--integration', 'develop'] });
  assert.equal(result.status, 0, result.stderr);
  const line = aheadLine(repo, 'docs/agents/pilot-rules.md', 'Stage', 'origin/develop', 'origin develop');
  assert.deepEqual(lines(result).filter(l => l.startsWith('ADAPTER_AHEAD')), [line]);
  // ` ｜ ` 之後的指令可以直接跑，存下的是 origin/develop 那份。
  const run = spawnSync(...noDesktop('sh', ['-c', line.split(' ｜ ')[1]]), { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(repo, '.scratch/pilot/adapter/pilot-rules.md'), 'utf8'), rules('v2'));
  // fetch 失敗：印 FETCH_FAILED adapter-ref，照上次 fetch 的 ref 比（review-only 輪 P3）。
  git('remote', 'set-url', 'origin', join(repo, 'missing.git'));
  const failed = lines(probe({ args: ['--integration', 'develop'] }));
  assert.ok(failed.some(l => l.startsWith('FETCH_FAILED adapter-ref ')), failed.join('\n'));
  // 上面的指令已把那份存檔，所以照上次 fetch 的 ref 比的結果是已讀過（#544）。
  assert.ok(failed.includes('ADAPTER_AHEAD_SEEN docs/agents/pilot-rules.md'), failed.join('\n'));
});

// #77：coordinator 拿 probe 的 WORKER 行手寫 sed 改成員列，表頭或空的 candidate 欄一變就靜默沒寫進去。
// `--apply` 照 PILOT-STORE.md 把 DONE 寫成 `done` 與 SHA、STOP 寫成 `stop`；stdout 與不帶 `--apply` 時相同，其他行一個 byte 都不動。
test('--apply 把 DONE、STOP 寫回成員列的 state 與 candidate，其他行不變', t => {
  const { batch, pilot, probe } = fixture(t, { screens: {
    term_23: { status: 'running', tail: [`DONE 23 ${SHA}`] },
    term_46: { status: 'running', tail: ['STOP 46 findings after two review cycles'] },
    term_50: { status: 'running', tail: ['❯'] },
  } });
  batch('23-46-50', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 23 }, { n: 46 }, { n: 50 }, { n: 51, state: 'done', candidate: 'abc1234' }]);
  const file = join(pilot, 'batch-23-46-50.md');
  const before = readFileSync(file, 'utf8');
  const plain = probe();
  assert.equal(readFileSync(file, 'utf8'), before, '不帶 --apply 時不寫檔');
  const applied = probe({ args: ['--apply'] });
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(lines(applied).filter(line => !/^WORKER 50 RUNNING/.test(line)), lines(plain).filter(line => !/^WORKER 50 RUNNING/.test(line)));
  const [old, now] = [before, readFileSync(file, 'utf8')].map(text => text.split('\n'));
  assert.equal(now.length, old.length);
  const changed = now.map((line, i) => [old[i], line]).filter(([a, b]) => a !== b);
  const row23 = old.find(line => line.startsWith('| 23 |'));
  const row46 = old.find(line => line.startsWith('| 46 |'));
  assert.deepEqual(changed, [
    [row23, row23.replace(/\| running \| +\|$/, `| done | ${SHA} |`)],
    // STOP 的 candidate 欄原樣保留（fixture 的空欄是兩個空白）。
    [row46, row46.replace('| running |', '| stop |')],
  ]);
  // 寫回之後再跑一次：成員已不是 running，不再讀 terminal，也不再改檔。
  const again = probe({ args: ['--apply'] });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(line => line.startsWith('| 23 |'))[0], row23.replace(/\| running \| +\|$/, `| done | ${SHA} |`));
});

// coordinator 的 retro：sed 沒對到成員列時沒有輸出也沒報錯。`--apply` 寫不回去時印出是哪一列，exit 1。
test('--apply 對不到唯一的成員列時印 APPLY_MISS 並 exit 1', t => {
  const { batch, pilot, probe } = fixture(t, { screens: { term_23: { status: 'running', tail: [`DONE 23 ${SHA}`] } } });
  batch('23', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 23 }, { n: 23 }]);
  const file = join(pilot, 'batch-23.md');
  const before = readFileSync(file, 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(lines(result).includes(`WORKER 23 DONE ${SHA}`), result.stdout);
  assert.ok(lines(result).includes('APPLY_MISS 23 23 rows 2'), result.stdout);
  assert.equal(readFileSync(file, 'utf8'), before);
});

// coordinator 的 retro：Push gate 印 LANDED 之後沒有指令把 `current: merged` 改成 `pushed`。
// `--apply` 看到 merged 的 batch 已在 origin/<主分支>（IN_MAIN）時寫成 `pushed <sha>`，後面的附註照留；pushed 的 batch 不動。
test('--apply 把已進 origin/main 的 merged batch 寫成 pushed <sha>', t => {
  const { batch, pilot, probe, git } = fixture(t);
  git('switch', '-q', '-c', 'pilot/integration');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'staged');
  const staged = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  git('push', '-q', 'origin', `${staged}:main`);
  batch('11', `merged ${staged} PR #9`, [{ n: 11, state: 'done', candidate: 'abc1234' }]);
  batch('12', `pushed ${staged}`, [{ n: 12, state: 'done', candidate: 'abc1234' }]);
  const [file11, file12] = ['11', '12'].map(key => join(pilot, `batch-${key}.md`));
  const [before11, before12] = [file11, file12].map(file => readFileSync(file, 'utf8'));
  assert.ok(lines(probe()).includes('IN_MAIN 11'));
  assert.equal(readFileSync(file11, 'utf8'), before11, '不帶 --apply 時不寫檔');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['IN_MAIN 11', 'IN_MAIN 12']);
  assert.equal(readFileSync(file11, 'utf8'), before11.replace(`current: merged ${staged} PR #9`, `current: pushed ${staged} PR #9`));
  assert.equal(readFileSync(file12, 'utf8'), before12);
});

// issue-pilot 要 status.md 從存檔重產、不手寫，adapter 卻沒有指令（#77）。`--status` 寫出每個沒關的 batch 與成員、
// 開著的 gate（已解除的不列）與 request、主分支與整合分支的 SHA；stdout 照舊。
test('--status 從存檔與 git 重產 status.md，只列開著的 gate 與沒關的 batch', t => {
  const { batch, pilot, probe, git } = fixture(t, { screens: { term_77: { status: 'running', tail: [`DONE 77 ${SHA}`] } } });
  git('branch', 'pilot/integration');
  const main = git('rev-parse', 'HEAD');
  writeFileSync(join(pilot, 'coordinator'), `pid 42   loop yes   since ${ago(60)}   name ron-x-1\n`);
  writeFileSync(join(pilot, 'gates.md'), `# Gates

| id | Issue | question | options | default | parks | opened | status |
|---|---|---|---|---|---|---|---|
| G1 | #9 | 試跑誰指定？ | (a)｜(b) | (b) | #10 | ${ago(300)} | resolved ${ago(200)} 選 (b) |
| G2 | #12 | 要不要拆？ | 拆｜不拆 | 拆 | #12 | ${ago(95)} | open |

## G3 已解除的段落 gate
- Issue：#38
- opened：${ago(30)}
- resolved ${ago(10)} 選預設

## G5 段落 gate
- Issue：#44
- opened：${ago(20)}
`);
  writeFileSync(join(pilot, 'requests.md'), `2026-10-30T16:54:31+08:00   request: 已處理   source ab   applied 2026-10-30T17:00:43+08:00
2026-10-30T17:26:01+08:00   hold 到 #27 合入   source ad
`);
  batch('77-124', 'dispatched 2026-10-31T11:32:03+08:00', [{ n: 77 }, { n: 124, state: 'stop' }]);
  batch('8', 'closed 2026-10-30T13:38:21+08:00', [{ n: 8, state: 'done', candidate: 'abc1234' }]);
  const plain = lines(probe());
  const result = probe({ args: ['--status', '--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), plain);
  const status = readFileSync(join(pilot, 'status.md'), 'utf8');
  assert.match(status, /^# pilot status（\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d，coordinator ron-x-1）\n/);
  assert.match(status, /^- batch 77-124：dispatched 2026-10-31T11:32:03\+08:00$/m);
  // --apply 先寫回，status.md 讀到的是寫回之後的 state。
  assert.match(status, new RegExp(`^  - #77 done ${SHA.slice(0, 7)}$`, 'm'));
  assert.match(status, /^ {2}- #124 stop$/m);
  assert.doesNotMatch(status, /batch 8\b/);
  assert.match(status, /^- gate G2 #12 要不要拆？（開了 1h3\dm）$/m);
  assert.match(status, /^- gate G5 #44 段落 gate（開了 \d+m）$/m);
  assert.doesNotMatch(status, /G1|G3/);
  assert.match(status, /^- request 2026-10-30T17:26:01\+08:00   hold 到 #27 合入   source ad$/m);
  assert.doesNotMatch(status, /已處理/);
  for (const ref of ['origin/main', 'main', 'pilot/integration']) assert.match(status, new RegExp(`^- ${ref} ${main.slice(0, 7)}$`, 'm'));
});

// #191：`--status` 只寫 `staged <sha>`，看不出 Regression 沒過。batch 那行附最後一行 regression 的 SHA 前 7 碼與 exit；
// staged 而沒有 regression 行時寫 `regression none`，其他狀態沒有就不附。
test('--status 的 batch 行附最後一次 regression 的結果', t => {
  const { batch, pilot, probe } = fixture(t);
  const staged = 'd4a2f71' + '0'.repeat(33);
  batch('94', `staged ${staged} onto bb1f9d6`, [{ n: 94, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-94.md'), readFileSync(join(pilot, 'batch-94.md'), 'utf8') + `regression: 0b8077b exit 1\nregression: ${staged} exit 1\n`);
  batch('95', `staged ${staged} onto bb1f9d6`, [{ n: 95, state: 'done', candidate: 'abc1234' }]);
  batch('96', `merged ${staged}`, [{ n: 96, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-96.md'), readFileSync(join(pilot, 'batch-96.md'), 'utf8') + `regression: ${staged} bin/check\n`);
  batch('97', 'dispatched 2026-10-31T11:32:03+08:00', [{ n: 97, state: 'done', candidate: 'abc1234' }]);
  const result = probe({ args: ['--status'] });
  assert.equal(result.status, 0, result.stderr);
  const status = readFileSync(join(pilot, 'status.md'), 'utf8');
  assert.match(status, new RegExp(`^- batch 94：staged ${staged} onto bb1f9d6，regression d4a2f71 exit 1$`, 'm'));
  assert.match(status, new RegExp(`^- batch 95：staged ${staged} onto bb1f9d6，regression none$`, 'm'));
  assert.match(status, new RegExp(`^- batch 96：merged ${staged}，regression d4a2f71 exit none$`, 'm'));
  assert.match(status, /^- batch 97：dispatched 2026-10-31T11:32:03\+08:00$/m);
});

test('--status 沒有 coordinator 檔、gate 與 batch 時照樣寫出', t => {
  const { pilot, probe } = fixture(t);
  const result = probe({ args: ['--status'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(rest(result), '');
  const status = readFileSync(join(pilot, 'status.md'), 'utf8');
  assert.match(status, /^# pilot status（[^，]+，coordinator \(none\)）\n/);
  assert.match(status, /^- 沒有開著的 batch$/m);
  assert.match(status, /^- pilot\/integration none$/m);
});

// 兩個成員都改了 adapter 同一個條目，做完才在 stage 衝突、整批重做（#123）。
const RULES = '# rules\n\n- **Handoff.** 交接。\n  1. 第一步\n\n- **Close.** 關單。\n\n- **Probe.** 對帳。\n';

/** 從 `from` 開 `issue/<n>-x`，寫入 `files`（路徑 → 內容），commit 後切回 main。 */
function memberBranch(repo, git, n, from, files) {
  git('switch', '-q', '-c', `issue/${n}-x`, from);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
    git('add', path);
  }
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', `#${n}`);
  git('switch', '-q', 'main');
}

function rulesFixture(t) {
  const f = fixture(t);
  mkdirSync(join(f.repo, 'docs'), { recursive: true });
  writeFileSync(join(f.repo, 'docs/rules.md'), RULES);
  f.git('add', 'docs/rules.md');
  f.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'rules');
  f.git('branch', 'pilot/integration');
  return f;
}

const overlapOf = result => result.stdout.split('\n').filter(line => line.startsWith('OVERLAP '));

test('兩個成員改到同一個條目時印 OVERLAP <n> <m> 1 files **<條目>.**，同一組只印一次；改不同條目不印', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  memberBranch(repo, git, 8, 'pilot/integration', { 'docs/rules.md': RULES.replace('交接。', '交接（#8）。').replace('第一步', '第一步（#8）') });
  memberBranch(repo, git, 9, 'pilot/integration', { 'docs/rules.md': RULES.replace('交接。', '交接（#9）。').replace('對帳。', '對帳（#9）。') });
  memberBranch(repo, git, 10, 'pilot/integration', { 'docs/rules.md': RULES.replace('關單。', '關單（#10）。') });
  batch('9-10', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 9, state: 'done', candidate: SHA }, { n: 10, state: 'done', candidate: SHA }]);
  batch('8', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 8, state: 'done', candidate: SHA }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(overlapOf(result), ['OVERLAP 8 9 1 files **Handoff.**']);
});

test('成員改的條目在整合分支上自它的 base 以來也改過時印 OVERLAP <n> integration', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  memberBranch(repo, git, 8, 'pilot/integration', { 'docs/rules.md': RULES.replace('關單。', '關單（#8）。'), 'tool.mjs': 'a\n' });
  git('switch', '-q', 'pilot/integration');
  writeFileSync(join(repo, 'docs/rules.md'), RULES.replace('關單。', '關單（整合）。').replace('對帳。', '對帳（整合）。'));
  writeFileSync(join(repo, 'tool.mjs'), 'b\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'integration moved');
  git('switch', '-q', 'main');
  batch('8', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 8, state: 'done', candidate: SHA }]);
  assert.deepEqual(overlapOf(probe()), ['OVERLAP 8 integration 2 files **Close.**']);
});

// #176：成員 base 較舊時，和整合分支重疊的每個檔各印一行，一輪幾十行，coordinator 只好整個濾掉 OVERLAP。
test('同一個成員和整合分支重疊 5 個檔時只印一行 OVERLAP <n> integration 5 files **<條目>.**', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  const others = ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs'];
  memberBranch(repo, git, 8, 'pilot/integration', {
    'docs/rules.md': RULES.replace('關單。', '關單（#8）。'),
    ...Object.fromEntries(others.map(path => [path, '#8\n'])),
  });
  git('switch', '-q', 'pilot/integration');
  writeFileSync(join(repo, 'docs/rules.md'), RULES.replace('關單。', '關單（整合）。'));
  for (const path of others) writeFileSync(join(repo, path), 'integration\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'integration moved');
  git('switch', '-q', 'main');
  batch('8', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 8, state: 'done', candidate: SHA }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(overlapOf(result), ['OVERLAP 8 integration 5 files **Close.**']);
});

test('兩個成員之間的重疊與各自和整合分支的重疊各印一行', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  memberBranch(repo, git, 8, 'pilot/integration', { 'docs/rules.md': RULES.replace('交接。', '交接（#8）。'), 'a.mjs': '#8\n', 'b.mjs': '#8\n' });
  memberBranch(repo, git, 9, 'pilot/integration', { 'docs/rules.md': RULES.replace('交接。', '交接（#9）。'), 'a.mjs': '#9\n', 'c.mjs': '#9\n' });
  git('switch', '-q', 'pilot/integration');
  writeFileSync(join(repo, 'b.mjs'), 'integration\n');
  writeFileSync(join(repo, 'c.mjs'), 'integration\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'integration moved');
  git('switch', '-q', 'main');
  batch('8-9', 'dispatched 2026-10-31T00:00:00+08:00', [8, 9].map(n => ({ n, state: 'done', candidate: SHA })));
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(overlapOf(result), ['OVERLAP 8 9 2 files **Handoff.**', 'OVERLAP 8 integration 1 files', 'OVERLAP 9 integration 1 files']);
});

test('條目外的改動算整個檔；closed batch、stop 成員、本機沒有分支的成員不比', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  memberBranch(repo, git, 8, 'pilot/integration', { 'docs/rules.md': RULES.replace('# rules', '# rules v2') });
  memberBranch(repo, git, 9, 'pilot/integration', { 'docs/rules.md': RULES.replace('對帳。', '對帳（#9）。') });
  memberBranch(repo, git, 10, 'pilot/integration', { 'docs/rules.md': RULES.replace('對帳。', '對帳（#10）。') });
  memberBranch(repo, git, 11, 'pilot/integration', { 'docs/rules.md': RULES.replace('對帳。', '對帳（#11）。') });
  batch('8-9', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 8 }, { n: 9, state: 'stop' }, { n: 12, state: 'done' }]);
  batch('10', 'closed 2026-10-31T00:00:00+08:00', [{ n: 10, state: 'done', candidate: SHA }]);
  batch('11', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 11, state: 'done', candidate: SHA }]);
  assert.deepEqual(overlapOf(probe()), ['OVERLAP 8 11 1 files']);
});

// review：git 是照改動的位置合併，不看條目名稱；在同一處各加一個新條目、或改到相鄰的行（中間沒有沒改的行）也會衝突。
test('在同一處各加新條目、或改到相鄰條目的相接行時，算在相接處的條目上', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  memberBranch(repo, git, 8, 'pilot/integration', { 'docs/rules.md': `${RULES}\n- **Eight.** 新的。\n` });
  memberBranch(repo, git, 9, 'pilot/integration', { 'docs/rules.md': `${RULES}\n- **Nine.** 新的。\n` });
  const tight = '# rules\n\n- **Handoff.** 交接。\n  1. 第一步\n- **Close.** 關單。\n';
  git('switch', '-q', '-c', 'tight', 'pilot/integration');
  writeFileSync(join(repo, 'docs/tight.md'), tight);
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'tight');
  git('switch', '-q', 'pilot/integration');
  git('merge', '-q', '--ff-only', 'tight');
  git('switch', '-q', 'main');
  memberBranch(repo, git, 10, 'pilot/integration', { 'docs/tight.md': tight.replace('第一步', '第一步（#10）') });
  memberBranch(repo, git, 11, 'pilot/integration', { 'docs/tight.md': tight.replace('關單。', '關單（#11）。') });
  batch('8-11', 'dispatched 2026-10-31T00:00:00+08:00', [8, 9, 10, 11].map(n => ({ n, state: 'done', candidate: SHA })));
  assert.deepEqual(overlapOf(probe()), ['OVERLAP 8 9 1 files **Probe.**', 'OVERLAP 10 11 1 files **Handoff.** **Close.**']);
});

// #376（#338 第 4 項）：Probe 對 326、345-398 印 STAGEABLE，stage 後兩批都 STOP conflict，衝突來自整合分支；OVERLAP 只說改到同一處，
// 要等 pilot-land 跑完才知道真的衝突。STAGEABLE 的 batch 以 lib/merge-tree.mjs 兩兩試合併 done 成員，也拿每個成員試合併整合分支。
const conflictOf = result => result.stdout.split('\n').filter(line => line.startsWith('CONFLICT '));

test('STAGEABLE 的 batch：done 成員兩兩衝突印 CONFLICT <key> <n> <m> <檔…>，和整合分支衝突印 CONFLICT <key> <n> integration <檔…>', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const at = (n, text) => `${lines.map((line, i) => (i === n - 1 ? `${line} ${text}` : line)).join('\n')}\n`;
  git('switch', '-q', 'pilot/integration');
  for (const path of ['tool.mjs', 'b.mjs', 'c.mjs']) writeFileSync(join(repo, path), `${lines.join('\n')}\n`);
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'files');
  git('switch', '-q', 'main');
  // #8、#9 改 tool.mjs 同一行 → 衝突；b.mjs 兩邊都改、隔得遠 → 合得起來（OVERLAP 會印，CONFLICT 不印）。
  memberBranch(repo, git, 8, 'pilot/integration', { 'tool.mjs': at(10, '#8'), 'b.mjs': at(2, '#8'), 'c.mjs': at(5, '#8') });
  memberBranch(repo, git, 9, 'pilot/integration', { 'tool.mjs': at(10, '#9'), 'b.mjs': at(28, '#9') });
  // 成員開出之後整合分支改了 c.mjs 同一行：#8 和整合分支衝突，#9 沒改 c.mjs。
  git('switch', '-q', 'pilot/integration');
  writeFileSync(join(repo, 'c.mjs'), at(5, 'integration'));
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'integration moved');
  git('switch', '-q', 'main');
  batch('8-9', 'dispatched 2026-10-31T00:00:00+08:00', [8, 9].map(n => ({ n, state: 'done', candidate: SHA })));
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.split('\n');
  assert.ok(out.includes('STAGEABLE 8-9'), result.stdout);
  assert.deepEqual(conflictOf(result), ['CONFLICT 8-9 8 9 tool.mjs', 'CONFLICT 8-9 8 integration c.mjs']);
  // CONFLICT 緊接在 STAGEABLE 之後。
  assert.equal(out[out.indexOf('STAGEABLE 8-9') + 1], 'CONFLICT 8-9 8 9 tool.mjs');
});

test('不是 STAGEABLE 的 batch（還有 running 成員）不試合併；成員都合得起來時不印 CONFLICT', t => {
  const { repo, git, batch, probe } = rulesFixture(t);
  memberBranch(repo, git, 8, 'pilot/integration', { 'tool.mjs': 'a\n' });
  memberBranch(repo, git, 9, 'pilot/integration', { 'tool.mjs': 'b\n' });
  memberBranch(repo, git, 10, 'pilot/integration', { 'x.mjs': 'x\n' });
  memberBranch(repo, git, 11, 'pilot/integration', { 'y.mjs': 'y\n' });
  batch('8-9', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 8, state: 'done', candidate: SHA }, { n: 9, state: 'running' }]);
  batch('10-11', 'dispatched 2026-10-31T00:00:00+08:00', [10, 11].map(n => ({ n, state: 'done', candidate: SHA })));
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split('\n').includes('STAGEABLE 10-11'), result.stdout);
  assert.deepEqual(conflictOf(result), []);
});

// 開單時依賴只寫在內文（「依賴 #87」）、沒建 blocked_by，Pool 只讀 blocked_by，會把兩組同時派出（#94）。
// createdAt 預設跟著號碼遞增（號碼越大越新），DEPS_PROSE last 以它比新舊（#228）。
const created = number => new Date(Date.UTC(2026, 0, 1) + number * 3600_000).toISOString();
const issue = (number, body, { labels = ['ready-for-agent'], blockedBy = [] } = {}) => ({
  number, body, createdAt: created(number),
  labels: { nodes: labels.map(name => ({ name })) },
  blockedBy: { nodes: blockedBy.map(n => (typeof n === 'number' ? { number: n, createdAt: created(n), repository: { nameWithOwner: 'acme/app' } } : n)) },
});

test('ready Issue 內文寫「依賴 #m」、#m 開著卻不在 blocked_by 時印 DEPS_PROSE <n> #m', t => {
  const before = issue(88, '依賴 #87（同一支腳本）。\n\n## 要做的事\n\n- 改 #12 提到的那段');
  const { probe, repo, ghLog } = fixture(t, { issues: [before, issue(87, '')] });
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['DEPS_PROSE 88 #87']);
  // gh 在主 checkout 裡跑，才會讀到那個 repo 的 Issue。
  assert.ok(readFileSync(ghLog, 'utf8').trim().split('\n').every(line => JSON.parse(line)[0] === repo));
});

test('補上 blocked_by 之後不印 DEPS_PROSE', t => {
  const after = issue(88, '依賴 #87（同一支腳本）。', { blockedBy: [87] });
  const { probe } = fixture(t, { issues: [after, issue(87, '')] });
  assert.equal(rest(probe()), '');
});

test('依賴的 Issue 已關閉、別的 repo 的同號單、不是 ready-for-agent 的 Issue 都不印', t => {
  const { probe } = fixture(t, { issues: [
    issue(56, '依賴 #55'),
    issue(57, '依賴 #87', { blockedBy: [{ number: 87, repository: { nameWithOwner: 'acme/other' } }] }),
    issue(58, '依賴 #87', { labels: ['needs-triage'] }),
    issue(87, ''),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 57 #87']);
});

// 實際的內文：「依賴：#58、#77」、「依賴 #58（註解）、#77（註解），兩者合入後再做」、「依賴 ①（#103）；提示沿用 #94 的實作」。
test('「依賴」到句末（。；，或換行）的每個 #m 都檢查，句子之後的 #m 與跨 repo 參照不算', t => {
  const { probe } = fixture(t, { issues: [
    issue(90, '依賴：#83（同一支腳本）、#84 和 ①（#85）兩者合入後再做；#86 另外處理。\n依賴 acme/other#87。', { blockedBy: [84] }),
    issue(83, ''), issue(84, ''), issue(85, ''), issue(86, ''), issue(87, ''),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 90 #83', 'DEPS_PROSE 90 #85']);
});

// review：「不依賴 #82」、逗號之後換了主詞（「另開子單，依賴本單與 #89」仍算，「依賴 #87，跟 #86 無關」的 #86 不算）、內文提到自己都不是缺的 blocked_by。
test('「不依賴」「無依賴」、逗號之後的 #m 與自己的號碼都不印', t => {
  const { probe } = fixture(t, { issues: [
    issue(91, '本單不依賴 #82；無依賴 #83。依賴 #84，跟 #85 無關。依賴 #91 的舊版。'),
    issue(82, ''), issue(83, ''), issue(84, ''), issue(85, ''),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 91 #84']);
});

// #206：retro 開的 #166、#176 只寫先後（「以它們為 blocker，最後做」「排在它之後」），沒建 blocked_by，#166 排進 ready 第二位。
const ISSUE_166 = 'pilot.md 正被 #131、#132、#134、#145、#94 修改，拆檔會和它們全部衝突：以它們為 blocker，最後做。';
const ISSUE_176 = '來源：#172 候選 3。`scripts/pilot-probe.mjs` 正被 #94 改，排在它之後。';

test('#166 原句：以「它們」為 blocker 的每個還開著的號碼都印，最後做沒號碼再印 last', t => {
  const { probe } = fixture(t, { issues: [
    issue(166, ISSUE_166),
    issue(131, ''), issue(132, ''), issue(134, ''), issue(94, ''),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 166 #131', 'DEPS_PROSE 166 #132', 'DEPS_PROSE 166 #134', 'DEPS_PROSE 166 #94', 'DEPS_PROSE 166 last ok']);
});

test('#176 原句「排在它之後」：單數的「它」沒號碼不印；「它們」「這些」才回指同一句前面的號碼', t => {
  const { probe } = fixture(t, { issues: [
    issue(176, ISSUE_176),
    issue(177, '#94、#172 都在改 probe，排在這些之後。'),
    issue(94, ''), issue(172, ''),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 177 #94', 'DEPS_PROSE 177 #172']);
});

test('「排在 #m 之後」「以 #m、#n 為 blocker」「等 #m 合入」都印，句子之外的號碼與否定不算', t => {
  const { probe } = fixture(t, { issues: [
    issue(60, '#61 也改這支，本單排在 #62 之後。\n以 #63、#64（同一條目）為 Blocker；#65 另開。\n先等 #66 合入再做，#67 無關。\n不必等 #68 合入，也不用排在 #69 之後。'),
    ...[61, 62, 63, 64, 65, 66, 67, 68, 69].map(n => issue(n, '')),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 60 #62', 'DEPS_PROSE 60 #63', 'DEPS_PROSE 60 #64', 'DEPS_PROSE 60 #66']);
});

test('「最後做」：同一小句有號碼、「不必／不要／無需最後做」不印 last，已有 blocked_by 照印', t => {
  const { probe } = fixture(t, { issues: [
    issue(70, '等 #71 合入，最後做 #72。'),
    issue(73, '這張最後做。', { blockedBy: [71] }),
    issue(74, '不必最後做；不要最後做；無需最後做。'),
    issue(71, ''), issue(72, ''),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 70 #71', 'DEPS_PROSE 73 last new #72 #74']);
});

// #228：判斷過 `last` 之後又開了新單（#221），blocked_by 沒掛它，coordinator 要從 Pool 的 blocked 桶才發現。
test('「最後做」：比 blocked_by 最新一張還新、開著的單印 last new，加進 blocked_by 後印 last ok', t => {
  const others = [issue(130, ''), issue(193, ''), issue(221, '')];
  const before = fixture(t, { issues: [issue(166, '以它們為 blocker，最後做。', { blockedBy: [193] }), ...others] });
  assert.deepEqual(lines(before.probe()), ['DEPS_PROSE 166 last new #221']);
  const after = fixture(t, { issues: [issue(166, '以它們為 blocker，最後做。', { blockedBy: [193, 221] }), ...others] });
  assert.deepEqual(lines(after.probe()), ['DEPS_PROSE 166 last ok']);
});

// review：新單自己已在等 #n 時，照 last new 再加 blocked_by 會成環。
test('「最後做」：比基準新、但 blocked_by 已有 #n 的單不列進 last new', t => {
  const { probe } = fixture(t, { issues: [issue(166, '最後做。', { blockedBy: [193] }), issue(193, ''), issue(240, '', { blockedBy: [166] })] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 166 last ok']);
});

test('「最後做」：blocked_by 空時以自己的 createdAt 為基準，retro-candidates、母單不算新單，別的 repo 的 blocker 不當基準', t => {
  const { probe } = fixture(t, { issues: [
    issue(80, '最後做。'),
    issue(79, ''), issue(81, ''), issue(82, '', { labels: ['retro-candidates'] }), issue(83, '', { labels: ['parent'] }),
    issue(90, '最後做。', { blockedBy: [{ number: 85, createdAt: created(85), repository: { nameWithOwner: 'acme/other' } }] }),
    issue(85, ''), issue(91, ''),
  ] });
  assert.deepEqual(lines(probe()), ['DEPS_PROSE 80 last new #81 #85 #90 #91', 'DEPS_PROSE 90 last new #91']);
});

test('gh 失敗時印 DEPS_PROSE_FAILED，其他檢查照跑', t => {
  const { probe, pilot } = fixture(t, { issues: null });
  writeFileSync(join(pilot, 'hold'), '');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['HOLD', 'DEPS_PROSE_FAILED gh repo view 失敗：HTTP 502: Bad Gateway']);
  assert.ok(result.stdout.split('\n').includes('POOL_FAILED gh repo view 失敗：HTTP 502: Bad Gateway'), result.stdout);
});

// #240：閒置輪原本另跑 issue-pool.mjs 才知道池子是空的；分桶與排序共用 issue-pool 的 pool()。
const poolOutput = result => result.stdout.split('\n').filter(line => /^POOL_/.test(line));

test('池子沒有 ready 單、也沒有 needs-triage 單時印 POOL_EMPTY', t => {
  const { probe } = fixture(t, { issues: [issue(5, '', { labels: ['needs-info'] }), issue(6, '', { labels: ['ready-for-human'] })] });
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(poolOutput(result), ['POOL_EMPTY']);
});

// #357（#325 第 4 項）：兩個 coordinator 的第一 tick 都印 POOL_EMPTY，issue-pool.mjs 卻列 13／9 張 needs-triage，idle 規則把喚醒拉到 1800／3600 秒。
test('沒有 ready 單但有 needs-triage 單時印 POOL_TRIAGE <n>...，略過開著的 batch 成員與 blocked、已認領的單；有 ready 單時照印 POOL_READY', t => {
  const triage = n => issue(n, '', { labels: ['needs-triage'] });
  const { probe, batch } = fixture(t, { screens: { term_9: { status: 'running', tail: ['❯'] } }, issues: [
    triage(12), triage(5), triage(9), issue(6, '', { labels: ['ready-for-human'] }),
    issue(7, '', { labels: ['needs-triage'], blockedBy: [{ number: 6, state: 'OPEN', createdAt: created(6), repository: { nameWithOwner: 'acme/app' } }] }),
    { ...triage(8), assignees: { nodes: [{ login: 'someone' }] }, comments: { nodes: [{ createdAt: new Date().toISOString() }] } },
  ] });
  batch('9', 'dispatched 2026-11-20T10:00:00+08:00', [{ n: 9 }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(poolOutput(result), ['POOL_TRIAGE 5 12']);
});

// #326：adapter 以 --skip-labels 宣告的 label（investing 的 `ci-report`）和 retro-candidates 一樣：不進 POOL_READY／POOL_TRIAGE，不算「最後做」的新單。
test('--skip-labels 的單不進 POOL_READY、POOL_TRIAGE，也不算「最後做」的新單；沒帶旗標時照算', t => {
  const { probe } = fixture(t, { issues: [
    issue(80, '最後做。'),
    issue(81, '', { labels: ['ci-report', 'ready-for-agent'] }),
    issue(82, '', { labels: ['ci-report', 'needs-triage'] }),
  ] });
  const skipped = probe({ args: ['--skip-labels', 'ci-report'] });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.deepEqual(lines(skipped), ['DEPS_PROSE 80 last ok']);
  assert.deepEqual(poolOutput(skipped), ['POOL_READY 80']);
  const plain = probe();
  assert.deepEqual(lines(plain), ['DEPS_PROSE 80 last new #81 #82']);
  assert.deepEqual(poolOutput(plain), ['POOL_READY 80 81', 'POOL_TRIAGE 82']);
});

test('--skip-labels 沒給值時印用法、exit 2', t => {
  const { probe } = fixture(t);
  assert.equal(probe({ args: ['--skip-labels'] }).status, 2);
});

// #357（#325 第 2 項）：batch-138 唯一成員 #138 是 stop（等 #136），#136 結案後 probe 仍只印 `PARKED 138 138`，
// coordinator 讀前任 decisions.md 才知道要 fresh 重派。stop 成員的 blocker 全關時印 UNBLOCKED <key> <n>。
test('stop 成員的 blocker 全關時印 UNBLOCKED <key> <n>；還有開著的 blocker、沒有 blocker、不是 stop、batch 已關都不印', t => {
  const blocker = (number, state, repo = 'acme/app') => ({ number, state, createdAt: created(number), repository: { nameWithOwner: repo } });
  const member = (n, blockedBy) => issue(n, '', { labels: ['ready-for-agent'], blockedBy });
  const { probe, batch } = fixture(t, { screens: { term_150: { status: 'running', tail: ['STOP 150 prerequisite #149'] } }, issues: [
    { ...member(138, [blocker(136, 'CLOSED')]), assignees: { nodes: [{ login: 'me' }] } },
    member(140, [blocker(136, 'CLOSED'), blocker(139, 'OPEN')]),
    member(141, []),
    member(142, [blocker(136, 'CLOSED')]),
    member(143, [blocker(136, 'CLOSED')]),
    member(144, [blocker(7, 'CLOSED', 'acme/other')]),
    member(150, [blocker(149, 'CLOSED')]),
  ] });
  batch('138', 'dispatched 2026-11-14T10:00:00+08:00', [{ n: 138, state: 'stop' }]);
  batch('140-141-142', 'dispatched 2026-11-14T10:00:00+08:00', [{ n: 140, state: 'stop' }, { n: 141, state: 'stop' }, { n: 142, state: 'done', candidate: SHA }]);
  batch('143', 'closed not dispatchable', [{ n: 143, state: 'stop' }]);
  batch('144-150', 'dispatched 2026-11-14T10:00:00+08:00', [{ n: 144, state: 'stop' }, { n: 150 }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result).filter(line => line.startsWith('UNBLOCKED ')), ['UNBLOCKED 138 138', 'UNBLOCKED 144-150 144', 'UNBLOCKED 144-150 150']);
});

// #765（investing retro 1202a）：UNBLOCKED 412／435／523 每輪重印，三張停的原因是資料、暫緩、gate，不是 blocker。
test('stop 成員有 held 行，或 Issue 在開著的 gate 的 Issue 欄時不印 UNBLOCKED；unhold、gate resolved 後恢復', t => {
  const member = n => issue(n, '', { labels: ['ready-for-agent'], blockedBy: [{ number: 136, state: 'CLOSED', createdAt: created(136), repository: { nameWithOwner: 'acme/app' } }] });
  const { probe, batch, pilot } = fixture(t, { issues: [member(412), member(435), member(523)] });
  batch('412', 'dispatched 2026-12-02T09:00:00+08:00', [{ n: 412, state: 'stop' }]);
  batch('435', 'dispatched 2026-12-02T09:00:00+08:00', [{ n: 435, state: 'stop' }, { n: 523, state: 'stop' }]);
  const unblocked = () => lines(probe()).filter(line => line.startsWith('UNBLOCKED '));
  const all = ['UNBLOCKED 412 412', 'UNBLOCKED 435 435', 'UNBLOCKED 435 523'];
  assert.deepEqual(unblocked(), all);

  const store = (...args) => spawnSync('node', [fileURLToPath(new URL('./pilot-batch.mjs', import.meta.url)), join(pilot, '../..'), ...args], { encoding: 'utf8' });
  assert.equal(store('hold', '412', '412', '--reason', '缺月營收資料').stdout, 'HELD_MEMBER 412 缺月營收資料\n');
  assert.deepEqual(unblocked(), all.slice(1));
  assert.equal(store('unhold', '412', '412').stdout, 'UNHELD 412\n');

  const gate = resolved => `# Gates\n\n## G94 等 schema\n- Issue：#523\n- question：選哪個？\n- opened：2026-12-02T11:00:00+08:00\n${resolved}`;
  writeFileSync(join(pilot, 'gates.md'), gate(''));
  assert.deepEqual(unblocked(), all.slice(0, 2));
  writeFileSync(join(pilot, 'gates.md'), gate('- resolved 2026-12-02T12:00:00+08:00 選 A\n'));
  assert.deepEqual(unblocked(), all);
});

test('gh 失敗時不印 UNBLOCKED，其他行照印', t => {
  const { probe, batch } = fixture(t, { issues: null });
  batch('138', 'dispatched 2026-11-14T10:00:00+08:00', [{ n: 138, state: 'stop' }]);
  const out = lines(probe());
  assert.ok(out.includes('PARKED 138 138'), out.join('\n'));
  assert.ok(!out.some(line => line.startsWith('UNBLOCKED')), out.join('\n'));
});

// #1098：一直有 ready 單時 needs-triage 從不列出，約 24 小時積到 27 張。
const triageAged = (n, hours, extra = {}) => ({ ...issue(n, '', { labels: ['needs-triage'] }), createdAt: new Date(Date.now() - hours * 3600_000).toISOString(), ...extra });
const triageOutput = result => result.stdout.split('\n').filter(line => /^(POOL_|TRIAGE_)/.test(line));

test('有 ready 單：needs-triage 滿 5 張，或有一張放了 24 小時以上，才多印 POOL_TRIAGE（#1098）', t => {
  const run = (...issues) => triageOutput(fixture(t, { issues: [issue(60, ''), ...issues] }).probe());
  const fresh = count => Array.from({ length: count }, (_, i) => triageAged(i + 1, 1));
  assert.deepEqual(run(...fresh(5)), ['POOL_READY 60', 'POOL_TRIAGE 1 2 3 4 5']);
  assert.deepEqual(run(...fresh(4)), ['POOL_READY 60']);
  assert.deepEqual(run(triageAged(1, 25)), ['POOL_READY 60', 'POOL_TRIAGE 1']);
});

test('有 ready 單：batch 成員、已認領、被 skip label 排除的 needs-triage 不列，也不算進門檻（#1098）', t => {
  const claimed = { assignees: { nodes: [{ login: 'someone' }] }, comments: { nodes: [{ createdAt: new Date().toISOString() }] } };
  const skipped = { labels: { nodes: [{ name: 'needs-triage' }, { name: 'ci-report' }] } };
  const { probe, batch } = fixture(t, { issues: [issue(60, ''), triageAged(1, 30), triageAged(2, 30, claimed), triageAged(3, 30, skipped), triageAged(4, 1)] });
  batch('1', 'dispatched 2026-11-20T10:00:00+08:00', [{ n: 1, state: 'stop' }]);
  assert.deepEqual(triageOutput(probe({ args: ['--skip-labels', 'ci-report'] })), ['POOL_READY 60']);
});

test('PAUSED 或 main 暫停時不印 POOL_TRIAGE、TRIAGE_STUCK，--triage-start 也不記（#1098）', t => {
  const { probe, pilot, repo } = fixture(t, { issues: [issue(60, ''), triageAged(1, 30), triageAged(2, 30)] });
  writeFileSync(join(pilot, 'triage.json'), JSON.stringify({ 2: { tries: 2, at: new Date(Date.now() - 25 * 3600_000).toISOString() } }));
  assert.deepEqual(triageOutput(probe()), ['POOL_READY 60', 'POOL_TRIAGE 1', 'TRIAGE_STUCK 2']);
  writeFileSync(join(pilot, 'main-paused'), JSON.stringify({ reason: 'owner', until: '2999-01-01' }));
  assert.deepEqual(triageOutput(probe()), ['POOL_READY 60']);
  // 沒有待推的 batch 時 probe 不印 MAIN_PAUSED，所以 --triage-start 自己也要擋。
  const start = () => spawnSync(process.execPath, [script, repo, '--triage-start', '1'], { encoding: 'utf8' }).stdout;
  const before = readFileSync(join(pilot, 'triage.json'), 'utf8');
  assert.equal(start(), 'MAIN_PAUSED owner until 2999-01-01\n');
  rmSync(join(pilot, 'main-paused'));
  writeFileSync(join(pilot, 'hold'), PAUSE_HOLD);
  assert.deepEqual(triageOutput(probe()), []);
  assert.equal(start(), 'PAUSED owner 暫停：先收 retro 1127a\n');
  assert.equal(readFileSync(join(pilot, 'triage.json'), 'utf8'), before);
});

test('--triage-start 記過的單 24 小時內不再列；第二次之後改印 TRIAGE_STUCK；--triage-clear 重新算（#1098）', t => {
  const { probe, pilot, repo } = fixture(t, { issues: [triageAged(1, 30), triageAged(2, 30)] });
  const log = join(pilot, 'triage.json');
  const triage = (...args) => spawnSync(process.execPath, [script, repo, ...args], { encoding: 'utf8' });
  const age = () => {
    const rows = JSON.parse(readFileSync(log, 'utf8'));
    for (const row of Object.values(rows)) row.at = new Date(Date.parse(row.at) - 25 * 3600_000).toISOString();
    writeFileSync(log, JSON.stringify(rows));
  };
  assert.equal(triage('--triage-start', '1').stdout, 'TRIAGE_STARTED 1\n');
  assert.deepEqual(triageOutput(probe()), ['POOL_TRIAGE 2']);
  assert.equal(triage('--triage-start', '1,2').stdout, 'TRIAGE_STARTED 2\nTRIAGE_SKIPPED 1\n');
  assert.deepEqual(triageOutput(probe()), ['POOL_EMPTY']);
  age();
  assert.deepEqual(triageOutput(probe()), ['POOL_TRIAGE 1 2']);
  assert.equal(triage('--triage-start', '1').stdout, 'TRIAGE_STARTED 1\n');
  age();
  assert.deepEqual(triageOutput(probe()), ['POOL_TRIAGE 2', 'TRIAGE_STUCK 1']);
  assert.equal(triage('--triage-start', '1').stdout, 'TRIAGE_SKIPPED 1\n');
  assert.equal(triage('--triage-clear', '1').stdout, 'TRIAGE_CLEARED 1\n');
  assert.deepEqual(triageOutput(probe()), ['POOL_TRIAGE 1 2']);
  for (const args of [['--triage-start'], ['--triage-start', 'x'], ['--triage-start', '1', '--apply']]) assert.equal(triage(...args).status, 2, args.join(' '));
});

test('--apply 刪掉已離開 needs-triage 的細化記錄；不帶 --apply 或 gh 失敗時不動；記錄檔壞掉當成沒有（#1098）', t => {
  const at = new Date().toISOString();
  const rows = { 1: { tries: 1, at }, 9: { tries: 2, at } };
  const { probe, pilot } = fixture(t, { issues: [triageAged(1, 30), triageAged(3, 30), issue(9, '', { labels: ['needs-info'] })] });
  const log = join(pilot, 'triage.json');
  writeFileSync(log, JSON.stringify(rows));
  probe();
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), rows);
  assert.equal(probe({ args: ['--apply'] }).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), { 1: rows[1] });
  writeFileSync(log, '{');
  assert.deepEqual(triageOutput(probe()), ['POOL_TRIAGE 1 3']);
  const failed = fixture(t, { issues: null });
  writeFileSync(join(failed.pilot, 'triage.json'), JSON.stringify(rows));
  failed.probe({ args: ['--apply'] });
  assert.deepEqual(JSON.parse(readFileSync(join(failed.pilot, 'triage.json'), 'utf8')), rows);
});

test('有 ready 單時印 POOL_READY <n>...：照 issue-pool 的排序，略過開著的 batch checkpoint 裡的 Issue', t => {
  const { probe, batch } = fixture(t, { screens: { term_7: { status: 'running', tail: ['❯'] } }, issues: [
    issue(7, ''), issue(8, ''), issue(9, '', { labels: ['ready-for-agent', 'priority'] }), issue(10, ''), issue(11, '', { blockedBy: [{ number: 8, state: 'OPEN', createdAt: created(8), repository: { nameWithOwner: 'acme/app' } }] }),
    { ...issue(12, ''), assignees: { nodes: [{ login: 'someone' }] }, comments: { nodes: [{ createdAt: new Date().toISOString() }] } },
  ] });
  batch('7', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 7 }]);
  batch('10', 'closed 2026-10-30T18:00:00+08:00', [{ n: 10, state: 'done', candidate: SHA }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(poolOutput(result), ['POOL_READY 9 8 10']);
  batch('8-9-10', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 8, state: 'stop' }, { n: 9, state: 'parked after #8' }, { n: 10 }]);
  assert.deepEqual(poolOutput(probe()), ['POOL_EMPTY']);
});

// #304：adapter 宣告不在 github.com 的對應專案時，裸 ref 一律當成 github.com，要到 Close 才 STOP counterpart；Probe 在派工前就印出來。
test('adapter 宣告 Counterpart projects 時，ready 單與開著的 batch 成員的裸對應單 ref 印 COUNTERPART_BARE <n> <ref>', t => {
  const { probe, batch, repo, git } = fixture(t, { screens: { term_7: { status: 'running', tail: ['❯'] } }, issues: [
    issue(7, 'app 對應單：acme/app#70', { labels: ['enhancement'] }),
    issue(8, 'app 對應單：acme/app#80；web 對應單：acme/web#81'),
    issue(9, 'app 對應單：http://192.168.200.202/acme/app/-/issues/90'),
    issue(10, 'app 對應單：acme/app#100', { labels: ['needs-triage'] }),
  ] });
  batch('7', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 7 }]);
  const before = lines(probe());
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n\n## Readiness\n\nCounterpart projects: `acme/app`\n');
  git('add', 'docs');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'adapter');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result).filter(line => !before.includes(line)), ['COUNTERPART_BARE 7 acme/app#70', 'COUNTERPART_BARE 8 acme/app#80']);
});

test('adapter 的 Pilot 段連到的檔宣告 Memory audit days 時，沒紀錄或逾期印 MEMORY_AUDIT_DUE，間隔內不印（#347）', t => {
  const { probe, repo, git } = fixture(t);
  const due = line => line.startsWith('MEMORY_AUDIT_DUE ');
  assert.deepEqual(lines(probe()).filter(due), [], '沒有 adapter：不印');
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n\n## Pilot\n\n見 [coordinator.md](coordinator.md)。\n');
  writeFileSync(join(repo, 'docs/agents/coordinator.md'), '- **Memory audit.** `Memory audit days: 7`：Probe 印 MEMORY_AUDIT_DUE 時跑。\n');
  git('add', 'docs');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'adapter');
  assert.deepEqual(lines(probe()).filter(due), ['MEMORY_AUDIT_DUE ?d last=none → node scripts/memory-audit.mjs --run']);
  const record = join(repo, '.scratch/pilot/memory-audit.md');
  writeFileSync(record, '2020-01-01 MEMORY_AUDIT items=0\n');
  assert.match(lines(probe()).filter(due).join('\n'), /^MEMORY_AUDIT_DUE \d+d last=2020-01-01 → node scripts\/memory-audit\.mjs --run$/);
  writeFileSync(record, `2020-01-01 MEMORY_AUDIT items=0\n${new Date().toISOString().slice(0, 10)} MEMORY_AUDIT items=0\n`);
  assert.deepEqual(lines(probe()).filter(due), [], '今天跑過：不印');
});

test('adapter 沒有宣告 Counterpart projects 時不印 COUNTERPART_BARE', t => {
  const { probe, repo, git } = fixture(t, { issues: [issue(8, 'app 對應單：acme/app#80')] });
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n');
  git('add', 'docs');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'adapter');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(rest(result).trim(), '');
});

// #164：母單的 parent label 與重開原本是 Probe 條目尾端要 coordinator 手動做的散文，好幾輪都沒做。
const ghWrites = ghLog => readFileSync(ghLog, 'utf8').trim().split('\n').map(line => JSON.parse(line).slice(1)).filter(([cmd]) => cmd === 'issue');

test('有 sub-issue 卻沒有 parent label、或還掛 triage label 的開著的母單印 PARENT_LABEL <n>', t => {
  const { probe } = fixture(t, { world: [
    { number: 10, state: 'OPEN', labels: ['ready-for-agent'] },
    { number: 11, state: 'OPEN', labels: ['ready-for-agent'], parent: 10 },
    { number: 20, state: 'OPEN', labels: ['parent', 'needs-triage'] },
    { number: 21, state: 'OPEN', labels: [], parent: 20 },
    { number: 30, state: 'OPEN', labels: ['parent', 'enhancement'] },
    { number: 31, state: 'OPEN', labels: [], parent: 30 },
  ] });
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['PARENT_LABEL 10', 'PARENT_LABEL 20']);
});

test('開著的子單指向已關閉的母單時印 PARENT_REOPEN <母單>，每張母單一次', t => {
  const { probe } = fixture(t, { world: [
    { number: 40, state: 'CLOSED', labels: ['parent'] },
    { number: 41, state: 'OPEN', labels: ['ready-for-agent'], parent: 40 },
    { number: 42, state: 'OPEN', labels: ['ready-for-agent'], parent: 40 },
    { number: 50, state: 'CLOSED', labels: ['parent'] },
    { number: 51, state: 'CLOSED', labels: [], parent: 50 },
  ] });
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['PARENT_REOPEN 40']);
});

test('--apply 補上 parent label、移除 triage label、重開母單，輸出不變；再跑不印', t => {
  const { probe, ghLog } = fixture(t, { world: [
    { number: 10, state: 'OPEN', labels: ['ready-for-agent', 'enhancement'] },
    { number: 11, state: 'OPEN', labels: ['ready-for-agent'], parent: 10 },
    { number: 40, state: 'CLOSED', labels: ['parent'] },
    { number: 41, state: 'OPEN', labels: ['ready-for-agent'], parent: 40 },
  ] });
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['PARENT_LABEL 10', 'PARENT_REOPEN 40']);
  assert.deepEqual(ghWrites(ghLog), [
    ['issue', 'edit', '10', '--add-label', 'parent', '--remove-label', 'ready-for-agent'],
    ['issue', 'reopen', '40'],
  ]);
  assert.equal(rest(probe({ args: ['--apply'] })), '');
  assert.equal(rest(probe()), '');
});

// gh-tracker.mjs 是選用檔（只支援 GitHub，copy-templates 不帶，#281）：這份測試被當成相依的測試帶進沒有它的 repo 時跳過（#870）。
test('--apply 經同目錄的 gh-tracker.mjs 正本寫入：參數改寫成 --長名=值，寫到 adapter Tracker 段的專案', { skip: !existsSync(join(import.meta.dirname, 'gh-tracker.mjs')) && '同目錄沒有 gh-tracker.mjs（選用檔）' }, t => {
  const { probe, ghLog } = fixture(t, { tracker: '# adapter\n\n## Tracker\n\nhttps://github.com/acme/app\n', world: [
    { number: 10, state: 'OPEN', labels: ['ready-for-agent'] },
    { number: 11, state: 'OPEN', labels: [], parent: 10 },
    { number: 40, state: 'CLOSED', labels: ['parent'] },
    { number: 41, state: 'OPEN', labels: [], parent: 40 },
  ] });
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['PARENT_LABEL 10', 'PARENT_REOPEN 40']);
  assert.deepEqual(ghWrites(ghLog), [
    ['issue', 'edit', '10', '--add-label=parent', '--remove-label=ready-for-agent', '--repo', 'github.com/acme/app'],
    ['issue', 'reopen', '40', '--repo', 'github.com/acme/app'],
  ]);
  assert.equal(rest(probe()), '');
});

test('不帶 --apply 時不寫 tracker', t => {
  const { probe, ghLog } = fixture(t, { world: [
    { number: 10, state: 'OPEN', labels: [] },
    { number: 11, state: 'OPEN', labels: [], parent: 10 },
  ] });
  assert.deepEqual(lines(probe()), ['PARENT_LABEL 10']);
  assert.deepEqual(ghWrites(ghLog), []);
  assert.deepEqual(lines(probe()), ['PARENT_LABEL 10']);
});

test('TRIAGE_STATES 與 issue-pool 的相同', async () => {
  const probeModule = await import('./pilot-probe.mjs');
  const pool = await import('./issue-pool.mjs');
  assert.deepEqual(probeModule.TRIAGE_STATES, pool.TRIAGE_STATES);
});

test('--apply 寫入失敗時印 PARENT_APPLY_FAILED <n> <錯誤> 並 exit 1，其他母單照修', t => {
  const { probe } = fixture(t, { world: [
    { number: 10, state: 'OPEN', labels: [], failEdit: true },
    { number: 11, state: 'OPEN', labels: [], parent: 10 },
    { number: 20, state: 'OPEN', labels: [] },
    { number: 21, state: 'OPEN', labels: [], parent: 20 },
  ] });
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 1);
  assert.deepEqual(lines(result), ['PARENT_LABEL 10', 'PARENT_LABEL 20', 'PARENT_APPLY_FAILED 10 gh issue edit exit 1：HTTP 403: Resource not accessible']);
  assert.deepEqual(lines(probe()), ['PARENT_LABEL 10']);
});

// review：已關閉又缺 parent label 的母單，查詢只列開著的單，一次 --apply 只重開、下一輪才補 label。
test('已關閉的母單同時缺 parent label 時一起印 PARENT_LABEL，一次 --apply 修完', t => {
  const { probe, ghLog } = fixture(t, { world: [
    { number: 40, state: 'CLOSED', labels: ['ready-for-agent'] },
    { number: 41, state: 'OPEN', labels: [], parent: 40 },
  ] });
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), ['PARENT_LABEL 40', 'PARENT_REOPEN 40']);
  assert.deepEqual(ghWrites(ghLog), [
    ['issue', 'edit', '40', '--add-label', 'parent', '--remove-label', 'ready-for-agent'],
    ['issue', 'reopen', '40'],
  ]);
  assert.equal(rest(probe()), '');
});

// #194：worktree-overlap 以 `to` 為 null 比對工作樹：已 commit、暫存、未暫存的改動與未追蹤的新檔都算，ignore 的檔不算。
test('changedUnits：to 為 null 時比對工作樹，未追蹤的 .md 新檔也細到條目', t => {
  const repo = mkdtempSync(join(realTmpdir(), 'pilot-probe-worktree-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const run = (...args) => {
    const result = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  run('init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), 'ignored.md\n');
  writeFileSync(join(repo, 'rules.md'), '# rules\n\n- **A.** 一\n\n- **B.** 二\n');
  writeFileSync(join(repo, 'staged.txt'), '1\n');
  run('add', '.');
  run('commit', '-q', '-m', 'base');
  const base = run('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'staged.txt'), '2\n');
  run('commit', '-q', '-am', 'committed');
  writeFileSync(join(repo, 'rules.md'), '# rules\n\n- **A.** 一\n\n- **B.** 改了\n');
  writeFileSync(join(repo, 'new.md'), '- **C.** 新條目\n');
  writeFileSync(join(repo, 'ignored.md'), '- **D.** x\n');
  const units = changedUnits(repo, base, null, { adjacent: false });
  assert.deepEqual([...units].map(([path, { whole, entries }]) => [path, whole, [...entries]]), [
    ['new.md', false, ['C']],
    ['rules.md', false, ['B']],
    ['staged.txt', true, []],
  ]);
  assert.deepEqual([...changedUnits(repo, base, null, { paths: ['new.md'] }).keys()], ['new.md']);
});

// #327 第 2 項（investing session 5936fde0）：pool 列 `human #133`、`human #184`，兩張都寫 `Operator prerequisite：` 等 Operator，
// gates.md 卻只有 G15（#133），probe 只印 `GATE G15`；coordinator 沒問，Operator 兩度追問「確認目前有什麼需要決策的？」。
const ISSUE_184 = '## 背景\n\n加 taifex 報價來源。\n\nOperator prerequisite：在 budgets.yaml 新增 taifex 來源…需 Operator 核准\n\n## 驗收\n\n- [ ] 測試';
const G15 = `# Gates

| id | Issue | question | options | default | parks | opened | status |
|---|---|---|---|---|---|---|---|
| G15 | #133 | 保留期要用掉嗎？ | 用｜不用 | 不用 | #133 | 2026-11-15T10:00:00+08:00 | open |
| G9 | #190 | 舊的 | a｜b | a | #190 | 2026-11-01T10:00:00+08:00 | resolved 2026-11-01T11:00:00+08:00 選 a |
`;

test('ready-for-human Issue 沒有對應的開放 gate 時印 HUMAN_NO_GATE <n> <prerequisite 摘要>，有 gate 的不印', t => {
  const human = ['ready-for-human'];
  const { pilot, probe } = fixture(t, { issues: [
    { ...issue(184, ISSUE_184, { labels: human }), title: 'taifex 來源' },
    { ...issue(133, 'Operator prerequisite：開跑前由 Operator 確認（保留期只能用一次）', { labels: human }), title: '保留期' },
    // G9 resolved 之後本文又改過（#417 第 1 項）：resolved 的 gate 不再算數，照印。
    { ...issue(190, '只有 resolved 的 gate，沒寫 prerequisite。', { labels: human }), title: '要人做的事', lastEditedAt: '2026-11-02T00:00:00Z' },
    { ...issue(191, 'Operator prerequisite：無關，標的是 ready-for-agent'), title: 'agent 單' },
  ] });
  writeFileSync(join(pilot, 'gates.md'), G15);
  assert.deepEqual(lines(probe()), [
    'GATE G15 #133 保留期要用掉嗎？',
    'HUMAN_NO_GATE 184 在 budgets.yaml 新增 taifex 來源…需 Operator 核准',
    'HUMAN_NO_GATE 190 要人做的事',
  ]);
});

// #417 第 1 項（G11／G12、G14／G15）：#331、#350 掛 ready-for-human，人已回覆、gate resolved、決定維持現狀，
// 舊版 Probe 只認開著的 gate，每輪重印 HUMAN_NO_GATE，coordinator 三度開 gate 問同一組問題，或用 grep -v 濾掉。
// resolved 時間不早於該 Issue 最近一次 label 變動與本文編輯的 gate 也算有 gate；之後 label 或本文再變動就重新印。
test('ready-for-human Issue 的 gate 已 resolved、之後 label 與本文都沒變：不印 HUMAN_NO_GATE；resolve 後才變動的照印', t => {
  const human = ['ready-for-human'];
  const labeled = createdAt => ({ labelEvents: { nodes: [{ createdAt }] } });
  const gates = `# Gates

## G11 #331 worker 依難度選模型
- Issue：#331
- question：要不要做？
- opened：2026-11-21T07:15:00+08:00
- resolved 2026-11-21T07:30:00+08:00 維持 ready-for-human

## G12 #350 其他專案 issue-queue refine 工具鏈通用化
- Issue：#350
- question：要不要做？
- opened：2026-11-21T07:15:00+08:00
- resolved 2026-11-21T07:30:00+08:00 維持 ready-for-human

| id | Issue | question | options | default | parks | opened | status |
|---|---|---|---|---|---|---|---|
| G20 | #352 | 表格形式 | a｜b | a | #352 | 2026-11-21T07:00:00+08:00 | resolved 2026-11-21T07:30:00+08:00 選 a |
`;
  const { pilot, probe } = fixture(t, { issues: [
    { ...issue(331, '要人決定', { labels: human }), title: 'worker 依難度選模型', lastEditedAt: '2026-11-20T10:00:00Z', ...labeled('2026-11-20T09:00:00Z') },
    { ...issue(350, '要人決定', { labels: human }), title: 'other refine', ...labeled('2026-11-20T09:00:00Z') },
    { ...issue(352, '表格 gate', { labels: human }), title: '表格 gate 的單' },
  ] });
  writeFileSync(join(pilot, 'gates.md'), gates);
  assert.deepEqual(lines(probe()).filter(Boolean), []);
  // 之後 #350 的 label 又變動（resolve 之後才重新掛回 ready-for-human）、#352 本文改過：重新印。
  const { pilot: pilot2, probe: probe2 } = fixture(t, { issues: [
    { ...issue(331, '要人決定', { labels: human }), title: 'worker 依難度選模型', lastEditedAt: '2026-11-20T10:00:00Z', ...labeled('2026-11-20T09:00:00Z') },
    { ...issue(350, '要人決定', { labels: human }), title: 'other refine', ...labeled('2026-11-21T00:00:00Z') },
    { ...issue(352, '表格 gate', { labels: human }), title: '表格 gate 的單', lastEditedAt: '2026-11-21T00:00:00Z' },
  ] });
  writeFileSync(join(pilot2, 'gates.md'), gates);
  assert.deepEqual(lines(probe2()), ['HUMAN_NO_GATE 350 other refine', 'HUMAN_NO_GATE 352 表格 gate 的單']);
});

// #358（#324 第 5 項、#338 第 5 項）：ADAPTER_AHEAD 時 coordinator 照整合分支的 adapter 在主 checkout 跑腳本，
// 缺檔得 MODULE_NOT_FOUND（investing blocked-by-sync.mjs），舊版靜默做錯（`campaign-due.py` 讀不懂 6 欄、`pilot-watch.mjs` 多個 --batch 只看最後一個）。
test('ADAPTER_AHEAD 時 adapter 指名、主 checkout 缺檔或內容不同的 scripts/* 印 SCRIPT_AHEAD，有 stage worktree 時附 run-in', t => {
  const { repo, git, probe, temp } = fixture(t);
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  const rules = version => `# pilot\n\n- **Watch.** ${version} \`node scripts/pilot-watch.mjs --batch <key>\`。\n\n- **Project tick hooks.** \`python3 scripts/campaign-due.py\`、\`node scripts/blocked-by-sync.mjs --apply\`、\`node scripts/same.mjs\`；正本在 \`skills/x/scripts/other.mjs\`，舊版改跑 \`node <stage worktree>/scripts/<x>.mjs\`。\n`;
  commit({
    'docs/agents/issue-run.md': PILOT_SECTION,
    'docs/agents/pilot-rules.md': rules('v1'),
    'scripts/pilot-watch.mjs': '// v1\n',
    'scripts/campaign-due.py': '# v1\n',
    'scripts/same.mjs': '// same\n',
  }, 'base');
  git('switch', '-q', '-c', 'pilot/integration');
  // 只改腳本、adapter 沒變：coordinator 照 main 的 adapter 跑 main 的腳本，不印。
  commit({ 'scripts/pilot-watch.mjs': '// v2 --tail\n', 'scripts/campaign-due.py': '# v2 6 欄\n', 'scripts/blocked-by-sync.mjs': '// new\n' }, 'scripts');
  git('switch', '-q', 'main');
  assert.deepEqual(lines(probe()).filter(line => line.startsWith('SCRIPT_AHEAD')), []);

  git('switch', '-q', 'pilot/integration');
  commit({ 'docs/agents/pilot-rules.md': rules('v2') }, 'adapter');
  git('switch', '-q', 'main');
  let result = probe();
  assert.equal(result.status, 0, result.stderr);
  // #563：依去處合成一行，不是每個腳本一行。
  assert.deepEqual(lines(result), [
    aheadLine(repo, 'docs/agents/pilot-rules.md', 'Watch'),
    'SCRIPT_AHEAD sync-main scripts/blocked-by-sync.mjs scripts/campaign-due.py scripts/pilot-watch.mjs',
  ]);

  // main 自己改過（整合分支那份比較舊）的腳本不印。
  commit({ 'scripts/campaign-due.py': '# main hotfix\n' }, 'main hotfix');
  const stage = join(temp, 'stage');
  git('worktree', 'add', '-q', stage, 'pilot/integration');
  result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result).filter(line => line.startsWith('SCRIPT_AHEAD')), [
    `SCRIPT_AHEAD run-in ${stage} scripts/blocked-by-sync.mjs scripts/pilot-watch.mjs`,
  ]);
});

// #806（investing#814）：入口腳本沒變、它 import 的同目錄模組在整合分支比較新時，主 checkout 跑入口就靜默用到舊模組
// （investing#811 的 `scheduler_follow.py`）。列的是入口腳本，不是模組。
test('ADAPTER_AHEAD 時 adapter 指名的入口腳本沒變、但它（直接或傳遞）import 的同目錄模組過舊時，SCRIPT_AHEAD 列入口腳本', t => {
  const { repo, git, probe, temp } = fixture(t);
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  const rules = version => `# pilot\n\n- **Hooks.** ${version} \`python3 scripts/follow.py\`、\`node scripts/watch.mjs\`、\`python3 scripts/both.py\`、\`node scripts/same.mjs\`。\n`;
  commit({
    'docs/agents/issue-run.md': PILOT_SECTION,
    'docs/agents/pilot-rules.md': rules('v1'),
    'scripts/follow.py': 'import os, json\nfrom follow_lib import follow\nimport missing_mod\nfollow()\n',
    'scripts/follow_lib.py': '# v1\n',
    'scripts/watch.mjs': "import { a } from './lib/a.mjs';\nimport './gone.mjs';\n",
    'scripts/lib/a.mjs': "export { b as a } from './b.mjs';\n",
    'scripts/lib/b.mjs': "import './a.mjs';\nexport const b = 1; // v1\n",
    'scripts/lib/dyn.mjs': '// v1\n',
    'scripts/both.py': 'import both_lib\n# v1\n',
    'scripts/both_lib.py': '# v1\n',
    'scripts/same.mjs': "import { c } from './lib/c.mjs';\nconst later = () => import('./lib/dyn.mjs');\n",
    'scripts/lib/c.mjs': 'export const c = 1;\n',
  }, 'base');
  git('switch', '-q', '-c', 'pilot/integration');
  commit({
    'docs/agents/pilot-rules.md': rules('v2'),
    'scripts/follow_lib.py': '# v2\n',
    'scripts/lib/b.mjs': "import './a.mjs';\nexport const b = 2; // v2\n",
    'scripts/lib/dyn.mjs': '// v2 動態 import 不追蹤\n',
    'scripts/both.py': 'import both_lib\n# v2\n',
    'scripts/both_lib.py': '# v2\n',
  }, 'modules');
  git('switch', '-q', 'main');
  let result = probe();
  assert.equal(result.status, 0, result.stderr);
  // follow.py 只有模組變；watch.mjs 經 a.mjs 傳遞到 b.mjs（a、b 互相 import 不會繞圈）；both.py 自己與模組都變，只列一次；same.mjs 只有動態 import 的模組變，不列。
  assert.deepEqual(lines(result).filter(line => line.startsWith('SCRIPT_AHEAD')), [
    'SCRIPT_AHEAD sync-main scripts/both.py scripts/follow.py scripts/watch.mjs',
  ]);

  const stage = join(temp, 'stage');
  git('worktree', 'add', '-q', stage, 'pilot/integration');
  result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result).filter(line => line.startsWith('SCRIPT_AHEAD')), [
    `SCRIPT_AHEAD run-in ${stage} scripts/both.py scripts/follow.py scripts/watch.mjs`,
  ]);

  // 主 checkout 跟上整合分支的模組後，入口與模組都沒有過舊的，不印。
  git('merge', '-q', '--ff-only', 'pilot/integration');
  result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result).filter(line => line.startsWith('SCRIPT_AHEAD')), []);
});

// #358（#340 第 1 項）：main 暫停時 `.claude/settings.json` 的 hook 跑主 checkout 的舊版 script，已在整合分支修好的問題被 retro 重複回報（investing#407、#424）。
test('main 落後整合分支、hook 指令引用的 scripts/ 檔內容不同時印 HOOK_BEHIND <檔案>；相同或 main 不落後時不印', t => {
  const { repo, git, probe } = fixture(t);
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  const hook = command => ({ type: 'command', command });
  commit({
    '.claude/settings.json': JSON.stringify({ hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [hook('python3 "$CLAUDE_PROJECT_DIR/scripts/guard_git.py"'), hook('node "$CLAUDE_PROJECT_DIR/scripts/lang.mjs"')] }],
      Stop: [{ hooks: [hook('node "$CLAUDE_PROJECT_DIR/scripts/lang.mjs"')] }],
    } }, null, 2),
    'scripts/guard_git.py': '# v1\n',
    'scripts/lang.mjs': '// v1\n',
    'scripts/not-a-hook.mjs': '// v1\n',
  }, 'base');
  git('branch', 'pilot/integration');
  const hookLines = () => {
    const result = probe();
    assert.equal(result.status, 0, result.stderr);
    return lines(result).filter(line => line.startsWith('HOOK_BEHIND'));
  };
  assert.deepEqual(hookLines(), []);

  // main 落後，但 hook 檔沒變：不印。
  git('switch', '-q', 'pilot/integration');
  commit({ 'scripts/not-a-hook.mjs': '// v2\n' }, 'other');
  git('switch', '-q', 'main');
  assert.deepEqual(hookLines(), []);

  git('switch', '-q', 'pilot/integration');
  commit({ 'scripts/guard_git.py': '# v2 No closing quotation fixed\n' }, 'fix hook');
  git('switch', '-q', 'main');
  assert.deepEqual(hookLines(), ['HOOK_BEHIND scripts/guard_git.py']);

  // main 跟上之後不落後：不印。
  git('merge', '-q', '--ff-only', 'pilot/integration');
  assert.deepEqual(hookLines(), []);
});

// #358（#338 第 8 項，investing#353 第 2 項）：#316 的 Operator 腳本早已合入整合分支，Issue 仍 ready-for-human，下一個 session 又請 Operator 跑一次。
test('ready-for-human 的單已落地在整合分支時印 HUMAN_LANDED <n> <sha>；沒落地或不是 ready-for-human 的不印', t => {
  const human = ['ready-for-human'];
  const { repo, git, probe } = fixture(t, { issues: [
    { ...issue(316, '跑 Operator 腳本', { labels: human }), title: 'Operator 腳本' },
    { ...issue(317, '還沒做', { labels: human }), title: '還沒做' },
    issue(318, 'agent 單'),
  ] });
  git('switch', '-q', '-c', 'pilot/integration');
  writeFileSync(join(repo, 'op.sh'), 'echo op\n');
  git('add', 'op.sh');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'Operator 腳本 (#316)');
  const sha316 = git('rev-parse', 'HEAD');
  git('switch', '-q', '-c', 'issue/318-x', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'agent');
  git('switch', '-q', 'pilot/integration');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', '-m', "Merge branch 'issue/318-x' into pilot/stage-318", 'issue/318-x');
  git('switch', '-q', 'main');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result), [
    'HUMAN_NO_GATE 316 Operator 腳本',
    'HUMAN_NO_GATE 317 還沒做',
    `HUMAN_LANDED 316 ${sha316}`,
  ]);
});

// #359（#338 第 2 項，investing#379 第 1 項）：#348 的 blocker #321 分支已在整合分支，#321 卻是改寫範圍後還沒做的 ready-for-agent，
// coordinator 照 `(landed …)` 派了 #348，10 分鐘後 `STOP 348 decision … 未實作`。
test('blocker 已落地在整合分支，卻沒指派、或本文在最後一次指派後改過，而掛 ready-for-agent／needs-triage／ready-for-human 時印 BLOCKER_OPEN_SCOPE <n> #<m> <label>', t => {
  const open = number => ({ number, state: 'OPEN', createdAt: created(number), repository: { nameWithOwner: 'acme/app' } });
  const { repo, git, probe } = fixture(t, { issues: [
    issue(321, '範圍已改寫'),
    { ...issue(322, '已做完、等進 main'), assignees: { nodes: [{ login: 'me' }] }, timelineItems: { nodes: [{ createdAt: '2026-11-18T12:01:15Z' }] }, lastEditedAt: '2026-11-18T11:00:00Z' },
    { ...issue(325, '做完後改寫範圍'), assignees: { nodes: [{ login: 'me' }] }, timelineItems: { nodes: [{ createdAt: '2026-11-18T12:01:15Z' }] }, lastEditedAt: '2026-11-18T12:32:00Z' },
    issue(323, '還沒落地'),
    issue(324, '等人', { labels: ['ready-for-human'] }),
    issue(348, '', { blockedBy: [open(321), open(322), open(323), open(325)] }),
    issue(349, '', { labels: ['needs-triage'], blockedBy: [open(324), { ...open(7), repository: { nameWithOwner: 'acme/other' } }] }),
  ] });
  git('switch', '-q', '-c', 'pilot/integration');
  for (const n of [321, 322, 324, 325]) {
    writeFileSync(join(repo, `f${n}`), `${n}\n`);
    git('add', `f${n}`);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', `做 (#${n})`);
  }
  git('switch', '-q', 'main');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result).filter(line => !line.startsWith('HUMAN_')), [
    'BLOCKER_OPEN_SCOPE 348 #321 ready-for-agent',
    'BLOCKER_OPEN_SCOPE 348 #325 ready-for-agent',
    'BLOCKER_OPEN_SCOPE 349 #324 ready-for-human',
  ]);
});

// #359（#338 第 3 項，investing#379 第 2 項）：#321 在 worker 開工（2026-11-18T20:01:15+08:00）後 20:32 改寫範圍，worker 交付原範圍，
// batch 照常合入，新範圍 15 小時沒人接。
test('done 成員的 Issue 本文最後編輯晚於列的 started 時印 SCOPE_CHANGED <key> <n> <edited at>；更早、沒編輯過、還在跑、batch 已關都不印', t => {
  const edited = (n, lastEditedAt) => ({ ...issue(n, ''), lastEditedAt });
  const started = '2026-11-18T20:01:15+08:00';
  const { probe, batch } = fixture(t, { screens: { term_325: { status: 'running', tail: [`DONE 325 ${SHA}`] }, term_326: { status: 'running', tail: ['❯'] } }, issues: [
    edited(321, '2026-11-18T12:32:00Z'), edited(322, '2026-11-18T11:00:00Z'), edited(323, null),
    edited(325, '2026-11-18T12:40:00Z'), edited(326, '2026-11-18T12:40:00Z'), edited(327, '2026-11-18T12:40:00Z'),
  ] });
  batch('321-322-323', 'dispatched 2026-11-18T20:01:15+08:00', [321, 322, 323].map(n => ({ n, started, state: 'done', candidate: SHA })));
  batch('325-326', 'dispatched 2026-11-18T20:01:15+08:00', [{ n: 325, started }, { n: 326, started }]);
  batch('327', 'closed', [{ n: 327, started, state: 'done', candidate: SHA }]);
  // #563：已合入、等 main 的 batch 不再印。
  batch('328', `merged ${SHA}`, [{ n: 327, started, state: 'done', candidate: SHA }]);
  batch('329', `pushed ${SHA}`, [{ n: 327, started, state: 'done', candidate: SHA }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines(result).filter(line => line.startsWith('SCOPE_CHANGED ')), [
    'SCOPE_CHANGED 321-322-323 321 2026-11-18T12:32:00Z',
    'SCOPE_CHANGED 325-326 325 2026-11-18T12:40:00Z',
  ]);
});

// #345：手動 pilot-batch 持鎖時，probe --apply 不能拿開頭讀到的舊內容整檔寫回；等到逾時就印 CHECKPOINT_LOCKED，不寫檔。
test('applyResults：checkpoint 被活著的 pid 鎖住到逾時，傳回 CHECKPOINT_LOCKED 行、檔案不動', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-probe-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'batch-7.md');
  const text = '# batch 7\ncurrent: dispatched 2026-11-21T10:00:00+08:00\nintegration: pilot/integration @ 48a566a\n\n'
    + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n'
    + '| 7 | issue/7-x | /w/issue-7 | term_7 | 2026-11-21T10:00:00+08:00 | 90m | running | |\n';
  writeFileSync(file, text);
  const holder = `pid=${process.pid} at=2026-11-21T00:00:00.000Z test`;
  writeFileSync(`${file}.lock`, `${holder}\n`);
  const saved = process.env.PILOT_STORE_LOCK_TIMEOUT_MS;
  process.env.PILOT_STORE_LOCK_TIMEOUT_MS = '200';
  t.after(() => { if (saved === undefined) delete process.env.PILOT_STORE_LOCK_TIMEOUT_MS; else process.env.PILOT_STORE_LOCK_TIMEOUT_MS = saved; });
  assert.deepEqual(applyResults(file, '7', [{ n: '7', state: 'done', sha: 'a'.repeat(40) }]), [`CHECKPOINT_LOCKED ${file}.lock ${holder}`]);
  assert.equal(readFileSync(file, 'utf8'), text);
});

// #590：pilot-dispatch --unit 派出的請求 unit 寫在 batch-req-<n>.md，唯一的成員列 Issue 欄是 `-`（pilot-land／pilot-close 的請求分支列）。
// Probe 以前只認號碼列，unit 對它不存在；現在以 batch 標題的 req-<n> 當成員號碼，WORKER、--apply、STAGEABLE 照常接手。
const REQUEST_BATCH = '# batch req-12\ncurrent: dispatched 2026-11-26T10:00:00+08:00\nintegration: pilot/integration @ 48a566a\n\n'
  + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n'
  + '| - | retro/fix-ci | /w/req-12 | term_u | 2026-11-26T10:00:00+08:00 | 90m | running | |\n';

test('parseBatch：batch-req-<n> 的 - 列是成員，號碼是 req-<n>；其他 batch 的 - 列照舊不算', () => {
  assert.deepEqual(parseBatch(REQUEST_BATCH).members.map(({ n, branch, handle, state }) => ({ n, branch, handle, state })),
    [{ n: 'req-12', branch: 'retro/fix-ci', handle: 'term_u', state: 'running' }]);
  assert.deepEqual(parseBatch(REQUEST_BATCH.replace('# batch req-12', '# batch 12')).members, []);
});

test('applyResults：req-<n> 的結果寫回 - 列；stageLines 對 done 的 unit 印 STAGEABLE req-<n>', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-probe-req-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'batch-req-12.md');
  writeFileSync(file, REQUEST_BATCH);
  const sha = 'a'.repeat(40);
  assert.deepEqual(applyResults(file, 'req-12', [{ n: 'req-12', state: 'done', sha }]), []);
  assert.match(readFileSync(file, 'utf8'), new RegExp(`^\\| - \\| retro/fix-ci \\| /w/req-12 \\| term_u \\| .* \\| done \\| ${sha} \\|$`, 'm'));
  const { members } = parseBatch(readFileSync(file, 'utf8'));
  assert.deepEqual(stageLines('req-12', members, []), ['STAGEABLE req-12']);
});

test('applyResults：別的 req key 的結果不寫進這個請求 batch 的 - 列（鎖內比對標題 key）', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-probe-req-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'batch-req-12.md');
  writeFileSync(file, REQUEST_BATCH);
  assert.deepEqual(applyResults(file, 'req-12', [{ n: 'req-13', state: 'done', sha: 'a'.repeat(40) }]), ['APPLY_MISS req-12 req-13 rows 0']);
  assert.equal(readFileSync(file, 'utf8'), REQUEST_BATCH);
});

// #590 review（fresh 第 1 輪）：Probe 讀舊分頁拿到的 DONE 在 --unit 重派寫好預留列（running、handle 空）或新列之後才回寫，會寫進新的那次派工的列，
// 派工收尾再把列改回 running、清掉 candidate。結果帶讀取時的 handle，列的 handle 不同就不寫。
test('applyResults：結果帶的 handle 與列的 handle 不同（預留列、重派後的新分頁）時不寫，印 APPLY_MISS', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-probe-req-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'batch-req-12.md');
  for (const text of [REQUEST_BATCH.replace('| /w/req-12 | term_u |', '| | |'), REQUEST_BATCH.replace('term_u', 'term_new')]) {
    writeFileSync(file, text);
    assert.deepEqual(applyResults(file, 'req-12', [{ n: 'req-12', state: 'done', sha: 'a'.repeat(40), handle: 'term_u' }]), ['APPLY_MISS req-12 req-12 rows 0']);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  writeFileSync(file, REQUEST_BATCH);
  assert.deepEqual(applyResults(file, 'req-12', [{ n: 'req-12', state: 'done', sha: 'a'.repeat(40), handle: 'term_u' }]), []);
  assert.match(readFileSync(file, 'utf8'), / term_u \| .* \| done \| a{40} \|$/m);
});

// #590 review（fresh 第 2 輪）：--unit 的預留列是 running、handle 空；Probe 把空 handle 解析成 results 目錄本身，Watch 存過任何結果時讀到目錄、整輪 exit 1。
test('workerState／savedResult：handle 空的 running 列（--unit 正在派）是 dispatching，不讀 terminal、不讀 results 目錄', async t => {
  const pilot = mkdtempSync(join(realTmpdir(), 'pilot-probe-req-'));
  t.after(() => rmSync(pilot, { recursive: true, force: true }));
  mkdirSync(join(pilot, 'results'));
  writeFileSync(join(pilot, 'results', 'term_x'), `${new Date().toISOString()} DONE 7 ${'a'.repeat(40)}\n`);
  const member = { n: 'req-12', handle: '', state: 'running', started: '2026-11-26T10:00:00+08:00' };
  assert.equal(savedResult(pilot, member), null);
  assert.equal(await workerState({ cli: '/nonexistent/orca' }, member), 'dispatching');
});

// #888：pilot-dispatch --unit 送進分頁的 prompt 自己帶結果行的範本（`…停下時最後一行印 STOP req-7 <原因>。`），TUI 折行後 `STOP req-7 <原因>。`
// 單獨成一行：worker 還在讀 brief，watch 就印 RESULT、Probe 印 WORKER req-7 STOP，--apply 把假 STOP 寫回成員列。
const UNIT_PROMPT = [
  '❯ .scratch/pilot/unit-req-7.md 是 pilot unit req-7（分支 retro/req-7-grilling-overlay）的 brief：讀完照做。',
  '  做完時最後一行印 DONE req-7 <candidate 完整 SHA>，停下時最後一行印',
  '  STOP req-7 <原因>。',
];

test('resultMatch：cause 整段只是角括號佔位符的 STOP（unit prompt 的範本）不是結果，往上找前一個結果行（#888）', () => {
  const real = 'STOP req-7 findings after two review cycles';
  for (const n of ['req-7', undefined]) {
    assert.equal(resultMatch(UNIT_PROMPT, n), null, `n=${n}`);
    for (const placeholder of ['STOP req-7 <原因>', 'STOP req-7 <原因>.', '│ STOP req-7 <原因>。      │']) assert.equal(resultMatch([placeholder], n), null, placeholder);
    assert.deepEqual(resultMatch([`● ${real}`, ...UNIT_PROMPT], n), { line: real, kind: 'STOP', n: 'req-7', value: 'findings after two review cycles' });
    assert.deepEqual(resultMatch([`  DONE req-7 ${SHA}`, ...UNIT_PROMPT], n), { line: `DONE req-7 ${SHA}`, kind: 'DONE', n: 'req-7', value: SHA });
  }
});

test('resultMatch：折行把佔位符切成兩行（`<原`／`因>。`）時 cause 以 `<` 開頭卻沒有收尾的 `>`，同樣不是結果（#888）', () => {
  const real = 'STOP req-7 prerequisite missing ~/code/skills';
  for (const n of ['req-7', undefined]) {
    for (const [head, rest] of [['<原', '因>。'], ['<', '原因>。'], ['<原因', '>。']]) {
      const wrapped = [...UNIT_PROMPT.slice(0, 2), `  STOP req-7 ${head}`, `  ${rest}`];
      assert.equal(resultMatch(wrapped, n), null, `${head}｜${rest} n=${n}`);
      assert.equal(resultMatch([`  ${real}`, ...wrapped], n)?.line, real, `${head}｜${rest} n=${n}`);
    }
  }
});

// #888 的判斷只擋「整段是佔位符」：DONE 本來就只認 7 到 40 位十六進位 SHA，cause 另有文字的 STOP（含中間帶角括號的）照常是結果。
test('resultMatch：DONE 的佔位符範本不算、真的 SHA 照認；cause 帶角括號但另有文字的 STOP 照認（#888）', () => {
  assert.equal(resultMatch(['DONE req-7 <candidate 完整 SHA>'], 'req-7'), null);
  assert.equal(resultMatch(['  DONE req-7 <candidate 完整 SHA>，停下時最後一行印'], undefined), null);
  assert.deepEqual(resultMatch([`DONE req-7 ${SHA}`], 'req-7'), { line: `DONE req-7 ${SHA}`, kind: 'DONE', n: 'req-7', value: SHA });
  assert.deepEqual(resultMatch(['STOP 5 claimed <coordinator>'], '5'), { line: 'STOP 5 claimed <coordinator>', kind: 'STOP', n: '5', value: 'claimed <coordinator>' });
  assert.deepEqual(resultMatch(['STOP 5 claimed <coordinator>']), { line: 'STOP 5 claimed <coordinator>', kind: 'STOP', n: '5', value: 'claimed <coordinator>' });
  for (const cause of ['需要人決定 <選項>', '<coordinator> 已認領', '<a> 或 <b>', 'a < b']) {
    assert.deepEqual(resultMatch([`STOP req-7 ${cause}`], 'req-7'), { line: `STOP req-7 ${cause}`, kind: 'STOP', n: 'req-7', value: cause }, cause);
  }
});

// 畫面閒置、只有 prompt：畫面與累積輸出（scrollbackMatch）兩條路都只讀到範本，Probe 照工作中算，--apply 不把假 STOP 寫回成員列。
test('請求 unit 的畫面只有 dispatch 送出的 prompt：印 WORKER req-<n> RUNNING，不印 STOP 與 PARKED，--apply 不改成員列（#888）', t => {
  const { pilot, probe, log } = fixture(t, { screens: { term_u: { status: 'running', tail: UNIT_PROMPT } } });
  const file = join(pilot, 'batch-req-7.md');
  writeFileSync(file, `# batch req-7\ncurrent: dispatched ${ago(2)}\nintegration: pilot/integration @ 1234567\n\n`
    + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n'
    + `| - | retro/req-7-grilling-overlay | /w/req-7 | term_u | ${ago(2)} | 90m | running | |\n`);
  const before = readFileSync(file, 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).some(line => /^WORKER req-7 RUNNING [23]$/.test(line)), result.stdout);
  assert.deepEqual(lines(result).filter(line => /^(WORKER req-7 STOP|PARKED req-7)\b/.test(line)), [], result.stdout);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.match(readFileSync(log, 'utf8'), /^terminal read --terminal term_u --limit \d+ --json$/m);
});

// #398：adapter 檔的大小預算由同時進行的成員共用，每個成員在自己的 base 上都通過，合計超過要到 stage 的 pre-commit 才發現（#353、#394）。
// 預算表是整合分支上的 scripts/adapter-size-budget.json（{ 路徑: bytes }，check-adapter-size 讀的同一份）。
function budgetFixture(t, { budget = { 'docs/a.md': 100 }, grow = { 1: 15, 2: 15 }, state = 'done' } = {}) {
  const f = fixture(t);
  const commit = message => f.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  f.git('switch', '-q', '-c', 'pilot/integration');
  mkdirSync(join(f.repo, 'docs'), { recursive: true });
  mkdirSync(join(f.repo, 'scripts'), { recursive: true });
  writeFileSync(join(f.repo, 'docs/a.md'), `${'a'.repeat(79)}\n`);
  if (budget) writeFileSync(join(f.repo, 'scripts/adapter-size-budget.json'), JSON.stringify(budget));
  f.git('add', '.');
  commit('integration');
  for (const [n, bytes] of Object.entries(grow)) {
    f.git('switch', '-q', '-c', `issue/${n}-x`, 'pilot/integration');
    if (bytes) writeFileSync(join(f.repo, 'docs/a.md'), `${readFileSync(join(f.repo, 'docs/a.md'), 'utf8')}${'b'.repeat(bytes - 1)}\n`);
    else writeFileSync(join(f.repo, `other-${n}.md`), 'x\n');
    f.git('add', '.');
    commit(`#${n}`);
  }
  f.git('switch', '-q', 'main');
  f.batch('1-2', 'dispatched 2026-11-21T00:00:00+08:00', Object.keys(grow).map(n => ({ n, state, candidate: state === 'done' ? SHA : '' })));
  const result = f.probe();
  if (budget && !Object.values(budget).every(limit => Number.isInteger(limit) && limit > 0)) return result;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter(line => line.startsWith('BUDGET '));
}

test('兩個成員各在預算內、合計超過時印 BUDGET <檔案> <合計> <上限> <成員…>', t => {
  assert.deepEqual(budgetFixture(t), ['BUDGET docs/a.md 110 100 1 2']);
});

test('成員合計仍在預算內、沒有預算表時不印 BUDGET', t => {
  assert.deepEqual(budgetFixture(t, { grow: { 1: 10, 2: 10 } }), []);
  assert.deepEqual(budgetFixture(t, { budget: null }), []);
});

test('running 成員已 commit 的增量也算；沒改這個檔的成員不列', t => {
  assert.deepEqual(budgetFixture(t, { grow: { 1: 25, 2: 0 }, state: 'running' }), ['BUDGET docs/a.md 105 100 1']);
});

test('預算表的上限不是正整數時 exit 1，不靜默略過', t => {
  const result = budgetFixture(t, { budget: { 'docs/a.md': '100' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /adapter-size-budget\.json/);
});

// #356（investing 五次再現）：coordinator 請停下的 worker 繼續、把列改回 running 後，畫面還留著舊結果行，
// `--apply` 把列寫回 stop／舊 SHA 的 done，照 STAGEABLE stage 又撞同一衝突。pilot-batch resume 在表格下方記 `resumed:` 那一行，Probe 忽略它。
const resumedLine = (n, line) => `resumed: #${n} ${ago(1)} ${line}\n`;

test('resume 後畫面殘留的舊 STOP：印 WORKER <n> RUNNING，--apply 不改列', t => {
  const old = 'STOP 234 decision pilot-close 與兩個 git 步驟偏離待 Operator 決定';
  const { batch, pilot, probe } = fixture(t, { screens: { term_234: { status: 'running', tail: [`│ ${old}      │`, '● 在 ab277c8 跑完整 gate · 57s', '❯'] } } });
  batch('234', 'dispatched 2026-11-16T10:00:00+08:00', [{ n: 234, started: ago(2) }]);
  const file = join(pilot, 'batch-234.md');
  writeFileSync(file, readFileSync(file, 'utf8') + resumedLine(234, old));
  const before = readFileSync(file, 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).some(line => /^WORKER 234 RUNNING [23]$/.test(line)), result.stdout);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('resume 後畫面殘留的舊 DONE 不印 STAGEABLE；出現新的 DONE 才寫回新 SHA', t => {
  const OLD = '5234c1b8b40944a9e0ecc1526ce225e861e64b27';
  const NEW = '8cbfc83' + 'c'.repeat(33);
  const screens = { term_319: { status: 'running', tail: [`DONE 319 ${OLD}`, '● 合併 pilot/integration 中', '❯'] } };
  const { batch, pilot, probe } = fixture(t, { screens });
  batch('319', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 319, started: ago(1) }]);
  const file = join(pilot, 'batch-319.md');
  writeFileSync(file, readFileSync(file, 'utf8') + resumedLine(319, `DONE 319 ${OLD}`));
  let result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!lines(result).includes('STAGEABLE 319'), result.stdout);
  assert.ok(lines(result).some(line => /^WORKER 319 RUNNING/.test(line)), result.stdout);
  assert.match(readFileSync(file, 'utf8'), /\| 319 \|.*\| running \|/);
  // 之後 worker 印出新的 DONE：照常寫回、印 STAGEABLE。
  const { probe: again, batch: batch2, pilot: pilot2 } = fixture(t, { screens: { term_319: { status: 'running', tail: [`DONE 319 ${OLD}`, '● 合併完成', `DONE 319 ${NEW}`, '❯'] } } });
  batch2('319', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 319, started: ago(1) }]);
  const file2 = join(pilot2, 'batch-319.md');
  writeFileSync(file2, readFileSync(file2, 'utf8') + resumedLine(319, `DONE 319 ${OLD}`));
  result = again({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes(`WORKER 319 DONE ${NEW}`), result.stdout);
  assert.ok(lines(result).includes('STAGEABLE 319'), result.stdout);
  assert.match(readFileSync(file2, 'utf8'), new RegExp(`\\| 319 \\|.*\\| done \\| ${NEW} \\|`));
});

test('resumed 行只對同號成員、最後一行有效；舊格式（沒有 resumed 行）照常讀結果', t => {
  const { batch, pilot, probe } = fixture(t, { screens: {
    term_1: { status: 'running', tail: ['STOP 1 decision 舊的', '❯'] },
    term_2: { status: 'running', tail: ['STOP 2 decision 舊的', '❯'] },
    term_3: { status: 'running', tail: ['STOP 3 decision 舊的', '❯'] },
  } });
  batch('1-2-3', 'dispatched 2026-11-18T10:00:00+08:00', [{ n: 1 }, { n: 2 }, { n: 3 }]);
  const file = join(pilot, 'batch-1-2-3.md');
  writeFileSync(file, readFileSync(file, 'utf8') + resumedLine(1, 'STOP 1 decision 舊的') + resumedLine(2, 'STOP 2 decision 舊的') + resumedLine(2, 'STOP 2 decision 更早的'));
  const out = lines(probe());
  assert.ok(out.some(line => /^WORKER 1 RUNNING/.test(line)), out.join('\n'));
  assert.ok(out.includes('WORKER 2 STOP decision 舊的'), out.join('\n'));
  assert.ok(out.includes('WORKER 3 STOP decision 舊的'), out.join('\n'));
});

test('pilot-batch resume 之後：started 是現在，Probe 印 RUNNING 不印 STUCK，--apply 不把舊 STOP 寫回', t => {
  const old = 'STOP 385 decision G50 待 Operator';
  const { batch, pilot, probe, pilotBatch } = fixture(t, { screens: { term_385: { status: 'running', tail: [old, '❯'] } } });
  batch('385', 'dispatched 2026-11-20T18:35:00+08:00', [{ n: 385, started: ago(179), state: 'stop' }]);
  const resumed = pilotBatch('resume', '385', '385', '--note', 'G50 已解決，請繼續');
  assert.equal(resumed.stdout, 'RESUMED 385 385\n', resumed.stderr);
  const file = join(pilot, 'batch-385.md');
  const before = readFileSync(file, 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes('WORKER 385 RUNNING 0'), result.stdout);
  assert.equal(readFileSync(file, 'utf8'), before);
});

// #643 第 1 項（batch-395）：resume 時 STOP 已捲出畫面，resumed 行記成 `-`；worker 之後在背景等 pre-commit、畫面閒置，Probe 往回讀累積輸出（#537），
// 那裡的舊 STOP 尾巴還黏著 Orca 側欄（`│…s/pilot-after-merge.md[ ask ]`），被當成新結果、--apply 寫回 stop，pilot-watch 也立刻結束。
const SIDEBAR_STOP = 'STOP 395 permission settings.json 缺 pilot-land.mjs push 規則';
const filler = Array.from({ length: 60 }, (_, i) => `  報告第 ${i + 1} 行`);

test('resume 時結果行只在累積輸出裡（帶側欄尾巴）：resumed 行記下它（不是 -），之後 Probe --apply 不寫回 stop（#643）', t => {
  const idle = ['● commit 在背景跑 pre-commit 檢查', '❯'];
  const { batch, pilot, probe, pilotBatch } = fixture(t, { screens: { term_395: {
    status: 'running', tail: idle, scrollback: [`  ${SIDEBAR_STOP} │…s/pilot-after-merge.md[ ask ]`, ...filler, ...idle],
  } } });
  batch('395', 'dispatched 2026-11-25T11:00:00+08:00', [{ n: 395, started: ago(60), state: 'stop' }]);
  const resumed = pilotBatch('resume', '395', '395', '--note', '範圍補充後請繼續');
  assert.equal(resumed.stdout, 'RESUMED 395 395\n', resumed.stderr);
  const file = join(pilot, 'batch-395.md');
  assert.match(readFileSync(file, 'utf8'), new RegExp(`\\nresumed: #395 \\S+ ${SIDEBAR_STOP}\\n$`));
  const before = readFileSync(file, 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes('WORKER 395 RUNNING 0'), result.stdout);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('resumed 行與畫面、累積輸出裡的同一個結果行側欄尾巴不同：比對前去掉 `│` 之後的側欄，仍當舊結果（#643）', t => {
  const { batch, pilot, probe } = fixture(t, { screens: {
    term_395: { status: 'running', tail: ['● 等 pre-commit', '❯'], scrollback: [`${SIDEBAR_STOP} │…s/pilot-after-merge.md[ ask ]`, ...filler, '❯'] },
    term_396: { status: 'running', tail: [`│ STOP 396 decision 舊的 │ docs/a.md[ ask ]`, '❯'] },
    term_397: { status: 'running', tail: [`DONE 397 ${SHA}   │ 側欄`, '❯'] },
  } });
  batch('395-396-397', 'dispatched 2026-11-25T11:00:00+08:00', [{ n: 395, started: ago(3) }, { n: 396, started: ago(3) }, { n: 397, started: ago(3) }]);
  const file = join(pilot, 'batch-395-396-397.md');
  // 舊檔的 resumed 行可能帶著 resume 當下的側欄尾巴。
  writeFileSync(file, readFileSync(file, 'utf8') + resumedLine(395, `${SIDEBAR_STOP} │ 別的側欄`) + resumedLine(396, 'STOP 396 decision 舊的'));
  const before = readFileSync(file, 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(out.some(line => /^WORKER 395 RUNNING [34]$/.test(line)), result.stdout);
  assert.ok(out.some(line => /^WORKER 396 RUNNING [34]$/.test(line)), result.stdout);
  // 側欄尾巴不再讓 DONE 對不到 `^DONE <n> <sha>$`。
  assert.ok(out.includes(`WORKER 397 DONE ${SHA}`), result.stdout);
  assert.notEqual(readFileSync(file, 'utf8'), before);
  assert.match(readFileSync(file, 'utf8'), /\| 395 \|.*\| running \|/);
  assert.match(readFileSync(file, 'utf8'), /\| 396 \|.*\| running \|/);
});

// #644 第 3 項：worker 的 pre-commit 在等全機 heavy-slot（WAITER waited=5981s cwd=<成員 worktree>），Probe 印 STUCK stuck-after 121，
// coordinator 要手動比對 heavy-slot status 才知道不是卡住。
test('超過 stuck-after、heavy-slot 有排隊者的 cwd 在成員 worktree：印 SLOT_WAIT <秒>，不印 STUCK；別的 worktree 照舊 STUCK', t => {
  const { batch, probe, temp, probeEnv } = fixture(t, { screens: {
    term_560: { status: 'running', tail: ['● commit 與 pre-commit 在背景跑', '❯'] },
    term_56: { status: 'running', tail: ['❯'] },
  } });
  const worktree = n => join(temp, 'w', `issue-${n}`);
  batch('56-560', 'dispatched 2026-11-25T21:00:00+08:00', [{ n: 560, started: ago(121), worktree: worktree(560) }, { n: 56, started: ago(121), worktree: worktree(56) }]);
  mkdirSync(probeEnv.HEAVY_CHECK_DIR, { recursive: true });
  // 排隊者要是活著的行程（heavy-slot 會清掉 pid 已不在的 wait 檔）：用這支測試行程的 pid。
  const since = new Date(Date.now() - 5981 * 1000).toISOString();
  writeFileSync(join(probeEnv.HEAVY_CHECK_DIR, `wait-${process.pid}.json`), JSON.stringify({ label: 'demo:pre-commit', pid: process.pid, cwd: join(worktree(560), 'sub'), since, priority: 'low' }));
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(out.some(line => /^WORKER 560 SLOT_WAIT 598[1-9]$/.test(line)), result.stdout);
  // `issue-56` 是 `issue-560` 的字首，不能算在裡面。
  assert.ok(out.some(line => /^WORKER 56 STUCK stuck-after 12[12]$/.test(line)), result.stdout);
});

// #719：#637 worker term_1206e388 在 DONE 前的 retro 停在編輯記憶檔的確認框（coordinator 讀到的畫面），
// Probe 只在 102 分鐘後印 STUCK stuck-after，coordinator 還要 tail 畫面才知道是確認框。
const SENSITIVE = '/work/dev/.claude/projects/-work-dev-code-demo/memory/retro-one-off-pending.md';
const PROMPT_637 = [
  '● Update(~/.claude/projects/-work-dev-code-demo/memory/retro-one-off-pending.md)',
  '╭──────────────────────────────────────────────────────────────────────────────────╮',
  ' Edit file                                                                        │',
  ` Claude requested permissions to edit ${SENSITIVE} which is a sensitive file.     │`,
  ' 21                                                                                 │',
  ' 22  **Why:** owner\'s issue bar says small one-offs wait in memory until they recur.  │',
  '╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌│',
  ' Do you want to make this edit to retro-one-off-pending.md?                           │',
  ' ❯ 1. Yes                                                                             │',
  '   2. No                                                                              │',
  '                                                                                      │',
  ' Esc to cancel · Tab to amend                                                         │',
];

test('worker 畫面停在權限確認框：不等 stuck-after 印 WORKER <n> PROMPT <檔>，超過門檻也不印 STUCK；--apply 不寫回（#719）', t => {
  const { batch, pilot, probe } = fixture(t, { screens: {
    term_637: { status: 'running', tail: PROMPT_637 },
    term_638: { status: 'running', tail: PROMPT_637 },
    // 沒有 sensitive file 那行（另一種版本，選項與 Esc 之間沒空行）：摘要用問句。
    term_639: { status: 'running', tail: ['╌╌╌╌╌╌', ' Do you want to create permission-prompts-self-serve.md?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend'] },
    // Bash 指令的確認框：摘要是指令，換行的長選項也算在選單裡。
    term_643: { status: 'running', tail: ['❯ 繼續', '╭────╮', ' Bash command', '', '   git push origin HEAD', '   推送分支', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and don\'t ask again for git push commands in', '      /work/dev/code/demo', '   3. No', '', ' Esc to cancel · Tab to amend', '╰────╯'] },
  } });
  batch('637-638-639-643', 'dispatched 2026-11-28T11:00:00+08:00', [{ n: 637, started: ago(5) }, { n: 638, started: ago(102) }, { n: 639, started: ago(5) }, { n: 643, started: ago(5) }]);
  const file = join(pilot, 'batch-637-638-639-643.md');
  const before = readFileSync(file, 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(out.includes(`WORKER 637 PROMPT edit ${SENSITIVE}`), result.stdout);
  assert.ok(out.includes(`WORKER 638 PROMPT edit ${SENSITIVE}`), result.stdout);
  assert.ok(out.includes('WORKER 639 PROMPT create permission-prompts-self-serve.md'), result.stdout);
  assert.ok(out.includes('WORKER 643 PROMPT git push origin HEAD'), result.stdout);
  assert.ok(!out.some(line => /^WORKER (63[789]|643) (STUCK|RUNNING)/.test(line)), result.stdout);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('`Do you want` 只在捲動歷史或畫面上方出現過、worker 目前在跑或回到輸入框：不印 PROMPT（#719）', t => {
  const { batch, probe } = fixture(t, { screens: {
    // 確認框已回答，畫面上方殘留問句，底部是 spinner。
    term_640: { status: 'running', tail: [...PROMPT_637, '● Update(retro-one-off-pending.md)', '  ⎿  Updated 1 line', '✳ Fiddle-faddling… (1m 32s · ↓ 1.2k tokens · esc to interrupt)'] },
    // 只在累積輸出裡有確認框，畫面閒置在輸入框。
    term_641: { status: 'running', tail: ['● 等 pre-commit', '❯'], scrollback: [...PROMPT_637, ...filler, '❯'] },
    // 報告文字引用了 `Do you want`、後面也有選項樣的行，但不是停在 Esc to cancel 選單。
    term_642: { status: 'running', tail: ['  掃 `Do you want` / `Esc to cancel` 的畫面', '  1. Yes 是一次性放行', '❯'] },
  } });
  batch('640-641-642', 'dispatched 2026-11-28T11:00:00+08:00', [{ n: 640, started: ago(5) }, { n: 641, started: ago(5) }, { n: 642, started: ago(102) }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(!out.some(line => / PROMPT /.test(line)), result.stdout);
  assert.ok(out.some(line => /^WORKER 640 RUNNING [56]$/.test(line)), result.stdout);
  assert.ok(out.some(line => /^WORKER 641 RUNNING [56]$/.test(line)), result.stdout);
  assert.ok(out.some(line => /^WORKER 642 STUCK stuck-after 10[23]$/.test(line)), result.stdout);
});

test('超過 stuck-after、成員 worktree 的檢查正持有 heavy-slot：印 SLOT_HELD <秒>（#644）', async t => {
  const { batch, probe, temp, probeEnv } = fixture(t, { screens: { term_561: { status: 'running', tail: ['❯'] } } });
  const worktree = join(temp, 'w', 'issue-561');
  mkdirSync(worktree, { recursive: true });
  batch('561', 'dispatched 2026-11-25T21:00:00+08:00', [{ n: 561, started: ago(121), worktree }]);
  const holder = spawn('node', [new URL('./heavy-slot.mjs', import.meta.url).pathname, 'run', '--label', 'demo:bin-check', '--', 'node', '-e', 'setTimeout(() => {}, 30000)'],
    { cwd: worktree, env: probeEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => holder.kill('SIGTERM'));
  let stderr = '';
  await new Promise((done, fail) => {
    holder.stderr.on('data', chunk => { stderr += chunk; if (stderr.includes('SLOT_ACQUIRED')) done(); });
    holder.on('exit', code => fail(new Error(`heavy-slot exited ${code}: ${stderr}`)));
  });
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).some(line => /^WORKER 561 SLOT_HELD \d+$/.test(line)), result.stdout);
});

// #849（investing #827）：worker 照決策等 18:00、21:00 的排程實測，Probe 每輪印 STUCK stuck-after 111…305，coordinator 要另讀畫面才知是誤報。
// worker 在自己的 checkpoint 寫 `waiting-until: <ISO 時間>`，超過 stuck-after 時 Probe 讀最後一行：未來時間印 WAITING，算 running、--apply 不寫。
test('waiting-until：超過 stuck-after、checkpoint 最後的 waiting-until 在未來時印 WAITING until <時間>，不印 STUCK，--apply 不寫回', t => {
  const { pilot, batch, probe, temp } = fixture(t, { screens: { term_849: { status: 'running', tail: ['❯'] } } });
  const worktree = join(temp, 'w', 'issue-849');
  mkdirSync(join(worktree, '.scratch/issue-run-849'), { recursive: true });
  const until = new Date(Date.now() + 3 * 3600000).toISOString();
  writeFileSync(join(worktree, '.scratch/issue-run-849/state.md'), `# issue-run 849\n\n## notes\nwaiting-until: none\nwaiting-until: ${until}\n`);
  batch('849', 'dispatched 2026-12-08T05:00:00+08:00', [{ n: 849, started: ago(200), worktree }]);
  const before = readFileSync(join(pilot, 'batch-849.md'), 'utf8');
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(out.includes(`WORKER 849 WAITING until ${until}`), result.stdout);
  assert.ok(!out.some(line => /STUCK/.test(line)), result.stdout);
  assert.equal(readFileSync(join(pilot, 'batch-849.md'), 'utf8'), before);
});

test('waiting-until：已過期照舊 STUCK stuck-after、解析不了印 STUCK checkpoint、最後是 none 或沒有檔照舊；沒超過 stuck-after 不讀', t => {
  const ns = [851, 852, 853, 854, 855];
  const { batch, probe, temp } = fixture(t, { screens: Object.fromEntries(ns.map(n => [`term_${n}`, { status: 'running', tail: ['❯'] }])) });
  const worktree = n => join(temp, 'w', `issue-${n}`);
  const state = (n, text) => {
    mkdirSync(join(worktree(n), `.scratch/issue-run-${n}`), { recursive: true });
    const file = join(worktree(n), `.scratch/issue-run-${n}/state.md`);
    writeFileSync(file, text);
    // checkpoint 很久沒更新：剛寫的檔算有進展，會印 SLOW（#1001）。
    const old = new Date(Date.now() - 60 * 60000);
    utimesSync(file, old, old);
  };
  const future = new Date(Date.now() + 3600000).toISOString();
  state(851, `waiting-until: ${future}\n- waiting-until: 2026-01-01T00:00:00+08:00\n`);
  state(852, 'waiting-until: 明天 18:00\n');
  state(853, `waiting-until: ${future}\nwaiting-until: none\n`);
  // 854 沒有 checkpoint 檔；855 還沒超過 stuck-after，值寫壞也不讀。
  state(855, 'waiting-until: 明天 18:00\n');
  batch('851-855', 'dispatched 2026-12-08T05:00:00+08:00', ns.map(n => ({ n, started: ago(n === 855 ? 10 : 120), worktree: worktree(n) })));
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  const out = lines(result);
  assert.ok(out.some(line => /^WORKER 851 STUCK stuck-after 12[01]$/.test(line)), result.stdout);
  assert.ok(out.includes('WORKER 852 STUCK checkpoint waiting-until 明天 18:00'), result.stdout);
  assert.ok(out.some(line => /^WORKER 853 STUCK stuck-after 12[01]$/.test(line)), result.stdout);
  assert.ok(out.some(line => /^WORKER 854 STUCK stuck-after 12[01]$/.test(line)), result.stdout);
  assert.ok(out.some(line => /^WORKER 855 RUNNING 1[01]$/.test(line)), result.stdout);
  assert.ok(!out.some(line => /WAITING/.test(line)), result.stdout);
});

// #1001（investing#1068）：機器負載高時正常的 worker 也超過 stuck-after，Probe 印 STUCK、idle wait 喚醒 coordinator 白跑一輪。
// 超過 stuck-after 而仍在前進（checkpoint 或分支 commit 在 30 分鐘內、worktree 裡有還活著的完整檢查）印 SLOW <分鐘> <來源>；超過 2 倍照舊 STUCK。
// `ps`：給了就用假的 ps／lsof（{ ps, lsof } 的輸出，ps 是 null 時 exit 1），其他測試用真的行程。
function slowFixture(t, ns, { ps, lsof = '' } = {}) {
  const f = fixture(t, { screens: Object.fromEntries(ns.map(n => [`term_${n}`, { status: 'running', tail: ['❯'] }])) });
  const worktree = n => join(f.temp, 'w', `issue-${n}`);
  for (const n of ns) mkdirSync(worktree(n), { recursive: true });
  const checkpoint = (n, minutes) => {
    const file = join(worktree(n), `.scratch/issue-run-${n}/state.md`);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '# issue-run\n');
    const at = new Date(Date.now() - minutes * 60000);
    utimesSync(file, at, at);
  };
  const commit = (n, minutes) => {
    const date = ago(minutes);
    const result = spawnSync('git', ['-C', f.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', '-m', 'x', '-p', 'main', 'main^{tree}'], { encoding: 'utf8', env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    assert.equal(result.status, 0, result.stderr);
    f.git('update-ref', `refs/heads/issue/${n}-x`, result.stdout.trim());
  };
  let extraEnv = {};
  if (ps !== undefined) {
    const bin = join(f.temp, 'psbin');
    mkdirSync(bin);
    writeFileSync(join(f.temp, 'ps.out'), typeof ps === 'function' ? ps(worktree) : ps ?? '');
    writeFileSync(join(f.temp, 'lsof.out'), typeof lsof === 'function' ? lsof(worktree) : lsof);
    writeFileSync(join(bin, 'ps'), ps === null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\ncat '${join(f.temp, 'ps.out')}'\n`);
    writeFileSync(join(bin, 'lsof'), `#!/bin/sh\ncat '${join(f.temp, 'lsof.out')}'\n`);
    for (const name of ['ps', 'lsof']) chmodSync(join(bin, name), 0o755);
    extraEnv = { PATH: `${bin}:${f.probeEnv.PATH}` };
  }
  const run = (rows, args = []) => {
    f.batch('slow', 'dispatched 2026-12-23T10:00:00+08:00', rows.map(row => ({ worktree: worktree(row.n), started: ago(120), ...row })));
    const result = f.probe({ args, extraEnv });
    assert.equal(result.status, 0, result.stderr);
    return lines(result);
  };
  return { ...f, worktree, checkpoint, commit, run };
}
// 在 cwd 起一支活著的行程（detached：收掉整組，不留 sleep 孤兒），等它印出 ready。
async function alive(t, cwd, command, args) {
  const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  await new Promise((done, fail) => {
    child.stdout.once('data', done);
    child.on('error', fail);
    child.on('exit', code => fail(new Error(`${command} exited ${code}`)));
  });
}
const CHECK_BODY = '#!/usr/bin/env bash\necho ready\nsleep 300\nexit 0\n';
function writeCheck(worktree, path) {
  const file = join(worktree, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, CHECK_BODY);
  chmodSync(file, 0o755);
}
const row = (out, n) => out.find(line => line.startsWith(`WORKER ${n} `));

test('超過 stuck-after、checkpoint 30 分鐘內更新過：印 SLOW <分鐘> checkpoint，超過 30 分鐘的照舊 STUCK（#1001）', t => {
  const { checkpoint, run } = slowFixture(t, [1, 2]);
  checkpoint(1, 20);
  checkpoint(2, 40);
  const out = run([{ n: 1 }, { n: 2 }]);
  assert.match(row(out, 1), /^WORKER 1 SLOW 12[01] checkpoint$/);
  assert.match(row(out, 2), /^WORKER 2 STUCK stuck-after 12[01]$/);
});

test('超過 stuck-after、只有分支 30 分鐘內的新 commit：印 SLOW <分鐘> commit；舊 commit 或早於 started 的不算（#1001）', t => {
  const { commit, run } = slowFixture(t, [1, 2, 3]);
  commit(1, 10);
  commit(2, 40);
  // 剛從新的 base 開出、還沒有自己的 commit：tip 在 30 分鐘內，但早於 started。
  commit(3, 25);
  const out = run([{ n: 1 }, { n: 2 }, { n: 3, started: ago(20), stuckAfter: '15m' }]);
  assert.match(row(out, 1), /^WORKER 1 SLOW 12[01] commit$/);
  assert.match(row(out, 2), /^WORKER 2 STUCK stuck-after 12[01]$/);
  assert.match(row(out, 3), /^WORKER 3 STUCK stuck-after 2[01]$/);
});

test('超過 stuck-after、worktree 裡的完整檢查還活著、超過 30 分鐘沒有寫入：印 SLOW <分鐘> check（#1001）', async t => {
  const { worktree, checkpoint, commit, run } = slowFixture(t, [1, 2, 3]);
  for (const n of [1, 2, 3]) { checkpoint(n, 60); commit(n, 60); }
  writeCheck(worktree(1), 'bin/check');
  writeCheck(worktree(2), 'scripts/check.sh');
  await Promise.all([alive(t, worktree(1), 'bin/check', ['--upstream']), alive(t, worktree(2), 'bash', ['scripts/check.sh'])]);
  const out = run([{ n: 1 }, { n: 2 }, { n: 3 }]);
  assert.match(row(out, 1), /^WORKER 1 SLOW 12[01] check$/);
  assert.match(row(out, 2), /^WORKER 2 SLOW 12[01] check$/);
  // 別的 worktree 的檢查不算。
  assert.match(row(out, 3), /^WORKER 3 STUCK stuck-after 12[01]$/);
});

test('worktree 裡只有 agent、閒置 shell、language server、MCP server：命令列提到檢查指令也不算，照舊 STUCK（#1001）', async t => {
  const { worktree, run } = slowFixture(t, [1]);
  const cwd = worktree(1);
  const hold = "process.stdout.write('ready'); setTimeout(() => {}, 300000)";
  await Promise.all([
    alive(t, cwd, 'bash', ['-c', 'echo ready; sleep 300; : bin/check']),
    alive(t, cwd, 'node', ['-e', hold, 'claude', '跑 bin/check 與 bash scripts/check.sh']),
    alive(t, cwd, 'node', ['-e', hold, 'bin/check', '--stdio']),
  ]);
  assert.match(row(run([{ n: 1 }]), 1), /^WORKER 1 STUCK stuck-after 12[01]$/);
});

test('沒有 /proc 的平台（macOS）以 lsof 讀檢查行程的 cwd：在 worktree 裡印 SLOW check，字首相同的別的 worktree 不算（#1001）', t => {
  // pid 不存在，/proc 一定讀不到；lsof 輸出照 `lsof -a -d cwd -p <pid,…> -Fpn` 的實際格式（有的版本沒有 `fcwd` 那行）。
  const { run } = slowFixture(t, [56, 560], {
    ps: '4999991 node /opt/claude\n4999992 /bin/bash scripts/check.sh --full\n',
    lsof: worktree => `p4999992\nfcwd\nn${worktree(560)}\n`,
  });
  const out = run([{ n: 56 }, { n: 560 }]);
  assert.match(row(out, 560), /^WORKER 560 SLOW 12[01] check$/);
  assert.match(row(out, 56), /^WORKER 56 STUCK stuck-after 12[01]$/);
});

test('進展時間都讀不到（沒有 checkpoint、沒有分支、ps 失敗）：照舊 STUCK stuck-after（#1001）', t => {
  const { run } = slowFixture(t, [1], { ps: null });
  assert.match(row(run([{ n: 1 }]), 1), /^WORKER 1 STUCK stuck-after 12[01]$/);
});

test('超過 stuck-after 的 2 倍：仍有進展也印 STUCK，上限照成員自己的 stuck-after 算（#1001）', async t => {
  const { worktree, checkpoint, commit, run } = slowFixture(t, [1, 2, 3]);
  for (const n of [1, 2, 3]) { checkpoint(n, 1); commit(n, 1); }
  writeCheck(worktree(1), 'bin/check');
  await alive(t, worktree(1), 'bin/check', []);
  const out = run([{ n: 1, started: ago(182) }, { n: 2, started: ago(175) }, { n: 3, started: ago(65), stuckAfter: '30m' }]);
  assert.match(row(out, 1), /^WORKER 1 STUCK stuck-after 18[23]$/);
  assert.match(row(out, 2), /^WORKER 2 SLOW 17[56] checkpoint$/);
  assert.match(row(out, 3), /^WORKER 3 STUCK stuck-after 6[56]$/);
});

test('SLOW 的成員算進容量，--apply 不改它的列（#1001）', t => {
  const { checkpoint, pilot, run, probe, temp } = slowFixture(t, [1]);
  checkpoint(1, 5);
  run([{ n: 1 }]);
  const file = join(pilot, 'batch-slow.md');
  const before = readFileSync(file, 'utf8');
  const ledger = join(temp, 'ledger.md');
  const result = probe({ args: ['--apply', '--capacity', 'acme/app'], extraEnv: { PILOT_WORKERS_LEDGER: ledger } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(row(lines(result), 1), /^WORKER 1 SLOW 12[01] checkpoint$/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.match(readFileSync(ledger, 'utf8'), /acme\/app\D+1\b/);
});

// #368：交接門檻（合入 2 批）原本由 coordinator 自己數；investing 66e552ea 把前任派的 381、383 算進來，誤判已達門檻。
// probe 以 coordinator 檔的 pid 在 sessions.md 找本 session 的 start 行，只數成員 started 不早於它、已合入的 batch。
const handoffOutput = result => result.stdout.split('\n').filter(line => /^HANDOFF_/.test(line) && !line.startsWith('HANDOFF_CONTEXT '));
const PRIOR_START = '2026-11-20T08:00:00+08:00';
const SESSION_START = '2026-11-20T12:00:00+08:00';
function handoffFixture(t, { sessions = true, coordinator = true } = {}) {
  const f = fixture(t);
  if (coordinator) writeFileSync(join(f.pilot, 'coordinator'), `pid 4242   loop yes   since ${SESSION_START}   name coord-2\n`);
  if (sessions) writeFileSync(join(f.pilot, 'sessions.md'), [
    `${PRIOR_START}   session old-coord   pid 1111   coord-1`,
    `2026-11-20T03:59:58.000Z   handoff from-session old-coord → terminal term_x   reason 合入 2 批`,
    `${SESSION_START}   session new-coord   pid 4242   coord-2`,
    '',
  ].join('\n'));
  const landed = (key, current, started) => {
    f.batch(key, current, [{ n: key, started, state: 'done', candidate: SHA }]);
    writeFileSync(join(f.pilot, `batch-${key}.md`), `${readFileSync(join(f.pilot, `batch-${key}.md`), 'utf8')}regression: ${SHA} exit 0\n`);
  };
  return { ...f, landed };
}

test('HANDOFF_COUNT 只數本 session 派工、已合入的 batch；達門檻印 HANDOFF_DUE', t => {
  const { landed, batch, probe } = handoffFixture(t);
  landed('81', 'closed', '2026-11-20T09:00:00+08:00');
  landed('83', `pushed ${SHA}`, '2026-11-20T10:00:00+08:00');
  landed('90', 'closed', '2026-11-20T12:30:00+08:00');
  landed('91', `merged ${SHA}`, '2026-11-20T13:00:00+08:00');
  batch('92', 'dispatched 2026-11-20T13:30:00+08:00', [{ n: 92, started: '2026-11-20T13:30:00+08:00' }]);
  batch('93', 'closed moved', [{ n: 93, started: '2026-11-20T13:40:00+08:00', state: 'moved batch-92' }]);
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(handoffOutput(result), ['HANDOFF_COUNT 2/2', 'HANDOFF_DUE']);
});

test('只有前任派的 batch 不計入：HANDOFF_COUNT 0/2，不印 HANDOFF_DUE', t => {
  const { landed, probe } = handoffFixture(t);
  landed('81', 'closed', '2026-11-20T09:00:00+08:00');
  landed('83', `pushed ${SHA}`, '2026-11-20T10:00:00+08:00');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(handoffOutput(result), ['HANDOFF_COUNT 0/2']);
});

test('沒有 sessions.md、coordinator 檔，或 sessions.md 沒有這個 pid 的 start 行時印 HANDOFF_COUNT 0/<門檻>、不報錯', t => {
  for (const options of [{ sessions: false }, { coordinator: false }]) {
    const { landed, probe } = handoffFixture(t, options);
    landed('90', 'closed', '2026-11-20T12:30:00+08:00');
    const result = probe();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(handoffOutput(result), ['HANDOFF_COUNT 0/2'], JSON.stringify(options));
  }
  const { landed, pilot, probe } = handoffFixture(t);
  writeFileSync(join(pilot, 'coordinator'), `pid 5555   loop yes   since ${SESSION_START}   name coord-3\n`);
  landed('90', 'closed', '2026-11-20T12:30:00+08:00');
  assert.deepEqual(handoffOutput(probe()), ['HANDOFF_COUNT 0/2']);
});

test('pid 被重用、start 行早於 coordinator 檔的 since 時以 since 為準：之間派的 batch 不算', t => {
  const { landed, pilot, probe } = handoffFixture(t);
  writeFileSync(join(pilot, 'coordinator'), `pid 4242   loop yes   since 2026-11-20T13:00:00+08:00   name coord-3\n`);
  landed('90', 'closed', '2026-11-20T12:30:00+08:00');
  landed('91', `merged ${SHA}`, '2026-11-20T13:30:00+08:00');
  assert.deepEqual(handoffOutput(probe()), ['HANDOFF_COUNT 1/2']);
});

test('--handoff-after <n> 帶入門檻；不是正整數時是用法錯誤', t => {
  const { landed, probe } = handoffFixture(t);
  landed('90', 'closed', '2026-11-20T12:30:00+08:00');
  landed('91', `merged ${SHA}`, '2026-11-20T13:00:00+08:00');
  assert.deepEqual(handoffOutput(probe({ args: ['--handoff-after', '3'] })), ['HANDOFF_COUNT 2/3']);
  assert.deepEqual(handoffOutput(probe({ args: ['--handoff-after', '1'] })), ['HANDOFF_COUNT 2/1', 'HANDOFF_DUE']);
  for (const bad of ['0', 'x', '1.5']) assert.equal(probe({ args: ['--handoff-after', bad] }).status, 2, bad);
});

// CoS item 88：coordinator 的 context 到門檻（預設 200000，adapter 的 `Handoff context: <n>`）也交接；transcript 從
// ${CLAUDE_CONFIG_DIR}/projects/*/$CLAUDE_CODE_SESSION_ID.jsonl 找，讀最後一則主線 assistant 的 usage；找不到時印 WARN、不觸發。
function contextFixture(t, { tokens, adapter } = {}) {
  const f = handoffFixture(t);
  const config = join(f.temp, 'claude-config');
  mkdirSync(join(config, 'projects', '-home-coord'), { recursive: true });
  const usage = (input, write, read) => ({ input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 50 });
  writeFileSync(join(config, 'projects', '-home-coord', 'sess-1.jsonl'), [
    { type: 'user', message: { role: 'user', content: '/loop /issue-pilot' } },
    { type: 'assistant', message: { role: 'assistant', usage: usage(1, 1000, 5000) } },
    { type: 'assistant', message: { role: 'assistant', usage: usage(2, tokens - 100002, 100000) } },
    { type: 'assistant', isSidechain: true, message: { role: 'assistant', usage: usage(1, 1, 999999) } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  if (adapter) {
    mkdirSync(join(f.repo, 'docs', 'agents'), { recursive: true });
    writeFileSync(join(f.repo, 'docs', 'agents', 'issue-run.md'), adapter);
    f.git('add', 'docs');
    f.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'adapter');
  }
  const extraEnv = { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: 'sess-1' };
  return { ...f, extraEnv };
}
const contextOutput = result => result.stdout.split('\n').filter(line => /^HANDOFF_/.test(line));

test('context 達門檻（預設 200000）印 HANDOFF_DUE context=<n>；sidechain 的 usage 不算', t => {
  const { probe, extraEnv } = contextFixture(t, { tokens: 200000 });
  const result = probe({ extraEnv });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(contextOutput(result), ['HANDOFF_COUNT 0/2', 'HANDOFF_CONTEXT 200000/200000', 'HANDOFF_DUE context=200000']);
});

test('context 在門檻以下時只印 HANDOFF_CONTEXT，不印 HANDOFF_DUE', t => {
  const { probe, extraEnv } = contextFixture(t, { tokens: 199999 });
  assert.deepEqual(contextOutput(probe({ extraEnv })), ['HANDOFF_COUNT 0/2', 'HANDOFF_CONTEXT 199999/200000']);
});

test('adapter 宣告的 `Handoff context: <n>` 改門檻；批數也到期時合成一行 HANDOFF_DUE', t => {
  const { probe, extraEnv, landed } = contextFixture(t, { tokens: 160000, adapter: '## Pilot\n\n- **Defaults.** Handoff context: 150000\n' });
  assert.deepEqual(contextOutput(probe({ extraEnv })), ['HANDOFF_COUNT 0/2', 'HANDOFF_CONTEXT 160000/150000', 'HANDOFF_DUE context=160000']);
  landed('90', 'closed', '2026-11-20T12:30:00+08:00');
  landed('91', `merged ${SHA}`, '2026-11-20T13:00:00+08:00');
  assert.deepEqual(contextOutput(probe({ extraEnv })), ['HANDOFF_COUNT 2/2', 'HANDOFF_CONTEXT 160000/150000', 'HANDOFF_DUE context=160000']);
});

test('讀不到 transcript 時印 HANDOFF_CONTEXT ?/<門檻> WARN，不觸發交接', t => {
  const { probe, extraEnv, temp } = contextFixture(t, { tokens: 300000 });
  const cases = [
    [{}, 'WARN no CLAUDE_CODE_SESSION_ID or PILOT_TRANSCRIPT'],
    [{ ...extraEnv, CLAUDE_CODE_SESSION_ID: 'gone' }, `WARN no transcript gone.jsonl under ${join(extraEnv.CLAUDE_CONFIG_DIR, 'projects')}`],
    [{ PILOT_TRANSCRIPT: join(temp, 'missing.jsonl') }, `WARN unreadable transcript ${join(temp, 'missing.jsonl')}: ENOENT`],
  ];
  for (const [env, warn] of cases) {
    const result = probe({ extraEnv: env });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(contextOutput(result), ['HANDOFF_COUNT 0/2', `HANDOFF_CONTEXT ?/200000 ${warn}`], JSON.stringify(env));
  }
  writeFileSync(join(temp, 'empty.jsonl'), '{"type":"user"}\n');
  assert.deepEqual(contextOutput(probe({ extraEnv: { PILOT_TRANSCRIPT: join(temp, 'empty.jsonl') } })),
    ['HANDOFF_COUNT 0/2', `HANDOFF_CONTEXT ?/200000 WARN no assistant usage in ${join(temp, 'empty.jsonl')}`]);
});

// #413 第 1 項（investing#516 第 1 項、investing#533 第 2 項）：pilot-watch 已印 `RESULT … DONE 508 <sha>`，worker 隨後結束，
// 下一次 Probe 印 `WORKER 508 STUCK exited`、batch 列仍 running。畫面上沒有結果行時改讀 watch 記下的 `.scratch/pilot/results/<handle>`。
test('畫面沒有結果行、terminal 已結束：讀 watch 記下的結果，印 WORKER <n> DONE 並由 --apply 寫回', t => {
  const { batch, probe, pilot } = fixture(t, { screens: {
    term_508: { status: 'exited', tail: ['Bye!'] },
    term_437: { status: 'running', tail: ['● 取消 loop', '❯'] },
  } });
  batch('437-508', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 437, started: ago(30) }, { n: 508, started: ago(30) }]);
  mkdirSync(join(pilot, 'results'));
  writeFileSync(join(pilot, 'results', 'term_508'), `${ago(2)} DONE 508 ${SHA}\n`);
  writeFileSync(join(pilot, 'results', 'term_437'), `${ago(3)} STOP 437 decision 取捨\n`);
  const result = probe({ args: ['--apply'] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lines(result).includes(`WORKER 508 DONE ${SHA}`), result.stdout);
  assert.ok(lines(result).includes('WORKER 437 STOP decision 取捨'), result.stdout);
  const text = readFileSync(join(pilot, 'batch-437-508.md'), 'utf8');
  assert.match(text, new RegExp(`\\| 508 \\|.*\\| done \\| ${SHA} \\|`));
  assert.match(text, /\| 437 \|.*\| stop \| +\|/);
});

test('watch 的記錄早於成員的 started 或最後一次 resumed、號碼不符時不算；畫面上的結果行優先', t => {
  const OTHER = 'c'.repeat(40);
  const { batch, probe, pilot } = fixture(t, { screens: {
    term_1: { status: 'exited', tail: ['Bye!'] },
    term_2: { status: 'exited', tail: ['Bye!'] },
    term_3: { status: 'exited', tail: ['Bye!'] },
    term_4: { status: 'running', tail: [`DONE 4 ${OTHER}`, '❯'] },
  } });
  batch('1-4', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 1, started: ago(10) }, { n: 2, started: ago(30) }, { n: 3, started: ago(30) }, { n: 4, started: ago(30) }]);
  const file = join(pilot, 'batch-1-4.md');
  writeFileSync(file, `${readFileSync(file, 'utf8')}resumed: #2 ${ago(5)} -\n`);
  mkdirSync(join(pilot, 'results'));
  writeFileSync(join(pilot, 'results', 'term_1'), `${ago(20)} DONE 1 ${SHA}\n`);
  writeFileSync(join(pilot, 'results', 'term_2'), `${ago(8)} DONE 2 ${SHA}\n`);
  writeFileSync(join(pilot, 'results', 'term_3'), `${ago(2)} DONE 99 ${SHA}\n`);
  writeFileSync(join(pilot, 'results', 'term_4'), `${ago(2)} DONE 4 ${SHA}\n`);
  const out = lines(probe());
  for (const n of [1, 2, 3]) assert.ok(out.includes(`WORKER ${n} STUCK exited`), out.join('\n'));
  assert.ok(out.includes(`WORKER 4 DONE ${OTHER}`), out.join('\n'));
});

// CoS item 89：#552 把 Retro trigger 寫在 issue-pilot Project hooks 步驟的後半，adapter「Project tick hooks：沒有」的 coordinator 照字面整步跳過，
// retro-candidates 積到 20 張、最舊 74 小時沒觸發。Probe 每輪印 pilot-retro-due 的那一行，不靠 coordinator 記得去跑。
test('adapter 有 Retro trigger 條目時印 RETRO_ 行（重用 tracker 查詢，不再跑 gh issue list）；沒有條目不印（CoS item 89）', t => {
  const created = hours => new Date(Date.now() - hours * 3_600_000).toISOString();
  const retro = (number, hours, body = '1. x') => ({ number, body, createdAt: created(hours), labels: { nodes: [{ name: 'retro-candidates' }] }, blockedBy: { nodes: [] }, parent: null });
  const { probe, repo, temp, ghLog } = fixture(t, { issues: [retro(1, 75), retro(2, 1), retro(3, 1, 'From: retro-collect\n1. y'), { ...retro(4, 99), labels: { nodes: [{ name: 'ready-for-agent' }] } }] });
  const retroLine = result => result.stdout.split('\n').filter(line => line.startsWith('RETRO_'));
  assert.deepEqual(retroLine(probe()), [], '沒有 adapter：不印');
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n\n## Pilot\n\n見 [coordinator.md](coordinator.md)。\n');
  // 實況：Project tick hooks 是「沒有」，Retro trigger 條目在 Pilot 段連到的檔裡。
  writeFileSync(join(repo, 'docs/agents/coordinator.md'), '- **Project tick hooks.** 預設：沒有。\n\n- **Retro trigger.** `Retro trigger: count=5 age=8h`。\n');
  const due = probe();
  assert.equal(due.status, 0, due.stderr);
  assert.deepEqual(retroLine(due), [`RETRO_DUE 2 oldest=75.0h → node scripts/pilot-retro-due.mjs ${repo} --start`]);
  const order = due.stdout.trim().split('\n');
  assert.ok(order.indexOf(retroLine(due)[0]) < order.findIndex(line => line.startsWith('HANDOFF_COUNT ')), '在 HANDOFF_COUNT 之前');
  assert.doesNotMatch(readFileSync(ghLog, 'utf8'), /"issue","list"/, '用 probe 已抓的 Issue');
  const elsewhere = join(temp, 'elsewhere');
  mkdirSync(elsewhere);
  const collectIn = probe({ args: ['--retro-collect-in', elsewhere] });
  assert.deepEqual(retroLine(collectIn), [`RETRO_DUE 2 oldest=75.0h → node scripts/pilot-retro-due.mjs ${repo} --collect-in ${elsewhere} --start`]);
  writeFileSync(join(repo, '.scratch/pilot/batch-523.md'), '# batch 523\ncurrent: staged abc1234\n');
  assert.deepEqual(retroLine(probe()), ['RETRO_WAIT staged 523 2 oldest=75.0h']);
});

// #1032：RETRO_ 行在改寫帳本之前判斷；worker 剛結束的那一輪要用剛數的成員數，不用帳本的舊值，否則同一輪又派下一個 worker，retro 永遠輪不到。
test('Retro trigger 填 repo-cap=1：有成員在跑時印 RETRO_WAIT repo-cap 2/1，成員剛 DONE 的那一輪就印 RETRO_DUE', t => {
  const created = new Date(Date.now() - 75 * 3_600_000).toISOString();
  for (const [screen, ledgerCount, expected] of [
    [{ status: 'running', tail: ['✻ Working… (esc to interrupt)', '❯'] }, 0, /^RETRO_WAIT repo-cap 2\/1 1 oldest=75\.0h$/],
    [{ status: 'running', tail: [`DONE 7 ${SHA}`, '❯'] }, 1, /^RETRO_DUE 1 oldest=75\.0h → /],
  ]) {
    const { probe, repo, temp, batch } = fixture(t, {
      issues: [{ number: 1, body: '1. x', createdAt: created, labels: { nodes: [{ name: 'retro-candidates' }] }, blockedBy: { nodes: [] }, parent: null }],
      screens: { term_7: screen },
    });
    mkdirSync(join(repo, 'docs/agents'), { recursive: true });
    writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n\n## Pilot\n\n- **Retro trigger.** `Retro trigger: count=5 age=8h repo-cap=1`。\n');
    batch('7', 'dispatched 2026-12-09T10:00:00+08:00', [{ n: 7 }]);
    const ledger = join(temp, 'retro-cap.tsv');
    writeFileSync(ledger, `${basename(repo)}\t${ledgerCount}\t${new Date().toISOString()}\n`);
    const result = probe({ args: ['--apply', '--capacity', basename(repo)], extraEnv: { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' } });
    assert.match(result.stdout.split('\n').find(line => line.startsWith('RETRO_')) ?? '', expected, result.stdout + result.stderr);
  }
});

// #881（investing retro 1209b）：--retro-collect-in 打錯成不存在的路徑，照印 `RETRO_IDLE 0 oldest=-`、exit 0；改對路徑後同一時段是 `RETRO_IDLE 1 oldest=0.0h`。
test('--retro-collect-in 的路徑不存在：只印 STOP retro-collect-in <path> missing、exit 4，--apply 什麼都不寫；路徑存在時照舊印 RETRO_ 行', t => {
  const created = hours => new Date(Date.now() - hours * 3_600_000).toISOString();
  const { probe, repo, temp, pilot, batch } = fixture(t, {
    issues: [{ number: 1, body: '1. x', createdAt: created(1), labels: { nodes: [{ name: 'retro-candidates' }] }, blockedBy: { nodes: [] }, parent: null }],
    screens: { term_7: { status: 'running', tail: [`DONE 7 ${SHA}`, '❯'] } },
  });
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n\n## Pilot\n\n- **Retro trigger.** `Retro trigger: count=5 age=8h`。\n');
  batch('7', 'dispatched 2026-12-09T10:00:00+08:00', [{ n: 7 }]);
  const missing = join(temp, 'no-such-checkout');
  const stopped = probe({ args: ['--apply', '--retro-collect-in', missing] });
  assert.equal(stopped.stdout, `STOP retro-collect-in ${missing} missing\n`, stopped.stderr);
  assert.equal(stopped.status, 4);
  assert.match(readFileSync(join(pilot, 'batch-7.md'), 'utf8'), /\| running \|/, '--apply 沒寫回 DONE');
  mkdirSync(missing);
  const present = probe({ args: ['--retro-collect-in', missing] });
  assert.equal(present.status, 0, present.stderr);
  assert.deepEqual(present.stdout.split('\n').filter(line => /^(RETRO_|STOP )/.test(line)), ['RETRO_IDLE 1 oldest=1.0h threshold count=5 age=8h']);
  assert.deepEqual(probe().stdout.split('\n').filter(line => /^(RETRO_|STOP )/.test(line)), ['RETRO_IDLE 1 oldest=1.0h threshold count=5 age=8h'], '沒帶旗標：不變');
});

test('tracker 查詢失敗時 Retro trigger 由 pilot-retro-due 自己查（gh 也失敗時 RETRO_FAILED，不中斷其他行）', t => {
  const { probe, repo } = fixture(t, { issues: null });
  mkdirSync(join(repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(repo, 'docs/agents/issue-run.md'), '# adapter\n\n## Pilot\n\n- **Retro trigger.** 預設門檻。\n');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^POOL_FAILED /m);
  assert.match(result.stdout, /^RETRO_FAILED gh exit 1/m);
  assert.match(result.stdout, /^HANDOFF_COUNT /m);
});

// #693（#679）：前任以背景跑的 `pilot-land.mjs push` 還在等 CI，Probe 卻印 RESUME_PUSH，照 Push gate 字面要從第 1 步重做。
// push 在主 checkout 的 `.scratch/pilot/landing.pid` 持鎖；鎖的 pid 還是 pilot-land、子命令是 push 時改印 `PUSHING <key> pid=<pid> out=<輸出檔>`，
// 不印 RESUME_PUSH；pid 已死、或活著的是 Stage 的鎖時照舊 RESUME_PUSH。
test('merged 的 batch 待推、push 鎖的 pid 還活著：印 PUSHING <key> pid=<pid> out=<檔>，不印 RESUME_PUSH；pid 已死照舊', t => {
  const { batch, probe, git, pilot, temp } = fixture(t);
  git('switch', '-q', '-c', 'pilot/integration');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'staged');
  const staged = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  batch('11', `merged ${staged}`, [{ n: 11, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-11.md'), readFileSync(join(pilot, 'batch-11.md'), 'utf8') + `regression: ${staged} exit 0 CHECK_PASS tests 1\n`);
  const file = join(temp, 'pilot-land.mjs');
  writeFileSync(file, 'setTimeout(() => {}, 60000);\n');
  const child = spawn(process.execPath, [file], { stdio: 'ignore' });
  t.after(() => child.kill());
  const out = join(pilot, 'landing-push.out');
  const lock = join(pilot, 'landing.pid');
  writeFileSync(lock, `pid=${child.pid} command=push key=pilot/integration out=${out}\n`);
  let lines_ = lines(probe());
  assert.ok(lines_.includes(`PUSHING 11 pid=${child.pid} out=${out}`), lines_.join('\n'));
  assert.ok(!lines_.includes('RESUME_PUSH 11'), lines_.join('\n'));
  // Stage 的鎖不是 push：照舊 RESUME_PUSH。
  writeFileSync(lock, `pid=${child.pid} command=stage key=12 out=${out}\n`);
  assert.ok(lines(probe()).includes('RESUME_PUSH 11'));
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  writeFileSync(lock, `pid=${gone} command=push key=pilot/integration out=${out}\n`);
  lines_ = lines(probe());
  assert.ok(lines_.includes('RESUME_PUSH 11'), lines_.join('\n'));
  assert.ok(!lines_.some(line => line.startsWith('PUSHING ')), lines_.join('\n'));
});

// #1007：已推的 batch 在 sync-main 後保留舊 regression 行（#523），tip 一定不同；push 還在跑時印 NOT_IN_MAIN <key> tip 會讓後繼 coordinator 誤報。
test('merged 的 batch 在 sync-main 後 tip 前進：push 鎖的 pid 還活著印 PUSHING，pid 已死印 NOT_IN_MAIN <key> tip', t => {
  const { batch, probe, git, pilot, temp } = fixture(t);
  git('switch', '-q', '-c', 'pilot/integration');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'staged');
  const staged = git('rev-parse', 'HEAD');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'sync-main');
  const tip = git('rev-parse', 'HEAD').slice(0, 7);
  git('switch', '-q', 'main');
  batch('11', `merged ${staged}`, [{ n: 11, state: 'done', candidate: 'abc1234' }]);
  writeFileSync(join(pilot, 'batch-11.md'), readFileSync(join(pilot, 'batch-11.md'), 'utf8') + `regression: ${staged} exit 0 CHECK_PASS tests 1\n`);
  const file = join(temp, 'pilot-land.mjs');
  writeFileSync(file, 'setTimeout(() => {}, 60000);\n');
  const child = spawn(process.execPath, [file], { stdio: 'ignore' });
  t.after(() => child.kill());
  const out = join(pilot, 'landing-push.out');
  const lock = join(pilot, 'landing.pid');
  writeFileSync(lock, `pid=${child.pid} command=push key=pilot/integration out=${out}\n`);
  let lines_ = lines(probe());
  assert.ok(lines_.includes(`PUSHING 11 pid=${child.pid} out=${out}`), lines_.join('\n'));
  assert.ok(!lines_.some(line => line.startsWith('NOT_IN_MAIN ')), lines_.join('\n'));
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  writeFileSync(lock, `pid=${gone} command=push key=pilot/integration out=${out}\n`);
  lines_ = lines(probe());
  assert.ok(lines_.includes(`NOT_IN_MAIN 11 tip ${tip}`), lines_.join('\n'));
  assert.ok(!lines_.some(line => line.startsWith('PUSHING ')), lines_.join('\n'));
});

// #837：Stage 與 push 共用 `.scratch/pilot/landing.pid`；前一批的 push（或 Stage）還在跑時，另一批全員 done 印 STAGEABLE，
// coordinator 照跑 Stage 只得到 `STOP busy push pilot/integration pid=…`（exit 4）。鎖的 pid 還活著時改印 `STAGE_WAIT <key> <command> pid=<pid> out=<檔>`，
// 不印 STAGEABLE、也不印 CONFLICT；pid 已死照舊 STAGEABLE。
test('dispatched 的 batch 全員 done、landing 鎖的 pid 還活著：印 STAGE_WAIT，不印 STAGEABLE；pid 已死照舊', t => {
  const { batch, probe, pilot, temp } = fixture(t);
  batch('22', 'dispatched 2026-10-30T17:31:36+08:00', [{ n: 22, state: 'done', candidate: 'abc1234' }]);
  const file = join(temp, 'pilot-land.mjs');
  writeFileSync(file, 'setTimeout(() => {}, 60000);\n');
  const child = spawn(process.execPath, [file], { stdio: 'ignore' });
  t.after(() => child.kill());
  const out = join(pilot, 'landing-push.out');
  const lock = join(pilot, 'landing.pid');
  for (const command of ['push', 'stage']) {
    writeFileSync(lock, `pid=${child.pid} command=${command} key=pilot/integration out=${out}\n`);
    const lines_ = lines(probe());
    assert.ok(lines_.includes(`STAGE_WAIT 22 ${command} pid=${child.pid} out=${out}`), lines_.join('\n'));
    assert.ok(!lines_.some(line => /^(STAGEABLE|CONFLICT) /.test(line)), lines_.join('\n'));
  }
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  writeFileSync(lock, `pid=${gone} command=push key=pilot/integration out=${out}\n`);
  const lines_ = lines(probe());
  assert.ok(lines_.includes('STAGEABLE 22'), lines_.join('\n'));
  assert.ok(!lines_.some(line => line.startsWith('STAGE_WAIT ')), lines_.join('\n'));
});

// #724（#720-A）：743810d1 的暫停情境，owner 暫停後 coordinator 下一輪：hold 檔已是 pause（pilot-hold pause 寫的 kind pause、by），
// Probe 照印 HOLD（既有讀者不改），多印 PAUSED <原因>，不印 Pick／Dispatch 行（POOL_READY／POOL_TRIAGE／POOL_EMPTY、UNPARK、UNPARK_FRESH、UNBLOCKED），也不印 HANDOFF_DUE。
const PAUSE_HOLD = '{"since":"2026-11-27T14:05:00+08:00","reason":"owner 暫停：先收 retro 1127a","session":"743810d1-0000-4000-8000-000000000000","kind":"pause","by":"owner"}\n';
const pausedFixture = (t, hold) => {
  const ctx = fixture(t, { issues: [issue(5, ''), issue(6, '', { labels: ['needs-triage'] })] });
  ctx.batch('94', 'dispatched 2026-11-27T13:57:05+08:00', [{ n: 94, state: 'parked after #123', candidate: SHA }]);
  ctx.batch('123', 'closed', [{ n: 123, state: 'done', candidate: SHA }]);
  if (hold !== undefined) writeFileSync(join(ctx.pilot, 'hold'), hold);
  return ctx;
};
const pickDispatch = out => out.filter(line => /^(POOL_(READY|TRIAGE|EMPTY)\b|UNPARK(_FRESH)? |UNBLOCKED |HANDOFF_DUE\b)/.test(line));

test('hold 是 pause 時印 HOLD 與 PAUSED <原因>，不印 Pick／Dispatch 行（743810d1，#724）', t => {
  const result = pausedFixture(t, PAUSE_HOLD).probe();
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.split('\n');
  assert.deepEqual(out.slice(0, 2), ['HOLD', 'PAUSED owner 暫停：先收 retro 1127a']);
  assert.deepEqual(pickDispatch(out), []);
  assert.ok(out.some(line => line.startsWith('HANDOFF_COUNT ')), result.stdout);
});

for (const [name, hold] of [['沒有 hold', undefined], ['一般 hold（無 kind）', '{"since":"2026-11-27T14:05:00+08:00","reason":"等 #27 合入","session":"s"}\n'], ['舊的空檔', '']]) {
  test(`${name}時照舊印 Pick／Dispatch 行，不印 PAUSED（#724）`, t => {
    const result = pausedFixture(t, hold).probe();
    assert.equal(result.status, 0, result.stderr);
    const out = result.stdout.split('\n');
    assert.equal(out.includes('HOLD'), hold !== undefined);
    assert.ok(!out.some(line => line.startsWith('PAUSED')), result.stdout);
    assert.deepEqual(pickDispatch(out), ['POOL_READY 5', 'POOL_TRIAGE 6', 'UNPARK 94']);
  });
}

// investing retro 1201b（#744）：#515 結論無 diff、已由 consumer 的結案指令關掉，那列是 stop；probe 只印 MOVE，coordinator 手刪那列才印 STAGEABLE 515。
test('batch 一列 stop、一列 done：probe 印 MOVE 不印 STAGEABLE；pilot-batch close-nochange 收掉 stop 列後印 STAGEABLE', t => {
  const { batch, probe, pilotBatch } = fixture(t);
  batch('515', 'dispatched 2026-12-01T10:00:00+08:00', [{ n: 515, state: 'stop' }, { n: 662, state: 'done', candidate: SHA }]);
  const before = lines(probe());
  assert.ok(before.includes('MOVE 515 662'), before.join('\n'));
  assert.ok(!before.some(line => line.startsWith('STAGEABLE ')), before.join('\n'));
  const closed = pilotBatch('close-nochange', '515', '515');
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  assert.equal(closed.stdout, 'STOP_RETRO_SKIP 515 no-transcript\nCLOSED_NOCHANGE 515 515\n');
  const after = lines(probe());
  assert.ok(after.includes('STAGEABLE 515'), after.join('\n'));
  assert.ok(!after.some(line => line.startsWith('MOVE ')), after.join('\n'));
});

// #747：外部 blocker（副本來源 repo 的 Issue）已關閉、修正 commit 已是副本釘住 commit 的祖先時印 EXTERNAL_FIX_SYNCED。
// fake gh 回放 GitHub REST 回應（--jq 之後的輸出），不連網；api 以路徑為鍵，沒有的路徑當成 HTTP 404。
const FIX = '5e75b5a629b2fa30cc62940e816e26ff446a6069';
const PIN = '75d98fe0000000000000000000000000000000aa';
// 等價於 investing#515 被 templates#421 擋住：範本來源 repo 換成假名。
const SOURCE = 'acme/templates';
const externalWorld = (overrides = {}) => ({
  [`repos/${SOURCE}/issues/421/timeline`]: [
    { event: 'referenced', commit_id: FIX, commit_url: `https://api.github.com/repos/${SOURCE}/commits/${FIX}` },
    { event: 'closed', commit_id: null, commit_url: null },
  ].map(event => JSON.stringify(event)).join('\n') + '\n',
  [`repos/${SOURCE}/commits/${FIX}`]: JSON.stringify(['skills/engineering/setup-workflow/templates/claude-hook-tab-state.test.mjs']) + '\n',
  [`repos/${SOURCE}/compare/${FIX}...${PIN}`]: 'ahead\n',
  ...overrides,
});
const fakeGh = (world, calls = []) => (...args) => {
  calls.push(args);
  const path = args[1];
  const reply = world[path];
  if (reply === undefined || reply instanceof Error) throw reply ?? new Error(`gh api ${path} 失敗：HTTP 404: Not Found`);
  return reply;
};
const externalManifest = {
  source: SOURCE,
  copies: {
    'scripts/claude-hook-tab-state.mjs': { template: 'skills/engineering/setup-workflow/templates/claude-hook-tab-state.mjs', commit: PIN },
    'scripts/claude-hook-tab-state.test.mjs': { template: 'skills/engineering/setup-workflow/templates/claude-hook-tab-state.test.mjs', commit: PIN },
  },
};
const consumerIssue = (blockers = [{ number: 421, state: 'CLOSED', repository: { nameWithOwner: SOURCE } }], extra = {}) => ({
  number: 515, title: 'tab-state', body: '', labels: { nodes: [{ name: 'ready-for-agent' }] }, assignees: { nodes: [] },
  blockedBy: { nodes: blockers }, blocking: { nodes: [] }, comments: { nodes: [] }, timelineItems: { nodes: [] },
  closedByPullRequestsReferences: { nodes: [] }, subIssuesSummary: { total: 0 }, ...extra,
});

test('externalFixLines：外部 blocker 已關閉、修正 commit 是副本釘住 commit 的祖先時印 EXTERNAL_FIX_SYNCED（#747，investing#515 的情形）', () => {
  const lines = externalFixLines([consumerIssue()], 'acme/app', { manifest: externalManifest, gh: fakeGh(externalWorld()) });
  assert.deepEqual(lines, ['EXTERNAL_FIX_SYNCED 515 templates#421']);
});

test('externalFixLines：外部 blocker 開著、沒有 referenced commit、修正不動副本、釘住的 commit 早於修正，都不印（#747）', () => {
  const run = (world, issue = consumerIssue()) => externalFixLines([issue], 'acme/app', { manifest: externalManifest, gh: fakeGh(world) });
  const timeline = events => ({ [`repos/${SOURCE}/issues/421/timeline`]: events.map(event => JSON.stringify(event)).join('\n') + '\n' });
  // 原生 blocker 還開著：Issue 不在 ready 桶，batch 成員也不查。
  assert.deepEqual(externalFixLines([consumerIssue([{ number: 421, state: 'OPEN', repository: { nameWithOwner: SOURCE } }])], 'acme/app',
    { batched: new Set(['515']), manifest: externalManifest, gh: fakeGh(externalWorld()) }), []);
  // 只寫在本文的 blocker 還開著。
  assert.deepEqual(run(externalWorld({ [`repos/${SOURCE}/issues/421`]: 'open\n' }), consumerIssue([], { body: 'Blocked by: acme/templates#421\n' })), []);
  assert.deepEqual(run(externalWorld(timeline([{ event: 'closed', commit_id: null }]))), [], '沒有 referenced commit');
  assert.deepEqual(run(externalWorld(timeline([{ event: 'referenced', commit_id: FIX, commit_url: `https://api.github.com/repos/acme/app/commits/${FIX}` }, { event: 'closed', commit_id: null }]))), [], '別的 repo 提到該單的 commit 不是修正');
  assert.deepEqual(run(externalWorld(timeline([{ event: 'closed', commit_id: null }, { event: 'referenced', commit_id: FIX, commit_url: `https://api.github.com/repos/${SOURCE}/commits/${FIX}` }]))), [], '關閉之後才提到的 commit 不算');
  assert.deepEqual(run(externalWorld({ [`repos/${SOURCE}/commits/${FIX}`]: '["README.md"]\n' })), [], '修正動的檔不在清單');
  for (const status of ['behind', 'diverged']) assert.deepEqual(run(externalWorld({ [`repos/${SOURCE}/compare/${FIX}...${PIN}`]: `${status}\n` })), [], status);
});

test('externalFixLines：只寫在本文 Blocked by 的外部 blocker 也查；同一個 blocker 只查一次；batch 成員也查（#747）', () => {
  const calls = [];
  const issues = [consumerIssue([], { body: '## 關聯\n\nBlocked by: acme/templates#421\n' }), consumerIssue(undefined, { number: 600, labels: { nodes: [] } })];
  const lines = externalFixLines(issues, 'acme/app', { batched: new Set(['600']), manifest: externalManifest, gh: fakeGh(externalWorld({ [`repos/${SOURCE}/issues/421`]: 'closed\n' }), calls) });
  assert.deepEqual(lines, ['EXTERNAL_FIX_SYNCED 515 templates#421', 'EXTERNAL_FIX_SYNCED 600 templates#421']);
  assert.equal(calls.filter(args => args[1].endsWith('/timeline')).length, 1, JSON.stringify(calls));
});

test('externalFixLines：gh 失敗印 EXTERNAL_FIX_UNKNOWN，其他 Issue 照查；沒有清單或 blocker 不是清單 source 時不查（#747）', () => {
  const other = consumerIssue([{ number: 9, state: 'CLOSED', repository: { nameWithOwner: SOURCE } }], { number: 700 });
  const world = externalWorld({ [`repos/${SOURCE}/issues/9/timeline`]: new Error('gh api repos/acme/templates/issues/9/timeline 失敗：HTTP 403: API rate limit exceeded') });
  assert.deepEqual(externalFixLines([other, consumerIssue()], 'acme/app', { manifest: externalManifest, gh: fakeGh(world) }),
    ['EXTERNAL_FIX_SYNCED 515 templates#421', 'EXTERNAL_FIX_UNKNOWN 700 templates#9 gh api repos/acme/templates/issues/9/timeline 失敗：HTTP 403: API rate limit exceeded']);
  const calls = [];
  assert.deepEqual(externalFixLines([consumerIssue()], 'acme/app', { manifest: undefined, gh: fakeGh(world, calls) }), []);
  assert.deepEqual(externalFixLines([consumerIssue([{ number: 421, state: 'CLOSED', repository: { nameWithOwner: 'acme/lib' } }])], 'acme/app', { manifest: externalManifest, gh: fakeGh(world, calls) }), []);
  assert.deepEqual(calls, []);
});

// #1059：擱置的 done 成員不印 STAGEABLE／CONFLICT，staged 沒過的那批不印 RESTAGE；拿掉 held 行就恢復。
test('done 成員有 held 行：印 HELD <n> <原因>，不印 STAGEABLE、CONFLICT、RESTAGE', t => {
  const { batch, probe, pilot } = fixture(t);
  batch('7', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 7, state: 'done', candidate: SHA }]);
  batch('8', `staged ${SHA} onto ${SHA}`, [{ n: 8, state: 'done', candidate: SHA }]);
  writeFileSync(join(pilot, 'batch-8.md'), `${readFileSync(join(pilot, 'batch-8.md'), 'utf8')}regression: ${SHA} exit 4\n`);
  const only = () => lines(probe()).filter(line => /^(HELD|STAGEABLE|RESTAGE|CONFLICT)/.test(line));
  assert.deepEqual(only(), ['STAGEABLE 7', 'RESTAGE 8 regression-failed 4']);
  const texts = [7, 8].map(n => [join(pilot, `batch-${n}.md`), n]).map(([file, n]) => [file, n, readFileSync(file, 'utf8')]);
  for (const [file, n, text] of texts) writeFileSync(file, `${text}held: #${n} 2026-12-24T00:00:00+08:00 先改 #${n}\n`);
  assert.deepEqual(only(), ['HELD 7 先改 #7', 'HELD 8 先改 #8']);
  // Regression 跑的時候才擱置、後來通過：不印的話沒有任何一行提醒它停在這裡
  writeFileSync(texts[1][0], readFileSync(texts[1][0], 'utf8').replace('exit 4', 'exit 0'));
  assert.deepEqual(only(), ['HELD 7 先改 #7', 'HELD 8 先改 #8']);
});

test('unparkLines：只差 keep-open 成員沒關單的 batch（kept-open）也解開等它的成員（#1053）', () => {
  const landed = { key: '7', current: `pushed ${SHA}`, members: [{ n: '7', state: 'done' }] };
  const waiting = { key: '9', current: 'dispatched x', members: [{ n: '9', state: 'parked after #7' }] };
  assert.deepEqual(unparkLines([landed, waiting]), []);
  assert.deepEqual(unparkLines([{ ...landed, keptOpen: true }, waiting]), ['UNPARK 9']);
});

// #1053：等名額逾時印 regression-failed 75，看起來像檢查沒過。
test('restageLines：exit 75 是負載關卡，印 slot-timeout 或 ci-pending；別的 exit 照舊', () => {
  const text = line => `current: staged ${SHA} onto ${SHA}\nregression: ${SHA} exit ${line}\n`;
  const restage = line => { const { current, regression, regressionExit, loadStop } = parseBatch(text(line)); return restageLines('7', current, regression, regressionExit, undefined, undefined, loadStop); };
  assert.deepEqual(restage('75'), ['RESTAGE 7 slot-timeout']);
  assert.deepEqual(restage('75 CI_PENDING https://x/1'), ['RESTAGE 7 ci-pending']);
  assert.deepEqual(restage('1'), ['RESTAGE 7 regression-failed 1']);
  assert.deepEqual(restage('0'), []);
});

// #1059：117 行 OVERLAP、11 行 CONFLICT 佔一次輸出的 92%，每輪都沒變。
test('--apply 的 OVERLAP、CONFLICT 和同一個 coordinator 上一輪相同時合成一行；有變、換 coordinator、不帶 --apply 時全印', t => {
  const { repo, git, batch, probe, pilot } = rulesFixture(t);
  for (const n of [8, 9, 10]) memberBranch(repo, git, n, 'pilot/integration', { 'tool.mjs': `#${n}\n` });
  batch('8-9-10', 'dispatched 2026-10-31T00:00:00+08:00', [8, 9, 10].map(n => ({ n, state: 'done', candidate: SHA })));
  const only = (...args) => lines(probe({ args })).filter(line => /^(OVERLAP|CONFLICT)/.test(line));
  const full = only();
  assert.equal(full.filter(line => line.startsWith('OVERLAP ')).length, 3, full.join('\n'));
  assert.equal(full.filter(line => line.startsWith('CONFLICT ')).length, 3);
  assert.deepEqual(only('--apply'), full, '沒有登記 coordinator');
  writeFileSync(join(pilot, 'coordinator'), 'pid 123   loop dynamic   since 2026-12-24T00:00:00+08:00   name a\n');
  assert.deepEqual(only('--apply'), full);
  assert.deepEqual(only('--apply'), ['CONFLICT_UNCHANGED 8-9-10 3', 'OVERLAP_UNCHANGED 3']);
  assert.deepEqual(only(), full);
  // 候選換了、衝突的檔沒變也重印；中途丟錯的那一輪什麼都沒印，不算看過
  const file = join(pilot, 'batch-8-9-10.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(SHA, 'b'.repeat(40)));
  mkdirSync(join(pilot, 'status.md'));
  assert.notEqual(probe({ args: ['--apply', '--status'] }).status, 0);
  rmSync(join(pilot, 'status.md'), { recursive: true });
  assert.deepEqual(only('--apply'), [...full.filter(line => line.startsWith('CONFLICT ')), 'OVERLAP_UNCHANGED 3']);
  memberBranch(repo, git, 11, 'pilot/integration', { 'tool.mjs': '#11\n' });
  batch('11', 'dispatched 2026-10-31T00:00:00+08:00', [{ n: 11, state: 'running' }]);
  const changed = only('--apply');
  assert.equal(changed.filter(line => line.startsWith('OVERLAP ')).length, 6, changed.join('\n'));
  assert.ok(changed.includes('CONFLICT_UNCHANGED 8-9-10 3'));
  writeFileSync(join(pilot, 'coordinator'), 'pid 456   loop dynamic   since 2026-12-25T00:00:00+08:00   name b\n');
  assert.equal(only('--apply').filter(line => /_UNCHANGED/.test(line)).length, 0);
});
