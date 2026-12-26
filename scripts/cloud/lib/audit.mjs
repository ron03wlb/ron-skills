// 主線核對：main 上每個新 commit 都要屬於已合併的 PR，而且是合格的自動合併或由人合併。
// 進度記在總開關 Issue 的 `CLOUD_MAIN_AUDIT <sha>` 留言（同一則更新）；第一次執行只記下目前的位置。
import { BOT_LOGIN } from './config.mjs';
import { isBot, parse } from './protocol.mjs';

/**
 * main 第一親代鏈上的一個 commit 為什麼不合格；合格時 null。
 * 只看「有沒有關聯的已合併 PR」不夠：直接把 PR 的 commit 推上 main，GitHub 也會把那個 PR 標成已合併。
 * 所以要求它就是 PR 的合併 commit、由 GitHub 建立並簽章，而且（merge commit）第二個親代是 PR 的 head。
 */
export async function commitProblem(gh, commit, { base, mergeMode }) {
  const pulls = await gh.get(`/commits/${commit.sha}/pulls`);
  const found = pulls.find(pr => pr.merged_at && pr.base.ref === base && pr.merge_commit_sha === commit.sha);
  if (!found) return 'no-merged-pr';
  if (commit.committer?.login !== 'web-flow' || !commit.commit.verification?.verified) return 'not-merged-by-github';
  if (commit.parents.length > 1 && commit.parents[1].sha !== found.head.sha) return 'head-mismatch';
  const pr = await gh.get(`/pulls/${found.number}`);
  if (pr.merged_by?.type === 'User') return null;
  if (pr.merged_by?.login !== BOT_LOGIN || mergeMode !== 'auto') return 'merged-by-bot';
  const issue = pr.head.ref.match(/^cloud\/issue-(\d+)$/)?.[1];
  if (!issue || pr.head.repo?.full_name !== gh.repo) return 'not-cloud-pr';
  const record = (await gh.list(`/issues/${issue}/comments`)).some(comment => isBot({ login: comment.user.login, type: comment.user.type })
    && (({ pr: number, sha } = {}) => number === pr.number && sha === pr.head.sha)(parse.merge(comment.body) ?? undefined));
  return record ? null : 'no-merge-record';
}

/** 回傳 { bad: [{ sha, reason }], head, marker }；marker 是要更新的留言 id，第一次是 null。 */
export async function auditMain(gh, { base, control, mergeMode }) {
  const head = (await gh.get(`/branches/${encodeURIComponent(base)}`)).commit.sha;
  const markers = (await gh.list(`/issues/${control}/comments`)).filter(comment => isBot({ login: comment.user.login, type: comment.user.type }))
    .flatMap(comment => { const sha = parse.marker(comment.body, 'CLOUD_MAIN_AUDIT'); return sha ? [{ id: comment.id, sha }] : []; });
  const marker = markers.at(-1);
  if (!marker) return { bad: [], head, marker: null, checked: 0 };
  if (marker.sha === head) return { bad: [], head, marker: marker.id, checked: 0 };
  const first = await gh.get(`/compare/${marker.sha}...${head}?per_page=100&page=1`);
  // 上次核對過的位置不在 main 的歷史裡：主線被改寫。
  if (first.status !== 'ahead') return { bad: [{ sha: head, reason: 'history-rewritten' }], head, marker: marker.id, checked: 0 };
  const commits = new Map(first.commits.map(commit => [commit.sha, commit]));
  for (let page = 2; commits.size < first.total_commits; page += 1) {
    const { commits: more } = await gh.get(`/compare/${marker.sha}...${head}?per_page=100&page=${page}`);
    if (!more.length) return { bad: [{ sha: head, reason: 'incomplete-list' }], head, marker: marker.id, checked: 0 };
    for (const commit of more) commits.set(commit.sha, commit);
  }
  const bad = [];
  let checked = 0;
  for (let sha = head; sha !== marker.sha; checked += 1) {
    const commit = commits.get(sha);
    if (!commit) { bad.push({ sha, reason: 'chain-broken' }); break; }
    const reason = await commitProblem(gh, commit, { base, mergeMode });
    if (reason) bad.push({ sha, reason });
    sha = commit.parents[0]?.sha;
  }
  return { bad, head, marker: marker.id, checked };
}
