// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { FAST, fakeOrcaPrelude, orcaReplySource } from './test/fake-orca.mjs';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';
import { copyScripts } from './test/script-deps.mjs';

const script = new URL('./pilot-dispatch.mjs', import.meta.url).pathname;
const SESSION = 'sess-me';
// 子行程（issue-pool.mjs 的認領判斷）與測試行程用同一個主機名：不讀 os.hostname()，主機名在測試期間變動（macOS 沒設 HostName 時隨 DHCP／mDNS）就會整組 not-claimed（#818）。
const HOST = 'test-box';
const MINE = `認領：${HOST}／${SESSION}`;
// pre-commit hook 匯出 GIT_DIR 等變數；繼承下去，腳本的 git 會指回本 repo 而不是 fixture。
// CLAUDE_CODE_REMOTE、GH_TRACKER_REST：gh-tracker.mjs 看到就改走 REST，假 gh 只認得 `gh issue …`（#1116）。
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !['CLAUDE_CODE_REMOTE', 'GH_TRACKER_REST'].includes(key))), ISSUE_POOL_HOSTNAME: HOST };
const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

// 主 checkout（有 pilot/integration）與記錄呼叫的假 Orca CLI。`worktree create` 依 `modes[<n>]`：
//   ok      建好 worktree、回 ok:true；
//   late    建好 worktree，卻回 ok:false（2026-10-30 實際發生：worktree 已建好、create 回 "ok": false）；
//   fail    回 ok:false、不建 worktree；
//   bare    同 ok，另把主 checkout 設成 bare（Orca 從 WSL 建 worktree 的副作用）；
//   selector     同 ok，但第一次 `terminal create` 回 selector_not_found（#394：Orca 還沒登記剛建好的 worktree）；
//   unregistered 同 ok，但 create 之後前兩次 `worktree list` 不列它，列出之前 `terminal create` 都回 selector_not_found；
//   shell   同 ok，但分頁只有 shell（G22：`--command claude` 沒啟動 claude），`terminal read` 一直只回 shell 提示；
//   drops   第一次讀畫面是 Claude Code、之後都是 shell；
//   exits   claude 先起來，等 tui-idle 時又退回 shell；hang 的 `terminal read` 永遠不回；
//   stale-banner 同 shell，但 shell 提示上方殘留 Claude Code 的 banner 與含版本字串的錯誤訊息；slow 的 `terminal read` 300 毫秒後才回 Claude Code 的提示列。
// `terminal read` 平常是 Claude Code 的開場 banner、最後一行是 `⏵⏵` 模式列（#590：--unit 看到最後一行是 Claude Code 的提示列才送 brief）。請求 unit 的 modes 鍵是 `req-<n>`。
// `worktree list` 以真實樣本（worktree-list.json）列出 fixture 的每個 worktree，WSL 樣本時路徑寫成 Orca 在 WSL 回的 UNC 形式（`\\wsl.localhost\Ubuntu\…`）。
// `orcaDown` 為真時 `worktree list` 在 stderr 印兩行訊息、exit 1，不印 JSON（#394：Orca CLI 整個不能用）。
// `guard` 是 Bare guard（pilot-unbare.sh）的內容：有給時把 dispatch 與它的相依複製到暫存的 scripts/，guard 放在旁邊。
// 每次呼叫都把 stdin 讀光並記下讀到幾個位元組：Orca CLI 會吃掉 stdin，`while read` 迴圈因此只派到第一個成員。
// `waitHangs` 為真時 `terminal wait` 永遠不回。
// 假 CLI 原始碼在 template literal 裡：反斜線寫兩次、不寫反引號，產生的 JS 才和看到的一樣（#429：註解裡的反引號讓測試檔載入就 SyntaxError，單層 `\n` 成了字串裡的真換行）。
// `claims[<n>]` 是那張 Issue 原有的留言（排在 comments.json 之前）；沒給時是一則這個 session（SESSION）的認領留言。
// `tracker` 為真時也把 dispatch 與相依複製到暫存的 scripts/，旁邊放 gh-tracker.mjs 與指向 acme/app 的 docs/agents/issue-run.md；
// 假 gh 的 `issue edit <n> --remove-assignee=@me` 從 assignees.json 拿掉 me（每張 Issue 起始都指派給 me），`editFails` 列的 Issue 改成失敗。
// `adapter` 是 `{ <檔名>: <內容> }`，寫進主 checkout 的 docs/agents/（不 commit，#363 的 Env sync 宣告從這裡讀）。
// `blockers[<n>]` 是那張 Issue 的 blockedBy 節點 `[{ number, state, repo? }]`（repo 預設 acme/app，Issue 本身的 url 也在 acme/app）。
// `oldGh` 為真時 `issue view --json` 帶 blockedBy 就失敗（舊版 gh 沒有這個欄位）。
// `claimer` 有給時（#783 的 --claim）也複製到暫存的 scripts/，issue-pool.mjs 換成假的：import 照轉給真的（issue-pool-real.mjs），
// CLI 的 `claim <n> …` 把引數記進 orca.log（`issue-pool claim <n> …`，看得出和 Orca 呼叫的先後），印 `claimer[<n>]` 的行（沒給時 `CLAIMED <n>`），
// 最後一行是 CLAIMED 時 exit 0、否則 4；寫成 `{ lines, status }` 時照給的 exit，另帶 `hang` 時永遠不回，帶 `fill` 時先在帳本加一列 `other 2`（認領期間別的 repo 填滿），帶 `append: [<相對主 checkout 的檔>, <文字>]` 時先接到那個檔尾。
function fixture(t, { modes = {}, waitHangs = false, guard, claims = {}, tracker = false, editFails = [], orcaDown = false, adapter = {}, blockers = {}, oldGh = false, claimer } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'pilot-dispatch-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  git(repo, 'branch', 'pilot/integration');
  for (const [name, text] of Object.entries(adapter)) {
    mkdirSync(join(repo, 'docs/agents'), { recursive: true });
    writeFileSync(join(repo, 'docs/agents', name), text);
  }
  const log = join(temp, 'orca.log');
  writeFileSync(log, '');
  const root = join(temp, 'workspaces');
  // 開著的分頁 `[{ handle, worktreePath }]`：create 加一筆、close 移除，list 依 --worktree 過濾。
  const terminals = join(temp, 'terminals.json');
  const cli = join(temp, 'orca');
  writeFileSync(cli, `#!/usr/bin/env node
${fakeOrcaPrelude()}
const { execFileSync } = require('child_process');
const args = process.argv.slice(2); const [a, b] = args;
let stdin = 0; try { stdin = fs.readFileSync(0).length; } catch {}
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
fs.appendFileSync(${JSON.stringify(log)} + '.stdin', stdin + '\\n');
${orcaReplySource()}
const modes = ${JSON.stringify(modes)};
const terminals = ${JSON.stringify(terminals)};
// 成員 n 的 worktree 已被 Orca 登記：unregistered 要等 create 之後第三次 worktree list。
const registered = n => {
  if (modes[n] !== 'unregistered') return true;
  const logged = fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n');
  const created = logged.findIndex(line => line.startsWith('worktree create ') && line.includes('--issue ' + n + ' '));
  return created >= 0 && logged.slice(created).filter(line => line.startsWith('worktree list ')).length >= 3;
};
if (a === 'worktree' && b === 'list') {
  if (${orcaDown}) { console.error('Push-Location : 找不到路徑 C:\\\\Orca\\\\resources\\\\bin\\n位於 orca-wsl-bridge.ps1:71'); process.exit(1); }
  const listed = execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }).split(/\\n\\n+/)
    .map(block => block.match(/^worktree (.*)$/m)?.[1]).filter(Boolean)
    .filter(path => registered(path.match(/\\/issue-(\\d+)$/)?.[1]));
  const unc = path => ${JSON.stringify((process.env.FAKE_ORCA_PLATFORM ?? 'wsl') === 'wsl')} ? '\\\\\\\\wsl.localhost\\\\Ubuntu' + path.replace(/\\//g, '\\\\') : path;
  reply('worktree-list', { worktrees: listed.map(path => ({ path: unc(path) })), totalCount: listed.length });
}
else if (a === 'worktree' && b === 'create') {
  const n = arg('--issue'); const mode = modes[n] ?? 'ok'; const path = ${JSON.stringify(root)} + '/' + arg('--name');
  if (mode !== 'fail') execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'worktree', 'add', '-q', '-b', arg('--branch'), path, arg('--base-branch')], { stdio: 'ignore' });
  if (mode === 'bare') execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'config', 'core.bare', 'true']);
  if (mode === 'ok' || mode === 'bare' || mode === 'lost') console.log(JSON.stringify({ ok: true, result: { worktree: { path } } }));
  else fail(mode === 'late' ? 'request_timeout' : 'invalid_argument');
}
else if (b === 'create') {
  // 同一個 Issue 第二個分頁起加上序號（term_46、term_46_2），關掉的 handle 不重用，--fresh 才分得出新舊分頁。
  const terms = fs.existsSync(terminals) ? JSON.parse(fs.readFileSync(terminals, 'utf8')) : [];
  const base = 'term_' + arg('--title').replace(/^.*[#｜]/, '');
  const count = fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n').filter(line => line.startsWith('terminal create ') && line.includes('#' + base.slice(5) + ' ')).length;
  const n = base.slice(5);
  if ((modes[n] === 'selector' && count === 1) || !registered(n)) { fail('selector_not_found'); process.exit(0); }
  const handle = count > 1 ? base + '_' + count : base;
  fs.writeFileSync(terminals, JSON.stringify([...terms, { handle, worktreePath: arg('--worktree').replace(/^path:/, '') }]));
  reply('create', { terminal: { handle } });
}
else if (b === 'list') {
  const terms = (fs.existsSync(terminals) ? JSON.parse(fs.readFileSync(terminals, 'utf8')) : []).filter(t => 'path:' + t.worktreePath === arg('--worktree'));
  reply('list', { terminals: terms, totalCount: terms.length });
}
else if (b === 'close') {
  const terms = JSON.parse(fs.readFileSync(terminals, 'utf8'));
  fs.writeFileSync(terminals, JSON.stringify(terms.filter(t => t.handle !== arg('--terminal'))));
  reply('close', { close: { handle: arg('--terminal') } });
}
else if (b === 'wait' && ${waitHangs}) setInterval(() => {}, 1000);
else if (b === 'wait') {
  // exits：claude 在等 tui-idle 時結束、分頁退回 shell（之後的 read 都是 shell 提示）。
  if (modes[arg('--terminal').replace(/^term_/, '')] === 'exits') fs.writeFileSync(${JSON.stringify(log)} + '.exited', '');
  reply('wait', { wait: { satisfied: true } });
}
else if (b === 'send') { fs.appendFileSync(${JSON.stringify(log)} + '.sent', (arg('--text') ?? '') + '\\n'); reply('send', { send: { accepted: true } }); }
else if (b === 'read') {
  const sent = ${JSON.stringify(log)} + '.sent';
  const mode = modes[arg('--terminal').replace(/^term_/, '')];
  // drops：第一次讀畫面（claude 檢查）是 Claude Code，之後都是 shell（檢查通過、送出前 claude 結束）。
  const reads = fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n').filter(line => line.startsWith('terminal read --terminal ' + arg('--terminal') + ' ')).length;
  if (mode === 'hang') setInterval(() => {}, 1000);
  else if (mode === 'shell' || (mode === 'drops' && reads > 1) || (mode === 'exits' && fs.existsSync(${JSON.stringify(log)} + '.exited'))) reply('read', { terminal: { tail: ['fixture@host:~/w$ '], draft: '' } });
  else if (mode === 'stale-banner') reply('read', { terminal: { tail: [' ▐▛███▛█   Claude Code v2.1.331', 'bash: Claude Code v2: command not found', 'fixture@host:~/w$ '], draft: '' } });
  else if (mode === 'slow') setTimeout(() => reply('read', { terminal: { tail: ['❯', '  ? for shortcuts'], draft: '' } }), 300);
  else reply('read', { terminal: { tail: [' ▐▛███▛█   Claude Code v2.1.331', fs.existsSync(sent) && mode !== 'lost' ? fs.readFileSync(sent, 'utf8').trim().split('\\n').pop() : '❯', '  ⏵⏵ auto mode on (shift+tab to cycle)'], draft: '' } });
}
else fail('unknown');
`);
  chmodSync(cli, 0o755);
  // 假 gh：留言存在 comments.json，`issue view --json comments` 讀（前面接上 claims）、`issue comment --body` 加一則，每次呼叫記進 gh.log。
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  const comments = join(temp, 'comments.json');
  writeFileSync(comments, '[]');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2); const arg = k => args[args.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(join(temp, 'gh.log'))}, args.join(' ') + '\\n');
const comments = JSON.parse(fs.readFileSync(${JSON.stringify(comments)}, 'utf8'));
const claims = ${JSON.stringify(claims)}[args[2]] ?? [${JSON.stringify(MINE)}];
const assignees = ${JSON.stringify(join(temp, 'assignees.json'))};
if (args[0] === 'issue' && args[1] === 'edit') {
  if (${JSON.stringify(editFails)}.includes(args[2])) { console.error('HTTP 502'); process.exit(1); }
  const now = fs.existsSync(assignees) ? JSON.parse(fs.readFileSync(assignees, 'utf8')) : {};
  if (args.includes('--remove-assignee=@me')) now[args[2]] = (now[args[2]] ?? ['me']).filter(a => a !== 'me');
  fs.writeFileSync(assignees, JSON.stringify(now));
}
else if (${oldGh} && args[0] === 'issue' && args[1] === 'view' && /blockedBy/.test(arg('--json'))) { console.error('Unknown JSON field: "blockedBy"'); process.exit(1); }
else if (args[0] === 'issue' && args[1] === 'view') console.log(JSON.stringify({ title: 'Fixture ' + args[2], url: 'https://github.com/acme/app/issues/' + args[2],
  blockedBy: { nodes: (${JSON.stringify(blockers)}[args[2]] ?? []).map(({ number, state, repo = 'acme/app' }) => ({ number, state, url: 'https://github.com/' + repo + '/issues/' + number })) }, comments: [...claims, ...comments.filter(c => c.issue === args[2]).map(({ body }) => body)].map(body => ({ body })) }));
else if (args[0] === 'issue' && args[1] === 'comment') fs.writeFileSync(${JSON.stringify(comments)}, JSON.stringify([...comments, { issue: args[2], body: arg('--body') }]));
else { console.error('gh：沒有替身 ' + args.join(' ')); process.exit(1); }
`);
  chmodSync(join(bin, 'gh'), 0o755);
  let dispatchScript = script;
  if (guard !== undefined || tracker || claimer) {
    const scripts = join(temp, 'scripts');
    // 依 import 相依閉包複製（#473）；orca-worktree-create、gh-tracker 是旁邊有才用的選用檔，明列。
    copyScripts(new URL('.', import.meta.url).pathname, scripts, ['pilot-dispatch.mjs', 'orca-worktree-create.mjs', 'gh-tracker.mjs']);
    if (guard !== undefined) {
      writeFileSync(join(scripts, 'pilot-unbare.sh'), guard);
      chmodSync(join(scripts, 'pilot-unbare.sh'), 0o755);
    }
    mkdirSync(join(temp, 'docs/agents'), { recursive: true });
    writeFileSync(join(temp, 'docs/agents/issue-run.md'), '# adapter\n\n## Tracker\n\nhttps://github.com/acme/app\n');
    dispatchScript = join(scripts, 'pilot-dispatch.mjs');
    if (claimer) {
      renameSync(join(scripts, 'issue-pool.mjs'), join(scripts, 'issue-pool-real.mjs'));
      writeFileSync(join(scripts, 'issue-pool.mjs'), `export * from './issue-pool-real.mjs';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  appendFileSync(${JSON.stringify(log)}, 'issue-pool ' + args.join(' ') + '\\n');
  const given = ${JSON.stringify(claimer)}[args[1]] ?? ['CLAIMED ' + args[1]];
  const { lines, status, hang, fill, append } = Array.isArray(given) ? { lines: given, status: /^CLAIMED /.test(given.at(-1) ?? '') ? 0 : 4 } : given;
  if (hang) setInterval(() => {}, 1000);
  else {
    if (append) appendFileSync(append[0], append[1]);
    if (fill) appendFileSync(process.env.PILOT_WORKERS_LEDGER, 'other\\t2\\t' + new Date().toISOString() + '\\n');
    for (const line of lines) console.log(line);
    process.exit(status);
  }
}
`);
    }
  }
  // 帳本一律指向暫存檔（#534：派工預設做容量檢查，不能碰到真的 ~/.local/state/pilot-workers.tsv）。
  // `[argv, options]`：非同步跑 dispatch 的測試（spawn）與 dispatchRaw 共用。
  const dispatchScriptArgs = (args, extra = {}) => [[dispatchScript, ...args], {
    cwd: repo, encoding: 'utf8', input: 'leftover-line\nanother-line\n', timeout: 60000,
    env: { ...env, PATH: `${bin}:${env.PATH}`, CLAUDE_CODE_SESSION_ID: SESSION, ORCA_CLI_COMMAND: cli, ORCA_BIN: '', ...FAST, PILOT_DISPATCH_REGISTER_POLL_MS: '1', TAB_STATE_DIR: join(root, 'titles'),
      PILOT_WORKERS_LEDGER: join(temp, 'default-ledger.tsv'), ...extra },
  }];
  const dispatchRaw = (args, extra = {}) => spawnSync('node', ...dispatchScriptArgs(args, extra));
  // 不測容量的測試照舊只看成員行：派工路徑（不是草稿）沒帶任何容量旗標時補 --no-capacity；要測預設行為用 dispatchRaw。
  const capacityFlags = ['--capacity', '--repo-cap', '--no-capacity'];
  const draftArgs = args => args.includes('--fresh') && !args.includes('--note');
  const dispatch = (args, extra = {}) => dispatchRaw(args.some(arg => capacityFlags.includes(arg)) || draftArgs(args) ? args : [...args, '--no-capacity'], extra);
  const checkpoint = key => readFileSync(join(repo, `.scratch/pilot/batch-${key}.md`), 'utf8');
  const calls = () => readFileSync(log, 'utf8');
  const sent = () => (existsSync(`${log}.sent`) ? readFileSync(`${log}.sent`, 'utf8') : '');
  const open = () => (existsSync(terminals) ? JSON.parse(readFileSync(terminals, 'utf8')) : []);
  const posted = () => JSON.parse(readFileSync(comments, 'utf8'));
  const ghCalls = () => (existsSync(join(temp, 'gh.log')) ? readFileSync(join(temp, 'gh.log'), 'utf8') : '');
  const comment = (issue, body) => writeFileSync(comments, JSON.stringify([...posted(), { issue, body }]));
  const assigned = n => (existsSync(join(temp, 'assignees.json')) ? JSON.parse(readFileSync(join(temp, 'assignees.json'), 'utf8'))[n] : undefined) ?? ['me'];
  return { temp, repo, root, log, cli, dispatch, dispatchRaw, dispatchScriptArgs, checkpoint, calls, sent, open, posted, ghCalls, comment, assigned };
}

const lines = result => result.stdout.trim().split('\n');

/** 輸出的結尾（最多 2000 字元），空的寫成（空）。 */
const outputTail = text => text.trim().slice(-2000) || '（空）';

/**
 * 非同步開一個子行程並收它的輸出（#894）：`{ key, child, stdout, stderr, exited, done, closed }`。第二個參數是 `[argv, options]`（dispatchScriptArgs 的形狀；
 * 給 spawnSync 的 input、encoding、timeout 不帶：時限由 settle 管，到時才留得下是誰沒結束）。
 * exited 是 exit code（被訊號結束時是訊號名），還沒結束時 null；stdout、stderr 都關掉後 done 為 true、closed resolve 成同一個值。
 */
function startChild(key, [argv, options], command = 'node') {
  const { input, encoding, timeout, ...spawnOptions } = options;
  const child = spawn(command, argv, { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { key, child, stdout: '', stderr: '', exited: null, done: false };
  child.stdout.setEncoding('utf8').on('data', chunk => { run.stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { run.stderr += chunk; });
  child.on('error', error => { run.stderr += `${error}\n`; });
  child.on('exit', (code, signal) => { run.exited = signal ?? code; });
  run.closed = new Promise(resolve => child.on('close', (code, signal) => { run.done = true; resolve(signal ?? code); }));
  return run;
}

/** 一個子行程的現況，給失敗訊息用：是誰（key、pid）、還在跑、已結束但管線還開著、或已結束，以及它 stdout、stderr 的結尾。 */
function childReport({ key, child, stdout, stderr, exited, done }) {
  const state = exited === null ? '還在跑' : done ? `已結束（exit ${exited}）` : `已結束（exit ${exited}），但 stdout 或 stderr 還被它開出的行程握著`;
  return `${key}（pid ${child.pid}）${state}\n  stdout 結尾：${outputTail(stdout)}\n  stderr 結尾：${outputTail(stderr)}`;
}

/** 放棄等待：SIGKILL 還在跑的子行程、放掉沒關的管線（握著它的後代不歸這裡收），丟出帶每個子行程現況的錯誤。 */
function abandonChildren(runs, message) {
  const report = runs.map(childReport).join('\n');
  for (const { child, exited, done } of runs) {
    if (exited === null) child.kill('SIGKILL');
    if (!done) for (const stream of [child.stdout, child.stderr]) stream.destroy();
  }
  assert.fail(`${message}\n${report}`);
}

/**
 * 等 `runs` 全部結束，最多 `ms` 毫秒，傳回各自的 exit code（照 runs 的順序）。到時限還有沒結束的就 abandonChildren：
 * 失敗訊息看得出是哪個子行程沒結束、它最後印了什麼，不必等單一測試逾時，那時只有測試名稱（#894）。
 */
async function settle(runs, ms, what) {
  let timer;
  const late = Symbol('late');
  const result = await Promise.race([Promise.all(runs.map(run => run.closed)), new Promise(resolve => { timer = setTimeout(resolve, ms, late); })]);
  clearTimeout(timer);
  if (result === late) abandonChildren(runs, `${what}：等了 ${ms} 毫秒還有子行程沒結束`);
  return result;
}

/** 把 batch checkpoint 裡成員 `n` 的 state 從 running 改成 `state`（重跑的是 STOP 的成員）。 */
const markRow = (repo, key, n, state) => {
  const file = join(repo, `.scratch/pilot/batch-${key}.md`);
  writeFileSync(file, readFileSync(file, 'utf8').replace(new RegExp(`^(\\| ${n} \\|.*) running \\| \\|$`, 'm'), `$1 ${state} | |`));
};

// 全機上限（#178）：--capacity 時先以全機帳本合計加上這次要派的人數（--fresh 是 1）比上限，超過就整批 STOP capacity，
// 不寫 checkpoint、不建 worktree、不開分頁；沒帶旗標時不讀帳本。
// #513：不帶 tracker 時放掉認領要靠測試檔旁邊的 gh-tracker.mjs 找 adapter，結果依測試檔所在的 repo 而變（範本目錄旁沒有 adapter，碰巧沒有 RELEASED；
// 目標 repo 多印 RELEASED 23、RELEASED 133）；兩個 STOP capacity 的測試都用帶假 adapter 的 tracker fixture，固定期望 RELEASED 行。
test('--capacity：帳本合計加上這批人數超過上限時 STOP capacity，什麼都不動；不超過照常派出', t => {
  const { repo, temp, dispatch, calls } = fixture(t, { tracker: true });
  const ledger = join(temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t2\t${new Date().toISOString()}\ninvesting\t1\t${new Date().toISOString()}\n`);
  const capped = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' };
  const over = dispatch(['23-133', '23:pilot-probe', '133:pilot-dispatch', '--capacity'], capped);
  assert.equal(over.status, 4, over.stdout + over.stderr);
  assert.deepEqual(lines(over), ['CAPACITY ok repo 2/4', 'STOP capacity 5/4 acme=2 investing=1 +2 → node scripts/pilot-capacity.mjs wait 2', 'RELEASED 23', 'RELEASED 133']);
  assert.equal(calls(), '');
  assert.equal(existsSync(join(repo, '.scratch/pilot/batch-23-133.md')), false);
  const fresh = dispatch(['133', '--fresh', '133:pilot-dispatch', '--note', ledger, '--capacity'], { ...capped, PILOT_MACHINE_WORKER_CAP: '3' });
  assert.deepEqual(lines(fresh), ['CAPACITY ok repo 1/4', 'STOP capacity 4/3 acme=2 investing=1 +1 → node scripts/pilot-capacity.mjs wait 1', 'RELEASED 133']);
  assert.equal(calls(), '');
  const ok = dispatch(['23', '23:pilot-probe', '--capacity'], capped);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(lines(ok), ['CAPACITY ok repo 1/4', 'CAPACITY ok 4/4', 'DISPATCHED 23 term_23', 'REPORTED repo 1 4/4 acme=2 investing=1 repo=1']);
  const uncapped = dispatch(['133', '133:pilot-dispatch'], { ...capped, PILOT_MACHINE_WORKER_CAP: '1' });
  assert.equal(uncapped.status, 0, uncapped.stdout + uncapped.stderr);
  assert.deepEqual(lines(uncapped), ['DISPATCHED 133 term_133']);
});

// #396：--capacity 時 $PILOT_MACHINE_WORKER_CAP 空白，先印 CAPACITY_ENV_MISSING 再照預設 4 檢查。
// #494：這一行自帶預設值與處理方式（告訴人設在哪裡），coordinator 不必去 pilot-exceptions.md 找。
const CAP_MISSING = 'CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP default 4 → 告訴人：設在 ~/.claude/settings.json 的 env';
test('--capacity：$PILOT_MACHINE_WORKER_CAP 空白時先印 CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP，照預設 4 比', t => {
  const { temp, dispatch } = fixture(t, { tracker: true });
  const ledger = join(temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t3\t${new Date().toISOString()}\n`);
  const blank = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '' };
  const over = dispatch(['23-133', '23:pilot-probe', '133:pilot-dispatch', '--capacity'], blank);
  assert.equal(over.status, 4, over.stdout + over.stderr);
  assert.deepEqual(lines(over), ['CAPACITY ok repo 2/4', CAP_MISSING, 'STOP capacity 5/4 acme=3 +2 → node scripts/pilot-capacity.mjs wait 2', 'RELEASED 23', 'RELEASED 133']);
  const ok = dispatch(['23', '23:pilot-probe', '--capacity'], blank);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(lines(ok), ['CAPACITY ok repo 1/4', CAP_MISSING, 'CAPACITY ok 4/4', 'DISPATCHED 23 term_23', 'REPORTED repo 1 4/4 acme=3 repo=1']);
});

// #353：帳本只在 Probe 寫入時，同一輪連續兩次 dispatch 的第二次看不到第一次的成員。
// 帶 --capacity 派出成員後，以帳本本 repo（主 checkout 目錄名）的現值加上這次派出的人數改寫那一列，印 REPORTED。
test('--capacity：派出後把本 repo 的帳本列加上派出人數，第二次 dispatch 的合計含第一次的成員；--no-capacity 不寫帳本', t => {
  const { temp, dispatch } = fixture(t, { modes: { 47: 'fail' } });
  const ledger = join(temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t1\t${new Date().toISOString()}\nrepo\t1\t${new Date().toISOString()}\n`);
  const capped = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '5' };
  const first = dispatch(['23-47', '23:pilot-probe', '47:fail', '--capacity'], capped);
  assert.equal(first.status, 4, first.stdout + first.stderr);
  assert.deepEqual(lines(first), ['CAPACITY ok repo 2/4', 'CAPACITY ok 4/5', 'DISPATCHED 23 term_23', 'STOP 47 create orca worktree create：invalid_argument row=stop', 'REPORTED repo 2 3/5 acme=1 repo=2']);
  assert.match(readFileSync(ledger, 'utf8'), /^repo\t2\t/m);
  const second = dispatch(['46', '46:pilot-dispatch', '--capacity'], capped);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(lines(second), ['CAPACITY ok repo 2/4', 'CAPACITY ok 4/5', 'DISPATCHED 46 term_46', 'REPORTED repo 3 4/5 acme=1 repo=3']);
  const before = readFileSync(ledger, 'utf8');
  const plain = dispatch(['48', '48:plain', '--no-capacity']);
  assert.deepEqual(lines(plain), ['DISPATCHED 48 term_48']);
  assert.equal(readFileSync(ledger, 'utf8'), before);
});

// 本 repo 開著的 batch checkpoint：batch-1-2-3 有三個 running 列，closed 的 batch 殘留的 running 列不算。
function repoBatches(repo) {
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  const head = '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n';
  const row = (n, state) => `| ${n} | issue/${n}-x | /w/issue-${n} | term_${n} | 2026-11-20T10:00:00+08:00 | 90m | ${state} | |\n`;
  writeFileSync(join(repo, '.scratch/pilot/batch-1-2-3.md'), `# batch 1-2-3\ncurrent: dispatched 2026-11-20T10:00:00+08:00\nintegration: pilot/integration @ abc1234\n\n${head}${row(1, 'running')}${row(2, 'running')}${row(3, 'running')}${row(4, 'done')}`);
  writeFileSync(join(repo, '.scratch/pilot/batch-9.md'), `# batch 9\ncurrent: closed 2026-11-19T10:00:00+08:00\nintegration: pilot/integration @ abc1234\n\n${head}${row(9, 'running')}`);
}

// #353（#323 第 1 項）：--capacity 只比全機帳本，investing 已有 3 個 running 再派仍印 CAPACITY ok。
test('--repo-cap：本 repo running 列加本批成員超過上限時 STOP capacity repo，不建 worktree、不寫 checkpoint；不超過照常派出', t => {
  const { repo, dispatch, calls, assigned } = fixture(t, { tracker: true });
  repoBatches(repo);
  const over = dispatch(['46', '46:pilot-dispatch', '--repo-cap', '3']);
  assert.equal(over.status, 4, over.stdout + over.stderr);
  assert.deepEqual(lines(over), ['STOP capacity repo 4/3', 'RELEASED 46']);
  assert.equal(calls(), '');
  assert.equal(existsSync(join(repo, '.scratch/pilot/batch-46.md')), false);
  assert.deepEqual(assigned('46'), []);
  const ok = dispatch(['46', '46:pilot-dispatch', '--repo-cap', '4'], { PILOT_MACHINE_WORKER_CAP: '4' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  // #534：全機檢查與帳本回報也是預設，--repo-cap 不再只比 repo。
  assert.deepEqual(lines(ok), ['CAPACITY ok repo 4/4', 'CAPACITY ok 1/4', 'DISPATCHED 46 term_46', 'REPORTED repo 1 1/4 repo=1']);
  // 本批成員自己的 running 列（重跑）不重複計：running 是 1、2、剛派出的 46，加上這次的 3 共 4。
  const rerun = dispatch(['1-2-3', '3:x', '--repo-cap', '4']);
  assert.equal(lines(rerun)[0], 'CAPACITY ok repo 4/4');
  for (const bad of [['--repo-cap'], ['--repo-cap', '0'], ['--repo-cap', 'x'], ['--repo-cap', '2', '--repo-cap', '3']]) {
    assert.equal(dispatch(['46', '46:pilot-dispatch', ...bad]).status, 2, bad.join(' '));
  }
  assert.equal(dispatch(['46', '--fresh', '46:pilot-dispatch', '--repo-cap', '3']).status, 2);
});

// #1025：帳本裡本 repo 的 session 列（bot 派的 worker、fix unit、/retro-collect 收集者）不進 --repo-cap，全機還有空名額時照派第二個。
// 帶 --repo-cap-sessions <kind>[,<kind>] 時，本 repo（主 checkout 目錄名，fixture 是 repo）、kind 在清單內、2 小時內刷新過的 session 列也算進 repo 合計。
const sessionRow = (repo, kind, handle, minutesAgo = 0) => `session\t${repo}\t${kind}\t${handle}\t${new Date(Date.now() - minutesAgo * 60000).toISOString()}\n`;
const sessionLedger = (temp, ...rows) => {
  const file = join(temp, 'pilot-workers.tsv');
  writeFileSync(file, rows.join(''));
  return { PILOT_WORKERS_LEDGER: file, PILOT_MACHINE_WORKER_CAP: '4' };
};
const REPO_CAP_SESSIONS = ['--repo-cap', '1', '--repo-cap-sessions', 'fix,retro'];

for (const [name, kind, handle] of [['fix 列', 'fix', 'term_bot'], ['retro 列', 'retro', 'term_retro'], ['split 還在開分頁的 pending: 預留列', 'fix', 'pending:1.x']]) {
  test(`--repo-cap-sessions：帳本有本 repo 的 ${name}時 STOP capacity repo 2/1，不建 worktree、不寫 checkpoint`, t => {
    const { repo, temp, dispatch, calls } = fixture(t, { tracker: true });
    const result = dispatch(['46', '46:pilot-dispatch', ...REPO_CAP_SESSIONS], sessionLedger(temp, sessionRow('repo', kind, handle)));
    assert.equal(result.status, 4, result.stdout + result.stderr);
    assert.deepEqual(lines(result), ['STOP capacity repo 2/1', 'RELEASED 46']);
    assert.equal(calls(), '');
    assert.equal(existsSync(join(repo, '.scratch/pilot/batch-46.md')), false);
  });
}

test('--repo-cap-sessions：session 列和其他開著的 running 成員、這次要派的人數相加', t => {
  const { repo, temp, dispatch } = fixture(t, { tracker: true });
  repoBatches(repo);
  const result = dispatch(['46', '46:pilot-dispatch', '--repo-cap', '5', '--repo-cap-sessions', 'fix,retro'],
    sessionLedger(temp, sessionRow('repo', 'fix', 'term_bot'), sessionRow('repo', 'retro', 'term_retro')));
  assert.deepEqual(lines(result), ['STOP capacity repo 6/5', 'RELEASED 46']);
});

test('--claim --repo-cap-sessions：認領期間才出現本 repo 的 session 列時，第二次檢查 STOP capacity repo 並放掉這次的認領', t => {
  const { temp, dispatch, calls, assigned } = fixture(t, { tracker: true, claimer: { 23: { lines: ['CLAIMED 23'], status: 0, append: ['../bot-ledger.tsv', sessionRow('repo', 'fix', 'term_bot')] } } });
  const ledger = join(temp, 'bot-ledger.tsv');
  const result = dispatch(['23', '23:a', '--claim', ...REPO_CAP_SESSIONS], { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CAPACITY ok repo 1/1', 'CAPACITY ok 1/4', 'CLAIMED 23', 'STOP capacity repo 2/1', 'RELEASED 23']);
  assert.doesNotMatch(calls(), /^worktree create /m);
  assert.deepEqual(assigned('23'), []);
});

for (const [name, kinds, row] of [
  ['清單只有 fix 時的 retro 列', 'fix', () => sessionRow('repo', 'retro', 'term_retro')],
  ['別的 repo 的列', 'fix,retro', () => sessionRow('other', 'fix', 'term_other')],
  ['超過 2 小時沒刷新的列', 'fix,retro', () => sessionRow('repo', 'fix', 'term_old', 121)],
]) {
  test(`--repo-cap-sessions：不數${name}，照常派出`, t => {
    const { temp, dispatch } = fixture(t);
    const result = dispatch(['46', '46:pilot-dispatch', '--repo-cap', '1', '--repo-cap-sessions', kinds], sessionLedger(temp, row()));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(lines(result)[0], 'CAPACITY ok repo 1/1');
    assert.ok(lines(result).includes('DISPATCHED 46 term_46'), result.stdout);
  });
}

test('沒帶 --repo-cap-sessions：本 repo 的 session 列照舊只算進全機合計', t => {
  const { temp, dispatch } = fixture(t);
  const result = dispatch(['46', '46:pilot-dispatch', '--repo-cap', '1'], sessionLedger(temp, sessionRow('repo', 'fix', 'term_bot')));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CAPACITY ok repo 1/1', 'CAPACITY ok 2/4', 'DISPATCHED 46 term_46', 'REPORTED repo 1 2/4 repo:fix=1 repo=1']);
});

for (const [name, flags] of [
  ['未知的 kind', ['--repo-cap', '1', '--repo-cap-sessions', 'fix,worker']],
  ['重複的 kind', ['--repo-cap', '1', '--repo-cap-sessions', 'fix,fix']],
  ['空值', ['--repo-cap', '1', '--repo-cap-sessions', '']],
  ['清單裡有空的一項', ['--repo-cap', '1', '--repo-cap-sessions', 'fix,']],
  ['併用 --no-capacity', ['--no-capacity', '--repo-cap-sessions', 'fix']],
  ['沒有同時帶 --repo-cap', ['--repo-cap-sessions', 'fix']],
]) {
  test(`--repo-cap-sessions 用法錯誤：${name}，exit 2`, t => {
    const { dispatchRaw, calls } = fixture(t);
    const result = dispatchRaw(['46', '46:pilot-dispatch', ...flags]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /--repo-cap-sessions <kind>/);
    assert.equal(calls(), '');
  });
}

// #534：coordinator 從草稿切到派工時只加 --note，漏了 --capacity --repo-cap 4：session 326317eb 跑
// `pilot-dispatch.mjs 466 --fresh 466:investing-retro-1121g --note …/fresh-466.md` 只印 DISPATCHED、PRIOR、DRAFT_ARCHIVED，
// 沒有 CAPACITY ok、也沒寫帳本（沒有 REPORTED）。派工路徑（一般派工與帶 --note 的 --fresh）預設照 --capacity --repo-cap 4 檢查並回報，
// 只有顯式 --no-capacity 才略過；--no-capacity 和 --capacity、--repo-cap 一起帶是用法錯誤。
test('派工路徑沒帶容量旗標：預設照 --capacity --repo-cap 4 檢查並回報帳本；--no-capacity 才略過', t => {
  const fx = conflicted(t);
  const ledger = join(fx.temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t1\t${new Date().toISOString()}\n`);
  const capped = { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' };
  // Issue 的指令形狀：--fresh <n>:<slug> --note <檔>，沒有任何容量旗標。
  const result = fx.dispatchRaw(['23-46', '--fresh', '46:pilot-dispatch', '--note', fx.note], capped);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CAPACITY ok repo 1/4', 'CAPACITY ok 2/4', 'DISPATCHED 46 term_46_3', `PRIOR 46 issue/46-pilot-dispatch-prior ${fx.head}`, 'REPORTED repo 1 2/4 acme=1 repo=1']);
  assert.match(readFileSync(ledger, 'utf8'), /^repo\t1\t/m);

  const { repo, temp, dispatchRaw, calls } = fixture(t, { tracker: true });
  repoBatches(repo);
  const own = { PILOT_WORKERS_LEDGER: join(temp, 'pilot-workers.tsv'), PILOT_MACHINE_WORKER_CAP: '9' };
  // 一般派工也一樣：本 repo 已有 3 個 running，再派 2 個超過預設的 repo 上限 4。
  const over = dispatchRaw(['23-133', '23:pilot-probe', '133:pilot-dispatch'], own);
  assert.equal(over.status, 4, over.stdout + over.stderr);
  assert.deepEqual(lines(over), ['STOP capacity repo 5/4', 'RELEASED 23', 'RELEASED 133']);
  assert.equal(calls(), '');
  const skipped = dispatchRaw(['23-133', '23:pilot-probe', '133:pilot-dispatch', '--no-capacity'], own);
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.deepEqual(lines(skipped), ['DISPATCHED 23 term_23', 'DISPATCHED 133 term_133']);
  assert.equal(existsSync(own.PILOT_WORKERS_LEDGER), false);
  for (const bad of [['--no-capacity', '--capacity'], ['--no-capacity', '--repo-cap', '4'], ['--no-capacity', '--no-capacity']]) {
    assert.equal(dispatchRaw(['46', '46:pilot-dispatch', ...bad], own).status, 2, bad.join(' '));
  }
});

// #353：STOP capacity 時 Issue 仍指派給自己，別台機器要等它變成 stale；只放掉最近認領屬本 session 的成員。
test('STOP capacity：放掉本 session 認領的成員並印 RELEASED，別人的認領不動；放掉失敗只警告，exit 仍 4', t => {
  const { temp, dispatch, ghCalls, assigned } = fixture(t, { tracker: true, claims: { 133: [MINE, '認領：other-box／their-session'] }, editFails: ['134'] });
  const ledger = join(temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t3\t${new Date().toISOString()}\n`);
  const result = dispatch(['23-133-134', '23:a', '133:b', '134:c', '--capacity'], { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CAPACITY ok repo 3/4', 'STOP capacity 6/4 acme=3 +3 → node scripts/pilot-capacity.mjs wait 3', 'RELEASED 23']);
  assert.match(result.stderr, /^WARN release 134 edit /m);
  assert.deepEqual(assigned('23'), []);
  assert.deepEqual(assigned('133'), ['me']);
  assert.doesNotMatch(ghCalls(), /^issue edit 133 /m);
  assert.match(ghCalls(), /^issue edit 23 --remove-assignee=@me --repo github\.com\/acme\/app$/m);
});

// #353（#323 第 2 項）：舊流程留下的 `<workspaces>/issue-<n>` 分支不同名，以分支名找不到，Orca 去重成 `issue-<n>-2`。
// #590：非 Issue 的 fix unit（sync-main 衝突修正、修 CI 的 tooling fix）以前要手做六步以上，unit 也不在 batch checkpoint 裡。
// --unit 一行做完：建 worktree（名稱 req-<n>）、Bare guard、開分頁、確認 claude 已啟動才送 brief，寫 batch-req-<n>.md 的 - 列（pilot-land／pilot-close 的請求分支列）。
test('--unit：一行派完 unit，batch-req-<n>.md 有 - 成員列與 handle，送出的是 brief 路徑與結果行格式；不讀 Issue', t => {
  const { repo, root, dispatch, sent, open, ghCalls } = fixture(t);
  const brief = join(repo, '.scratch/pilot/unit-fix-ci.md');
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  writeFileSync(brief, '修好 CI 的 lint\n');
  const result = dispatch(['req-12', '--unit', '.scratch/pilot/unit-fix-ci.md', '--branch', 'retro/fix-ci']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED req-12 term_req-12']);
  const checkpoint = readFileSync(join(repo, '.scratch/pilot/batch-req-12.md'), 'utf8');
  assert.match(checkpoint, /^# batch req-12$/m);
  assert.match(checkpoint, new RegExp(`^\\| - \\| retro/fix-ci \\| ${root}/req-12 \\| term_req-12 \\| \\S+ \\| 90m \\| running \\| \\|$`, 'm'));
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'retro/fix-ci'), 'retro/fix-ci');
  assert.deepEqual(open().map(({ handle }) => handle), ['term_req-12']);
  assert.match(sent(), new RegExp(`^${brief}.*DONE req-12 .*STOP req-12 `, 'm'));
  assert.equal(ghCalls(), '', '--unit 沒有 Issue，不讀認領留言');
});

test('--unit：分頁只有 shell（claude 沒啟動）時 STOP claude-not-started，不送 brief，成員列記 stop', t => {
  const { repo, dispatch, sent } = fixture(t, { modes: { 'req-12': 'shell' } });
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  const result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci'], { PILOT_DISPATCH_CLAUDE_MS: '50', PILOT_DISPATCH_CLAUDE_POLL_MS: '10' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP req-12 claude-not-started term_req-12 row=stop']);
  assert.equal(sent(), '', 'shell 不能收到 brief（G22：brief 進了 bash）');
  assert.match(readFileSync(join(repo, '.scratch/pilot/batch-req-12.md'), 'utf8'), /^\| - \| retro\/fix-ci \| .* \| term_req-12 \| .* \| stop \| \|$/m);
});

// #590 review：判準只看整個畫面時，shell 提示上方殘留的舊 banner 也算 claude 已啟動；讀取本身拖過上限時也照送。
test('--unit：shell 提示上方殘留舊 banner、或讀到 Claude Code 時已過上限：都 STOP claude-not-started，不送', t => {
  for (const mode of ['stale-banner', 'slow']) {
    const { repo, dispatch, sent } = fixture(t, { modes: { 'req-12': mode } });
    writeFileSync(join(repo, 'brief.md'), 'x\n');
    const result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci'], { PILOT_DISPATCH_CLAUDE_MS: '50', PILOT_DISPATCH_CLAUDE_POLL_MS: '10' });
    assert.deepEqual(lines(result), ['STOP req-12 claude-not-started term_req-12 row=stop'], mode);
    assert.equal(sent(), '', mode);
  }
});

// #590 review：同一個 req key 帶錯分支重跑，成員列被改成新分支、worktree 與 handle 清空，原 unit 的分頁沒人追蹤（pilot-land 對此是 STOP checkpoint）。
test('--unit：batch-req-<n>.md 已有別的分支的成員列時 STOP checkpoint，什麼都不動、列照舊', t => {
  const { repo, dispatch, calls } = fixture(t);
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  assert.equal(dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']).status, 0);
  const file = join(repo, '.scratch/pilot/batch-req-12.md');
  const before = readFileSync(file, 'utf8');
  const logged = calls();
  const result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-typo']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), [`STOP req-12 checkpoint ${file} 的成員分支是 retro/fix-ci row=kept`]);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(calls().slice(logged.length).split('\n').filter(line => line && !line.startsWith('worktree list ')).join('\n'), '');
});

// #590 review 第 2 輪：檢查通過後 sendToSession 還要等 tui-idle，claude 在這段時間結束時 brief 照樣送進 shell；讀畫面卡住時只剩整體預算的 STOP timeout。
test('--unit：等 tui-idle 時 claude 退回 shell、或讀畫面卡住：STOP claude-not-started，不送', t => {
  for (const mode of ['exits', 'hang', 'drops']) {
    const { repo, dispatch, sent } = fixture(t, { modes: { 'req-12': mode } });
    writeFileSync(join(repo, 'brief.md'), 'x\n');
    const result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci'], { PILOT_DISPATCH_CLAUDE_MS: '200', PILOT_DISPATCH_CLAUDE_POLL_MS: '10' });
    assert.deepEqual(lines(result), ['STOP req-12 claude-not-started term_req-12 row=stop'], `${mode}\n${result.stderr}`);
    assert.equal(sent(), '', mode);
  }
});

// #590 review 第 2 輪：兩個 req key 派到同一個分支時，後一次重用同一個 worktree、關掉前一個 worker 的分頁；已 closed 的請求 batch 重派出 Probe 與 Land 都不接的 worker。
test('--unit：分支已是別的開著的 batch 的成員、或 batch-req-<n>.md 已不是 dispatched：STOP，什麼都不動', t => {
  const { repo, dispatch, calls, open } = fixture(t);
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  assert.equal(dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']).status, 0);
  let logged = calls().length;
  let result = dispatch(['req-13', '--unit', 'brief.md', '--branch', 'retro/fix-ci']);
  assert.deepEqual(lines(result), ['STOP req-13 branch-taken req-12 row=kept']);
  assert.equal(existsSync(join(repo, '.scratch/pilot/batch-req-13.md')), false);
  assert.deepEqual(open().map(({ handle }) => handle), ['term_req-12']);
  const file = join(repo, '.scratch/pilot/batch-req-12.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^current:.*$/m, 'current: closed'));
  const before = readFileSync(file, 'utf8');
  logged = calls().length;
  result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']);
  assert.deepEqual(lines(result), [`STOP req-12 checkpoint ${file} current: closed row=kept`]);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(calls().slice(logged).split('\n').filter(line => line && !line.startsWith('worktree list ')).join('\n'), '');
});

// #590 review 第 3 輪：檢查只看已寫入的成員列，正在派工的 unit 還沒有列，同 key 或同分支的並行派工都看不到它。
test('--unit：同 key 或同分支已有派工中的預留列（running、handle 空）時 STOP，什麼都不動', t => {
  const { repo, dispatch, calls } = fixture(t);
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  const file = join(repo, '.scratch/pilot/batch-req-12.md');
  const reserved = '# batch req-12\ncurrent: dispatched 2026-11-26T10:00:00+08:00\nintegration: pilot/integration @ 1234567\n\n'
    + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n'
    + '| - | retro/fix-ci | | | 2026-11-26T10:00:00+08:00 | 90m | running | |\n';
  writeFileSync(file, reserved);
  let result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']);
  assert.deepEqual(lines(result), ['STOP req-12 running dispatching row=kept']);
  result = dispatch(['req-13', '--unit', 'brief.md', '--branch', 'retro/fix-ci']);
  assert.deepEqual(lines(result), ['STOP req-13 branch-taken req-12 row=kept']);
  assert.equal(readFileSync(file, 'utf8'), reserved);
  assert.equal(calls().split('\n').filter(line => line && !line.startsWith('worktree list ')).join('\n'), '');
});

// #590 review4：預留列在 running 檢查之前就把 handle 清空，同 key 同分支重跑時原分頁沒被認出來，被 terminal close 後重派。
test('--unit：同 key 同分支重派、原分頁還開著：STOP running <handle>，不關分頁、列照舊', t => {
  const { repo, dispatch, calls, open } = fixture(t);
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  assert.equal(dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']).status, 0);
  const file = join(repo, '.scratch/pilot/batch-req-12.md');
  const before = readFileSync(file, 'utf8');
  const logged = calls().length;
  const result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP req-12 running term_req-12 row=kept']);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(open().map(({ handle }) => handle), ['term_req-12']);
  assert.doesNotMatch(calls().slice(logged), /^terminal (close|create|send) /m);
});

// #590 review4：預留列寫在 overlap 檢查之前，overlap STOP 回報 row=kept 卻留下 running、handle 空的列，之後帶 --allow-overlap 也卡在 `running dispatching`。
test('--unit：overlap STOP 不留預留列、列照舊；之後帶 --allow-overlap 照派', t => {
  const fx = overlapped(t);
  const { repo, root, dispatch, open } = fx;
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  assert.equal(dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']).status, 0);
  const tree = join(root, 'req-12');
  writeFileSync(join(tree, 'docs/pilot.md'), readFileSync(join(tree, 'docs/pilot.md'), 'utf8').replace('舊的 Probe。', 'unit 的 Probe。'));
  git(tree, 'commit', '-qam', 'unit');
  const file = join(repo, '.scratch/pilot/batch-req-12.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/ running \| \|$/m, ' stop | |'));
  const before = readFileSync(file, 'utf8');
  const result = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP req-12 overlap 23 docs/pilot.md:Probe row=kept']);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.ok(open().some(({ handle }) => handle === 'term_req-12'), '沒有關分頁');
  const allowed = dispatch(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci', '--allow-overlap']);
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.deepEqual(lines(allowed), ['DISPATCHED req-12 term_req-12']);
  assert.match(readFileSync(file, 'utf8'), /^\| - \| retro\/fix-ci \| \S+ \| term_req-12 \| .* \| running \| \|$/m);
});

// #590 review4：預留列在 units 鎖內讀 `-` 列、到寫入才拿 batch 檔的鎖，pilot-probe --apply 在兩步之間寫的 DONE 會被預留列蓋掉。
// 測試先持有 batch 檔的鎖，等 dispatch 讀過列、確認過分頁之後才把列改成 done 並放鎖：讀改寫都在鎖內時，dispatch 看到列已改寫就 STOP、不覆寫。
test('--unit：派工途中 batch 檔的 - 列被改寫（probe --apply 寫 DONE）：STOP checkpoint，DONE 不被預留列蓋掉、不重派', async t => {
  const { temp, repo, dispatchScriptArgs, calls, open } = fixture(t);
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  const first = spawnSync('node', ...dispatchScriptArgs(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci', '--no-capacity']));
  assert.equal(first.status, 0, first.stdout + first.stderr);
  // worker 的分頁已經不在（running 列的 handle 已關），照規則可以重派。
  writeFileSync(join(temp, 'terminals.json'), '[]');
  const file = join(repo, '.scratch/pilot/batch-req-12.md');
  writeFileSync(`${file}.lock`, `pid=${process.pid} at=${new Date().toISOString()} test\n`);
  const logged = calls().length;
  const run = startChild('req-12', dispatchScriptArgs(['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci', '--no-capacity'], { PILOT_STORE_LOCK_TIMEOUT_MS: '30000' }));
  // 等 dispatch 讀過列、確認過分頁（最多 10 秒；讀列之前就去搶鎖的實作在這裡等不到，照樣往下改列）。
  for (let i = 0; i < 500 && !/^terminal list /m.test(calls().slice(logged)); i++) await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => setTimeout(resolve, 300));
  writeFileSync(file, readFileSync(file, 'utf8').replace(/ running \| \|$/m, ' done | abc1234 |'));
  const done = readFileSync(file, 'utf8');
  rmSync(`${file}.lock`);
  const [status] = await settle([run], 150000, '放鎖後');
  assert.equal(status, 4, childReport(run));
  assert.match(run.stdout, /^STOP req-12 checkpoint \S+ .*row=kept$/m);
  assert.equal(readFileSync(file, 'utf8'), done);
  assert.doesNotMatch(calls().slice(logged), /^terminal (close|create|send) /m);
  assert.deepEqual(open(), []);
});

// #590 review（fresh 第 2 輪）：重疊檢查在鎖外時，兩個 unit 同時派到彼此重疊的分支，各自都還看不到對方的預留列，兩個都派出。
// 測試先持有 units 鎖，等兩個派工都停在鎖前才放鎖：重疊檢查在鎖內時，後拿到鎖的那個看得到先寫的預留列，STOP overlap。
// 兩個分支各自已有 worktree（假 Orca 的 `worktree create` 建不出已存在的分支；沒有 worktree 時先拿到鎖的那個會 STOP create、成員列改成 stop，
// 後到的要趕在那之前檢查才看得到 running 列，結果就看兩個行程誰快，#894），先拿到鎖的那個照常派出，成員列一路是 running。
test('--unit：兩個 unit 並行派到彼此重疊的分支：後拿到鎖的 STOP overlap，什麼都不動', async t => {
  const { repo, root, dispatchScriptArgs } = fixture(t);
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  writeFileSync(join(repo, '.gitignore'), '.scratch/\nbrief.md\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-qm', 'ignore');
  git(repo, 'branch', '-f', 'pilot/integration', 'main');
  mkdirSync(root, { recursive: true });
  const units = [['req-12', 'a'], ['req-13', 'b']];
  for (const [key, x] of units) {
    const tree = join(root, key);
    git(repo, 'worktree', 'add', '-q', '-b', `retro/${x}`, tree, 'pilot/integration');
    writeFileSync(join(tree, 'overlap.txt'), `${x}\n`);
    git(tree, 'add', 'overlap.txt');
    git(tree, 'commit', '-qm', x);
  }
  const pilot = join(repo, '.scratch/pilot');
  mkdirSync(pilot, { recursive: true });
  const lock = join(pilot, 'units.lock');
  writeFileSync(lock, `pid=${process.pid} at=${new Date().toISOString()} test\n`);
  // 等鎖的上限比下面等記號的時間長：先到的那個不會在另一個到之前就 CHECKPOINT_LOCKED。
  const runs = units.map(([key, x]) => startChild(key, dispatchScriptArgs([key, '--unit', 'brief.md', '--branch', `retro/${x}`, '--no-capacity'], { PILOT_STORE_LOCK_TIMEOUT_MS: '120000' })));
  // 「到鎖前」的記號是子行程自己的 batch 鎖檔：withCheckpointLock 照路徑順序拿鎖，batch-req-<n>.md.lock 排在 units.lock 之前，
  // 它出現就表示鎖外的檢查都跑完、正等著測試握住的 units 鎖。不靠固定的等待時間：慢的機器上那段時間過了子行程還沒到鎖前（#894）。
  const waiting = ({ key }) => existsSync(join(pilot, `batch-${key}.md.lock`));
  for (const until = Date.now() + 60000; !runs.every(waiting) && !runs.some(run => run.done) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
  if (!runs.every(waiting)) abandonChildren(runs, `放鎖前兩個派工沒有都停在 units 鎖前（還沒到的：${runs.filter(run => !waiting(run)).map(({ key }) => key).join('、')}）`);
  rmSync(lock);
  const codes = await settle(runs, 150000, '放鎖後');
  const report = runs.map(childReport).join('\n');
  const outs = runs.map(run => run.stdout).join('');
  const [, later, first] = outs.match(/^STOP (req-1[23]) overlap (req-1[23]) overlap\.txt row=kept$/m) ?? [];
  assert.ok(later && first && later !== first, report);
  assert.match(outs, new RegExp(`^DISPATCHED ${first} term_${first}$`, 'm'), report);
  assert.deepEqual([...codes].sort(), [0, 4], report);
  assert.match(readFileSync(join(pilot, `batch-${first}.md`), 'utf8'), new RegExp(`^\\| - \\| retro/[ab] \\| \\S+ \\| term_${first} \\| .* \\| running \\| \\|$`, 'm'));
  assert.equal(existsSync(join(pilot, `batch-${later}.md`)), false, '後到的不留 batch 檔');
});

// #894：並行的子行程沒結束時，失敗訊息要看得出是哪一個、它最後印了什麼；管線被它開出的行程握著（自己已結束）的也要分得出來。
test('settle：到時限還沒結束的子行程被 SIGKILL，錯誤寫明是誰、現況與 stdout／stderr 的結尾', async t => {
  const shell = (key, text) => startChild(key, [['-c', text], {}], 'sh');
  // leaks 留下一個握著管線的背景行程，把它的 pid 印出來，測試結束時收掉。
  const [ends, stuck, leaks] = [shell('ends', 'echo fine'), shell('stuck', 'echo before-hang; echo why >&2; exec sleep 30'), shell('leaks', 'sleep 30 & echo $!; exit 7')];
  // pid 沒印出來時不送訊號：kill(0) 會打到測試自己的行程群組。
  t.after(() => { const pid = Number(leaks.stdout.trim()); if (pid > 1) try { process.kill(pid, 'SIGKILL'); } catch { /* 已結束 */ } });
  // 三個都到了要示範的狀態才給時限：訊息內容不看機器快慢。
  await ends.closed;
  for (const until = Date.now() + 60000; !(stuck.stdout && stuck.stderr && leaks.stdout && leaks.exited !== null) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(settle([ends, stuck, leaks], 50, '示範'), error => {
    assert.match(error.message, /^示範：等了 50 毫秒還有子行程沒結束$/m);
    assert.match(error.message, /^ends（pid \d+）已結束（exit 0）\n  stdout 結尾：fine\n  stderr 結尾：（空）$/m);
    assert.match(error.message, /^stuck（pid \d+）還在跑\n  stdout 結尾：before-hang\n  stderr 結尾：why$/m);
    assert.match(error.message, /^leaks（pid \d+）已結束（exit 7），但 stdout 或 stderr 還被它開出的行程握著\n  stdout 結尾：\d+$/m);
    return true;
  });
  assert.equal(await stuck.closed, 'SIGKILL');
  assert.deepEqual(await settle([shell('quick', 'exit 3'), shell('ok', 'true')], 30000, '示範'), [3, 0]);
});

test('--unit 用法錯誤 exit 2，什麼都不動：key 不是 req-<n>、分支不是 retro/<x>、brief 不在、併用成員或 --fresh、缺 --branch', t => {
  const { repo, dispatch, calls } = fixture(t);
  writeFileSync(join(repo, 'brief.md'), 'x\n');
  for (const args of [
    ['12', '--unit', 'brief.md', '--branch', 'retro/fix-ci'],
    ['req-12', '--unit', 'brief.md', '--branch', 'issue/12-x'],
    ['req-12', '--unit', 'missing.md', '--branch', 'retro/fix-ci'],
    ['req-12', '12:x', '--unit', 'brief.md', '--branch', 'retro/fix-ci'],
    ['req-12', '--unit', 'brief.md', '--branch', 'retro/fix-ci', '--fresh', '12:x', '--note', 'brief.md'],
    ['req-12', '--unit', 'brief.md'],
    ['req-12', '--unit', '.', '--branch', 'retro/fix-ci'],
    ['req-12', '12:x', '--branch', 'retro/fix-ci'],
  ]) {
    const result = dispatch(args);
    assert.equal(result.status, 2, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
  }
  assert.equal(calls(), '');
  assert.equal(existsSync(join(repo, '.scratch/pilot/batch-req-12.md')), false);
});

test('<workspaces>/issue-<n> 已是別的分支的 worktree：STOP worktree-branch，不呼叫 create、不建 -2', t => {
  const { repo, root, dispatch, calls } = fixture(t);
  mkdirSync(root, { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'issue-46', join(root, 'issue-46'), 'pilot/integration');
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 23 term_23', `STOP 46 worktree-branch ${join(root, 'issue-46')} issue-46 row=stop`]);
  assert.doesNotMatch(calls(), /^worktree create .*--issue 46 /m);
  assert.equal(existsSync(join(root, 'issue-46-2')), false);
});

// 派工前讀 Issue 最近一則認領留言（格式同 issue-pool.mjs claim），不是這個 session 的就不派（#165）。
test('最近一則認領是別的 session：STOP not-claimed，不開 worktree、不開分頁，成員記 stop；自己認領的照常派出', t => {
  const { repo, dispatch, calls, checkpoint } = fixture(t, { claims: { 133: [MINE, '認領：other-box／their-session'] } });
  const result = dispatch(['23-133', '23:pilot-probe', '133:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 23 term_23', 'STOP 133 not-claimed row=stop']);
  assert.doesNotMatch(calls(), /^worktree create .*--issue 133 /m);
  assert.doesNotMatch(calls(), /^terminal create .* --title 處理中｜#133 /m);
  assert.equal(existsSync(join(repo, '..', 'workspaces', 'issue-133')), false);
  assert.match(checkpoint('23-133'), /^\| 133 \| issue\/133-pilot-dispatch \|  \|  \| [^|]+ \| 90m \| stop \| \|$/m);
});

test('沒有認領留言、或認領只是引用在別的文字裡：STOP not-claimed', t => {
  const { dispatch, calls } = fixture(t, { claims: { 133: [], 134: [`前任寫的：\n${MINE}`] } });
  const result = dispatch(['133-134', '133:a', '134:b']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 133 not-claimed row=stop', 'STOP 134 not-claimed row=stop']);
  assert.doesNotMatch(calls(), /^worktree create /m);
});

test('機器代號的設定檔壞掉：STOP claim-check 並說明，不派工（#1051）', t => {
  const home = mkdtempSync(join(realTmpdir(), 'dispatch-home-'));
  mkdirSync(join(home, '.config/issue-pool'), { recursive: true });
  writeFileSync(join(home, '.config/issue-pool/machine-id'), 'broken\n');
  const { dispatch, calls } = fixture(t, { claims: { 133: [MINE] } });
  const result = dispatch(['133', '133:a'], { HOME: home, ISSUE_POOL_HOSTNAME: '' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /^STOP 133 claim-check .*~\/\.config\/issue-pool\/machine-id.* row=stop$/m);
  assert.doesNotMatch(calls(), /^worktree create /m);
});

// claim 以前任 coordinator 的 session 接手（`CLAIMED <n> takeover <session>`）時，留言寫的是前任的 session，照樣算這個 session 的。
test('認領是 claim 接手的本機前任 coordinator：照常派出', t => {
  const { repo, dispatch } = fixture(t, { claims: { 133: [`認領：${HOST}／old-coord`] } });
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(repo, '.scratch/pilot/sessions.md'), '2026-10-31T09:00:00+08:00   session old-coord   pid 4242   coord-1\n'
    + '2026-10-31T10:00:00+08:00   handoff from-session old-coord → terminal term_1   reason 合入 2 批\n'
    + `2026-10-31T10:00:05+08:00   session ${SESSION}   pid 4343   coord-2\n`);
  const result = dispatch(['133', '133:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 133 term_133']);
});

test('create 回 ok:false 但 worktree 已建好：以目錄與 git worktree list 為準，照樣派出', t => {
  const { repo, root, dispatch, calls, sent } = fixture(t, { modes: { 46: 'late' } });
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'DISPATCHED 46 term_46');
  assert.match(calls(), /^worktree create --name issue-46 --base-branch pilot\/integration --branch issue\/46-pilot-dispatch --issue 46 --parent-worktree path:\S+ --json$/m);
  assert.match(calls(), new RegExp(`^terminal create --worktree path:${root}/issue-46 --title 處理中｜#46 --command claude --json$`, 'm'));
  assert.equal(sent().trim(), `/issue-run 46 --worker ${repo}/.scratch/pilot/batch-46.md`);
  // Orca 讀不回 create 設的標題：worker 的 tab-state 要靠這份記錄（scripts/tab-state.mjs）。
  assert.equal(readFileSync(join(root, 'titles/term_46'), 'utf8'), '處理中｜#46');
});

// #394：剛建好的 worktree Orca 還沒登記，`terminal create` 回 selector_not_found；同一個 key 原樣重跑就派得出去。
test('terminal create 第一次回 selector_not_found：輪詢 worktree list 後重試一次，照樣派出', t => {
  const { repo, dispatch, calls, sent } = fixture(t, { modes: { 46: 'selector' } });
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(lines(result).pop(), /^DISPATCHED 46 term_46(_2)?$/);
  assert.equal(calls().match(/^terminal create /gm).length, 2);
  assert.equal(sent().trim(), `/issue-run 46 --worker ${repo}/.scratch/pilot/batch-46.md`);
});

test('create 之後 Orca 還沒列出新 worktree：輪詢 worktree list 直到出現才 terminal create', t => {
  const { dispatch, calls } = fixture(t, { modes: { 46: 'unregistered' } });
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'DISPATCHED 46 term_46');
  const after = calls().slice(calls().indexOf('worktree create '));
  assert.equal(after.match(/^terminal create /gm).length, 1);
  assert.equal(after.slice(0, after.indexOf('terminal create ')).match(/^worktree list /gm).length, 3);
});

test('輪詢到上限仍沒登記：照樣 terminal create，重試一次仍 selector_not_found 時 STOP terminal', t => {
  const { root, dispatch, calls, checkpoint } = fixture(t, { modes: { 46: 'unregistered' } });
  const result = dispatch(['46', '46:pilot-dispatch'], { PILOT_DISPATCH_REGISTER_MS: '0' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'STOP 46 terminal selector_not_found row=stop');
  assert.match(result.stderr, new RegExp(`^WARN orca-register ${root}/issue-46$`, 'm'));
  assert.equal(calls().match(/^terminal create /gm).length, 2);
  assert.match(checkpoint('46'), /^\| 46 \| .* \| stop \| \|$/m);
});

// #394：Orca CLI 整個不能用時，以前只印成某個成員的 `STOP <n> create <亂碼>`，coordinator 另查 git 才確定什麼都沒建。
test('Orca worktree list 失敗：STOP orca-unavailable 帶第一行、exit 4，不建 worktree、分支、checkpoint，也不放掉認領', t => {
  const { repo, root, dispatch, calls, ghCalls } = fixture(t, { orcaDown: true });
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP orca-unavailable Push-Location : 找不到路徑 C:\\Orca\\resources\\bin']);
  assert.deepEqual(calls().trim().split('\n'), ['worktree list --json']);
  assert.equal(git(repo, 'branch', '--list', 'issue/*'), '');
  assert.equal(existsSync(join(root, 'issue-23')), false);
  assert.equal(existsSync(join(repo, '.scratch/pilot/batch-23-46.md')), false);
  assert.doesNotMatch(ghCalls(), /^issue edit /m);
  const fresh = dispatch(['46', '--fresh', '46:pilot-dispatch', '--note', join(repo, 'README.md')]);
  assert.equal(fresh.status, 4, fresh.stdout + fresh.stderr);
  assert.deepEqual(lines(fresh), ['STOP orca-unavailable Push-Location : 找不到路徑 C:\\Orca\\resources\\bin']);
});

// #783（investing retro 1204a）：認領與派工分兩個 Bash，一張單要兩輪完整 tick。--claim 在同一個呼叫裡先對每個成員跑 issue-pool.mjs claim，
// 全部認領完才派工：CLAIMED 的照常派；STOP、LANDED 的不派、不寫成員列，轉印 claim 的那一行（STOP 加 ` row=kept`）。
test('--claim：每個成員都先跑 claim（帶 --integration）才建 worktree，CLAIMED 的照常派出，claim 的行轉印在前', t => {
  const { dispatch, calls } = fixture(t, { claimer: { 46: ['DONE_NOT_LANDED 46 abc123', 'CLAIMED 46'] } });
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch', '--claim']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CLAIMED 23', 'DONE_NOT_LANDED 46 abc123', 'CLAIMED 46', 'DISPATCHED 23 term_23', 'DISPATCHED 46 term_46']);
  const logged = calls().trim().split('\n');
  assert.deepEqual(logged.filter(line => line.startsWith('issue-pool ')), ['issue-pool claim 23 --integration pilot/integration', 'issue-pool claim 46 --integration pilot/integration']);
  assert.ok(logged.indexOf('issue-pool claim 46 --integration pilot/integration') < logged.findIndex(line => line.startsWith('worktree create ')), logged.join('\n'));
});

test('--claim：claim 印 STOP 或 LANDED 的成員不派、不寫成員列，轉印那一行（STOP 加 row=kept）；其他成員照常派出，exit 4', t => {
  const { repo, root, dispatch, calls, checkpoint } = fixture(t, {
    claims: { 133: ['認領：other-box／their-session'] },
    claimer: { 133: ['STOP 133 claimed other-box／their-session'], 134: ['LANDED 134 abc123'] },
  });
  const result = dispatch(['23-133-134', '23:a', '133:b', '134:c', '--claim']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CLAIMED 23', 'STOP 133 claimed other-box／their-session row=kept', 'LANDED 134 abc123', 'DISPATCHED 23 term_23']);
  assert.doesNotMatch(calls(), /^worktree create .*--issue 13[34] /m);
  assert.equal(existsSync(join(root, 'issue-133')), false);
  assert.doesNotMatch(checkpoint('23-133-134'), /^\| 13[34] \|/m);
  assert.equal(git(repo, 'branch', '--list', 'issue/13*'), '');
});

test('--claim：claim 沒印結果行就失敗時放掉這個 session 的認領、STOP <n> claim exit <code> row=kept，不派那個成員', t => {
  const { dispatch, calls, assigned, ghCalls } = fixture(t, { claims: { 47: [] }, claimer: { 46: { lines: [], status: 1 }, 47: { lines: [], status: 1 } } });
  const result = dispatch(['23-46-47', '23:a', '46:b', '47:c', '--claim']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CLAIMED 23', 'RELEASED 46', 'STOP 46 claim exit 1 row=kept', 'STOP 47 claim exit 1 row=kept', 'DISPATCHED 23 term_23']);
  assert.deepEqual(assigned('46'), []);
  assert.doesNotMatch(ghCalls(), /^issue edit 47 /m);
  assert.doesNotMatch(calls(), /^worktree create .*--issue 4[67] /m);
});

// #783 review 4：同一個 session 對還在跑的 worker 重新認領（開著的 batch 有它的 running 列，或它的 worktree 還有開著的分頁）時，放掉認領會拿掉那個 worker 的指派。
const runningBatch = (repo, ...ns) => {
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(repo, '.scratch/pilot/batch-9.md'), '# batch 9\ncurrent: dispatched 2026-12-01T00:00:00+08:00\nintegration: pilot/integration @ abc\n\n'
    + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n'
    + ns.map(n => `| ${n} | issue/${n}-b | /w/issue-${n} | term_${n} | 2026-12-01T00:00:00+08:00 | 90m | running | |\n`).join(''));
};

test('--claim：claim 沒印結果行（如 issue-pool 遇 HTTP 502）時，有 running 列或 worktree 還開著分頁的成員不放掉認領，其他照放', t => {
  const failed = { lines: [], status: 1 };
  const { temp, repo, dispatch, assigned } = fixture(t, { claimer: { 46: failed, 48: failed, 49: failed } });
  runningBatch(repo, 46);
  const tree = join(temp, 'w49');
  git(repo, 'worktree', 'add', '-q', '-b', 'issue/49-d', tree);
  writeFileSync(join(temp, 'terminals.json'), JSON.stringify([{ handle: 'term_old49', worktreePath: tree }]));
  const result = dispatch(['23-46-48-49', '23:a', '46:b', '48:c', '49:d', '--claim']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CLAIMED 23', 'STOP 46 claim exit 1 row=kept', 'RELEASED 48', 'STOP 48 claim exit 1 row=kept', 'STOP 49 claim exit 1 row=kept', 'DISPATCHED 23 term_23']);
  assert.deepEqual(assigned('46'), ['me']);
  assert.deepEqual(assigned('48'), []);
  assert.deepEqual(assigned('49'), ['me']);
});

test('--claim：認領完重查容量已滿時，有 running 列的成員不放掉認領，沒在跑的照放', t => {
  const { temp, repo, dispatch, calls, assigned } = fixture(t, { tracker: true, claimer: { 23: { lines: ['CLAIMED 23'], status: 0, fill: true } } });
  runningBatch(repo, 46);
  const ledger = join(temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t2\t${new Date().toISOString()}\n`);
  const result = dispatch(['23-46', '23:a', '46:b', '--claim', '--capacity'], { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CAPACITY ok repo 2/4', 'CAPACITY ok 4/4', 'CLAIMED 23', 'CLAIMED 46', 'STOP capacity 6/4 acme=2 other=2 +2 → node scripts/pilot-capacity.mjs wait 2', 'RELEASED 23']);
  assert.doesNotMatch(calls(), /^worktree create /m);
  assert.deepEqual(assigned('23'), []);
  assert.deepEqual(assigned('46'), ['me']);
});

test('--claim：claim 卡住時只等到留給派工的預算之前（那個成員 STOP claim exit），已認領的成員照樣派出；預算已不夠時不跑 claim，STOP timeout row=kept', t => {
  const { dispatch } = fixture(t, { claimer: { 46: { lines: [], status: 0, hang: true } } });
  const result = dispatch(['23-46', '23:a', '46:b', '--claim'], { PILOT_DISPATCH_BUDGET_MS: '20000', PILOT_DISPATCH_CLAIM_RESERVE_MS: '17000' });
  assert.match(result.stdout, /^DISPATCHED 23 term_23$/m, result.stdout + result.stderr);
  assert.match(result.stdout, /^STOP 46 claim exit SIGTERM row=kept$/m);
  const short = fixture(t, { claimer: {} });
  const none = short.dispatch(['23-46', '23:a', '46:b', '--claim'], { PILOT_DISPATCH_BUDGET_MS: '20000', PILOT_DISPATCH_CLAIM_RESERVE_MS: '30000' });
  assert.equal(none.status, 4, none.stdout + none.stderr);
  assert.deepEqual(lines(none), ['STOP 23 timeout row=kept', 'STOP 46 timeout row=kept']);
  assert.doesNotMatch(short.calls(), /^(issue-pool|worktree create) /m);
});

test('--claim：認領期間帳本被填滿時重查容量，STOP capacity 只放掉這次認領到的成員（LANDED 的指派不動），不派工', t => {
  const { temp, dispatch, calls, assigned } = fixture(t, { tracker: true, claimer: { 23: { lines: ['CLAIMED 23'], status: 0, fill: true }, 134: ['LANDED 134 abc123'] } });
  const ledger = join(temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t2\t${new Date().toISOString()}\n`);
  const result = dispatch(['23-134', '23:a', '134:c', '--claim', '--capacity'], { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['CAPACITY ok repo 2/4', 'CAPACITY ok 4/4', 'CLAIMED 23', 'LANDED 134 abc123', 'STOP capacity 5/4 acme=2 other=2 +1 → node scripts/pilot-capacity.mjs wait 1', 'RELEASED 23']);
  assert.doesNotMatch(calls(), /^worktree create /m);
  assert.deepEqual(assigned('23'), []);
  assert.deepEqual(assigned('134'), ['me']);
});

test('--claim：重查 repo 容量時，claim 印 STOP 的成員還在跑的 running 列照算', t => {
  const row = (n, state = 'running') => `| ${n} | issue/${n}-b | /w/issue-${n} | term_${n} | 2026-12-01T00:00:00+08:00 | 90m | ${state} | |\n`;
  const { repo, dispatch, calls } = fixture(t, { claimer: { 46: { lines: ['STOP 46 claimed other-box／their-session'], status: 4, append: ['.scratch/pilot/batch-9.md', row(77)] } } });
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(repo, '.scratch/pilot/batch-9.md'), '# batch 9\ncurrent: dispatched 2026-12-01T00:00:00+08:00\nintegration: pilot/integration @ abc\n\n'
    + '| Issue | branch | worktree | handle | started | stuck-after | state | candidate |\n|---|---|---|---|---|---|---|---|\n' + row(46));
  // 初查：46 是這次的成員，它的列不算，0+2 不超過 2；認領期間另一個 worker（77）開跑。重查只派 23：46 與 77 的列都算，2+1 超過 2。
  const result = dispatch(['23-46', '23:a', '46:b', '--claim', '--repo-cap', '2']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result).filter(line => /^(STOP|DISPATCHED)/.test(line)), ['STOP 46 claimed other-box／their-session row=kept', 'STOP capacity repo 3/2']);
  assert.doesNotMatch(calls(), /^worktree create /m);
});

test('--claim：Orca 不能用或容量已滿時不跑 claim（不留認領留言、不放掉既有認領）；不帶 --claim 時不跑 claim、輸出照舊', t => {
  const down = fixture(t, { orcaDown: true, claimer: {} });
  const unavailable = down.dispatch(['23', '23:a', '--claim']);
  assert.equal(unavailable.status, 4, unavailable.stdout + unavailable.stderr);
  assert.match(unavailable.stdout, /^STOP orca-unavailable /m);
  assert.doesNotMatch(down.calls(), /^issue-pool /m);
  const full = fixture(t, { claimer: {} });
  const ledger = join(full.temp, 'pilot-workers.tsv');
  writeFileSync(ledger, `acme\t4\t${new Date().toISOString()}\n`);
  const capped = full.dispatch(['23', '23:a', '--claim', '--capacity'], { PILOT_WORKERS_LEDGER: ledger, PILOT_MACHINE_WORKER_CAP: '4' });
  assert.equal(capped.status, 4, capped.stdout + capped.stderr);
  assert.match(capped.stdout, /^STOP capacity 5\/4 /m);
  assert.doesNotMatch(capped.stdout, /^RELEASED /m);
  assert.doesNotMatch(full.calls(), /^issue-pool /m);
  const plain = fixture(t, { claimer: {} });
  const result = plain.dispatch(['23', '23:a']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 23 term_23']);
  assert.doesNotMatch(plain.calls(), /^issue-pool /m);
});

test('--claim 只用在一般派工：併用 --fresh 或 --unit 是用法錯誤（exit 2），什麼都不動', t => {
  const { repo, dispatch, calls } = fixture(t, { claimer: {} });
  const brief = join(repo, 'brief.md');
  writeFileSync(brief, 'fix\n');
  for (const args of [['46', '--fresh', '46:x', '--claim'], ['46', '--fresh', '46:x', '--note', brief, '--claim'], ['req-3', '--unit', brief, '--branch', 'retro/x', '--claim'], ['46', '46:x', '--claim', '--claim']]) {
    const result = dispatch(args);
    assert.equal(result.status, 2, `${args.join(' ')}：${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /^用法：/);
  }
  assert.equal(calls(), '');
});

// 記錄只是輔助：寫不進去（TAB_STATE_DIR 是檔案）時照樣派出，不能變成沒有 handle 的 STOP、留下關不掉的分頁。
test('標題記錄寫不進去：照樣派出', t => {
  const { root, dispatch } = fixture(t);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'not-a-dir'), '');
  const result = dispatch(['46', '46:pilot-dispatch'], { TAB_STATE_DIR: join(root, 'not-a-dir') });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'DISPATCHED 46 term_46');
});

test('create 失敗而且沒有目錄：STOP create，不開分頁；其他成員照樣派出', t => {
  const { dispatch, calls } = fixture(t, { modes: { 46: 'fail' } });
  const result = dispatch(['23-46', '46:pilot-dispatch', '23:pilot-probe']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 46 create orca worktree create：invalid_argument row=stop', 'DISPATCHED 23 term_23']);
  assert.doesNotMatch(calls(), /terminal create .* --title 處理中｜#46 /);
});

// 重現 2026-10-30：在 `while read` 迴圈裡呼叫 orca-ide，它把 stdin 讀光，迴圈只派到第一個成員。
test('Orca CLI 會把 stdin 讀光：第二個成員仍然派出，每個子行程讀到的 stdin 都是空的', t => {
  const { log, dispatch } = fixture(t);
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 23 term_23', 'DISPATCHED 46 term_46']);
  assert.deepEqual([...new Set(readFileSync(`${log}.stdin`, 'utf8').trim().split('\n'))], ['0']);
});

// 專案的 guard 通常還會在 decisions.md 記一列；這裡的替身只還原、印出收到的時機。
test('create 把主 checkout 設成 bare：先跑 Bare guard（時機 dispatch #<n>）、轉印它的輸出，照樣派出', t => {
  const { repo, dispatch } = fixture(t, { modes: { 46: 'bare' }, guard: '#!/bin/sh\ngit -C "$1" config core.bare false\necho "UNBARE $1 $2"\n' });
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), [`UNBARE ${repo} dispatch #46`, 'DISPATCHED 46 term_46']);
  assert.equal(git(repo, 'rev-parse', '--is-bare-repository'), 'false');
});

test('Bare guard 失敗：STOP unbare，不開分頁', t => {
  const { dispatch, calls } = fixture(t, { guard: '#!/bin/sh\necho 壞了 >&2\nexit 3\n' });
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 46 unbare 壞了 row=stop']);
  assert.doesNotMatch(calls(), /^terminal create /m);
});

const ISO = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d[+-]\\d\\d:\\d\\d';

// state 只能是 PILOT-STORE.md 的 running／done／stop：pilot-probe.mjs 只把 `stop` 算成結束，寫成別的字 batch 就永遠不會 STAGEABLE。
test('batch checkpoint：寫表頭（current dispatched、pilot/integration 的 SHA）與每個成員一行，STOP 的成員記 stop', t => {
  const { repo, root, dispatch, checkpoint } = fixture(t, { modes: { 46: 'fail' } });
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const sha = git(repo, 'rev-parse', '--short', 'pilot/integration');
  assert.match(checkpoint('23-46'), new RegExp([
    '^# batch 23-46',
    `current: dispatched ${ISO}`,
    `integration: pilot/integration @ ${sha}`,
    '',
    '\\| Issue \\| branch \\| worktree \\| handle \\| started \\| stuck-after \\| state \\| candidate \\|',
    '\\|---\\|---\\|---\\|---\\|---\\|---\\|---\\|---\\|',
    `\\| 23 \\| issue/23-pilot-probe \\| ${root}/issue-23 \\| term_23 \\| ${ISO} \\| 90m \\| running \\| \\|`,
    `\\| 46 \\| issue/46-pilot-dispatch \\|  \\|  \\| ${ISO} \\| 90m \\| stop \\| \\|`,
    '$',
  ].join('\n')));
});

// #354：send 確認不了時 worker 可能其實已在跑，記成 stop 會讓 coordinator 重派、把 `/issue-run` 再排進佇列；交給 Probe 判定。
test('STOP send：成員列保持 running 並記下 handle；重跑時分頁還開著就 STOP running、不再送', t => {
  const { dispatch, checkpoint, root, log } = fixture(t, { modes: { 46: 'lost' } });
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /^STOP 46 send term_46 row=running$/m);
  assert.match(checkpoint('23-46'), new RegExp(`\\| 46 \\| issue/46-pilot-dispatch \\| ${root}/issue-46 \\| term_46 \\| ${ISO} \\| 90m \\| running \\|`));
  const sends = () => readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('terminal send ') && line.includes('term_46')).length;
  const before = sends();
  const again = dispatch(['23-46', '46:pilot-dispatch']);
  assert.match(again.stdout, /^STOP 46 running term_46 row=kept$/m);
  assert.equal(sends(), before);
});

test('重跑同一個 batch：已有的成員行就地換掉，其他列不動', t => {
  const { root, dispatch, checkpoint } = fixture(t, { modes: { 46: 'fail' } });
  dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  const result = dispatch(['23-46', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  const rows = checkpoint('23-46').split('\n').filter(line => /^\| \d+ \|/.test(line));
  assert.equal(rows.length, 2);
  assert.match(rows[0], new RegExp(`^\\| 23 \\| issue/23-pilot-probe \\| ${root}/issue-23 \\| term_23 `));
  assert.match(rows[1], /^\| 46 \| .* \| stop \| \|$/);
});

// Bash 工具最多等 600 秒，被殺就來不及寫 checkpoint：預算到了中止進行中的步驟，剩下的成員都 STOP timeout。
// 預算要夠 #23 走完 worktree create、Bare guard、terminal create，在永遠不回的 wait 用完：1500 ms 在 7、8 個 worker 同時跑時
// 會在 create 或 terminal 階段就用完（handle 空白，或多出分頁提示），整批 bin/check 不穩定（#156、#157、#160）。
test('總預算用完：進行中與還沒派的成員都 STOP timeout，照樣寫進 checkpoint', t => {
  const { dispatch, checkpoint } = fixture(t, { waitHangs: true });
  const begin = Date.now();
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch'], { PILOT_DISPATCH_BUDGET_MS: '8000', SESSION_TUI_WAIT_MS: '60000' });
  assert.ok(Date.now() - begin < 30000, `${Date.now() - begin} ms`);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  // 負載高時 23 可能已開了分頁才逾時，STOP 會多帶「請確認有沒有留下標題 … 的分頁」（#139：land.test 搬進同一組並行後出現）。
  const [first, ...rest] = lines(result);
  assert.match(first, /^STOP 23 timeout(（請確認有沒有留下標題 .+ 的分頁）)? row=stop$/);
  assert.deepEqual(rest, ['STOP 46 timeout row=stop']);
  assert.match(checkpoint('23-46'), /^\| 23 \| .* \| term_23 \| .* \| stop \| \|$/m);
  assert.match(checkpoint('23-46'), /^\| 46 \| .* \| stop \| \|$/m);
});

// 重跑 terminal 或送出 STOP 的成員：worktree 已在，再呼叫 create 會讓 Orca 去重出 `issue-<n>-2`（orca-worktree-create.mjs 的註解）。
test('重跑時 worktree 已存在：不再呼叫 worktree create，直接開分頁派出', t => {
  const { repo, dispatch, calls } = fixture(t);
  assert.equal(dispatch(['46', '46:pilot-dispatch']).status, 0);
  markRow(repo, '46', '46', 'stop');
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'DISPATCHED 46 term_46_2');
  assert.equal(calls().match(/^worktree create /gm).length, 1);
});

// #174：重跑同一個 key 時，worktree 裡舊的分頁（含 checkpoint 沒記到的）先關掉，和 --fresh 一樣；不再要 coordinator 從 checkpoint 撈 handle 手動關。
test('重跑時 worktree 已存在：先關掉 worktree 裡舊的分頁再開新的', t => {
  const { repo, root, cli, dispatch, calls, open } = fixture(t);
  assert.equal(dispatch(['46', '46:pilot-dispatch']).status, 0);
  markRow(repo, '46', '46', 'stop');
  const tree = join(root, 'issue-46');
  const extra = spawnSync(cli, ['terminal', 'create', '--worktree', `path:${tree}`, '--title', 'shell #46', '--json'], { encoding: 'utf8' });
  assert.equal(extra.status, 0, extra.stderr);
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), 'DISPATCHED 46 term_46_3');
  assert.match(calls(), /^terminal close --terminal term_46 --json$/m);
  assert.match(calls(), /^terminal close --terminal term_46_2 --json$/m);
  assert.deepEqual(open().filter(t => t.worktreePath === tree).map(t => t.handle), ['term_46_3']);
});

// 同 --fresh 的 STOP running：整批重跑時，那一列還是 running、分頁還開著的成員 worker 正在跑，關掉它會丟掉進行中的工作。
test('重跑時成員還是 running、分頁還開著：STOP running，不關分頁、不改寫成員列；STOP 的成員照常重派', t => {
  const { repo, dispatch, calls, open, checkpoint } = fixture(t);
  assert.equal(dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']).status, 0);
  markRow(repo, '23-46', '23', 'stop');
  const before = checkpoint('23-46').split('\n').find(line => line.startsWith('| 46 |'));
  const result = dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 23 term_23_2', 'STOP 46 running term_46 row=kept']);
  assert.doesNotMatch(calls(), /^terminal close --terminal term_46 /m);
  assert.ok(open().some(t => t.handle === 'term_46'));
  assert.equal(checkpoint('23-46').split('\n').find(line => line.startsWith('| 46 |')), before);
});

// #174：派工與 --fresh 前，對開著的 batch 裡 running、done 的成員算和 pilot-probe 的 OVERLAP 相同的重疊。
// 起點：整合分支上有一份帶兩個條目的 pilot.md；batch 23 的成員 23 已派出，在分支上改了 Probe 條目；
// 成員 46 先前派過（batch 46，分支已有 commit），也改了 Probe 條目，這次要重派。`state` 是 batch 23 那一列的 state。
function overlapped(t, state = 'running') {
  const fx = fixture(t);
  writeFileSync(join(fx.repo, '.gitignore'), '.scratch/\n');
  mkdirSync(join(fx.repo, 'docs'));
  writeFileSync(join(fx.repo, 'docs/pilot.md'), '# Pilot\n\n- **Probe.** 舊的 Probe。\n\n- **Stage.** 舊的 Stage。\n');
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-qm', 'pilot doc');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  const edit = (n, text) => {
    const tree = join(fx.root, `issue-${n}`);
    writeFileSync(join(tree, 'docs/pilot.md'), readFileSync(join(tree, 'docs/pilot.md'), 'utf8').replace('舊的 Probe。', text));
    git(tree, 'commit', '-qam', `worker ${n}`);
    return tree;
  };
  assert.equal(fx.dispatch(['46', '46:pilot-dispatch']).status, 0);
  const tree = edit('46', '46 的 Probe。');
  assert.equal(fx.dispatch(['23', '23:pilot-probe']).status, 0);
  edit('23', '23 的 Probe。');
  const file = join(fx.repo, '.scratch/pilot/batch-23.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/ running \| \|$/m, state === 'done' ? ' done | abc1234 |' : ` ${state} | |`));
  const own = join(fx.repo, '.scratch/pilot/batch-46.md');
  writeFileSync(own, readFileSync(own, 'utf8').replace(/ running \| \|$/m, ' stop | |'));
  const head = git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch');
  const note = join(fx.temp, 'note.md');
  writeFileSync(note, '重派。\n');
  return { ...fx, tree, head, note, before: { calls: fx.calls(), open: fx.open(), batch: readFileSync(own, 'utf8') } };
}

test('重派的成員與 running 成員改同一個條目：STOP overlap，不關不開分頁、不動分支與 checkpoint；--allow-overlap 照派', t => {
  const fx = overlapped(t);
  const result = fx.dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 46 overlap 23 docs/pilot.md:Probe row=kept']);
  // 只多了唯讀的 `terminal list`（確認舊分頁是不是還在跑）與 `worktree list`（Orca 可用，#394），沒有 close、create、send。
  assert.equal(fx.calls().replace(/^(terminal|worktree) list .*\n/gm, ''), fx.before.calls.replace(/^(terminal|worktree) list .*\n/gm, ''));
  assert.deepEqual(fx.open(), fx.before.open);
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch'), fx.head);
  assert.equal(fx.checkpoint('46'), fx.before.batch);
  const allowed = fx.dispatch(['46', '46:pilot-dispatch', '--allow-overlap']);
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(lines(allowed).pop(), /^DISPATCHED 46 term_46_2$/);
});

test('改的是不同條目、或另一個成員已不是 running／done：照常派出', t => {
  for (const state of ['stop', 'moved batch-23']) {
    const fx = overlapped(t, state);
    const result = fx.dispatch(['46', '46:pilot-dispatch']);
    assert.equal(result.status, 0, `${state}：${result.stdout}${result.stderr}`);
  }
  const fx = overlapped(t);
  const tree = join(fx.root, 'issue-23');
  writeFileSync(join(tree, 'docs/pilot.md'), readFileSync(join(tree, 'docs/pilot.md'), 'utf8').replace('23 的 Probe。', '舊的 Probe。').replace('舊的 Stage。', '23 的 Stage。'));
  git(tree, 'commit', '-qam', 'worker 23 改 Stage');
  const result = fx.dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('--fresh 的對象與 done（未合入）成員改同一個條目：STOP overlap，什麼都不動；--allow-overlap 照重派', t => {
  const fx = overlapped(t, 'done');
  const result = fx.dispatch(['46', '--fresh', '46:pilot-dispatch', '--note', fx.note]);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 46 overlap 23 docs/pilot.md:Probe row=kept']);
  // 只多了唯讀的 `terminal list`（確認舊分頁是不是還在跑）與 `worktree list`（Orca 可用，#394），沒有 close、create、send。
  assert.equal(fx.calls().replace(/^(terminal|worktree) list .*\n/gm, ''), fx.before.calls.replace(/^(terminal|worktree) list .*\n/gm, ''));
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch'), fx.head);
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior*'), '');
  assert.equal(fx.checkpoint('46'), fx.before.batch);
  assert.doesNotMatch(fx.ghCalls(), /^issue comment /m);
  const allowed = fx.dispatch(['46', '--fresh', '46:pilot-dispatch', '--note', fx.note, '--allow-overlap']);
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(allowed.stdout, /^PRIOR 46 issue\/46-pilot-dispatch-prior /m);
});

// #460：戳記檔（repo 的 scripts/restamp.mjs 匯出的 STAMP_FILES，land.mjs 認的同一份清單）Stage 會自己取聯集再 restamp，不算重疊。
// session 86a8cb03 的 `pilot-dispatch.mjs 345 --fresh 345:checkpoint-lock --note … --capacity --repo-cap 4` 只因兩邊都改了戳記檔就印
// `STOP 345 overlap 344 docs/agents/workflow-templates.json`。起點：batch 344-345-398 都 done；三個都改了戳記檔，344 與 398 另外都改了 shared.txt。
test('只有戳記檔（scripts/restamp.mjs 的 STAMP_FILES）重疊時不 STOP overlap；另有非戳記檔重疊照舊 STOP，只列非戳記檔', t => {
  const fx = fixture(t);
  const stamp = 'docs/agents/workflow-templates.json';
  writeFileSync(join(fx.repo, '.gitignore'), '.scratch/\n');
  mkdirSync(join(fx.repo, 'scripts'));
  mkdirSync(join(fx.repo, 'docs/agents'), { recursive: true });
  writeFileSync(join(fx.repo, 'scripts/restamp.mjs'), `export const STAMP_FILES = ['scripts/workflow-doc-sync.json', '${stamp}'];\n`);
  writeFileSync(join(fx.repo, stamp), '{}\n');
  writeFileSync(join(fx.repo, 'shared.txt'), 'base\n');
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-qm', 'stamps');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  assert.equal(fx.dispatch(['344-345-398', '344:adapter-core-read', '345:checkpoint-lock', '398:probe-budget']).status, 0);
  const work = (n, files) => {
    const tree = join(fx.root, `issue-${n}`);
    for (const [path, body] of Object.entries(files)) writeFileSync(join(tree, path), body);
    git(tree, 'commit', '-qam', `worker ${n}`);
  };
  work('344', { [stamp]: '{"344":1}\n', 'shared.txt': '344\n' });
  work('345', { [stamp]: '{"345":1}\n' });
  work('398', { [stamp]: '{"398":1}\n', 'shared.txt': '398\n' });
  const file = join(fx.repo, '.scratch/pilot/batch-344-345-398.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/ running \| \|$/gm, ' done | abc1234 |'));
  const note = join(fx.temp, 'note.md');
  writeFileSync(note, '重派。\n');
  const only = fx.dispatch(['344-345-398', '--fresh', '345:checkpoint-lock', '--note', note]);
  assert.equal(only.status, 0, only.stdout + only.stderr);
  assert.match(only.stdout, /^PRIOR 345 issue\/345-checkpoint-lock-prior /m);
  const mixed = fx.dispatch(['344-345-398', '--fresh', '398:probe-budget', '--note', note]);
  assert.equal(mixed.status, 4, mixed.stdout + mixed.stderr);
  assert.deepEqual(lines(mixed), ['STOP 398 overlap 344 shared.txt row=kept']);
});

// 整合分支與 stuck-after 是專案的值：由參數傳入，預設 pilot/integration 與 90m。
test('--integration 換掉 worktree 的 base 與表頭的整合分支，--stuck-after 換掉成員行的 stuck-after', t => {
  const { repo, dispatch, calls, checkpoint } = fixture(t);
  git(repo, 'branch', 'feature-int');
  const result = dispatch(['46', '46:pilot-dispatch', '--integration', 'feature-int', '--stuck-after', '45m']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(calls(), /^worktree create --name issue-46 --base-branch feature-int --branch issue\/46-pilot-dispatch --issue 46 --parent-worktree path:\S+ --json$/m);
  assert.match(checkpoint('46'), new RegExp(`^integration: feature-int @ ${git(repo, 'rev-parse', '--short', 'feature-int')}$`, 'm'));
  assert.match(checkpoint('46'), /^\| 46 \| .* \| 45m \| running \| \|$/m);
});

test('參數錯誤時 exit 2，不派工', t => {
  const { dispatch, calls } = fixture(t);
  for (const args of [['46', '46:x', '--integration'], ['46', '46:x', '--stuck-after', '2h'], ['46', '46:x', '--bogus', 'y'], ['46', '46:x', 'constructor', 'y'], ['46', '46:x', 'toString', 'y'], ['46', '46:x', '--integration', 'a', '--integration', 'b'], ['46', '46:x', '--integration', '--stuck-after']]) {
    const result = dispatch(args);
    assert.equal(result.status, 2, `${args.join(' ')}：${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /^用法：/);
  }
  assert.equal(calls(), '');
});

// 參數化之後才碰得到：打錯的整合分支會寫出 `integration: <分支> @ `（沒有 SHA）的表頭，重跑也不會改寫。
test('整合分支不存在時 exit 2，不寫 checkpoint、不派工', t => {
  const { repo, dispatch, calls } = fixture(t);
  const result = dispatch(['46', '46:pilot-dispatch', '--integration', 'pilot/integ']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /pilot\/integ/);
  assert.equal(existsSync(join(repo, '.scratch/pilot/batch-46.md')), false);
  assert.equal(calls(), '');
});

// --fresh（#124）：Stage 的同一條目衝突之後，把成員重派成 fresh worker。
// 起點重現 batch 77-124 前的情況：batch 23-46 兩個成員都 done，46 在 Stage 跟整合分支衝突；46 的 worktree 除了 worker 分頁，
// 還有一個 checkpoint 沒記到的分頁；整合分支在派工之後前進了一個 commit；worker 留下自己的 checkpoint 目錄。
function conflicted(t) {
  const fx = fixture(t);
  // 照 issue-run 的 adapter，.scratch/ 不 commit。
  writeFileSync(join(fx.repo, '.gitignore'), '.scratch/\n');
  git(fx.repo, 'add', '.gitignore');
  git(fx.repo, 'commit', '-qm', 'ignore scratch');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  // #542：負載下這一步偶發 exit 4，舊斷言只印 `4 !== 0`；把 dispatch 的 stdout、stderr 帶進訊息，下次失敗留得下原因。
  const first = fx.dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(first.status, 0, `dispatch exit ${first.status}\nstdout:\n${first.stdout}\nstderr:\n${first.stderr}`);
  const tree = join(fx.root, 'issue-46');
  writeFileSync(join(tree, 'work.txt'), 'worker\n');
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'worker');
  mkdirSync(join(tree, '.scratch/issue-run-46'), { recursive: true });
  writeFileSync(join(tree, '.scratch/issue-run-46/state.md'), 'old checkpoint\n');
  const extra = spawnSync(fx.cli, ['terminal', 'create', '--worktree', `path:${tree}`, '--title', 'shell #46', '--json'], { encoding: 'utf8' });
  assert.equal(extra.status, 0, extra.stderr);
  const file = join(fx.repo, '.scratch/pilot/batch-23-46.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/ running \| \|$/gm, ' done | abc1234 |'));
  git(fx.repo, 'commit', '-q', '--allow-empty', '-m', 'integration moved');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  const note = join(fx.temp, 'note.md');
  writeFileSync(note, '重派：與 pilot/integration 的 Stage 條目衝突，從新 base 整併。\n');
  const head = git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch');
  return { ...fx, tree, note, head, file };
}

const fresh = (fx, ...extra) => fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch', '--note', fx.note, ...extra]);

test('--fresh：-prior 留住原分支，新分支從目前的整合分支開出，worktree 裡的分頁都關掉、拆成自己的 batch 再派出', t => {
  const fx = conflicted(t);
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 46 term_46_3', `PRIOR 46 issue/46-pilot-dispatch-prior ${fx.head}`]);
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch-prior'), fx.head);
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch'), git(fx.repo, 'rev-parse', 'pilot/integration'));
  assert.equal(git(fx.tree, 'branch', '--show-current'), 'issue/46-pilot-dispatch');
  // 每個舊分頁都關掉（含 checkpoint 沒記到的那個），只剩新派的 worker。
  assert.match(fx.calls(), /^terminal close --terminal term_46 --json$/m);
  assert.match(fx.calls(), /^terminal close --terminal term_46_2 --json$/m);
  assert.deepEqual(fx.open().filter(t => t.worktreePath === fx.tree).map(t => t.handle), ['term_46_3']);
  // 舊 checkpoint 改名，fresh worker 才不會讀到。
  assert.equal(readFileSync(join(fx.tree, '.scratch/issue-run-46-prior/state.md'), 'utf8'), 'old checkpoint\n');
  assert.equal(existsSync(join(fx.tree, '.scratch/issue-run-46')), false);
  // 原 batch 的那一列標成 moved，自己的 batch 是表頭加一列。
  assert.match(fx.checkpoint('23-46'), /^\| 46 \| issue\/46-pilot-dispatch \| .* \| moved batch-46 \| abc1234 \|$/m);
  assert.match(fx.checkpoint('23-46'), /^\| 23 \| .* \| done \| abc1234 \|$/m);
  const sha = git(fx.repo, 'rev-parse', '--short', 'pilot/integration');
  assert.match(fx.checkpoint('46'), new RegExp([
    '^# batch 46',
    `current: dispatched ${ISO}`,
    `integration: pilot/integration @ ${sha}`,
    '',
    '\\| Issue \\| branch \\| worktree \\| handle \\| started \\| stuck-after \\| state \\| candidate \\|',
    '\\|---\\|---\\|---\\|---\\|---\\|---\\|---\\|---\\|',
    `\\| 46 \\| issue/46-pilot-dispatch \\| ${fx.tree} \\| term_46_3 \\| ${ISO} \\| 90m \\| running \\| \\|`,
    '$',
  ].join('\n')));
  assert.equal(fx.sent().trim().split('\n').pop(), `/issue-run 46 --worker ${fx.repo}/.scratch/pilot/batch-46.md`);
  assert.deepEqual(fx.posted(), [{ issue: '46', body: `重派：與 pilot/integration 的 Stage 條目衝突，從新 base 整併。\n\nprior: issue/46-pilot-dispatch-prior @ ${fx.head}` }]);
});

// investing#549 第 5 項（#437）：第二輪 --fresh 草稿撞上前一輪已填的 fresh-<n>.md，STOP draft-filled，只能手動 mv 成 fresh-<n>-r1.md。
test('--fresh 派出後把 fresh-<n>.md 歸檔成下一個空號的 fresh-<n>-r<k>.md，印 DRAFT_ARCHIVED；沒有草稿時不印', t => {
  const fx = conflicted(t);
  const dir = join(fx.repo, '.scratch/pilot');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'fresh-46.md'), '# fresh-46\n\n## 怎麼整併\n\n照整合分支改寫。\n');
  writeFileSync(join(dir, 'fresh-46-r1.md'), 'round 1\n');
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 46 term_46_3', `PRIOR 46 issue/46-pilot-dispatch-prior ${fx.head}`, `DRAFT_ARCHIVED 46 ${join(dir, 'fresh-46-r2.md')}`]);
  assert.equal(existsSync(join(dir, 'fresh-46.md')), false);
  assert.equal(readFileSync(join(dir, 'fresh-46-r2.md'), 'utf8'), '# fresh-46\n\n## 怎麼整併\n\n照整合分支改寫。\n');
  assert.equal(readFileSync(join(dir, 'fresh-46-r1.md'), 'utf8'), 'round 1\n');
});

test('--fresh 把原 batch 的成員全部搬走：原 batch 的 current: 寫成 closed moved，只搬走一個時不動（#205）', t => {
  const fx = conflicted(t);
  const tree23 = join(fx.root, 'issue-23');
  writeFileSync(join(tree23, 'work23.txt'), 'worker\n');
  git(tree23, 'add', '.');
  git(tree23, 'commit', '-qm', 'worker 23');
  assert.equal(fresh(fx).status, 0);
  assert.match(fx.checkpoint('23-46'), new RegExp(`^current: dispatched ${ISO}$`, 'm'));
  const result = fx.dispatch(['23-46', '--fresh', '23:pilot-probe', '--note', fx.note]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(fx.checkpoint('23-46'), /^current: closed moved$/m);
  assert.match(fx.checkpoint('23-46'), /^\| 23 \| .* \| moved batch-23 \| abc1234 \|$/m);
  assert.match(fx.checkpoint('23'), new RegExp(`^current: dispatched ${ISO}$`, 'm'));
});

test('--fresh：工作樹有未提交改動時備份成 patch 並 stash，不 STOP dirty，照常重派（#625）', t => {
  const fx = conflicted(t);
  writeFileSync(join(fx.tree, 'stray.txt'), 'uncommitted\n');
  writeFileSync(join(fx.tree, 'work.txt'), 'edited, unstaged\n');
  mkdirSync(join(fx.tree, '.claude'));
  writeFileSync(join(fx.tree, '.claude/settings.json'), '{"permissions":{"allow":["Bash(node scripts/pilot-land.mjs push:*)"]}}\n');
  git(fx.tree, 'add', '.claude/settings.json');
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  assert.ok(existsSync(patch), result.stdout);
  const body = readFileSync(patch, 'utf8');
  assert.match(body, /^diff --git a\/\.claude\/settings\.json b\/\.claude\/settings\.json$/m);
  assert.match(body, /^diff --git a\/work\.txt b\/work\.txt$/m);
  assert.match(body, /^\+\+\+ b\/stray\.txt$/m);
  assert.equal(git(fx.tree, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.match(git(fx.tree, 'stash', 'list'), /pilot-dispatch issue-46 dirty backup/);
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior*').trim(), 'issue/46-pilot-dispatch-prior');
});

test('--fresh 草稿：prior 工作樹有未提交改動時備份、stash，草稿列出 patch、改到的檔、wip patch，settings.json 單獨一行；重跑草稿不撞 draft-filled（#625）', t => {
  const fx = drafted(t);
  mkdirSync(join(fx.tree, '.claude'));
  writeFileSync(join(fx.tree, '.claude/settings.json'), '{"permissions":{}}\n');
  writeFileSync(join(fx.tree, 'member-only.txt'), 'edited after commit\n');
  mkdirSync(join(fx.tree, '.scratch/issue-run-46-prior/wip'), { recursive: true });
  writeFileSync(join(fx.tree, '.scratch/issue-run-46-prior/wip/g26.patch'), 'wip\n');
  const run = () => fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  for (const round of [1, 2]) {
    const result = run();
    assert.equal(result.status, 0, `round ${round}\n${result.stdout}${result.stderr}`);
  }
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  assert.ok(existsSync(patch));
  assert.equal(git(fx.tree, 'status', '--porcelain'), '');
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  const section = draft.slice(draft.indexOf('## prior 未提交的改動'), draft.indexOf('## 怎麼整併'));
  assert.ok(section.includes(`\`${patch}\``), section);
  assert.match(section, /`\.claude\/settings\.json`、`member-only\.txt`|`member-only\.txt`、`\.claude\/settings\.json`/);
  assert.ok(section.includes(join(fx.tree, '.scratch/issue-run-46-prior/wip/g26.patch')), section);
  assert.match(section, /^- `\.claude\/settings\.json` 是受保護、owner 手改的檔/m);
  assert.match(draft, /## 怎麼整併\n+$/);
});

// #633：#625 的原始情況是 prior worktree 停在半途 merge（issue-395）；有 unmerged paths 時 git stash 失敗，曾印 `STOP <n> backup git stash …`。
function halfMerge(tree, theirs) {
  const merged = spawnSync('git', ['-C', tree, 'merge', '-q', theirs], { encoding: 'utf8' });
  assert.notEqual(merged.status, 0, 'fixture 的 merge 應該衝突');
  mkdirSync(join(tree, '.claude'), { recursive: true });
  writeFileSync(join(tree, '.claude/settings.json'), '{"permissions":{}}\n');
  git(tree, 'add', '.claude/settings.json');
}

const merging = tree => spawnSync('git', ['-C', tree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0;

// prior 的 work.txt 與整合分支的 side 分支衝突，停在半途 merge（另有 staged 的 settings.json）。
function sideConflict(fx) {
  git(fx.repo, 'switch', '-q', '-c', 'side');
  writeFileSync(join(fx.repo, 'work.txt'), 'side\n');
  git(fx.repo, 'add', 'work.txt');
  git(fx.repo, 'commit', '-qm', 'side');
  git(fx.repo, 'switch', '-q', 'main');
  halfMerge(fx.tree, 'side');
}

test('--fresh：prior 停在有衝突的半途 merge、另有 staged 的 settings.json 時備份 patch 後 merge --abort，照常重派（#633）', t => {
  const fx = conflicted(t);
  sideConflict(fx);
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  assert.ok(lines(result).includes(`DIRTY_BACKUP 46 ${patch}`), result.stdout);
  assert.match(readFileSync(patch, 'utf8'), /^diff --git a\/\.claude\/settings\.json b\/\.claude\/settings\.json$/m);
  assert.equal(merging(fx.tree), false);
  assert.equal(git(fx.tree, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior*').trim(), 'issue/46-pilot-dispatch-prior');
});

test('--fresh：半途 merge 裡未 staged 的二進位改動（另設 textconv）存進 patch，abort 後仍套得回來（#633 review 1、2）', t => {
  const fx = conflicted(t);
  // review 2：textconv 讓 `git diff --binary` 只給轉換後的文字，原始 bytes 不進 patch。
  writeFileSync(join(fx.repo, '.git/info/attributes'), 'work.txt diff=hide\n');
  git(fx.repo, 'config', 'diff.hide.textconv', 'true');
  sideConflict(fx);
  const payload = Buffer.from([0, 1, 2, 255, 0, 66]);
  writeFileSync(join(fx.tree, 'work.txt'), payload);
  assert.equal(fresh(fx).status, 0);
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  assert.match(readFileSync(patch, 'utf8'), /^GIT binary patch$/m);
  git(fx.tree, 'switch', '-q', '--detach', 'issue/46-pilot-dispatch-prior');
  git(fx.tree, 'apply', patch);
  assert.deepEqual(readFileSync(join(fx.tree, 'work.txt')), payload);
});

test('--fresh：半途 merge 的非 UTF-8 文字照原 bytes 存；同一檔 staged 後又改時 staged 版本另存 .staged.patch（#633 review 3）', t => {
  const fx = conflicted(t);
  sideConflict(fx);
  const latin = Buffer.from('caf\xe9 r\xe9solu\n', 'latin1');
  writeFileSync(join(fx.tree, 'work.txt'), latin);
  writeFileSync(join(fx.tree, '.claude/settings.json'), '{"permissions":{"allow":["edited after add"]}}\n');
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  const staged = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.staged.patch');
  assert.match(readFileSync(staged, 'utf8'), /^\+\{"permissions":\{\}\}$/m);
  git(fx.tree, 'switch', '-q', '--detach', 'issue/46-pilot-dispatch-prior');
  git(fx.tree, 'apply', patch);
  assert.deepEqual(readFileSync(join(fx.tree, 'work.txt')), latin);
});

// review 3、4：abort 會蓋掉擋在 HEAD 路徑上的 ignored 檔，同路徑（work.txt）與父子路徑（HEAD 追蹤 blocker、ignored 是 blocker/ignored）都算。
test('--fresh：ignored 檔擋在 HEAD 追蹤的路徑上（同路徑或父子路徑）時先進 patch 再 abort，套回 prior 後內容還在（#633 review 3、4）', t => {
  const fx = conflicted(t);
  writeFileSync(join(fx.tree, 'blocker'), 'tracked\n');
  git(fx.tree, 'add', 'blocker');
  git(fx.tree, 'commit', '-qm', 'blocker');
  sideConflict(fx);
  git(fx.tree, 'rm', '-q', '--cached', 'work.txt', 'blocker');
  writeFileSync(join(fx.tree, 'work.txt'), 'ignored payload\n');
  rmSync(join(fx.tree, 'blocker'));
  mkdirSync(join(fx.tree, 'blocker'));
  writeFileSync(join(fx.tree, 'blocker/ignored'), 'inner payload\n');
  writeFileSync(join(fx.repo, '.git/info/exclude'), 'work.txt\nblocker/ignored\n');
  const prior = git(fx.tree, 'rev-parse', 'HEAD');
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(merging(fx.tree), false);
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  git(fx.tree, 'switch', '-q', '--detach', prior);
  git(fx.tree, 'apply', patch);
  assert.equal(readFileSync(join(fx.tree, 'work.txt'), 'utf8'), 'ignored payload\n');
  assert.equal(readFileSync(join(fx.tree, 'blocker/ignored'), 'utf8'), 'inner payload\n');
});

// review 4：spawnSync 預設 maxBuffer 1 MiB，超過時 status 是 null、stdout 被截斷，寫出壞 patch 仍照樣 abort。
test('--fresh：半途 merge 裡超過 1 MiB 的改動與 staged 版本完整存進 patch（#633 review 4）', t => {
  const fx = conflicted(t);
  sideConflict(fx);
  const line = n => `${String(n).padStart(8, '0')} ${'x'.repeat(70)}\n`;
  const staged = Array.from({ length: 30000 }, (_, n) => line(n)).join('');
  writeFileSync(join(fx.tree, 'big.txt'), staged);
  git(fx.tree, 'add', 'big.txt');
  writeFileSync(join(fx.tree, 'big.txt'), staged + 'edited after add\n');
  const prior = git(fx.tree, 'rev-parse', 'HEAD');
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  const stagedPatch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.staged.patch');
  git(fx.tree, 'switch', '-q', '--detach', prior);
  git(fx.tree, 'apply', '--include=big.txt', stagedPatch);
  assert.equal(readFileSync(join(fx.tree, 'big.txt'), 'utf8'), staged);
  rmSync(join(fx.tree, 'big.txt'));
  git(fx.tree, 'apply', '--include=big.txt', patch);
  assert.equal(readFileSync(join(fx.tree, 'big.txt'), 'utf8'), staged + 'edited after add\n');
});

// review 4：`git diff -- <檔>` 的檔名是 pathspec，`:(glob)missing` 會被當成 magic，staged patch 變成 0 bytes。
test('--fresh：檔名像 pathspec magic 的 staged 版本照字面存進 .staged.patch（#633 review 4）', t => {
  const fx = conflicted(t);
  sideConflict(fx);
  const name = ':(glob)missing';
  writeFileSync(join(fx.tree, name), 'staged\n');
  git(fx.tree, '--literal-pathspecs', 'add', name);
  writeFileSync(join(fx.tree, name), 'edited after add\n');
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const staged = readFileSync(join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.staged.patch'), 'utf8');
  assert.match(staged, /^diff --git a\/:\(glob\)missing b\/:\(glob\)missing$/m);
  assert.match(staged, /^\+staged$/m);
});

// review 4：任一份 patch 的 git diff 失敗時不 abort，STOP backup，工作樹與 MERGE_HEAD 都留著。
test('--fresh：半途 merge 裡的檔讀不到、patch 寫不完整時不 abort，STOP backup（#633 review 4）', t => {
  if (process.getuid?.() === 0) return t.skip('root 讀得到 chmod 000 的檔');
  const fx = conflicted(t);
  sideConflict(fx);
  writeFileSync(join(fx.tree, 'locked.txt'), 'secret\n');
  chmodSync(join(fx.tree, 'locked.txt'), 0o000);
  const result = fresh(fx);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /^STOP 46 backup .*locked\.txt/m);
  assert.equal(merging(fx.tree), true);
  assert.notEqual(git(fx.tree, 'ls-files', '-u'), '');
});

test('--fresh 草稿：只留 MERGE_HEAD、工作樹乾淨時也 abort，草稿註明 prior 停在 merge 中（#633 review 1）', t => {
  const fx = drafted(t);
  git(fx.tree, 'merge', '-q', '--no-commit', '-s', 'ours', 'pilot/integration');
  assert.equal(merging(fx.tree), true);
  assert.equal(git(fx.tree, 'status', '--porcelain'), '');
  const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(merging(fx.tree), false);
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  assert.match(draft, /^- prior worktree 當時停在半途 merge/m);
});

test('--fresh 草稿：prior 停在半途 merge 時備份、merge --abort，草稿註明 prior 停在 merge 中（#633）', t => {
  const fx = drafted(t);
  halfMerge(fx.tree, 'pilot/integration');
  // review 2：worker 又改了 merge 自動合併好的檔，`git merge --abort` 會拒絕（Entry not uptodate）。
  assert.equal(git(fx.tree, 'ls-files', '-u', 'src.mjs'), '');
  writeFileSync(join(fx.tree, 'src.mjs'), readFileSync(join(fx.tree, 'src.mjs'), 'utf8') + '// worker edit after merge\n');
  const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const patch = join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch');
  assert.match(readFileSync(patch, 'utf8'), /^diff --git a\/\.claude\/settings\.json b\/\.claude\/settings\.json$/m);
  assert.match(readFileSync(patch, 'utf8'), /^\+\/\/ worker edit after merge$/m);
  assert.equal(merging(fx.tree), false);
  assert.equal(git(fx.tree, 'status', '--porcelain'), '');
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  const section = draft.slice(draft.indexOf('## prior 未提交的改動'), draft.indexOf('## 怎麼整併'));
  assert.match(section, /^- prior worktree 當時停在半途 merge/m);
  // review 3：src.mjs 的 index 是 merge 結果、工作樹又改過，staged 版本另存。
  assert.match(section, new RegExp(`^- 同一檔 staged 後又改過的，staged 版本另存在 \`${join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.staged.patch').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\`.*\`src\\.mjs\``, 'm'));
  assert.match(section, /^- `\.claude\/settings\.json` 是受保護、owner 手改的檔/m);
});

// review 4（P3）：settings.json staged 後又從工作樹刪掉時只在 .staged.patch，草稿仍要印 owner 提醒。
test('--fresh 草稿：.claude/settings.json 只在 .staged.patch 時也印受保護檔那一行（#633 review 4）', t => {
  const fx = drafted(t);
  halfMerge(fx.tree, 'pilot/integration');
  rmSync(join(fx.tree, '.claude/settings.json'));
  const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(readFileSync(join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.patch'), 'utf8'), /^diff --git a\/\.claude\/settings\.json/m);
  assert.match(readFileSync(join(fx.repo, '.scratch/pilot/backup/issue-46-dirty.staged.patch'), 'utf8'), /^diff --git a\/\.claude\/settings\.json/m);
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  assert.match(draft, /^- `\.claude\/settings\.json` 是受保護、owner 手改的檔/m);
});

test('--fresh 草稿：沒有未提交改動、沒有 wip patch 時不印「prior 未提交的改動」段', t => {
  const fx = drafted(t);
  assert.equal(fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' }).status, 0);
  assert.doesNotMatch(readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8'), /prior 未提交的改動/);
});

test('--fresh 草稿：整併注意在 scripts/entry-survival.mjs、port-entries.mjs、merge-line-inserts.mjs 存在時才印對應指令（#618、#557）', t => {
  const fx = drafted(t);
  const notice = () => {
    assert.equal(fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' }).status, 0);
    const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
    return draft.slice(draft.indexOf('## 整併注意'), draft.indexOf('## 怎麼整併'));
  };
  const none = notice();
  assert.doesNotMatch(none, /entry-survival|port-entries|merge-line-inserts/);
  mkdirSync(join(fx.repo, 'scripts'), { recursive: true });
  writeFileSync(join(fx.repo, 'scripts/entry-survival.mjs'), '');
  const survival = notice();
  assert.ok(survival.includes('node scripts/entry-survival.mjs $(git merge-base HEAD pilot/integration)'), survival);
  assert.match(survival, /review-only verifier 會自己再跑/);
  assert.doesNotMatch(survival, /port-entries/);
  writeFileSync(join(fx.repo, 'scripts/port-entries.mjs'), '');
  const both = notice();
  assert.ok(both.includes('node scripts/port-entries.mjs <base> <prior> <檔> [<目標檔>]'), both);
  assert.match(both, /git apply -3` 衝突/);
  assert.match(both, /NO_MATCH`／`AMBIGUOUS/);
  assert.doesNotMatch(both, /merge-line-inserts/);
  writeFileSync(join(fx.repo, 'scripts/merge-line-inserts.mjs'), '');
  const lines = notice();
  assert.ok(lines.includes('node scripts/merge-line-inserts.mjs <檔>...'), lines);
  assert.match(lines, /LINE_CONFLICT/);
});

test('--fresh：重派過的 Issue 再衝突時 STOP refresh-twice、什麼都不動；--again 另存成 -prior2', t => {
  const fx = conflicted(t);
  assert.equal(fresh(fx).status, 0);
  writeFileSync(join(fx.tree, 'work.txt'), 'fresh worker\n');
  git(fx.tree, 'add', '.');
  git(fx.tree, 'commit', '-qm', 'fresh worker');
  const second = git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch');
  const closes = fx.calls().match(/^terminal close /gm).length;
  const result = fresh(fx);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP refresh-twice 46 row=kept']);
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch'), second);
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior2'), '');
  assert.equal(fx.calls().match(/^terminal close /gm).length, closes);
  assert.equal(fx.posted().length, 1);
  // gate 選了「再重派一次」：
  const again = fresh(fx, '--again');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(lines(again).pop(), `PRIOR 46 issue/46-pilot-dispatch-prior2 ${second}`);
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch-prior'), fx.head);
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch'), git(fx.repo, 'rev-parse', 'pilot/integration'));
  assert.equal(fx.posted().length, 2);
});

// #765：重派後 pilot-batch hold 記的停住原因不再成立，搬出（原 batch）與就地（key 就是 <n>）重派都移除；別的成員的 held 行不動。
test('--fresh 重派移除成員的 held 行（搬出與就地）；別的成員的不動', t => {
  const fx = conflicted(t);
  const held = n => `held: #${n} 2026-12-02T10:00:00+08:00 暫緩\n`;
  writeFileSync(fx.file, `${readFileSync(fx.file, 'utf8')}${held(46)}${held(23)}`);
  assert.equal(fresh(fx).status, 0);
  assert.doesNotMatch(fx.checkpoint('23-46'), /^held: #46 /m);
  assert.match(fx.checkpoint('23-46'), /^held: #23 .* 暫緩$/m);
  const own = join(fx.repo, '.scratch/pilot/batch-46.md');
  writeFileSync(own, `${readFileSync(own, 'utf8').replace(' running |', ' stop |')}${held(46)}`);
  const again = fx.dispatch(['46', '--fresh', '46:pilot-dispatch', '--note', fx.note, '--again']);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.doesNotMatch(fx.checkpoint('46'), /^held: /m);
  assert.match(fx.checkpoint('46'), /^\| 46 \| .* \| running \| \|$/m);
});

// 每一步都能從中斷處重跑：已改名、已開新分支、已留言、已拆 batch 的都略過，不再另存一份 prior，也不重複留言。
test('--fresh：中斷在改名之後時重跑接著做；派出之前中斷的重跑不重複留言、不另存 prior', t => {
  const fx = conflicted(t);
  git(fx.tree, 'branch', '-m', 'issue/46-pilot-dispatch', 'issue/46-pilot-dispatch-prior');
  const result = fresh(fx);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lines(result).pop(), `PRIOR 46 issue/46-pilot-dispatch-prior ${fx.head}`);
  assert.equal(git(fx.tree, 'branch', '--show-current'), 'issue/46-pilot-dispatch');
  // 中斷在送出 worker 指令之前：分頁沒開成，batch-46 那列是 stop。
  const file = join(fx.repo, '.scratch/pilot/batch-46.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/ running \| \|$/m, ' stop | |'));
  const rerun = fresh(fx);
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  assert.equal(lines(rerun).pop(), `PRIOR 46 issue/46-pilot-dispatch-prior ${fx.head}`);
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior2'), '');
  assert.equal(fx.posted().length, 1);
  assert.equal(fx.checkpoint('46').split('\n').filter(line => /^\| \d+ \|/.test(line)).length, 1);
  assert.deepEqual(fx.open().filter(t => t.worktreePath === fx.tree).length, 1);
});

// fresh worker 已經在跑、還沒 commit：同一行再跑一次不能把它的分頁關掉重派（例如 handoff 後下一任 coordinator 重跑）。
test('--fresh：已派出的 fresh worker 還在跑時 STOP running，不關分頁', t => {
  const fx = conflicted(t);
  assert.equal(fresh(fx).status, 0);
  const closes = fx.calls().match(/^terminal close /gm).length;
  const result = fresh(fx);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 46 running term_46_3 row=kept']);
  assert.equal(fx.calls().match(/^terminal close /gm).length, closes);
  assert.deepEqual(fx.open().filter(t => t.worktreePath === fx.tree).map(t => t.handle), ['term_46_3']);
});

test('--fresh：最近一則認領是別的 session 時 STOP not-claimed，分支、分頁、checkpoint 與 Issue 都不動', t => {
  const fx = conflicted(t);
  fx.comment('46', '認領：other-box／their-session');
  const before = fx.checkpoint('23-46');
  const result = fresh(fx);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 46 not-claimed row=kept']);
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior*'), '');
  assert.doesNotMatch(fx.calls(), /^terminal close /m);
  assert.equal(fx.checkpoint('23-46'), before);
  assert.equal(existsSync(join(fx.repo, '.scratch/pilot/batch-46.md')), false);
  assert.doesNotMatch(fx.ghCalls(), /^issue comment /m);
});

test('--fresh 的參數錯誤時 exit 2，不動任何東西', t => {
  const fx = conflicted(t);
  for (const args of [['23-46', '--fresh', '46:pilot-dispatch', '--note', join(fx.temp, 'missing.md')], ['23-46', '--fresh', '46:pilot-dispatch', '--again'],
    ['23-46', '23:pilot-probe', '--fresh', '46:pilot-dispatch', '--note', fx.note], ['23-46', '46:pilot-dispatch', '--note', fx.note], ['23-46', '46:pilot-dispatch', '--again']]) {
    const result = fx.dispatch(args);
    assert.equal(result.status, 2, `${args.join(' ')}：${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /^用法：/);
  }
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior*'), '');
});

// 沒帶 --note 的 --fresh（#227）：只產生 `<主 checkout>/.scratch/pilot/fresh-<n>.md` 草稿、印 NOTE_DRAFT，不派工。
// 起點：batch 23-46 的 46 做完（candidate 是它的第一個 commit，之後又多一個），成員與整合分支都改了 docs/pilot.md 的 Probe 條目與 src.mjs，
// 各自還改了只有自己動的檔；worker checkpoint 有最後一輪 review-only 段。
function drafted(t, { review = true } = {}) {
  const fx = fixture(t);
  writeFileSync(join(fx.repo, '.gitignore'), '.scratch/\n');
  mkdirSync(join(fx.repo, 'docs'));
  writeFileSync(join(fx.repo, 'docs/pilot.md'), '# Pilot\n\n- **Probe.** 舊的 Probe。\n\n- **Stage.** 舊的 Stage。\n\n- **Close.** 舊的 Close。\n');
  // 兩邊改的是同一個函式的不同行（#551 的「兩邊都改過的函式」）。
  writeFileSync(join(fx.repo, 'src.mjs'), 'export function watch(x) {\n  const a = 1;\n\n  const b = 2;\n  return a + b + x;\n}\n');
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-qm', 'base');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  const base = git(fx.repo, 'rev-parse', 'main');
  assert.equal(fx.dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']).status, 0);
  const tree = join(fx.root, 'issue-46');
  const edit = (dir, file, from, to) => writeFileSync(join(dir, file), readFileSync(join(dir, file), 'utf8').replace(from, to));
  edit(tree, 'docs/pilot.md', '舊的 Probe。', '成員改的 Probe。');
  edit(tree, 'docs/pilot.md', '舊的 Stage。', '成員改的 Stage。');
  edit(tree, 'docs/pilot.md', '# Pilot', '# Pilot（成員改的標題）');
  edit(tree, 'src.mjs', 'a = 1', 'a = 46');
  writeFileSync(join(tree, 'member-only.txt'), 'member\n');
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'worker 46');
  const candidate = git(tree, 'rev-parse', 'HEAD');
  writeFileSync(join(tree, 'later.txt'), 'later\n');
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'after candidate');
  mkdirSync(join(tree, '.scratch/issue-run-46'), { recursive: true });
  const section = '## final review-only round（第二次）\n- P2 src.mjs:1 a 應該是 47。\n- rulings：保留 Stage 的改法。\n\nSTOP 46 findings after two review cycles\n';
  const earlier = '## final review-only round（第一次）\n- P2 review cycle 2 的舊 finding。\nSTOP 46 findings after two review cycles\n';
  writeFileSync(join(tree, '.scratch/issue-run-46/state.md'), `# issue-run 46\n\n${review ? `${earlier}\n${section}` : '## review cycle 2\n'}\n## after\n不該抄進來。\n`);
  edit(fx.repo, 'docs/pilot.md', '舊的 Probe。', '整合分支改的 Probe。');
  edit(fx.repo, 'docs/pilot.md', '舊的 Close。', '整合分支改的 Close。');
  edit(fx.repo, 'src.mjs', 'b = 2', 'b = 99');
  writeFileSync(join(fx.repo, 'integration-only.txt'), 'integration\n');
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-qm', 'integration moved');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  const file = join(fx.repo, '.scratch/pilot/batch-23-46.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^(\| 46 \|.*) running \| \|$/m, `$1 stop | ${candidate} |`));
  const before = { calls: fx.calls(), open: fx.open(), batch: readFileSync(file, 'utf8'), head: git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch'), gh: fx.ghCalls() };
  return { ...fx, tree, base, candidate, section, before };
}

test('hunkFunctions：取 git diff -U0 hunk 標頭的函式行，沒有標頭文字的 hunk 不算（#551）', async () => {
  const { hunkFunctions } = await import('./pilot-dispatch.mjs');
  const diff = 'diff --git a/x b/x\n@@ -2 +2 @@ export function watch(x) {\n-a\n+b\n@@ -9,0 +10,2 @@\n+c\n@@ -20 +21 @@   function scrollbackMatch(tail) \n-d\n+e\n';
  assert.deepEqual([...hunkFunctions(diff)], ['export function watch(x) {', 'function scrollbackMatch(tail)']);
});

test('--fresh 不帶 --note：印 NOTE_DRAFT，草稿有原 Issue、prior、merge-base、共同檔與條目、review-only 段與空白的怎麼整併；不派工', t => {
  const fx = drafted(t);
  // 草稿只讀不寫：沒有 Orca 也能跑。
  const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  const path = join(fx.repo, '.scratch/pilot/fresh-46.md');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), [`NOTE_DRAFT ${path}`]);
  const draft = readFileSync(path, 'utf8');
  assert.match(draft, /#46 Fixture 46/);
  assert.ok(draft.includes(`issue/46-pilot-dispatch @ ${fx.candidate}`), draft);
  assert.ok(draft.includes(`merge-base issue/46-pilot-dispatch pilot/integration：${fx.base}`), draft);
  // 共同檔只有兩邊都改的 docs/pilot.md 與 src.mjs，各附兩邊的 --stat；.md 附兩邊改到的條目。
  const common = draft.slice(draft.indexOf('## 共同改過的檔'), draft.indexOf('## 最後一輪 review-only'));
  assert.deepEqual([...common.matchAll(/^### (.+)$/gm)].map(m => m[1]), ['docs/pilot.md', 'src.mjs']);
  // 成員另改了檔頭（條目外）：條目照列，另註明。
  assert.match(common, /^- 成員：.*docs\/pilot\.md \| +6 \+\+\+---`；條目：Probe、Stage；另有條目外的改動$/m);
  assert.match(common, /^- 整合分支：.*docs\/pilot\.md \| +4 \+\+--`；條目：Close、Probe$/m);
  assert.match(common, /^- 成員：.*src\.mjs \| +2 \+-`$/m);
  assert.ok(common.includes(`- 逐檔取 prior 新增的字詞：\`git diff ${fx.base} ${fx.candidate} --word-diff=porcelain -- docs/pilot.md | grep '^+[^+]'\``), common);
  assert.ok(common.includes(`- 逐檔取 prior 的 diff：\`git diff ${fx.base} ${fx.candidate} -- src.mjs\``), common);
  assert.doesNotMatch(common, /word-diff=porcelain -- src\.mjs/);
  // #551：程式檔列兩邊 hunk 標頭都出現的函式；.md 不列。
  assert.ok(common.includes('- 兩邊都改過的函式：`export function watch(x) {`'), common);
  assert.equal(common.match(/兩邊都改過的函式/g).length, 1);
  // #551：固定的整併注意段：只 merge prior、測試改到 prior 的新簽章、交會路徑補測試。
  const notice = draft.slice(draft.indexOf('## 整併注意'), draft.indexOf('## 怎麼整併'));
  // 帶入 prior 的路徑只有一條：整份草稿恰一行 `git diff --binary <base> <prior> … | git apply -3`，沒有任何 `git merge` 指令點名 prior。
  assert.equal([...draft.matchAll(/`git diff [^`]*\| git apply -3`/g)].length, 1, draft);
  assert.doesNotMatch(draft, new RegExp(`git merge[^\\n]*(${fx.candidate}|issue/46-pilot-dispatch)`), draft);
  assert.ok(notice.includes('已從 pilot/integration 的 tip 開出：用上面「沿用 prior 的 patch」那行指令帶入 prior 的改動，不要 merge prior 的 commit，也不要再 merge pilot/integration（'), notice);
  assert.match(notice, /改到符合 prior 的新簽章/);
  assert.match(notice, /交會的那條路徑補一個測試/);
  // #833：finding 寫要成立的性質，指定的做法標明未驗證。
  assert.match(notice, /每項 finding 寫修完要成立的性質/);
  assert.match(notice, /做法未驗證，以性質為準/);
  assert.doesNotMatch(draft, /member-only|integration-only|later\.txt/);
  // 不印完整 diff。
  assert.doesNotMatch(draft, /^@@|^[-+]- \*\*|成員改的|整合分支改的|a = 46|b = 99/m);
  assert.ok(draft.includes(fx.section.trim()), draft);
  // 抄最後一輪 review-only，不是第一次出現的那段。
  assert.doesNotMatch(draft, /第一次|review cycle 2|不該抄進來/);
  assert.match(draft, /## 怎麼整併\n+$/);
  // 沒改名分支、沒開或關分頁、沒留言，checkpoint 不動。
  assert.equal(fx.calls(), fx.before.calls);
  assert.deepEqual(fx.open(), fx.before.open);
  assert.equal(git(fx.repo, 'rev-parse', 'issue/46-pilot-dispatch'), fx.before.head);
  assert.equal(git(fx.repo, 'branch', '--list', '*-prior*'), '');
  assert.equal(readFileSync(join(fx.repo, '.scratch/pilot/batch-23-46.md'), 'utf8'), fx.before.batch);
  assert.equal(existsSync(join(fx.repo, '.scratch/pilot/batch-46.md')), false);
  assert.doesNotMatch(fx.ghCalls(), /^issue comment /m);
  assert.equal(existsSync(join(fx.tree, '.scratch/issue-run-46/state.md')), true);
});

test('--fresh 不帶 --note：candidate 空的取分支 tip；checkpoint 沒有 review-only 段時寫明要補 worker 分頁尾段', t => {
  const fx = drafted(t, { review: false });
  const file = join(fx.repo, '.scratch/pilot/batch-23-46.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(` ${fx.candidate} |`, ' |'));
  const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  assert.ok(draft.includes(`issue/46-pilot-dispatch @ ${fx.before.head}`), draft);
  assert.match(draft, /checkpoint 沒有 review-only 段，補 worker 分頁尾段/);
  assert.doesNotMatch(draft, /review cycle 2/);
});

test('--fresh 不帶 --note：成員沒有分支時 STOP，不寫草稿', t => {
  const fx = drafted(t);
  const result = fx.dispatch(['23-46', '--fresh', '99:nothing']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /^STOP 99 git 沒有分支 issue\/99-nothing row=kept$/m);
  assert.equal(existsSync(join(fx.repo, '.scratch/pilot/fresh-99.md')), false);
  // #469：`pilot-dispatch.mjs 398 --fresh 398:x` 只印「git 沒有分支 issue/398-x」，正確的分支只在 batch checkpoint 的成員行；STOP 行直接附上它。
  const wrong = fx.dispatch(['23-46', '--fresh', '46:x']);
  assert.equal(wrong.status, 4, wrong.stdout + wrong.stderr);
  assert.deepEqual(lines(wrong), ['STOP 46 git 沒有分支 issue/46-x；checkpoint batch-23-46.md 的分支是 issue/46-pilot-dispatch row=kept']);
  assert.equal(existsSync(join(fx.repo, '.scratch/pilot/fresh-46.md')), false);
  const note = join(fx.temp, 'note.md');
  writeFileSync(note, '重派。\n');
  const dispatched = fx.dispatch(['23-46', '--fresh', '46:x', '--note', note]);
  assert.equal(dispatched.status, 4, dispatched.stdout + dispatched.stderr);
  assert.deepEqual(lines(dispatched), ['STOP 46 git 沒有分支 issue/46-x；checkpoint batch-23-46.md 的分支是 issue/46-pilot-dispatch row=kept']);
});

test('--fresh 不帶 --note：草稿的「怎麼整併」已經補過時 STOP draft-filled、不覆寫；空白的草稿照常重寫', t => {
  const fx = drafted(t);
  const path = join(fx.repo, '.scratch/pilot/fresh-46.md');
  assert.equal(fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch']).status, 0);
  assert.equal(fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch']).status, 0);
  writeFileSync(path, `${readFileSync(path, 'utf8')}照整合分支的 Probe 改寫。\n`);
  const filled = readFileSync(path, 'utf8');
  const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), [`STOP 46 draft-filled ${path} row=kept`]);
  assert.equal(readFileSync(path, 'utf8'), filled);
});

test('--fresh 不帶 --note 又帶派工才用的旗標時 exit 2，不寫草稿', t => {
  const fx = drafted(t);
  for (const extra of [['--again'], ['--capacity'], ['--no-capacity'], ['--stuck-after', '30m']]) {
    const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch', ...extra]);
    assert.equal(result.status, 2, `${extra.join(' ')}：${result.stdout}${result.stderr}`);
  }
  assert.equal(existsSync(join(fx.repo, '.scratch/pilot/fresh-46.md')), false);
});

// #425：草稿模式不做 overlap 檢查，coordinator 補完「怎麼整併」帶 --note 重跑才撞上
// `STOP 355 overlap 358 …`（retro f117e65e；dbff541c 的 #394、06039f36 的 #368 同樣各白寫一份整併範圍）。
test('--fresh 不帶 --note：與 done（未合入）成員改同一個條目時 STOP overlap、不寫草稿；--allow-overlap 照寫草稿', t => {
  const fx = overlapped(t, 'done');
  const path = join(fx.repo, '.scratch/pilot/fresh-46.md');
  const result = fx.dispatch(['46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['STOP 46 overlap 23 docs/pilot.md:Probe row=kept']);
  assert.equal(existsSync(path), false);
  assert.equal(fx.checkpoint('46'), fx.before.batch);
  const allowed = fx.dispatch(['46', '--fresh', '46:pilot-dispatch', '--allow-overlap'], { ORCA_CLI_COMMAND: '' });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.deepEqual(lines(allowed), [`NOTE_DRAFT ${path}`]);
});

// #572：fresh-502 照文件手寫的第 1 步 `git diff <base> <prior> -- . ':!docs/agents/workflow-templates.json' … | git apply -3` 把 prior 對
// scripts/pilot-probe.mjs 等範本副本的改動也套上，worker 之後在正本多改一處，copy-templates 就印 CONFIRM_OVERWRITE、exit 3，只好加 --yes 重跑（session 587db2b3）。
// 起點：副本清單登記 scripts/tool.mjs（正本 templates/tool.mjs），prior 改了正本、副本、清單、流程站與一般檔。
test('--fresh 不帶 --note：草稿附沿用 prior 的 patch 指令，排除 prior 改過的戳記檔、流程站與副本清單登記的副本', t => {
  const fx = fixture(t);
  const manifest = 'docs/agents/workflow-templates.json';
  const files = {
    '.gitignore': '.scratch/\n',
    'scripts/restamp.mjs': `export const STAMP_FILES = ['scripts/workflow-doc-sync.json', '${manifest}'];\n`,
    'scripts/build-workflow-site.mjs': '// fixture\n',
    'scripts/workflow-doc-sync.json': '{}\n',
    [manifest]: `${JSON.stringify({ copies: { 'scripts/tool.mjs': { template: 'templates/tool.mjs' }, 'scripts/other.mjs': { template: 'templates/other.mjs' } } })}\n`,
    'templates/tool.mjs': 'export const v = 1;\n',
    'scripts/tool.mjs': 'export const v = 1;\n',
    'scripts/other.mjs': 'export const o = 1;\n',
    'docs/workflow/site/index.html': '<p>1</p>\n',
    'plain.txt': 'base\n',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(fx.repo, path, '..'), { recursive: true });
    writeFileSync(join(fx.repo, path), body);
  }
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-qm', 'base');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  const base = git(fx.repo, 'rev-parse', 'main');
  assert.equal(fx.dispatch(['46', '46:pilot-dispatch']).status, 0);
  const tree = join(fx.root, 'issue-46');
  for (const path of ['templates/tool.mjs', 'scripts/tool.mjs', manifest, 'scripts/workflow-doc-sync.json', 'docs/workflow/site/index.html', 'plain.txt']) {
    writeFileSync(join(tree, path), `${readFileSync(join(tree, path), 'utf8')}// 46\n`);
  }
  git(tree, 'commit', '-qam', 'worker 46');
  const prior = git(tree, 'rev-parse', 'HEAD');
  const result = fx.dispatch(['46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  const patch = `git diff --binary ${base} ${prior} -- . ':!${manifest}' ':!docs/workflow/site' ':!scripts/tool.mjs' ':!scripts/workflow-doc-sync.json' | git apply -3`;
  assert.ok(draft.includes(`\`${patch}\``), draft);
  // 沒改的副本（scripts/other.mjs）不列；正本照套。
  assert.doesNotMatch(draft, /:!scripts\/other\.mjs|:!templates\//);
  assert.match(draft, /## 怎麼整併\n+$/);
  const applied = spawnSync(...noDesktop('sh', ['-c', patch.replace('git diff --binary ', 'git diff --name-only ').replace(' | git apply -3', '')]), { cwd: fx.repo, encoding: 'utf8', env });
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(applied.stdout.trim().split('\n'), ['plain.txt', 'templates/tool.mjs']);
});

// #1090：prior 改過圖片時，草稿的指令沒有 --binary，git apply 印 `cannot apply binary patch to '<檔>' without full index line`，三次重派都要手寫提醒。
test('--fresh 不帶 --note：prior 改過二進位檔時，照跑草稿的 patch 指令能套用，內容和 prior 完全相同', t => {
  const fx = fixture(t);
  const bytes = (...tail) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, 0, ...tail]);
  writeFileSync(join(fx.repo, '.gitignore'), '.scratch/\n');
  writeFileSync(join(fx.repo, 'a.png'), bytes(1));
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-qm', 'base');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  assert.equal(fx.dispatch(['46', '46:pilot-dispatch']).status, 0);
  const tree = join(fx.root, 'issue-46');
  writeFileSync(join(tree, 'a.png'), bytes(2, 0, 3));
  writeFileSync(join(tree, 'new.png'), bytes(4));
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'worker 46');
  const result = fx.dispatch(['46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const patch = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8').match(/`(git diff [^`]*\| git apply -3)`/)[1];
  const fresh = join(fx.root, 'fresh-46');
  git(fx.repo, 'worktree', 'add', '-q', '--detach', fresh, 'pilot/integration');
  const applied = spawnSync(...noDesktop('sh', ['-c', patch]), { cwd: fresh, encoding: 'utf8', env });
  assert.equal(applied.status, 0, applied.stderr);
  for (const file of ['a.png', 'new.png']) assert.deepEqual(readFileSync(join(fresh, file)), readFileSync(join(tree, file)), file);
});

// #903：patch 排除副本清單，prior 新登記的副本（prior 清單有、主 checkout 清單沒有）要在草稿裡多一行 --register，否則 copy-templates 只印 SKIP_UNLISTED。
test('--fresh 不帶 --note：prior 新登記了副本清單項時草稿附 --register 行，沒有新項時不附', t => {
  const fx = fixture(t);
  const manifest = 'docs/agents/workflow-templates.json';
  const entry = name => ({ template: `templates/${name}` });
  const write = (root, path, body) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  write(fx.repo, '.gitignore', '.scratch/\n');
  write(fx.repo, manifest, `${JSON.stringify({ copies: { 'scripts/tool.mjs': entry('tool.mjs') } })}\n`);
  write(fx.repo, 'plain.txt', 'base\n');
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-qm', 'base');
  git(fx.repo, 'branch', '-f', 'pilot/integration', 'main');
  assert.equal(fx.dispatch(['46', '46:pilot-dispatch']).status, 0);
  const tree = join(fx.root, 'issue-46');
  const draftOf = () => {
    const result = fx.dispatch(['46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: '' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  };
  write(tree, 'plain.txt', 'base\n// 46\n');
  git(tree, 'commit', '-qam', 'no new copy');
  assert.doesNotMatch(draftOf(), /--register/);
  rmSync(join(fx.repo, '.scratch/pilot/fresh-46.md'));
  write(tree, manifest, `${JSON.stringify({ copies: { 'scripts/tool.mjs': entry('tool.mjs'), 'scripts/unit-cascade.mjs': entry('unit-cascade.mjs'), 'scripts/lib/changed-units.mjs': entry('lib/changed-units.mjs') } })}\n`);
  git(tree, 'commit', '-qam', 'new copy');
  // consumer repo 沒有 copy-templates.mjs：印了也跑不起來，不印。
  assert.doesNotMatch(draftOf(), /--register/);
  rmSync(join(fx.repo, '.scratch/pilot/fresh-46.md'));
  write(fx.repo, 'skills/engineering/setup-workflow/scripts/copy-templates.mjs', '');
  const draft = draftOf();
  // lib/ 下的範本要帶子目錄：copy-templates 以 templates/ 下的相對路徑找正本（只給 basename 會 exit 2）。
  assert.ok(draft.includes('copy-templates.mjs . --staged --no-tests --register lib/changed-units.mjs unit-cascade.mjs'), draft);
  assert.doesNotMatch(draft, /--register[^\n]*tool\.mjs/);
});

test('--fresh 不帶 --note：checkpoint 用別的寫法記 review-only、沒有結果行時，抄最後一個 review-only 段到下一個標題', t => {
  const fx = drafted(t, { review: false });
  writeFileSync(join(fx.tree, '.scratch/issue-run-46/state.md'),
    '# issue-run 46\n\n## rulings\n- review 1：P2 已修。\n- review-only verifier round @ abc：P2 src.mjs:1 仍在。\n- P3 命名。\n\n## notes\n不該抄進來。\n');
  assert.equal(fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch']).status, 0);
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  assert.ok(draft.includes('- review-only verifier round @ abc：P2 src.mjs:1 仍在。\n- P3 命名。\n\n## 整併注意'), draft);
  assert.doesNotMatch(draft, /review 1|不該抄進來|沒有 review-only 段/);
});

// #261：checkpoint 沒有 review-only 段時，草稿照 pilot.md 的 Watch 讀法（`terminal read --screen --json` 的 `.result.terminal.tail`）
// 讀 batch 成員行的 handle，抄最後一個以「Review」開頭的行到結果行；讀不到才留原來的提示句。
// `tail` 是假 Orca 的回覆：陣列時回 ok:true 的 tail，'fail' 時回 ok:false、exit 1。每次呼叫記進 read.log。
function tailCli(fx, tail) {
  const cli = join(fx.temp, 'orca-tail');
  const log = join(fx.temp, 'read.log');
  writeFileSync(cli, `#!/usr/bin/env node
require('fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
const tail = ${JSON.stringify(tail)};
if (tail === 'fail') { console.log(JSON.stringify({ ok: false, error: { code: 'terminal_not_found' } })); process.exit(1); }
console.log(JSON.stringify({ ok: true, result: { terminal: { tail } } }));
`);
  chmodSync(cli, 0o755);
  return { cli, reads: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

const SHA = '2f9d0b90dc25634d43757a990ac3cc00f8230610';
const TAIL = [
  '  Review 舊的一輪（不該抄）',
  '  ⎿ 中間的工具輸出',
  '  Review 結果（兩軸分開）',
  '  - Standards：第 1 輪一個 P2，已修正。',
  '  - Spec：第 2 輪 re-review 沒有 P1 或 P2。',
  '  證據留言：https://example.test/46#c1',
  `  DONE 46 ${SHA}`,
  '✻ Cooked for 21m 14s',
  '❯',
];

test('--fresh 不帶 --note：checkpoint 沒有 review-only 段時讀成員行 handle 的分頁尾段，抄最後一個 Review 行到結果行', t => {
  const fx = drafted(t, { review: false });
  const orca = tailCli(fx, TAIL);
  const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: orca.cli });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(orca.reads(), /^terminal read --terminal term_46 --screen --json$/m);
  const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
  const review = draft.slice(draft.indexOf('## 最後一輪 review-only'), draft.indexOf('## 整併注意'));
  assert.match(review, /來源：worker 分頁尾段（term_46）/);
  assert.ok(review.includes(`Review 結果（兩軸分開）\n- Standards：第 1 輪一個 P2，已修正。\n- Spec：第 2 輪 re-review 沒有 P1 或 P2。\n證據留言：https://example.test/46#c1\nDONE 46 ${SHA}\n`), review);
  assert.doesNotMatch(review, /舊的一輪|中間的工具輸出|Cooked|❯|沒有 review-only 段/);
});

test('--fresh 不帶 --note：分頁尾段讀不到（Orca 失敗、找不到起訖行、沒有 handle、沒有 ORCA_CLI_COMMAND）時仍是原提示句', t => {
  for (const [label, tail, setup, { noCli = false } = {}] of [
    ['Orca 失敗', 'fail'],
    ['沒有結果行', TAIL.slice(0, 6)],
    ['結果行是別的 Issue', [...TAIL.slice(0, 6), `  DONE 47 ${SHA}`]],
    ['結果行是號碼相近的 Issue', [...TAIL.slice(0, 6), `  DONE 246 ${SHA}`, `  STOP 460 findings`]],
    ['沒有 Review 行', TAIL.slice(3)],
    ['沒有 handle', TAIL, fx => {
      const file = join(fx.repo, '.scratch/pilot/batch-23-46.md');
      writeFileSync(file, readFileSync(file, 'utf8').replace('| term_46 |', '|  |'));
    }],
    ['沒有 ORCA_CLI_COMMAND', TAIL, null, { noCli: true }],
  ]) {
    const fx = drafted(t, { review: false });
    setup?.(fx);
    const orca = tailCli(fx, tail);
    const result = fx.dispatch(['23-46', '--fresh', '46:pilot-dispatch'], { ORCA_CLI_COMMAND: noCli ? '' : orca.cli });
    assert.equal(result.status, 0, `${label}：${result.stdout}${result.stderr}`);
    const draft = readFileSync(join(fx.repo, '.scratch/pilot/fresh-46.md'), 'utf8');
    assert.match(draft, /checkpoint 沒有 review-only 段，補 worker 分頁尾段/, label);
    assert.doesNotMatch(draft, /Review 結果|分頁尾段（/, label);
    if (noCli || setup) assert.equal(orca.reads(), '', label);
  }
});

// #345：成員行的讀改寫走 checkpoint 鎖；手動 pilot-batch 持鎖到逾時時印 CHECKPOINT_LOCKED、exit 3，不拿舊內容整檔寫回。
test('checkpoint 被活著的 pid 鎖住到逾時：寫成員行時印 CHECKPOINT_LOCKED、exit 3，成員行沒寫', t => {
  const { repo, dispatch } = fixture(t);
  const file = join(repo, '.scratch/pilot/batch-23.md');
  mkdirSync(join(repo, '.scratch/pilot'), { recursive: true });
  const holder = `pid=${process.pid} at=2026-11-21T00:00:00.000Z test`;
  writeFileSync(`${file}.lock`, `${holder}\n`);
  const result = dispatch(['23', '23:pilot-probe'], { PILOT_STORE_LOCK_TIMEOUT_MS: '200' });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.deepEqual(lines(result).slice(-2), ['DISPATCHED 23 term_23', `CHECKPOINT_LOCKED ${file}.lock ${holder}`], '結果行先印，看得出 worker 已派出');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /^\| 23 \|/m);
});

// #363：adapter 宣告 `Env sync: `<指令>`` 時，worktree 確認建好之後、開分頁之前在 worktree 裡跑它（investing 的 worker 因為沒跑 uv sync 各撞一次 env-ensure）。
// 測試的指令把 `SYNC <cwd>` 寫進假 Orca 的呼叫記錄，順序就看得出在 terminal create 之前。
const syncInto = log => `echo "SYNC $PWD" >> '${log}'`;
const orcaLines = calls => calls.split('\n').filter(line => /^(SYNC|worktree create|terminal create) /.test(line)).map(line => line.split(' --')[0]);

test('Env sync：宣告的指令在新 worktree 內、開分頁前跑一次；重派既有 worktree 時再跑一次', t => {
  const fx = fixture(t, { adapter: { 'issue-run.md': '# adapter\n\n## Pilot\n\n' } });
  writeFileSync(join(fx.repo, 'docs/agents/issue-run.md'), `# adapter\n\n## Pilot\n\nEnv sync: \`${syncInto(fx.log)}\`\n`);
  const result = fx.dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 46 term_46']);
  const tree = `${fx.root}/issue-46`;
  assert.deepEqual(orcaLines(fx.calls()), ['worktree create', `SYNC ${tree}`, 'terminal create']);
  markRow(fx.repo, '46', '46', 'stop');
  const again = fx.dispatch(['46', '46:pilot-dispatch']);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(orcaLines(fx.calls()), ['worktree create', `SYNC ${tree}`, 'terminal create', `SYNC ${tree}`, 'terminal create']);
});

// CoS item 41：Coordinator model 只給交接開的後繼 coordinator；worker 仍跑裸 claude（吃全域模型），防有人把宣告接到 dispatch。
test('adapter 宣告 Coordinator model 時，worker 的啟動指令仍是裸 claude', t => {
  const fx = fixture(t, { adapter: { 'issue-run.md': '# adapter\n\n## Pilot\n\nCoordinator model: claude-sonnet-5-5\n' } });
  const result = fx.dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(fx.calls(), /^terminal create --worktree path:\S+ --title 處理中｜#46 --command claude --json$/m);
  assert.doesNotMatch(fx.calls(), /--model/);
});

test('Env sync：宣告寫在 Pilot 段連到的檔、寫成 `- **Env sync.**` 條目也照跑', t => {
  const fx = fixture(t, { adapter: { 'issue-run.md': '# adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n' } });
  writeFileSync(join(fx.repo, 'docs/agents', 'pilot.md'), `# pilot\n\n- **Env sync.** \`${syncInto(fx.log)}\`（建好 worktree 後同步相依）\n`);
  const result = fx.dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(orcaLines(fx.calls()), ['worktree create', `SYNC ${fx.root}/issue-46`, 'terminal create']);
});

test('Env sync 失敗：STOP sync <n>、exit 4，沒開分頁、成員記 stop，指令輸出轉到 stderr；其他成員照常派出', t => {
  const fx = fixture(t, { adapter: { 'issue-run.md': `## Pilot\n\nEnv sync: \`case "$PWD" in */issue-46) echo 'uv: lock mismatch' >&2; exit 3;; esac\`\n` } });
  const result = fx.dispatch(['23-46', '23:pilot-probe', '46:pilot-dispatch']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 23 term_23', 'STOP sync 46 exit 3 row=stop']);
  assert.match(result.stderr, /uv: lock mismatch/);
  assert.equal(fx.calls().split('\n').filter(line => line.startsWith('terminal create ') && line.includes('#46')).length, 0);
  assert.deepEqual(fx.open().map(({ handle }) => handle), ['term_23']);
  assert.match(fx.checkpoint('23-46'), new RegExp(`^\\| 46 \\| issue/46-pilot-dispatch \\| ${fx.root}/issue-46 \\|  \\| ${ISO} \\| 90m \\| stop \\| \\|$`, 'm'));
  assert.match(fx.checkpoint('23-46'), /^\| 23 \| .* \| running \| \|$/m);
});

test('沒宣告 Env sync（或寫在 Pilot 段以外、Pilot 段沒連到的檔）：不跑同步，照常派出', t => {
  const fx = fixture(t, { adapter: { 'issue-run.md': '# adapter\n\n## Checks\n\nEnv sync: `false`\n\n## Pilot\n\nEnv sync 還沒用到。\n', 'pilot.md': 'Env sync: `false`\n' } });
  const result = fx.dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(orcaLines(fx.calls()), ['worktree create', 'terminal create']);
});

test('Env sync 宣告寫錯（沒有反引號裡的指令、宣告兩次）：exit 2，不建 worktree、不寫 checkpoint', t => {
  for (const adapter of [
    { 'issue-run.md': '## Pilot\n\nEnv sync: uv sync\n' },
    { 'issue-run.md': '## Pilot\n\n[pilot.md](pilot.md)\n\nEnv sync: `uv sync`\n', 'pilot.md': '- **Env sync.** `npm ci`\n' },
  ]) {
    const fx = fixture(t, { adapter });
    const result = fx.dispatch(['46', '46:pilot-dispatch']);
    assert.equal(result.status, 2, JSON.stringify(adapter) + result.stdout + result.stderr);
    assert.match(result.stderr, /Env sync/);
    assert.equal(fx.calls(), '');
    assert.equal(existsSync(join(fx.repo, '.scratch/pilot/batch-46.md')), false);
  }
});

// investing#486 第 1 項：#436 的 blocker #434 照 G69 修完的候選（多 5 個 commit）還沒進 pilot/integration，dispatch 照樣派出 #436，
// worker 只好自己 merge #434 的分支。派工前看每個開著的同 repo blocker 的本機分支，有 commit 不在整合分支就 HOLD，留到下一輪。
test('開著的 blocker 分支有 commit 不在整合分支：HOLD <n> blocker <m> unstaged，不建 worktree、不寫成員列、不放掉認領', t => {
  const { repo, dispatch, calls, checkpoint, ghCalls } = fixture(t, { blockers: { 46: [{ number: 23, state: 'OPEN' }, { number: 24, state: 'OPEN' }] } });
  for (const [branch, file] of [['issue/23-probe', 'a.txt'], ['issue/24-land', 'b.txt']]) {
    git(repo, 'switch', '-q', '-c', branch, 'pilot/integration');
    writeFileSync(join(repo, file), `${branch}\n`);
    git(repo, 'add', file);
    git(repo, 'commit', '-qm', branch);
  }
  git(repo, 'switch', '-q', 'main');
  const result = dispatch(['23-47', '46:pilot-dispatch', '47:other']);
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['HOLD 46 blocker 23,24 unstaged', 'DISPATCHED 47 term_47']);
  assert.doesNotMatch(calls(), /--issue 46 /);
  assert.doesNotMatch(checkpoint('23-47'), /^\| 46 \|/m);
  assert.doesNotMatch(ghCalls(), /^issue edit 46 /m);
});

test('blocker 的分支都已在整合分支、沒有本機分支、已關、在別的 repo，或只有 -prior 分支有新 commit：照常派出', t => {
  const { repo, dispatch } = fixture(t, { blockers: { 46: [
    { number: 23, state: 'OPEN' }, { number: 24, state: 'OPEN' }, { number: 25, state: 'CLOSED' }, { number: 26, state: 'OPEN', repo: 'acme/other' }, { number: 27, state: 'OPEN' },
  ] } });
  const commitOn = (branch, base, file) => {
    git(repo, 'switch', '-q', '-c', branch, base);
    writeFileSync(join(repo, file), `${branch}\n`);
    git(repo, 'add', file);
    git(repo, 'commit', '-qm', branch);
  };
  commitOn('issue/23-probe', 'pilot/integration', 'a.txt');
  git(repo, 'switch', '-q', 'pilot/integration');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'stage 23', 'issue/23-probe');
  commitOn('issue/25-closed', 'pilot/integration', 'c.txt');
  commitOn('issue/26-other', 'pilot/integration', 'd.txt');
  git(repo, 'branch', 'issue/27-fresh', 'pilot/integration');
  commitOn('issue/27-fresh-prior', 'pilot/integration', 'e.txt');
  git(repo, 'switch', '-q', 'main');
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 46 term_46']);
});

test('舊版 gh 不認得 blockedBy：只讀留言照常派出，認領檢查不因此失敗', t => {
  const { dispatch, ghCalls } = fixture(t, { oldGh: true, blockers: { 46: [{ number: 23, state: 'OPEN' }] } });
  const result = dispatch(['46', '46:pilot-dispatch']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result), ['DISPATCHED 46 term_46']);
  assert.match(ghCalls(), /^issue view 46 --json comments$/m);
});

// #1055：Orca 的 setup script（npm install）和 Env sync（npm ci）同時裝同一個 worktree，派工 exit 0、worker 在壞掉的 node_modules 裡開工。
test('有 Env sync 時 worktree create 帶 --setup skip，沒有時不帶', t => {
  for (const [adapter, expected] of [[{ 'issue-run.md': '## Pilot\n\nEnv sync: `true`\n' }, true], [{ 'issue-run.md': '## Pilot\n' }, false]]) {
    const fx = fixture(t, { adapter });
    const result = fx.dispatch(['46', '46:pilot-dispatch']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(/ --setup skip( |$)/.test(fx.calls().split('\n').find(line => line.startsWith('worktree create '))), expected);
  }
});
