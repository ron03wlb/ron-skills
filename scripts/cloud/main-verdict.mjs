#!/usr/bin/env node
// 主線最新的 commit 算不算通過檢查：GitHub 分鐘用完、main 的檢查沒有開始時，用雲端審查對同一份內容跑過的完整檢查代替。
// 用法：node scripts/cloud/main-verdict.mjs     經 `gh api` 讀，只讀不寫；本機與雲端 session 都能用
// 四項都成立才算通過，任何一項不成立或看不出來都不算：
//   1. main 最新的 commit 是剛合併的雲端 PR，檔案內容（tree）和那個 PR 最新的 commit 完全相同。
//   2. 那個 commit 有總管的合併紀錄，紀錄指到的審查跑過完整檢查並通過。
//   3. main 這個 commit 的檢查沒有開始：沒有執行紀錄，或 job 一個步驟都沒跑。有跑而失敗、逾時、取消都算沒過；重跑過的，任何一次嘗試有跑而沒過就算沒過。
//   4. main 沒有還沒處理好的失敗：每個流程（含定時的）最近一次真的跑過的結果都不是失敗。那次執行只要有一次嘗試真的失敗，重跑通過也算失敗，要等這個流程之後新的一次執行跑過才解除。
// 3 和 4 只看這個 repo 自己、不是 PR 事件的執行：fork 的 main 分支開的 PR 也會列在 main 底下。
// 自動合併前看的是 mainGate（總管用，見 docs/cloud-flow.md 的「合併前主線要過」），和這支指令共用同一套讀法：第 1、2 項是 cloudProof，第 3、4 項是 outcome 和 latest。
// stdout：`MAIN_PASS <sha> pr=<n> review=<d-…>` 或 `MAIN_UNVERIFIED <sha> <原因>`。exit：0 通過、3 不算通過、2 用法錯誤、1 讀取失敗。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseConfig } from './lib/config.mjs';
import { GitHub, ghFetch } from './lib/github.mjs';
import { checkPassed, isCoordinator, isWorker, parse } from './lib/protocol.mjs';
import { decodeContent, readConfigText, slimComment } from './lib/state.mjs';

const GOOD = ['success', 'neutral', 'skipped'];
/** 一個流程最多往回看這麼多次；都沒真的跑過時當成看不出來。 */
const MAX_RUNS = 300;

/** GitHub 篩選執行紀錄時最多給這麼多筆，超過的看不到。 */
const MAX_LISTED = 1000;

/** 是不是主線自己的執行：這個 repo 的，而且不是 PR 觸發的。 */
const ours = (gh, run) => run.head_repository?.full_name === gh.repo && !['pull_request', 'pull_request_target'].includes(run.event);

/** 總管自己的流程檔：同時只留一個等待中的執行，被新的取代時 GitHub 記成取消，不是檢查沒過。 */
const COORDINATOR = '.github/workflows/cloud-coordinator.yml';
const jobsOf = (gh, run) => gh.list(`/actions/runs/${run.id}/jobs?filter=all`, 'jobs');
const failedJob = job => job.status === 'completed' && Boolean(job.steps?.length) && !GOOD.includes(job.conclusion);

/**
 * 一次執行的結果：good 通過、idle 沒有開始（一個步驟都沒跑）、bad 其他，還在跑的也算。重跑過的連之前每一次嘗試一起看。
 * gate（合併前用）：還沒結束（在跑或在排隊）、也還沒有 job 真的失敗的是 running；總管自己的執行還沒開始就被取代的是 idle。
 */
async function outcome(gh, run, gate = false) {
  if (gate && run.status !== 'completed') return (await jobsOf(gh, run)).some(failedJob) ? 'bad' : 'running';
  if (gate && run.conclusion === 'cancelled' && run.path?.split('@')[0] === COORDINATOR && !(await jobsOf(gh, run)).some(job => job.steps?.length)) return 'idle';
  const good = GOOD.includes(run.conclusion);
  if (good && run.run_attempt === 1) return 'good';
  if (!good && run.conclusion !== 'failure') return 'bad';
  // 預設只給最後一次嘗試的 job，真的失敗會被之後沒開始的重跑蓋掉。
  const jobs = await jobsOf(gh, run);
  if (good) return jobs.some(job => job.steps?.length && !GOOD.includes(job.conclusion)) ? 'bad' : 'good';
  return jobs.length && jobs.every(job => job.status === 'completed' && ['failure', 'skipped'].includes(job.conclusion) && !job.steps?.length) ? 'idle' : 'bad';
}

/** 紀錄 { work, review … } 指到的審查有沒有跑過完整檢查並通過；通過時回傳審查代號。 */
async function reviewed(gh, { pr, coordinator, startMode, owner }) {
  const from = comment => isCoordinator(comment, { owner, coordinator });
  const onPull = (await gh.list(`/issues/${pr.number}/comments`)).map(raw => slimComment(raw, pr.number));
  const record = onPull.filter(from).map(({ body }) => parse.merge(body) ?? parse.ready(body)).findLast(item => item?.pr === pr.number && item.sha === pr.head.sha && item.state !== 'void');
  if (!record?.review) return null;
  const n = Number(pr.head.ref.match(/^cloud\/issue-(\d+)$/)[1]);
  const dispatched = (await gh.list(`/issues/${n}/comments`)).map(raw => slimComment(raw, n)).filter(from)
    .find(({ body }) => { const d = parse.dispatch(body); return d?.id === record.review && d.role === 'review' && d.pr === pr.number && d.sha === pr.head.sha; });
  if (!dispatched) return null;
  const reviews = onPull.filter(comment => isWorker(comment, { owner, startMode })).flatMap(comment => { const review = parse.review(comment.body); return review?.id === record.review && review.sha === pr.head.sha && review.session === record.reviewSession ? [{ ...review, comment }] : []; });
  if (reviews.some(({ verdict }) => verdict === 'fix')) return null;
  return reviews.some(({ comment }) => !comment.edited && checkPassed(parse.check(comment.body), { sha: pr.head.sha, since: dispatched.at, at: comment.at })) ? record.review : null;
}

/** main 這個 commit 的內容就是剛合併的那個雲端 PR，而且那個 PR 跑過完整檢查：{ pr, review }，證明不了時 { reason }。 */
async function cloudProof(gh, { sha, base, config }) {
  const [owner] = gh.repo.split('/');
  const found = (await gh.get(`/commits/${sha}/pulls`)).find(pr => pr.merged_at && pr.base.ref === base && pr.merge_commit_sha === sha);
  if (!found || !/^cloud\/issue-\d+$/.test(found.head.ref) || found.head.repo?.full_name !== gh.repo) return { reason: 'not-cloud-merge' };
  const tree = async id => (await gh.get(`/git/commits/${id}`)).tree.sha;
  if (await tree(sha) !== await tree(found.head.sha)) return { reason: 'tree-differs' };
  const review = await reviewed(gh, { pr: found, coordinator: config.coordinator, startMode: config.start_mode, owner });
  return review ? { pr: found.number, review } : { reason: 'no-review-check' };
}

/** 別的檢查工具（不是 Actions）對這個 commit 的結果。 */
const otherChecks = async (gh, sha) => (await gh.list(`/commits/${sha}/check-runs`, 'check_runs')).filter(item => item.app?.slug !== 'github-actions');

/** { sha, reason } 或通過時 { sha, pr, review }。 */
export async function mainVerdict(gh) {
  const { default_branch: base } = await gh.get('');
  const { sha } = (await gh.get(`/branches/${encodeURIComponent(base)}`)).commit;
  const no = reason => ({ sha, reason });
  const { config, errors } = parseConfig(await readConfigText(gh, base));
  if (errors.length) return no('config-error');
  const proof = await cloudProof(gh, { sha, base, config });
  if (proof.reason) return no(proof.reason);

  for (const run of await gh.list(`/actions/runs?head_sha=${sha}`, 'workflow_runs')) if (ours(gh, run) && await outcome(gh, run) === 'bad') return no(`main-check ${run.path ?? run.id}`);
  // 別的檢查工具不一定是 Actions：有結果而且不是通過的也算沒過。
  if ((await otherChecks(gh, sha)).some(item => !GOOD.includes(item.conclusion))) return no('main-check other');

  for (const workflow of await gh.list('/actions/workflows', 'workflows')) {
    const state = await latest(gh, workflow, base);
    if (state !== 'good') return no(`${state} ${workflow.path}`);
  }
  // 核對途中 main 可能又前進。
  if ((await gh.get(`/branches/${encodeURIComponent(base)}`)).commit.sha !== sha) return no('main-moved');
  return { sha, pr: proof.pr, review: proof.review };
}

/**
 * 自動合併前，主線算不算過：{ state, reason }。規則和 mainVerdict 相同，不同的只有：檢查真的跑過而且通過、或真的開始跑了而沒有別的失敗，也算過。
 * state：pass；fail 有還沒處理好的失敗；unproven 沒有失敗，但證明不了這個 commit 通過完整檢查（當天的每日主線檢查補得上，由 main-check.mjs 的 mainReady 看）；
 *   waiting 和 unproven 一樣，但檢查排著隊、還沒開始，下次再看；unclear 看不出來；unread 暫時讀不到，或讀的途中主線又前進，下次再看。
 */
export async function mainGate(gh, { base, sha, config }) {
  try {
    const result = await judge(gh, { base, sha, config });
    return (await gh.get(`/branches/${encodeURIComponent(base)}`)).commit.sha === sha ? result : { state: 'unread', reason: 'main-moved' };
  } catch (error) {
    // 斷線、GitHub 忙不過來才是暫時的。沒有權限、東西不在、紀錄太多這些再等也不會好：停下來問，不是每次都安靜地等。
    const passing = error.offline || error.limited || error.status >= 500 || error.status === 408;
    return passing ? { state: 'unread', reason: 'unreadable' } : { state: 'unclear', reason: `unreadable-${error.status ?? error.name}` };
  }
}
async function judge(gh, { base, sha, config }) {
  const runs = [];
  for (const run of await gh.list(`/actions/runs?head_sha=${sha}`, 'workflow_runs')) {
    if (!ours(gh, run)) continue;
    const result = await outcome(gh, run, true);
    if (result === 'bad') return { state: 'fail', reason: `main-check ${run.path ?? run.id}` };
    runs.push({ run, result });
  }
  if ((await otherChecks(gh, sha)).some(item => item.status !== 'in_progress' && item.status !== 'queued' && !GOOD.includes(item.conclusion))) return { state: 'fail', reason: 'main-check other' };
  let unclear = null;
  for (const workflow of await gh.list('/actions/workflows', 'workflows')) {
    let result = await latest(gh, workflow, base, true);
    if (result === 'history-unclear') result = await latestReal(gh, workflow, base);
    // 流程檔已經從主線刪掉：不會再有新的執行，舊的失敗不再算。
    if (result === 'good' || (workflow.path.startsWith('.github/workflows/') && !await gh.find(contents(workflow.path, sha)))) continue;
    if (result === 'main-failure') return { state: 'fail', reason: `main-failure ${workflow.path}` };
    unclear ??= `history-unclear ${workflow.path}`;
  }
  if (unclear) return { state: 'unclear', reason: unclear };
  // 只有真的跑完整檢查的 job 才算「檢查過了」或「檢查還在跑」：別的流程（例如部署）或別的 job 不代表什麼。
  let waiting = false;
  for (const { run, result } of runs) {
    if (result !== 'running' && !(result === 'good' && run.conclusion === 'success')) continue;
    const state = await checkState(gh, run, { sha, config });
    if (['checks-running', 'checks-passed'].includes(state)) return { state: 'pass', reason: state };
    waiting ||= state === 'waiting';
  }
  const proof = await cloudProof(gh, { sha, base, config });
  if (!proof.reason) return { state: 'pass', reason: 'cloud-proof' };
  return waiting ? { state: 'waiting', reason: 'checks-waiting' } : { state: 'unproven', reason: proof.reason };
}
const contents = (path, sha) => `/contents/${path.split('@')[0].split('/').map(encodeURIComponent).join('/')}?ref=${sha}`;
/**
 * 這次執行裡，跑完整檢查的 job 到哪裡了：checks-passed、checks-running（有步驟開始了）、waiting（執行還沒結束，但它在排隊），都不是時 null。
 * 重跑時只看這一次嘗試：上一次跑過，不代表這一次開始了。
 */
async function checkState(gh, run, { sha, config }) {
  const names = await checkJobs(gh, run, { sha, config });
  if (!names.length) return null;
  const jobs = (await jobsOf(gh, run)).filter(job => (job.run_attempt ?? run.run_attempt) === run.run_attempt && job.steps?.length && names.some(name => job.name === name || job.name?.startsWith(`${name} (`)));
  if (jobs.some(job => job.status === 'completed' && job.conclusion === 'success')) return 'checks-passed';
  if (run.status === 'completed') return null;
  return jobs.some(job => job.status === 'in_progress') ? 'checks-running' : 'waiting';
}
/**
 * 流程檔裡跑設定檔 check_command 的 job，在執行紀錄上的名字。指令要一模一樣，多了別的參數可能只檢查一部分，不算；註解和步驟名稱也不算。
 * 只看縮排，不是完整的 YAML 解析：讀不懂的寫法（例如名字裡有運算式）對不上名字，當成沒有跑。
 */
async function checkJobs(gh, run, { sha, config }) {
  const file = run.path && await gh.find(contents(run.path, sha));
  const command = new RegExp(`(?<![\\w/.-])(?:\\./)?${config.check_command.join(' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/.-]|[ \\t]+[^\\s&|;#])`);
  const found = new Set();
  let job = null;
  let indent = null;
  for (const line of file ? decodeContent(file).split('\n').filter(text => !/^\s*(?:#|$)/.test(text)) : []) {
    const depth = line.search(/\S/);
    if (depth === 0) { job = null; indent = /^jobs:/.test(line) ? 0 : null; continue; }
    if (indent === null) continue;
    indent ||= depth;
    if (depth === indent) { job = { name: line.trim().replace(/:.*$/, ''), depth: 0 }; continue; }
    if (!job) continue;
    job.depth ||= depth;
    const name = line.match(/^\s*(- )?name:\s*(?:"([^"]*)"|'([^']*)'|(.*?))\s*(?:\s#.*)?$/);
    if (name) { if (depth === job.depth && !name[1]) job.name = name[2] ?? name[3] ?? name[4]; } else if (command.test(line)) found.add(job);
  }
  return [...found].map(item => item.name);
}

const LISTED = ['success', 'neutral', 'failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'];
/** latest 往回看太多次都只有略過或沒開始的執行時，改成依結果篩選再看一次，略過的不列。列不完時還是 history-unclear。 */
async function latestReal(gh, { id }, base) {
  const found = [];
  let floor = 0;
  for (const status of LISTED) {
    const { workflow_runs: runs } = await gh.get(`/actions/workflows/${id}/runs?branch=${encodeURIComponent(base)}&status=${status}&per_page=100`);
    found.push(...runs.filter(run => ours(gh, run)));
    if (runs.length === 100) floor = Math.max(floor, Date.parse(runs.at(-1).created_at));
  }
  for (const run of found.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))) {
    if (Date.parse(run.created_at) < floor) break;
    const result = await outcome(gh, run, true);
    if (result !== 'idle') return result === 'good' ? 'good' : 'main-failure';
  }
  return floor ? 'history-unclear' : 'good';
}

/** 這個流程在 main 上最近一次真的跑過的結果：good（含從來沒跑過）、main-failure、history-unclear。gate 時還在跑的不算，往回看它之前那一次。 */
async function latest(gh, { id }, base, gate = false) {
  for (let page = 1, seen = 0; ; page += 1) {
    const { workflow_runs: runs } = await gh.get(`/actions/workflows/${id}/runs?branch=${encodeURIComponent(base)}&per_page=100&page=${page}`);
    for (const run of runs) {
      if (!ours(gh, run)) continue;
      seen += 1;
      const result = await outcome(gh, run, gate);
      if (result === 'running') continue;
      // 略過的執行什麼都沒證明，繼續往回看。
      if (result !== 'idle' && !(result === 'good' && run.conclusion === 'skipped')) return result === 'good' ? 'good' : 'main-failure';
    }
    if (runs.length < 100) return 'good';
    if (seen >= MAX_RUNS || page * 100 >= MAX_LISTED) return 'history-unclear';
  }
}

export async function main(argv, env, { log = console.log, fetch = ghFetch(env), repo } = {}) {
  if (argv.length) { console.error('用法：node scripts/cloud/main-verdict.mjs'); return 2; }
  const name = repo ?? (await (await fetch('https://api.github.com/repos/{owner}/{repo}')).json()).full_name;
  const { sha, reason, pr, review } = await mainVerdict(new GitHub({ repo: name, fetch }));
  log(reason ? `MAIN_UNVERIFIED ${sha} ${reason}` : `MAIN_PASS ${sha} pr=${pr} review=${review}`);
  return reason ? 3 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2), process.env); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
