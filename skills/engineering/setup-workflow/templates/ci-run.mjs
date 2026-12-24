#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 把一個 commit 的完整檢查交給 GitHub Actions、讀它的結論（CoS item 67：heavy-slot 名額 0 的 repo，完整檢查改走 CI）。
// 呼叫端（bin/check 的完整跑、pilot-land 的 Regression）在 heavy-slot 印 SLOT_DELEGATED（exit 76）時改呼叫它；
// CI 不可用（CI_UNAVAILABLE，exit 76）才以 `heavy-slot.mjs run --fallback` 回到本機排隊。CI 跑完而失敗（CI_FAIL）是檢查沒過，不退回本機。
//
// 用法：node scripts/ci-run.mjs [<rev>] [--ref <分支>] [--workflow <檔名>] [--job <名稱>[,<名稱>…]] [--dispatch] [--timeout <秒>] [--start-timeout <秒>] [--queue-timeout <秒>] [--reuse-since <rev> --reuse-base <rev> --reuse-max-age <秒>]
//   <rev>          預設 HEAD；取它的 commit SHA。
//   --ref          沒有現成的 run 時 push 到這條分支（預設 `ci/<SHA 前 12 字元>`）；workflow 要在 push 這條分支時觸發。
//   --workflow     預設 checks.yml；--job 預設 checks（讀這個 job 的結論，其他 job 不看）。
//                  --job 列多個名稱（逗號分隔，#857）時每一個都 success 才是 CI_PASS（秒數取最長的 job）：一個失敗就 CI_FAIL、不等其他 job；
//                  其中一個是 skipped（workflow 的 if 沒讓它跑），或 run 結束時別的要求的 job 有出現而它沒有，也是 CI_FAIL（`<job>:skipped`、`<job>:missing`），
//                  不算通過、也不算 CI 不可用。多個名稱時 CI_FAIL 的 step 與 CI_UNAVAILABLE 的 job 層原因前綴 `<job>:`；只列一個時結果行不變。
//   --dispatch     只在 pull_request、schedule、workflow_dispatch 跑的 job（private repo 的 macOS runner）要它才跑得到（#857）：找現成的 run 時只認
//                  workflow_dispatch 事件、而且是在 --ref 這條分支上觸發的（同一個 SHA 上 push、PR 觸發的 run，與別條分支上的 dispatch 都不採用）；
//                  有多個時取最早建立的，重跑才接得到同一個。沒有時 push <sha> 到 --ref 後跑 `gh workflow run <檔名> --ref <分支>`
//                  （workflow 要有 workflow_dispatch，分支要在遠端：所以照舊先 push，那次 push 自己觸發的 run 不讀）。觸發失敗是 CI_UNAVAILABLE `dispatch <原因>`。
//                  --ref 是一次性分支（見下）時那個 run 一定是 ci-run 觸發的：有結論（CI_FAIL、CI_UNAVAILABLE）而它還沒結束就先 `gh run cancel`（盡力而為），
//                  剩下的 job 不白跑；CI_FAIL 時再等它結束（最多 120 秒）才讀 `--log-failed`，run 沒結束時 gh 不給 log、上游漂移行會讀不到。
//                  沒帶 --dispatch 或 --ref 不是一次性分支時不取消任何 run，這時一個 job 先失敗、run 還在跑的 CI_FAIL 讀不到漂移行。
//   --timeout      總共最多等幾秒（預設 $CI_RUN_TIMEOUT_S，再來 540：留在 Bash 工具 600 秒內）；等不完印 CI_PENDING，重跑同一行會找到同一個 run 接著等。
//   --start-timeout push 後等 run 出現的上限（預設 300）；--queue-timeout job 停在 queued 的上限（從 run 建立起算，預設 1200）。
//   --reuse-since、--reuse-base、--reuse-max-age  沿用（pilot-land 的批次 Regression 用，要一起給）：這個 SHA 還沒有自己的 run 時，在 <reuse-since>..<sha> 裡找 tree SHA 與它相同的 commit，
//                  那個 commit 的完整檢查剛通過就印 CI_REUSED、不 push 也不再跑。以下全部成立才沿用（reusableRun）；一項不成立、查不到或 gh 失敗，都在 stderr 印
//                  `CI_REUSE_NONE <原因>` 後照下面的步驟真的跑：
//                    1. tree SHA 相同（workflow 檔也在 tree 裡，內容因此相同），而且 <sha> 相對 --reuse-base（主分支，例 origin/main）的 merge-base 的變更檔，
//                       來源那次全都看得到（以檢查開始時與現在的主分支各算一次）：檢查依變更檔挑步驟時，tree 相同也可能只跑了一部分。
//                    2. run 屬於 origin 這個 repo（不是 fork）的 --workflow，事件是 push 或 workflow_dispatch（checkout 的就是 head SHA）。
//                       pull_request 的 run 一律不沿用：它跑的是合併 ref，API 只給 head SHA，看不出實際的 tree；schedule 也不算。
//                    3. 這些 commit 在該 workflow 上的每個 run（任何事件）都已結束、success，而且沒有重跑過（run_attempt 是 1）：同樣內容有一個失敗、取消、還在跑或重跑才過，就不挑成功的那個來用。
//                    4. --job 列的每個 job 都 success、有 step、每個 step 都 success（被跳過的 step 代表只跑了一部分）。
//                    5. 這些 job 最早的開始時間（檢查抓上游最新版的時間，不是結束時間）距今不超過 --reuse-max-age 秒。
// 步驟：先找這個 SHA 上已有的 run（`gh run list --commit <sha> --workflow <檔名>`，含先前 push 的 worker 分支、PR）；沒有才 push <sha> 到 --ref。
//   之後每 $CI_RUN_POLL_S 秒（預設 15）讀一次 run 與 job；job 結束就印結果。--ref 是一次性分支（`ci/` 或 pilot-land 用的 `pilot/stage-` 開頭）、
//   而且遠端那條分支還指著 <sha> 時，有結論後刪掉它（CI_PENDING 不刪：重跑要接著等同一個 run）。
// 「CI 不可用」（CI_UNAVAILABLE）的判斷，任一成立：push 失敗（伺服器暫時失敗重試一次後）；push 後 start-timeout 秒內沒有 run；
//   job 以 0 個 step 結束（runner 沒接單、帳務）或 run 是 startup_failure；job 被取消；job 停在 queued 超過 queue-timeout；`gh` 連續 3 次失敗。
// stdout 最後一行（之前的進度行在 stderr：`CI_WAIT <sha> <run url|-> <已等秒數>s <狀態>`，每 60 秒一行）：
//   CI_PASS <sha> <run url> <job 秒數>s          exit 0
//   CI_REUSED <sha> <來源 run url> tree <tree> from <來源 commit> checked <開始時間>   exit 0（只有帶 --reuse-since 時；這個 SHA 沒有重新跑）
//   CI_FAIL <sha> <run url> <失敗的 step>        exit 1（job 有跑、沒過；不要退回本機重跑同一個 SHA；--job 列多個時是 `<job>:<step|skipped|missing>`）
//     CI_FAIL 之前先讀 `gh run view <run id> --log-failed`，把上游漂移行逐行印在 stdout（去掉 gh log 的 job、step、時間戳前綴；#810），
//     呼叫端（bin/check、pilot-land）不必再手動查 CI log：
//       `OVERLAY_FAILED <skill>：<路徑>/<名稱>.patch 無法套用在目前的 <上游> 版本，…`（上游改了 overlay 補的檔）、
//       `NEW <上游> <skill>（上游新增；…）`、`MISSING <上游> <skill>（上游已移除或改名，…）`（bin/sync-skills 的清單沒跟上）。
//     讀不到 log 或沒有這些行時只印 CI_FAIL 行（照舊）。結果行一律是 stdout 最後一行。
//   CI_PENDING <sha> <run url|->                 exit 75（時限內沒跑完；稍後重跑同一行）
//   CI_UNAVAILABLE <sha> <原因> [<run url>]      exit 76（呼叫端退回本機：heavy-slot.mjs run --fallback）
//     --job 列多個、其他要求的 job 都已 success、只剩一個 0 個 step 而 failure 級 annotation 寫 `not acquired by Runner` 時，原因是
//     `<job>:runner-not-acquired`（#989）：其他 job 已驗過，呼叫端可以不在本機重跑。人工取消、取得 runner 後取消、
//     annotations 讀不到、別的 job 還沒結束或沒通過時，原因照舊（例：`<job>:cancelled`）。
//   用法錯誤 exit 2。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CI_PENDING_EXIT = 75;
export const CI_UNAVAILABLE_EXIT = 76;
/** --job 的預設值；pilot-land 要求加跑另一個 job 時以它為第一個（`--job <DEFAULT_JOB>,<名稱>`，#857）。 */
export const DEFAULT_JOB = 'checks';
const USAGE = '用法：node scripts/ci-run.mjs [<rev>] [--ref <分支>] [--workflow <檔名>] [--job <名稱>[,<名稱>…]] [--dispatch] [--timeout <秒>] [--start-timeout <秒>] [--queue-timeout <秒>] [--reuse-since <rev> --reuse-base <rev> --reuse-max-age <秒>]';
const PUSH_TRANSIENT = /fatal error in commit_refs|\[remote rejected\][^\n]*\(failure\)|Could not resolve host|Connection (reset|timed out)|HTTP 5\d\d/;
/** 有結論後可以刪掉的一次性分支：ci-run 自己的 `ci/<sha>`，與 pilot-land Regression 的 `pilot/stage-<key>`（只在本機用，推上去只為了觸發 CI）。 */
const DISPOSABLE_REF = /^(ci\/|pilot\/stage-[^/]+$)/;
/** 取消自己觸發的 run 之後，最多等它結束多久（毫秒）才讀 --log-failed。 */
const CANCEL_SETTLE_MS = 120_000;
/** gh `--log-failed` 每行的前綴：`<job>\t<step>\t[BOM]<ISO 時間戳> `。 */
const GH_LOG_PREFIX = /^[^\t\n]*\t[^\t\n]*\t\uFEFF?(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?/;
/** 上游漂移行（bin/sync-skills 印的格式）→ 名稱：overlay 補丁檔名，或 `<上游小寫>:<skill>`（移除的加 `(removed)`）。 */
const DRIFT_PATTERNS = [
  [/^OVERLAY_FAILED \S+：\S*?([^/\s]+\.patch) 無法套用在目前的 /, m => m[1]],
  [/^NEW (\S+) (\S+?)（上游新增/, m => `${m[1].toLowerCase()}:${m[2]}`],
  [/^MISSING (\S+) (\S+?)（上游已移除/, m => `${m[1].toLowerCase()}:${m[2]}(removed)`],
];

/** 一段輸出（gh `--log-failed` 或本機檢查的 log）→ 上游漂移行（已去掉 gh 前綴，依出現順序、不重複）。 */
export function upstreamDriftLines(text) {
  const lines = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(GH_LOG_PREFIX, '').replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (DRIFT_PATTERNS.some(([pattern]) => pattern.test(line)) && !lines.includes(line)) lines.push(line);
  }
  return lines;
}

/** 上游漂移行 → 名稱（如 `grilling.patch`、`pstack:no-prose`），依出現順序、不重複。 */
export function upstreamDriftNames(text) {
  const names = [];
  for (const line of upstreamDriftLines(text)) {
    for (const [pattern, name] of DRIFT_PATTERNS) {
      const m = line.match(pattern);
      if (m && !names.includes(name(m))) names.push(name(m));
    }
  }
  return names;
}

const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE'].includes(key)));

/** 命令列 → 選項；錯誤時 { error }。 */
export function parseArgs(argv, env = process.env) {
  const options = { rev: 'HEAD', workflow: 'checks.yml', job: DEFAULT_JOB, timeoutSec: Number(env.CI_RUN_TIMEOUT_S ?? 540), startTimeoutSec: 300, queueTimeoutSec: 1200 };
  const numeric = { '--timeout': 'timeoutSec', '--start-timeout': 'startTimeoutSec', '--queue-timeout': 'queueTimeoutSec', '--reuse-max-age': 'reuseMaxAgeSec' };
  const text = { '--ref': 'ref', '--workflow': 'workflow', '--job': 'job', '--reuse-since': 'reuseSince', '--reuse-base': 'reuseBase' };
  let rev;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--dispatch') options.dispatch = true;
    else if (numeric[flag] || text[flag]) {
      const value = argv[++i];
      if (value === undefined) return { error: `${flag} 要有值` };
      if (numeric[flag]) {
        if (!/^\d+(\.\d+)?$/.test(value)) return { error: `${flag} 要是非負數：${value}` };
        options[numeric[flag]] = Number(value);
      } else options[text[flag]] = value;
    } else if (flag.startsWith('--')) return { error: `不認得的選項 ${flag}` };
    else if (rev === undefined) rev = flag;
    else return { error: `多出來的參數 ${flag}` };
  }
  if (rev !== undefined) options.rev = rev;
  if (options.job.split(',').some(name => !name.trim())) return { error: `--job 的每個名稱都不能是空的：${options.job}` };
  if (![0, 3].includes(['reuseSince', 'reuseBase', 'reuseMaxAgeSec'].filter(name => options[name] !== undefined).length)) return { error: '--reuse-since、--reuse-base、--reuse-max-age 要一起給' };
  if (!Number.isFinite(options.timeoutSec)) return { error: `CI_RUN_TIMEOUT_S 要是數字：${env.CI_RUN_TIMEOUT_S}` };
  return options;
}

/**
 * 一個 job（`gh run view --json jobs` 的一項）與它的 run 的結論 → { state: 'pass'|'fail'|'pending'|'unavailable', detail }。
 * job 是 undefined 時看 run：startup_failure 或 run 已結束卻沒有這個 job 是 unavailable，其他 pending。
 */
export function jobVerdict(job, run = {}) {
  if (!job) {
    if (run.conclusion === 'startup_failure') return { state: 'unavailable', detail: 'startup_failure' };
    if (run.status === 'completed') return { state: 'unavailable', detail: `no-job ${run.conclusion ?? ''}`.trim() };
    return { state: 'pending', detail: run.status ?? 'queued' };
  }
  if (job.status !== 'completed') return { state: 'pending', detail: job.status ?? 'queued' };
  if (job.conclusion === 'success') return { state: 'pass', detail: `${seconds(job)}s` };
  if (job.conclusion === 'cancelled') return { state: 'unavailable', detail: 'cancelled' };
  if (!job.steps?.length) return { state: 'unavailable', detail: `no-steps ${job.conclusion ?? ''}`.trim() };
  const failed = job.steps.find(step => step.conclusion === 'failure') ?? job.steps.find(step => step.conclusion && step.conclusion !== 'success' && step.conclusion !== 'skipped');
  return { state: 'fail', detail: (failed?.name ?? job.conclusion ?? 'failure').replace(/\s+/g, '_') };
}

const seconds = job => Math.round((Date.parse(job.completedAt) - Date.parse(job.startedAt)) / 1000) || 0;

/**
 * 一個 run 的 jobs 對要求的 job 名稱（names）的結論 → { state, detail }。只要求一個 job 時就是 jobVerdict。
 * 要求多個時（#857）每一個都 success 才 pass（detail 是最長那個 job 的秒數）；其餘依序：
 *   有一個 fail 就 fail（不等其他 job），再來 unavailable，再來 pending；detail 前綴 `<job>:`（pending 列出每個還沒結束的，逗號相連）。
 *   job 是 skipped（workflow 的 if 沒讓它跑），或 run 已結束、別的要求的 job 有出現而它沒有（`missing`）：算 fail，不算通過也不退回本機。
 */
export function runVerdict(jobs, run, names) {
  const find = name => jobs?.find(item => item.name === name);
  if (names.length === 1) return jobVerdict(find(names[0]), run);
  const anyPresent = names.some(find);
  const verdicts = names.map(name => {
    const job = find(name);
    if (job?.status === 'completed' && job.conclusion === 'skipped') return { name, state: 'fail', detail: 'skipped' };
    if (!job && anyPresent && run?.status === 'completed') return { name, state: 'fail', detail: 'missing' };
    return { name, ...jobVerdict(job, run) };
  });
  for (const state of ['fail', 'unavailable']) {
    const hit = verdicts.find(verdict => verdict.state === state);
    if (hit) return { state, detail: `${hit.name}:${hit.detail}` };
  }
  const pending = verdicts.filter(verdict => verdict.state === 'pending');
  if (pending.length) return { state: 'pending', detail: pending.map(verdict => `${verdict.name}:${verdict.detail}`).join(',') };
  return { state: 'pass', detail: `${Math.max(...verdicts.map(verdict => Number.parseInt(verdict.detail, 10)))}s` };
}

/**
 * #989：要求多個 job、其他的都 pass、只有一個以 0 個 step 結束（cancelled 或 failure）時傳回那個 job，否則 undefined。
 * 是不是沒取得 runner 還要讀它的 annotations（排隊中被人工取消也是 0 個 step）。
 */
export function unstartedJob(jobs, names) {
  const rest = names.map(name => jobs?.find(item => item.name === name)).filter(job => jobVerdict(job).state !== 'pass');
  const [job] = rest;
  return names.length > 1 && rest.length === 1 && job?.status === 'completed' && ['cancelled', 'failure'].includes(job.conclusion) && job.steps?.length === 0 ? job : undefined;
}

/** 沿用只認這兩種事件：actions/checkout 取的就是 run 的 head SHA。pull_request 取的是合併 ref。 */
const REUSE_EVENTS = ['push', 'workflow_dispatch'];

/**
 * sha 的內容能不能沿用另一個 commit 剛通過的完整檢查（條件見檔頭 --reuse-since）→ { tree, head, url, at } 或 { reason }。
 * 任何一步查不到、失敗或回應形狀不對都是 { reason }：呼叫端照原本方式真的跑。
 */
export function reusableRun({ sha, since, base, workflow, names, maxAgeSec }, { gh, git, now = Date.now }) {
  const none = reason => { throw Object.assign(new Error(reason), { reuseNone: true }); };
  const read = (args, what) => {
    const result = git(args);
    return result.status === 0 ? result.stdout.trim() : none(`git-${what}`);
  };
  /** rev 相對主分支 from 的 merge-base 的變更檔。 */
  const changed = (from, rev) => read(['diff', '--name-only', '--no-renames', '-z', read(['merge-base', from, rev], 'merge-base'), rev], 'diff').split('\0').filter(Boolean);
  const api = (path, key) => {
    const result = gh(['api', `repos/{owner}/{repo}/actions/${path}`]);
    if (result.status !== 0) none('gh-failed');
    let body;
    try { body = JSON.parse(result.stdout); } catch { none('gh-bad-json'); }
    const items = body?.[key];
    // 一頁看不完就不知道有沒有漏掉失敗的，不沿用。
    if (!Array.isArray(items) || body.total_count !== items.length) none(`gh-incomplete ${key}`);
    return items;
  };
  try {
    const tree = read(['rev-parse', '--verify', '-q', `${sha}^{tree}`], 'tree');
    const same = read(['log', '--format=%H %T', sha, '--not', since], 'log').split('\n').map(line => line.split(' '))
      .filter(([head, itsTree]) => head !== sha && itsTree === tree).map(([head]) => head);
    if (!tree || !same.length) none('no-same-tree');
    const origin = read(['remote', 'get-url', 'origin'], 'origin').toLowerCase().replace(/\/$/, '').replace(/\.git$/, '');
    const found = same.flatMap(head => api(`workflows/${workflow}/runs?head_sha=${head}&per_page=100`, 'workflow_runs').map(run => ({ head, run })));
    if (!found.length) none('no-run');
    const bad = found.find(({ run }) => run.status !== 'completed' || run.conclusion !== 'success');
    if (bad) none(`run-${bad.run.status === 'completed' ? bad.run.conclusion : bad.run.status} ${bad.run.html_url}`);
    // API 只給最後一次 attempt 的結論：重跑過就不知道前一次是不是檢查沒過。
    const retried = found.find(({ run }) => run.run_attempt !== 1);
    if (retried) none(`run-retried ${retried.run.html_url}`);
    let reason = 'no-eligible-run';
    for (const { head, run } of found) {
      const repo = run.repository?.full_name?.toLowerCase();
      if (!REUSE_EVENTS.includes(run.event) || run.head_sha !== head || run.path !== `.github/workflows/${workflow}`) continue;
      if (!repo || run.head_repository?.full_name?.toLowerCase() !== repo || !(origin.endsWith(`/${repo}`) || origin.endsWith(`:${repo}`))) continue;
      const jobs = api(`runs/${run.id}/jobs?filter=latest&per_page=100`, 'jobs');
      const required = names.map(name => jobs.filter(job => job.name === name));
      const passed = required.every(list => list.length === 1 && list[0].conclusion === 'success' && list[0].head_sha === head
        && list[0].steps?.length > 0 && list[0].steps.every(step => step.conclusion === 'success'));
      if (!passed) { reason = `jobs-incomplete ${run.html_url}`; continue; }
      const starts = required.map(([job]) => Date.parse(job.started_at));
      const oldest = Math.min(...starts);
      const age = now() - oldest;
      // NaN（沒有時間）兩個比較都是 false，也不沿用。
      if (!(age >= 0 && age <= maxAgeSec * 1000)) { reason = `too-old ${run.html_url}`; continue; }
      const at = required[starts.indexOf(oldest)][0].started_at;
      const baseThen = read(['rev-list', '-1', '--first-parent', `--before=${at}`, base], 'base') || none('no-base');
      const seen = [baseThen, base].map(rev => changed(rev, head));
      if (!changed(base, sha).every(path => seen.every(paths => paths.includes(path)))) { reason = `base-diff-differs ${run.html_url}`; continue; }
      return { tree, head, url: run.html_url, at };
    }
    return { reason };
  } catch (error) {
    // 回應裡的欄位型別不對（TypeError）也一樣：不沿用，不讓呼叫端停下。
    return { reason: error.reuseNone ? error.message : `error ${error.message.split('\n')[0]}` };
  }
}

/** 預設的外部命令：gh 與 git 在 cwd 執行，傳回 { status, stdout, stderr }。 */
export function shell(cwd = process.cwd()) {
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', env: childEnv });
    return { status: result.error ? 127 : result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? result.error?.message ?? '' };
  };
  return { gh: args => run('gh', args), git: args => run('git', args) };
}

/**
 * 主流程（測試注入 gh、git、now、sleep、log）。傳回 { line, code }：line 是 stdout 的結果行；
 * CI_FAIL 而 `gh run view --log-failed` 有上游漂移行時另有 drift（那些行，印在結果行之前，#810）。
 * options.job 列多個名稱時以 runVerdict 合併；options.dispatch 見檔頭（#857）。
 */
export async function ciRun(options, { gh, git, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = line => process.stderr.write(`${line}\n`), pollMs = Number(process.env.CI_RUN_POLL_S ?? 15) * 1000 } = {}) {
  const resolved = git(['rev-parse', '--verify', '-q', `${options.rev}^{commit}`]);
  if (resolved.status !== 0) return { line: `ci-run: 找不到 commit ${options.rev}`, code: 2 };
  const sha = resolved.stdout.trim();
  const ref = options.ref ?? `ci/${sha.slice(0, 12)}`;
  const names = options.job.split(',');
  const started = now();
  let ghFailures = 0;
  let lastError = '';
  /** gh 讀 JSON；失敗時累計，連續 3 次就丟出 unavailable。 */
  const ghJson = args => {
    const result = gh(args);
    if (result.status === 0) {
      try { ghFailures = 0; return JSON.parse(result.stdout); } catch { lastError = 'bad-json'; }
    } else lastError = (result.stderr.trim().split('\n')[0] || `exit ${result.status}`).replace(/\s+/g, '_');
    ghFailures += 1;
    if (ghFailures >= 3) throw Object.assign(new Error(lastError), { unavailable: `gh ${lastError}` });
    return undefined;
  };
  const cleanup = () => {
    if (!DISPOSABLE_REF.test(ref)) return;
    const remote = git(['ls-remote', 'origin', `refs/heads/${ref}`]);
    if (remote.status === 0 && remote.stdout.startsWith(sha)) git(['push', '-q', 'origin', '--delete', ref]);
  };
  let found;
  /** #857：--dispatch 而且 --ref 是一次性分支：findRun 找到的 run 是 ci-run 在那條分支上為這個 SHA 觸發的，可以取消。 */
  const owned = Boolean(options.dispatch) && DISPOSABLE_REF.test(ref);
  let cancelled = false;
  /** 自己觸發的 run 還沒結束就取消它（盡力而為，只送一次）；傳回這次有沒有送出取消。 */
  const cancelRun = () => {
    if (cancelled || !owned || !found || found.run.status === 'completed') return false;
    cancelled = true;
    gh(['run', 'cancel', String(found.run.databaseId)]);
    return true;
  };
  const finish = (line, code) => {
    if (code !== CI_PENDING_EXIT) {
      // 沒過或放棄等待：其餘 job 不白跑（macOS runner 以 10 倍計費）。
      if (code !== 0) cancelRun();
      cleanup();
    }
    return { line, code };
  };

  /**
   * 這個 SHA 上有要求的 job（任一個）的 run：{ run, jobs }；沒有時 undefined。平常取最新的；
   * --dispatch 時（#857）只看在 --ref 這條分支上以 workflow_dispatch 觸發的，取最早的：之後同一條分支又多出一個時，重跑仍接先前回報的那一個。
   */
  const findRun = () => {
    const runs = ghJson(['run', 'list', '--commit', sha, '--workflow', options.workflow, '--limit', '20', '--json', 'databaseId,status,conclusion,event,headBranch,createdAt,url']);
    if (!runs) return undefined;
    const newestFirst = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt);
    const candidates = options.dispatch
      ? runs.filter(item => item.event === 'workflow_dispatch' && item.headBranch === ref).sort((a, b) => newestFirst(b, a))
      : [...runs].sort(newestFirst);
    for (const run of candidates) {
      const view = ghJson(['run', 'view', String(run.databaseId), '--json', 'jobs,status,conclusion,url']);
      if (!view) return undefined;
      const jobs = view.jobs ?? [];
      if (jobs.some(item => names.includes(item.name)) || view.status !== 'completed') return { run: { ...run, ...view }, jobs };
    }
    return undefined;
  };
  /** #989：job 的 failure 級 annotation 寫沒取得 runner（同 land.mjs 的 unacquiredRuns）；job id 就是 check run id。讀不到時 false，原因照舊。 */
  const notAcquired = job => {
    const result = gh(['api', `repos/{owner}/{repo}/check-runs/${job.databaseId}/annotations`]);
    if (result.status !== 0) return false;
    try {
      return JSON.parse(result.stdout).some(item => item.annotation_level === 'failure' && /not acquired by Runner/.test(item.message ?? ''));
    } catch { return false; }
  };
  const QUEUED = ['queued', 'waiting', 'pending', 'requested'];
  /** 第一個還沒被 runner 接單的要求 job（還沒出現也算）；都接了傳回 undefined。 */
  const queuedJob = () => names.find(name => {
    const job = found.jobs.find(item => item.name === name);
    return !job || QUEUED.includes(job.status);
  });

  try {
    found = findRun();
    // ghFailures 是 0 才確定這個 SHA 真的沒有自己的 run；讀不到時不看沿用，免得蓋掉它自己的失敗。
    if (!found && options.reuseSince !== undefined && ghFailures === 0) {
      const reuse = reusableRun({ sha, since: options.reuseSince, base: options.reuseBase, workflow: options.workflow, names, maxAgeSec: options.reuseMaxAgeSec }, { gh, git, now });
      if (!reuse.reason) return { line: `CI_REUSED ${sha} ${reuse.url} tree ${reuse.tree} from ${reuse.head} checked ${reuse.at}`, code: 0 };
      log(`CI_REUSE_NONE ${reuse.reason}`);
    }
    let pushedAt;
    if (!found) {
      let push = git(['push', '-q', 'origin', `${sha}:refs/heads/${ref}`]);
      if (push.status !== 0 && PUSH_TRANSIENT.test(push.stderr)) push = git(['push', '-q', 'origin', `${sha}:refs/heads/${ref}`]);
      if (push.status !== 0) return finish(`CI_UNAVAILABLE ${sha} push ${(/^PUSH_\w*BLOCKED .*/m.exec(push.stderr)?.[0] ?? (push.stderr.trim().split('\n').pop() || `exit ${push.status}`)).replace(/\s+/g, '_')}`, CI_UNAVAILABLE_EXIT);
      if (options.dispatch) {
        // workflow_dispatch 要遠端有這條分支；剛推上去的 ref 指著 <sha>，觸發的 run 就在這個 SHA 上。
        const dispatched = gh(['workflow', 'run', options.workflow, '--ref', ref]);
        if (dispatched.status !== 0) return finish(`CI_UNAVAILABLE ${sha} dispatch ${(dispatched.stderr.trim().split('\n')[0] || `exit ${dispatched.status}`).replace(/\s+/g, '_')}`, CI_UNAVAILABLE_EXIT);
      }
      pushedAt = now();
    }
    let lastLog = started;
    for (;;) {
      found ??= findRun();
      const url = found?.run.url ?? '-';
      if (found) {
        const verdict = runVerdict(found.jobs, found.run, names);
        if (verdict.state === 'pass') return finish(`CI_PASS ${sha} ${url} ${verdict.detail}`, 0);
        if (verdict.state === 'fail') {
          // #857：另一個 job 還在跑時 gh 不給 --log-failed（`run … is still in progress`）：自己觸發的 run 先取消、等它結束再讀，上游漂移行才不會漏。
          if (cancelRun()) {
            try {
              for (const until = now() + CANCEL_SETTLE_MS; found.run.status !== 'completed' && now() < until;) {
                await sleep(pollMs);
                const view = ghJson(['run', 'view', String(found.run.databaseId), '--json', 'jobs,status,conclusion,url']);
                if (view) found = { run: { ...found.run, ...view }, jobs: view.jobs ?? [] };
              }
            } catch (error) {
              // gh 連續失敗：不改已經得到的 CI_FAIL，照舊往下讀 log（讀不到就沒有 drift）。
              if (!error.unavailable) throw error;
            }
          }
          const failedLog = gh(['run', 'view', String(found.run.databaseId), '--log-failed']);
          const drift = failedLog.status === 0 ? upstreamDriftLines(failedLog.stdout) : [];
          return { ...finish(`CI_FAIL ${sha} ${url} ${verdict.detail}`, 1), ...(drift.length ? { drift } : {}) };
        }
        if (verdict.state === 'unavailable') {
          const unstarted = unstartedJob(found.jobs, names);
          const detail = unstarted && notAcquired(unstarted) ? `${unstarted.name}:runner-not-acquired` : verdict.detail;
          return finish(`CI_UNAVAILABLE ${sha} ${detail} ${url}`, CI_UNAVAILABLE_EXIT);
        }
        const queued = queuedJob();
        if (queued && now() - Date.parse(found.run.createdAt) > options.queueTimeoutSec * 1000) return finish(`CI_UNAVAILABLE ${sha} ${names.length > 1 ? `${queued}:` : ''}queued ${url}`, CI_UNAVAILABLE_EXIT);
      } else if (pushedAt !== undefined && now() - pushedAt > options.startTimeoutSec * 1000) {
        return finish(`CI_UNAVAILABLE ${sha} no-run`, CI_UNAVAILABLE_EXIT);
      }
      if (now() - started >= options.timeoutSec * 1000) return finish(`CI_PENDING ${sha} ${url}`, CI_PENDING_EXIT);
      if (now() - lastLog >= 60_000) {
        log(`CI_WAIT ${sha} ${url} ${Math.round((now() - started) / 1000)}s ${found ? runVerdict(found.jobs, found.run, names).detail : 'no-run'}`);
        lastLog = now();
      }
      await sleep(pollMs);
      // 已找到的 run 每輪重讀狀態（同一個 run id）。
      if (found) {
        const view = ghJson(['run', 'view', String(found.run.databaseId), '--json', 'jobs,status,conclusion,url']);
        if (view) found = { run: { ...found.run, ...view }, jobs: view.jobs ?? [] };
      }
    }
  } catch (error) {
    if (error.unavailable) return finish(`CI_UNAVAILABLE ${sha} ${error.unavailable}`, CI_UNAVAILABLE_EXIT);
    throw error;
  }
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.error) {
    process.stderr.write(`${options.error}\n${USAGE}\n`);
    return 2;
  }
  const { line, code, drift = [] } = await ciRun(options, shell());
  for (const driftLine of drift) console.log(driftLine);
  console.log(line);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
