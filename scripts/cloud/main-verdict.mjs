#!/usr/bin/env node
// 主線最新的 commit 算不算通過檢查：GitHub 分鐘用完、main 的檢查沒有開始時，用雲端審查對同一份內容跑過的完整檢查代替。
// 用法：node scripts/cloud/main-verdict.mjs     經 `gh api` 讀，只讀不寫；本機與雲端 session 都能用
// 四項都成立才算通過，任何一項不成立或看不出來都不算：
//   1. main 最新的 commit 是剛合併的雲端 PR，檔案內容（tree）和那個 PR 最新的 commit 完全相同。
//   2. 那個 commit 有總管的合併紀錄，紀錄指到的審查跑過完整檢查並通過。
//   3. main 這個 commit 的檢查沒有開始：沒有執行紀錄，或 job 一個步驟都沒跑。有跑而失敗、逾時、取消都算沒過；重跑過的，任何一次嘗試有跑而沒過就算沒過。
//   4. main 沒有還沒處理好的失敗：每個流程（含定時的）最近一次真的跑過的結果都不是失敗。那次執行只要有一次嘗試真的失敗，重跑通過也算失敗，要等這個流程之後新的一次執行跑過才解除。
// 3 和 4 只看這個 repo 自己、不是 PR 事件的執行：fork 的 main 分支開的 PR 也會列在 main 底下。
// stdout：`MAIN_PASS <sha> pr=<n> review=<d-…>` 或 `MAIN_UNVERIFIED <sha> <原因>`。exit：0 通過、3 不算通過、2 用法錯誤、1 讀取失敗。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseConfig } from './lib/config.mjs';
import { GitHub, ghFetch } from './lib/github.mjs';
import { checkPassed, isCoordinator, isOwner, parse } from './lib/protocol.mjs';
import { readConfigText } from './lib/state.mjs';

const GOOD = ['success', 'neutral', 'skipped'];
/** 一個流程最多往回看這麼多次；都沒真的跑過時當成看不出來。 */
const MAX_RUNS = 300;

/** GitHub 篩選執行紀錄時最多給這麼多筆，超過的看不到。 */
const MAX_LISTED = 1000;

/** 是不是主線自己的執行：這個 repo 的，而且不是 PR 觸發的。 */
const ours = (gh, run) => run.head_repository?.full_name === gh.repo && !['pull_request', 'pull_request_target'].includes(run.event);

/** 一次執行的結果：good 通過、idle 沒有開始（一個步驟都沒跑）、bad 其他，還在跑的也算。重跑過的連之前每一次嘗試一起看。 */
async function outcome(gh, run) {
  const good = GOOD.includes(run.conclusion);
  if (good && run.run_attempt === 1) return 'good';
  if (!good && run.conclusion !== 'failure') return 'bad';
  // 預設只給最後一次嘗試的 job，真的失敗會被之後沒開始的重跑蓋掉。
  const jobs = await gh.list(`/actions/runs/${run.id}/jobs?filter=all`, 'jobs');
  if (good) return jobs.some(job => job.steps?.length && !GOOD.includes(job.conclusion)) ? 'bad' : 'good';
  return jobs.length && jobs.every(job => job.status === 'completed' && ['failure', 'skipped'].includes(job.conclusion) && !job.steps?.length) ? 'idle' : 'bad';
}

/** 紀錄 { work, review … } 指到的審查有沒有跑過完整檢查並通過；通過時回傳審查代號。 */
async function reviewed(gh, { pr, coordinator, owner }) {
  const slim = raw => ({ login: raw.user.login, type: raw.user.type, body: raw.body ?? '', at: Date.parse(raw.created_at), edited: raw.updated_at !== raw.created_at });
  const from = comment => isCoordinator(comment, { owner, coordinator });
  const onPull = (await gh.list(`/issues/${pr.number}/comments`)).map(slim);
  const record = onPull.filter(from).map(({ body }) => parse.merge(body) ?? parse.ready(body)).findLast(item => item?.pr === pr.number && item.sha === pr.head.sha && item.state !== 'void');
  if (!record?.review) return null;
  const n = Number(pr.head.ref.match(/^cloud\/issue-(\d+)$/)[1]);
  const dispatched = (await gh.list(`/issues/${n}/comments`)).map(slim).filter(from)
    .find(({ body }) => { const d = parse.dispatch(body); return d?.id === record.review && d.role === 'review' && d.pr === pr.number && d.sha === pr.head.sha; });
  if (!dispatched) return null;
  const reviews = onPull.filter(comment => isOwner(comment, owner)).flatMap(comment => { const review = parse.review(comment.body); return review?.id === record.review && review.sha === pr.head.sha && review.session === record.reviewSession ? [{ ...review, comment }] : []; });
  if (reviews.some(({ verdict }) => verdict === 'fix')) return null;
  return reviews.some(({ comment }) => !comment.edited && checkPassed(parse.check(comment.body), { sha: pr.head.sha, since: dispatched.at })) ? record.review : null;
}

/** { sha, reason } 或通過時 { sha, pr, review }。 */
export async function mainVerdict(gh) {
  const { default_branch: base } = await gh.get('');
  const { sha } = (await gh.get(`/branches/${encodeURIComponent(base)}`)).commit;
  const no = reason => ({ sha, reason });
  const { config, errors } = parseConfig(await readConfigText(gh, base));
  if (errors.length) return no('config-error');
  const [owner] = gh.repo.split('/');

  const found = (await gh.get(`/commits/${sha}/pulls`)).find(pr => pr.merged_at && pr.base.ref === base && pr.merge_commit_sha === sha);
  if (!found || !/^cloud\/issue-\d+$/.test(found.head.ref) || found.head.repo?.full_name !== gh.repo) return no('not-cloud-merge');
  const tree = async id => (await gh.get(`/git/commits/${id}`)).tree.sha;
  if (await tree(sha) !== await tree(found.head.sha)) return no('tree-differs');
  const review = await reviewed(gh, { pr: found, coordinator: config.coordinator, owner });
  if (!review) return no('no-review-check');

  for (const run of await gh.list(`/actions/runs?head_sha=${sha}`, 'workflow_runs')) if (ours(gh, run) && await outcome(gh, run) === 'bad') return no(`main-check ${run.path ?? run.id}`);
  // 別的檢查工具不一定是 Actions：有結果而且不是通過的也算沒過。
  const others = (await gh.list(`/commits/${sha}/check-runs`, 'check_runs')).filter(item => item.app?.slug !== 'github-actions');
  if (others.some(item => !GOOD.includes(item.conclusion))) return no('main-check other');

  for (const workflow of await gh.list('/actions/workflows', 'workflows')) {
    const state = await latest(gh, workflow, base);
    if (state !== 'good') return no(`${state} ${workflow.path}`);
  }
  // 核對途中 main 可能又前進。
  if ((await gh.get(`/branches/${encodeURIComponent(base)}`)).commit.sha !== sha) return no('main-moved');
  return { sha, pr: found.number, review };
}

/** 這個流程在 main 上最近一次真的跑過的結果：good（含從來沒跑過）、main-failure、history-unclear。 */
async function latest(gh, { id }, base) {
  for (let page = 1, seen = 0; ; page += 1) {
    const { workflow_runs: runs } = await gh.get(`/actions/workflows/${id}/runs?branch=${encodeURIComponent(base)}&per_page=100&page=${page}`);
    for (const run of runs) {
      if (!ours(gh, run)) continue;
      seen += 1;
      const result = await outcome(gh, run);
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
