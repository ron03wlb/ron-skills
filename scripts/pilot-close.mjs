#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// copy-templates: requires pilot-counterpart.mjs pilot-unbare.sh
// setup-workflow 正本：/issue-pilot coordinator 的 Close（adapter Pilot 段的 Close；結果行見 skills/engineering/issue-pilot/PILOT-STORE.md 的 Canonical scripts）：
// batch 的 merge 進到 origin/<主分支> 之後收掉每個 done 成員。專案值都從參數來：
//   --repo [<host>/]<owner>/<repo>  tracker 的 GitHub 專案（同 adapter ## Tracker 段；沒寫主機是 github.com）：讀 Issue、母單與證據留言的 PR 網址都用它；
//   --main <分支>                   主分支（預設 main）；
//   --protect-path <路徑>           可重複，字面路徑：快轉主分支會讓這些路徑底下的追蹤檔消失（刪除、改名、換成別種類型）時印 STOP <key> main，不動主 checkout（只在主 checkout 有工作副本的私人檔，#286）。
//                                   主 checkout 的 adapter（docs/agents/issue-run.md）以 `Protected paths:` 行宣告的路徑一律適用，與這個旗標合併；判斷與 land.mjs 共用 lib/protected-paths.mjs（#303）。
// 先跑 Bare guard（旁邊的 pilot-unbare.sh；上一輪可能中斷在 Orca 設成 bare 之後），確認 merge SHA 已在 origin/<主分支>、主 checkout 的主分支跟上它（落後就 --ff-only），再對每個成員依序做
// evidence（證據留言）→ counterpart（對應單交接）→ close（關 Issue）→ terminal → worktree（rm 後跑 Bare guard）→ branch（`branch -d`）
// → prior（刪 `pilot-dispatch --fresh` 留下的本機 <分支>-prior、-prior<數字>，`branch -D`）→ remote（刪遠端分支）→ parent（子單全部結束就留言關母單）。每一步先看做過沒有，做過就 SKIP，所以中斷後可以重跑。
// 成員都做完之後讓整合分支跟上主分支（#882：合入後它只差主分支的 merge commit，不必等下一輪 Probe 印 BEHIND_MAIN 再跑一次 pilot-land sync-main）：
// 整合分支是 batch checkpoint `integration: <分支> @ <sha>` 行的分支（沒有這行時 pilot/integration）；它是 origin/<主分支> 的祖先而且落後時快轉
// （有 worktree checkout 它就在那裡 `merge --ff-only`，沒有就 `update-ref`），印 `SYNCED <sha> ff`。其他情況都不動、不印、不改 exit code，留給 Probe 的 BEHIND_MAIN：
// 整合分支或 origin/<主分支> 不存在、已包含、有分歧、它的 worktree 有未提交變更（含未追蹤檔）、git 拒絕，
// 或 pilot-land 執行鎖（.scratch/pilot/landing.pid）有活著的持有者或讀不懂（進行中的 Stage、sync-main、push 以整合分支的 tip 為準，移動它會讓那一次 STOP drift）。
// 本機分支一律 `branch -d`，沒合進主分支就讓 git 拒絕（ron-skills batch-40-51 手寫的 `-D` 會刪掉沒合入的分支）；設了 upstream 的分支 `-d` 只比 upstream，先自己比主分支。
// Orca 一律用 `path:` 選擇器：Orca 開的 worktree 用 `branch:` 找不到（selector_not_found，#49）。
// worktree 有未提交變更（`git status --porcelain`，含未追蹤檔）時不呼叫 rm（重試前也檢查），印 `STOP <n> dirty <檔案>...`：內容已等同 origin/<主分支> 同一路徑的檔名後標
// ` (same-as-origin/<主分支>)`（可安全還原；工作樹的原始 bytes 與檔案模式都相同，暫存的也相同或沒有暫存），含空白、引號、反斜線、括號、控制字元或非 UTF-8 的檔名寫成 JSON 字串（非 UTF-8 的不標）。只列出，不還原、不刪任何檔（#763）。
// Orca rm 會順便刪掉它能證明已合入的本機分支，這時 branch 步驟就 SKIP。
// Orca rm 失敗而 worktree 還在時，隔 PILOT_CLOSE_ORCA_RETRY_MS（預設 5000）毫秒重試一次，再失敗才 STOP：WSL 上 Orca bridge 偶爾 vsock 逾時
// （`accept4 failed 110`，緊接著重跑回 runtime_error），隔幾秒手動 rm 就成功（#432）。
// 所有子行程的 stdin 都接 /dev/null（Orca CLI 會吃掉 stdin）；stderr 照常顯示，只濾掉 WSL 上 Orca 每次都印的 crashpad 錯誤行（#73）。
// tracker 專案的留言與關單：旁邊有 gh-tracker.mjs（setup-workflow 正本）就經它寫（.claude/settings.json 的 tracker 寫入只放行它，ron-skills #96），
// 沒有時直接 `gh issue comment|close <n> --repo <repo>`。跨 repo 的對應單留言照 pilot-counterpart（旁邊的副本）印的 COMMAND 行，依對應單的 host 用 gh 或 glab；
// 這支本身另有放行規則，所以對應單留言與 push --delete 都在它底下跑、不再詢問。
// 對應單留言失敗（沒有權限、被擋下、沒裝 glab）不停下：印出交接檔與一行可直接 `!` 執行的指令交給人，batch 照常往下 Close。
// 請求分支成員（Issue 欄 `-`、branch `retro/<x>`，#143）沒有 Issue：只做 terminal → worktree → branch → remote，不呼叫 gh 也不經 gh-tracker；
// 它的 DONE／SKIP／STOP 行以分支名稱代替 <n>（STOP branch-malformed 例外，照 checkpoint 印 `-`），Bare guard 的時機是 `close <分支>`。
// 對應單的交接內容要人寫：coordinator 先寫 <主 checkout>/.scratch/pilot/counterpart-<n>.md，內容要有 merge SHA 與 `<owner>/<repo>#<n>`，
// 重跑時才認得出已經留過言。
//
// 用法：node scripts/pilot-close.mjs <batch key> <pr> <merge sha> --repo [<host>/]<owner>/<repo> [--main <分支>] [--protect-path <路徑>]...（在主 checkout 跑，需要 ORCA_CLI_COMMAND）
// stdout：每一步一行 `DONE <n> <step>` 或 `SKIP <n> <step>`（branch 之後每刪一個 prior 分支多一行 `DONE <n> prior <分支>`）；counterpart 有對應單交給人時，先每張印 `HANDOFF <n> <ref> ! <指令>`，
//   該步印 `MANUAL <n> counterpart` 並往下做；其他任何一步失敗都印 `STOP <n> <step> <原因>` 並停下
//   （<step> 是上面各步的名稱（prior 步驟失敗印 `STOP <n> prior <原因>`），worktree 步驟另有 dirty；
//   開頭 main 那步的 <n> 是 batch key；checkpoint 讀不到或沒有 done 成員只印 STOP <key> checkpoint；
//   done 成員的 branch 不是 `issue/<n>-<slug>`（請求分支成員是 `retro/<x>`）時，在任何寫入之前只印 STOP branch-malformed <n> <JSON 字串的 branch>）。Bare guard 還原主 checkout 時另有一行 UNBARE <主 checkout>。
//   全部成員做完，整合分支只落後 origin/<主分支> 而快轉了就印 `SYNCED <sha> ff`（<sha> 是 origin/<主分支> 的完整 SHA；沒快轉不印），
//   再把 checkpoint 的 `current:` 寫成 `closed`，最後一行 `CLOSED <key>`。
//   有 `keep-open:` 行的成員（pilot-batch keep-open，#1053：合入後還有驗收要做）close 步驟印 `KEEP <n> close`、不關單也不做 parent，其他步驟照做；這時 `current:` 不改、
//   寫一行 `kept-open: <time>`，最後一行是 `KEPT_OPEN <key> <n…>`（Probe 之後印 IN_MAIN_OPEN）。驗收完跑 `pilot-batch.mjs <checkout> allow-close <key> <n>`，再跑同一行 Close 就關單、印 CLOSED。
// exit：0 CLOSED、KEPT_OPEN；4 STOP；3 checkpoint 鎖等到逾時（印 `CHECKPOINT_LOCKED <lock> <持鎖內容>`，#345）；2 用法錯誤（含沒有 --repo）或沒有 ORCA_CLI_COMMAND。
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { exitIfLocked, keepOpenLine, KEPT_OPEN, landAlive, landingHolder, now, updateCheckpoint } from './lib/pilot-store.mjs';
import { protectedReason, readDeclaredPaths, vanishingFiles } from './lib/protected-paths.mjs';

const USAGE = '用法：node scripts/pilot-close.mjs <batch key> <pr> <merge sha> --repo [<host>/]<owner>/<repo> [--main <分支>] [--protect-path <路徑>]...（需要 ORCA_CLI_COMMAND）';
/** 專案值：命令列解析完填入。host 是 tracker 的 GitHub 主機，repo 是 <owner>/<repo>，main 是主分支，protectPaths 是 --protect-path 的路徑。 */
const config = { host: 'github.com', repo: '', main: 'main', protectPaths: [] };
/** gh 的 --repo 值：github.com 只寫 <owner>/<repo>，其他主機加在前面。 */
const ghRepo = () => (config.host === 'github.com' ? config.repo : `${config.host}/${config.repo}`);
const here = dirname(fileURLToPath(import.meta.url));
const ORCA_RETRY_MS = Number(process.env.PILOT_CLOSE_ORCA_RETRY_MS || 5000);

/** 步驟失敗：印成 `STOP <n> <step> <原因>`；沒帶 step 的錯誤由呼叫端補上正在做的那一步。 */
class Stop extends Error {
  constructor(step, reason) {
    super(reason);
    this.step = step;
  }
}

/** 同步跑子行程：stdin 接 /dev/null（有 `input` 時改送它），stderr 濾掉 crashpad 行後照常寫到本行程的 stderr（`echo: false` 時由呼叫端決定要不要印）。 */
function run(command, args, input, { echo = true, encoding = 'utf8' } = {}) {
  const result = spawnSync(command, args, { encoding, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout: 120000 });
  const stderr = (result.stderr ?? '').split('\n').filter(line => !line.includes('registration_protocol_win.cc')).join('\n');
  if (echo) writeStderr(stderr);
  const reason = stderr.trim().split('\n').pop() || (result.error?.message ?? `exit ${result.status}`);
  return { status: result.status, stdout: result.stdout ?? '', stderr, reason };
}

function writeStderr(text) {
  if (text.trim()) process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

/** 跑子行程，exit 非 0 就以 `step` STOP。 */
function must(step, command, args, input) {
  const result = run(command, args, input);
  if (result.status !== 0) throw new Stop(step, result.reason);
  return result.stdout;
}

const gitIn = (main, ...args) => run('git', ['-C', main, ...args]);

/** Orca CLI 呼叫；回傳 JSON 的 result，`ok: false` 或輸出不是 JSON 時以 `step` STOP。 */
function orca(cli, step, ...args) {
  const result = run(cli, [...args, '--json']);
  let body;
  try { body = JSON.parse(result.stdout); } catch { throw new Stop(step, `orca ${result.reason}`); }
  if (!body.ok) throw new Stop(step, `orca ${body.error?.code ?? body.error?.message ?? 'failed'}`);
  return body.result;
}

/** 主 checkout：`git worktree list` 的第一列，從任何 worktree 呼叫都指回同一處。 */
function mainCheckout() {
  const result = run('git', ['worktree', 'list', '--porcelain']);
  if (result.status !== 0) throw new Stop('checkpoint', `git worktree list ${result.reason}`);
  return result.stdout.split('\n')[0].replace(/^worktree /, '');
}

/** `git worktree list` 裡分支是 `branch` 的 worktree 路徑；沒有傳回 undefined。 */
function worktreeOf(main, branch) {
  return gitIn(main, 'worktree', 'list', '--porcelain').stdout.split(/\n\n+/)
    .map(block => ({ path: block.match(/^worktree (.*)$/m)?.[1], branch: block.match(/^branch refs\/heads\/(.*)$/m)?.[1] }))
    .find(w => w.branch === branch)?.path;
}

/** `tree` 裡未提交的檔（含未追蹤），已格式化成 STOP dirty 的清單；內容已等同 `ref` 的後面標 ` (same-as-<ref>)`。唯讀，乾淨時傳回空陣列。 */
function dirtyFiles(tree, ref) {
  const gitInput = (input, ...args) => run('git', ['-C', tree, '--no-optional-locks', '--literal-pathspecs', ...args], input, { echo: false });
  const git = (...args) => gitInput(undefined, ...args);
  // latin1 一個 byte 對一個字元：路徑以原始 bytes 區分，非 UTF-8 檔名才不會解碼成同一個。
  const status = run('git', ['-C', tree, '--no-optional-locks', '--literal-pathspecs', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], undefined, { echo: false, encoding: 'latin1' });
  if (status.status !== 0) throw new Stop('worktree', `git status ${status.reason}`);
  // 磁碟上的 `<mode> <blob id>`：原始 bytes，不經 clean filter（filter 會把不同內容正規化成相同，也可能寫檔），也不看 assume-unchanged。
  const onDisk = path => {
    let stat;
    try {
      stat = lstatSync(join(tree, path));
      if (realpathSync(dirname(join(tree, path))) !== dirname(join(realpathSync(tree), path))) return ''; // 上層目錄是 symlink：讀到的是別處的檔
    } catch { return ''; } // 已刪除（ENOENT）或上層目錄換成了檔案（ENOTDIR）
    if (stat.isSymbolicLink()) return `120000 ${gitInput(readlinkSync(join(tree, path), { encoding: 'buffer' }), 'hash-object', '--stdin').stdout.trim()}`;
    return stat.isFile() ? `${stat.mode & 0o100 ? '100755' : '100644'} ${git('hash-object', '--no-filters', '--', path).stdout.trim()}` : '';
  };
  const stagedSame = (base, path) => git('diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', base, '--', path).status === 0;
  const sameAsRef = (codes, path) => {
    const [mode, , oid] = git('ls-tree', '--full-tree', '-z', ref, '--', path).stdout.split(/[ \t]/);
    if (!oid || codes.some(code => /U|AA|DD/.test(code)) || onDisk(path) !== `${mode} ${oid}`) return false;
    // 還原會同時丟掉工作樹與暫存的內容：暫存的也要等同 ref，或沒有暫存（等同 HEAD）。
    return codes.join() === '??' || stagedSame(ref, path) || stagedSame('HEAD', path);
  };
  // `git rm --cached` 的檔同時有 `D ` 與 `??` 兩筆：依路徑合併再判斷，清單裡只列一次。
  const codesOf = new Map();
  for (const entry of status.stdout.split('\0').filter(Boolean)) {
    const [code, raw] = [entry.slice(0, 2), entry.slice(3)];
    codesOf.set(raw, [...(codesOf.get(raw) ?? []), code]);
  }
  return [...codesOf].map(([raw, codes]) => {
    const bytes = Buffer.from(raw, 'latin1');
    const path = bytes.toString('utf8');
    const utf8 = Buffer.from(path).equals(bytes);
    const name = /^[^\s"'\\()\p{Cc}]+$/u.test(path) && utf8 ? path : JSON.stringify(path);
    return utf8 && sameAsRef(codes, path) ? `${name} (same-as-${ref})` : name;
  });
}

/** batch checkpoint 裡 state 是 done 的成員：`{ n, branch, handle, id }`（欄位見 PILOT-STORE.md）；`id` 是結果行裡的名稱，請求分支成員（n 是 `-`）用分支。 */
function doneMembers(text) {
  return text.split('\n').filter(line => line.startsWith('|')).map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
    .filter(([n, , , , , , state]) => /^(\d+|-)$/.test(n) && state === 'done')
    .map(([n, branch, , handle]) => ({ n, branch, handle, id: n === '-' ? branch : n }));
}

/** merge SHA 要已在 origin/<主分支>；主 checkout 要在主分支上，落後就 --ff-only 跟上。 */
function syncMain(main, sha) {
  const branch = config.main;
  const upstream = `origin/${branch}`;
  if (gitIn(main, 'merge-base', '--is-ancestor', sha, upstream).status !== 0) throw new Stop('main', `merge ${sha} 不在 ${upstream}`);
  const head = gitIn(main, 'symbolic-ref', '--short', 'HEAD').stdout.trim();
  if (head !== branch) throw new Stop('main', `主 checkout 在 ${head || 'detached HEAD'}，不是 ${branch}`);
  const behind = gitIn(main, 'merge-base', '--is-ancestor', upstream, branch).status;
  if (behind === 0) return 'SKIP';
  if (behind !== 1) throw new Stop('main', `merge-base exit ${behind}`);
  let reason;
  try {
    const paths = [...new Set([...config.protectPaths, ...readDeclaredPaths(main)])];
    reason = protectedReason(vanishingFiles(main, branch, upstream, paths));
  } catch (error) {
    throw new Stop('main', error.message);
  }
  if (reason) throw new Stop('main', reason);
  must('main', 'git', ['-C', main, 'merge', '--ff-only', upstream]);
  return 'DONE';
}

/**
 * 整合分支只落後 origin/<主分支>（是它的祖先）時快轉，傳回新的 SHA（#882）；其他情況都不動、不報錯，傳回 undefined（條件見檔頭），留給 Probe 的 BEHIND_MAIN。
 * `integration` 取自 batch checkpoint：只當成 ref 的名稱查（`show-ref --verify` 不解析 `~1`、`^{…}`、`@{…}` 這類寫法），不是現有的本機分支就不動。
 */
function syncIntegration(main, integration) {
  const quiet = (cwd, ...args) => run('git', ['-C', cwd, ...args], undefined, { echo: false });
  const rev = ref => {
    const found = quiet(main, 'show-ref', '--verify', '--hash', ref);
    return found.status === 0 ? found.stdout.trim() : '';
  };
  const ref = `refs/heads/${integration}`;
  const [tip, upstream] = [rev(ref), rev(`refs/remotes/origin/${config.main}`)];
  if (!tip || !upstream || tip === upstream || quiet(main, 'merge-base', '--is-ancestor', tip, upstream).status !== 0) return undefined;
  const holder = landingHolder(main);
  if (holder && (!holder.pid || landAlive(holder.pid))) return undefined;
  const tree = quiet(main, 'worktree', 'list', '--porcelain').stdout.split(/\n\n+/)
    .find(block => block.split('\n').includes(`branch ${ref}`))?.match(/^worktree (.*)$/m)?.[1];
  // 沒有 worktree checkout 它：直接移 ref，帶舊值，期間被別人動過就不寫。
  if (!tree) return quiet(main, 'update-ref', ref, upstream, tip).status === 0 ? upstream : undefined;
  const status = quiet(tree, 'status', '--porcelain');
  if (status.status !== 0 || status.stdout.trim()) return undefined;
  return quiet(tree, 'merge', '--ff-only', '-q', upstream).status === 0 ? upstream : undefined;
}

const issueView = (step, n, repo, fields) => JSON.parse(must(step, 'gh', ['issue', 'view', String(n), '--repo', repo, '--json', fields]));
/** gh api 讀 tracker 專案；github.com 以外的主機帶 --hostname。 */
const apiArgs = path => [...(config.host === 'github.com' ? [] : ['--hostname', config.host]), `repos/${config.repo}/${path}`];
const api = (step, path) => JSON.parse(must(step, 'gh', ['api', ...apiArgs(path)]));

/** tracker 專案的留言（`comment <n> --body <text>`）與關單（`close <n>`）：旁邊有 gh-tracker.mjs 就經它，否則直接 gh。 */
function tracker(step, command, n, ...rest) {
  const wrapper = join(here, 'gh-tracker.mjs');
  if (existsSync(wrapper)) return must(step, 'node', [wrapper, command, n, ...rest]);
  return must(step, 'gh', ['issue', command, n, '--repo', ghRepo(), ...rest]);
}

/**
 * 一個成員的 Close 各步驟，每一步先把 `at.step` 設成自己的名字，再傳回 'DONE' 或 'SKIP'；失敗丟錯。
 * 呼叫端用 `at.step` 印 DONE／SKIP 行，也替不是 Stop 的錯誤標出 STOP 的步驟。
 */
function* closeMember({ cli, main, key, pr, sha, regression }, { n, branch, handle, keepOpen }, at) {
  if (n !== '-') yield* closeIssue({ main, key, pr, sha, regression }, n, at, keepOpen);
  yield* cleanUp({ cli, main }, { n, branch, handle }, at);
  if (n !== '-' && !keepOpen) {
    at.step = 'parent';
    yield closeParent(n);
  }
}

/** Issue 成員的 evidence → counterpart → close。 */
function* closeIssue({ main, key, pr, sha, regression }, n, at, keepOpen) {
  at.step = 'evidence';
  const issue = issueView('evidence', n, ghRepo(), 'state,body,comments');

  if (issue.comments.some(c => c.body.includes(sha))) yield 'SKIP';
  else {
    const body = [`已隨 https://${config.host}/${config.repo}/pull/${pr} 合入 \`${config.main}\`（merge ${sha}），batch ${key}。`, regression].filter(Boolean).join('\n\n');
    tracker('evidence', 'comment', n, '--body', body);
    yield 'DONE';
  }

  at.step = 'counterpart';
  yield counterpart({ main, sha, n }, issue.body);

  at.step = 'close';
  if (keepOpen) yield 'KEEP';
  else if (issue.state === 'CLOSED') yield 'SKIP';
  else {
    tracker('close', 'close', n);
    yield 'DONE';
  }
}

/** terminal → worktree → branch → remote：只動本機與 origin 的 git、Orca，不碰 tracker。 */
function* cleanUp({ cli, main }, { n, branch, handle }, at) {
  at.step = 'terminal';
  // worktree 已經移除時，它的 terminal 也跟著關了，Orca 也認不得那個選擇器。
  const tree = worktreeOf(main, branch);
  const terminalOpen = handle && tree
    && orca(cli, 'terminal', 'terminal', 'list', '--worktree', `path:${tree}`).terminals.some(t => t.handle === handle);
  if (!terminalOpen) yield 'SKIP';
  else {
    orca(cli, 'terminal', 'terminal', 'close', '--terminal', handle);
    yield 'DONE';
  }

  at.step = 'worktree';
  if (!tree) yield 'SKIP';
  else {
    let failed;
    const rm = () => {
      failed = undefined;
      try {
        // 每次 rm 前都檢查；目錄已經不在（只剩登記）時沒有東西可檢查，照舊交給 rm。
        const dirty = existsSync(tree) ? dirtyFiles(tree, `origin/${config.main}`) : [];
        if (dirty.length) throw new Stop('dirty', dirty.join(' '));
        orca(cli, 'worktree', 'worktree', 'rm', '--worktree', `path:${tree}`);
      } catch (error) { failed = error; }
    };
    rm();
    // Orca 暫時失敗（#432）：worktree 還在就等一下再 rm 一次。
    if (failed && failed.step !== 'dirty' && worktreeOf(main, branch)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ORCA_RETRY_MS);
      rm();
    }
    // rm 失敗也可能已把主 checkout 設成 bare，或其實已經移除（Orca 曾在建好 worktree 時回 ok:false）；以 git worktree list 為準。
    const unbare = run(join(here, 'pilot-unbare.sh'), [main, `close ${n === '-' ? branch : `#${n}`}`]);
    if (unbare.stdout) process.stdout.write(unbare.stdout);
    if (unbare.status !== 0) throw new Stop('worktree', [failed?.message, `unbare ${unbare.reason}`].filter(Boolean).join('；'));
    if (worktreeOf(main, branch)) throw failed ?? new Stop('worktree', 'rm 之後 git worktree list 仍有這個分支');
    yield 'DONE';
  }

  at.step = 'branch';
  if (!gitIn(main, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`).stdout.trim()) yield 'SKIP';
  else {
    // 分支設了 upstream 時 `branch -d` 只比 upstream，沒合進主分支也會刪掉，所以這時先自己比主分支；沒有 upstream 就讓 `branch -d` 拒絕。
    const upstream = gitIn(main, 'for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`).stdout.trim();
    if (upstream && gitIn(main, 'merge-base', '--is-ancestor', branch, config.main).status !== 0) throw new Stop('branch', `${branch} 有沒合進 ${config.main} 的 commit（upstream 已有，branch -d 不會擋）`);
    must('branch', 'git', ['-C', main, 'branch', '-d', branch]);
    yield 'DONE';
  }

  // `pilot-dispatch --fresh` 另存的本機 <branch>-prior、-prior2…（沒合進主分支，`branch -d` 會拒絕）：主分支刪掉（或已不在）之後逐一 `-D`；只認完全符合的名稱。
  const priors = gitIn(main, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').stdout.split('\n')
    .filter(name => name.startsWith(`${branch}-prior`) && /^(\d+)?$/.test(name.slice(`${branch}-prior`.length)));
  for (const prior of priors) {
    at.step = `prior ${prior}`;
    must('prior', 'git', ['-C', main, 'branch', '-D', prior]);
    yield 'DONE';
  }

  at.step = 'remote';
  const remote = gitIn(main, 'ls-remote', '--exit-code', '--heads', 'origin', branch).status;
  if (remote === 2) yield 'SKIP';
  else if (remote !== 0) throw new Stop('remote', `ls-remote exit ${remote}`);
  else {
    must('remote', 'git', ['-C', main, 'push', 'origin', '--delete', branch]);
    yield 'DONE';
  }
}

/**
 * 對應單交接；沒有對應單或每張都已留過言傳回 SKIP。指令照 pilot-counterpart 的 COMMAND 行（host 決定 gh 或 glab，#79），
 * 留言失敗（沒有權限、被擋下）或讀不到 GitLab 對應單的留言時，印 `HANDOFF <n> <ref> ! <指令>` 交給人、這一步傳回 MANUAL，batch 照常往下 Close。
 */
function counterpart({ main, sha, n }, body) {
  const file = join(main, `.scratch/pilot/counterpart-${n}.md`);
  const member = `${config.repo}#${n}`;
  const namesMember = new RegExp(`${member.replace(/[/#]/g, '\\$&')}\\b`);
  const posted = text => text.includes(sha) && namesMember.test(text);
  const refs = must('counterpart', 'node', [join(here, 'pilot-counterpart.mjs'), '--file', file], body);
  let outcome = 'SKIP';
  for (const [, ref, m, kind, repoArg, command] of refs.matchAll(/^COUNTERPART (\S+#(\d+))(?: (github|gitlab) (\S+))?\nCOMMAND (.+)$/gm)) {
    const repo = repoArg ?? ref.replace(/#\d+$/, '');
    // GitLab 的已留言檢查讀 glab issue view --comments 的文字；讀不到（沒裝 glab、沒登入、連不到）就交給人，人看得到對應單上有沒有留過。
    const read = kind === 'gitlab' ? run('glab', ['issue', 'view', m, '-R', repo, '--comments']) : undefined;
    const done = read ? read.status === 0 && posted(read.stdout) : githubComments(ref, m, repo, kind).some(c => posted(c.body));
    if (done) continue;
    if (!existsSync(file)) throw new Stop('counterpart', `${ref} 缺 ${file}`);
    if (!posted(readFileSync(file, 'utf8'))) throw new Stop('counterpart', `${ref} ${file} 要寫出 merge ${sha} 與成員 ${member}`);
    if ((read && read.status !== 0) || run('sh', ['-c', command]).status !== 0) {
      console.log(`HANDOFF ${n} ${ref} ! ${command}`);
      outcome = 'MANUAL';
    } else if (outcome === 'SKIP') outcome = 'DONE';
  }
  return outcome;
}

/** GitHub 對應單的留言；裸 ref 讀不到時多半是寫成裸 ref 的 GitLab 對應單，STOP 指出要改寫成 issue 網址。 */
function githubComments(ref, m, repo, kind) {
  try {
    return issueView('counterpart', m, repo, 'comments').comments;
  } catch (error) {
    if (kind || !(error instanceof Stop)) throw error;
    throw new Stop('counterpart', `${ref} ${error.message}（裸的 <owner>/<repo>#<m> 是 github.com；GitLab 或 GitHub Enterprise 的對應單要在本文寫成 issue 網址）`);
  }
}

/** 成員有母單、母單還開著而且子單全部結束，就留言列出每張子單的 state_reason 再關母單。 */
function closeParent(n) {
  // 沒有母單時 gh 印 `No parent issue found (HTTP 404)`，是預期結果，不轉印（#172）。
  const found = run('gh', ['api', ...apiArgs(`issues/${n}/parent`)], undefined, { echo: false });
  if (found.status !== 0) {
    if (/HTTP 404/.test(found.stderr)) return 'SKIP';
    writeStderr(found.stderr);
    throw new Stop('parent', found.reason);
  }
  const parent = JSON.parse(found.stdout).number;
  const { state, sub_issues_summary: summary } = api('parent', `issues/${parent}`);
  if (state === 'closed' || summary.completed !== summary.total) return 'SKIP';
  const children = api('parent', `issues/${parent}/sub_issues?per_page=100`).map(c => `- #${c.number} ${c.state_reason}`);
  const body = `子單全部結束，關閉母單：\n\n${children.join('\n')}`;
  if (!issueView('parent', parent, ghRepo(), 'comments').comments.some(c => c.body === body)) {
    tracker('parent', 'comment', String(parent), '--body', body);
  }
  tracker('parent', 'close', String(parent));
  return 'DONE';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [key, pr, sha, ...rest] = process.argv.slice(2);
  const cli = process.env.ORCA_CLI_COMMAND;
  const options = {};
  let bad = false;
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] === '--protect-path' && rest[i + 1] && !rest[i + 1].startsWith('-')) {
      config.protectPaths.push(rest[i + 1]);
      continue;
    }
    const name = new Map(Object.entries({ '--repo': 'repo', '--main': 'main' })).get(rest[i]);
    if (!name || name in options || rest[i + 1] === undefined) bad = true;
    else options[name] = rest[i + 1];
  }
  // [<host>/]<owner>/<repo>：host 要有點（github.com、GitHub Enterprise 主機），owner、repo 是 GitHub 允許的字元。
  const target = options.repo?.match(/^(?:([a-z0-9.-]+\.[a-z]{2,})\/)?([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)$/i);
  if (target) Object.assign(config, { host: (target[1] ?? 'github.com').toLowerCase(), repo: target[2] });
  if (options.main !== undefined) config.main = options.main;
  if (bad || !target || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(config.main)
    || !key || !/^\d+$/.test(pr ?? '') || !/^[0-9a-f]{7,40}$/.test(sha ?? '') || !cli) {
    console.error(USAGE);
    process.exit(2);
  }
  // 正在做的那一步：不是 Stop 的錯誤（gh 回的不是 JSON 等）也照樣印成 STOP。
  const at = { n: key, step: 'checkpoint' };
  try {
    const main = mainCheckout();
    const checkpoint = join(main, `.scratch/pilot/batch-${key}.md`);
    if (!existsSync(checkpoint)) throw new Stop('checkpoint', `缺 ${checkpoint}`);
    const text = readFileSync(checkpoint, 'utf8');
    if (!/^current: /m.test(text)) throw new Stop('checkpoint', `${checkpoint} 沒有 current: 行`);
    const members = doneMembers(text).map(member => ({ ...member, keepOpen: keepOpenLine(member.n).test(text) }));
    if (!members.length) throw new Stop('checkpoint', `${checkpoint} 沒有 done 成員`);
    // 空的或手寫錯的 branch 會讓 remote 步驟拿它跑 ls-remote（空 pattern 列出全部 heads，exit 0）再 push --delete（#120），
    // 所以在 Bare guard、main 與任何成員的寫入之前，先確認每個 done 成員的 branch 都是 issue/<這一列的 n>-<slug>。
    const malformed = members.find(({ n, branch }) => !new RegExp(n === '-' ? '^retro/[a-z0-9][a-z0-9-]*$' : `^issue/${n}-[a-z0-9-]+$`).test(branch));
    if (malformed) {
      console.log(`STOP branch-malformed ${malformed.n} ${JSON.stringify(malformed.branch)}`);
      process.exit(4);
    }
    const regression = text.match(/^regression: .*$/gm)?.pop();
    // 上一輪可能中斷在 Orca rm 把主 checkout 設成 bare 之後；那時 worktree 已經不在，worktree 步驟不會再跑 Bare guard。
    const unbare = run(join(here, 'pilot-unbare.sh'), [main, `close #${key}`]);
    if (unbare.stdout) process.stdout.write(unbare.stdout);
    if (unbare.status !== 0) throw new Stop('checkpoint', `unbare ${unbare.reason}`);
    at.step = 'main';
    console.log(`${syncMain(main, sha)} ${key} main`);
    for (const member of members) {
      at.n = member.id;
      for (const outcome of closeMember({ cli, main, key, pr, sha, regression }, member, at)) console.log(`${outcome} ${member.id} ${at.step}`);
    }
    Object.assign(at, { n: key, step: 'checkpoint' });
    const synced = syncIntegration(main, text.match(/^integration:[ \t]*(\S+) @ /m)?.[1] ?? 'pilot/integration');
    if (synced) console.log(`SYNCED ${synced} ff`);
    // 結尾看鎖內重讀的內容（#1053）：這次保留的成員都還標著才記 kept-open；期間被 allow-close 的留給下一次 Close，不能照開頭讀的寫 closed。
    const kept = members.filter(({ keepOpen }) => keepOpen).map(({ n }) => n);
    updateCheckpoint(checkpoint, text => {
      if (!kept.length) return text.replace(/^current: .*$/m, 'current: closed');
      return kept.every(n => keepOpenLine(n).test(text)) ? `${text.replace(KEPT_OPEN, '').replace(/\n*$/, '\n')}kept-open: ${now()}\n` : undefined;
    });
    console.log(kept.length ? `KEPT_OPEN ${key} ${kept.join(' ')}` : `CLOSED ${key}`);
  } catch (error) {
    exitIfLocked(error);
    console.log(`STOP ${at.n} ${error instanceof Stop ? error.step : at.step} ${error.message.split('\n')[0]}`);
    process.exit(4);
  }
}
