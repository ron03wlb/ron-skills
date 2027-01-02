// 每次決定之前重新讀的全部狀態：開著的雲端單、最近關閉而還沒收尾的、留言、PR、檢查。不依賴觸發這次執行的事件內容，也不留任何本機狀態。
import { currentStatus } from './check-evidence.mjs';
import { CHECK_CONTEXT, CONFIG_PATH, LABELS, guardedPaths } from './config.mjs';
import { checkPaths, ownerReasons } from './owner-gate.mjs';
import { classifyHits, matchesAny, namesOf } from './paths.mjs';
import { isCoordinator, parse } from './protocol.mjs';

/** 每日次數、連續失敗與進行中的工作由最近這段時間的留言重建；開著的單另外讀它的全部留言。 */
const FEED_MS = 14 * 86400_000;

export const slimComment = (raw, number) => ({
  id: raw.id, number: number ?? Number(raw.issue_url.split('/').at(-1)), login: raw.user?.login, type: raw.user?.type,
  app: raw.performed_via_github_app?.slug ?? null, appId: raw.performed_via_github_app?.id ?? null, body: raw.body ?? '', at: Date.parse(raw.created_at), url: raw.html_url,
  edited: Boolean(raw.updated_at) && raw.updated_at !== raw.created_at, touched: Date.parse(raw.updated_at ?? raw.created_at),
});

/** PR 上的審查（review）或逐行留言（line），欄位和 slimComment 相同；sha 是寫的時候對著的 commit。還沒送出的審查沒有時間。 */
const slimRemark = (raw, kind) => ({
  kind, id: `${kind}-${raw.id}`, login: raw.user?.login, type: raw.user?.type, body: raw.body ?? '', state: raw.state ?? null, sha: raw.original_commit_id ?? raw.commit_id ?? null, url: raw.html_url,
  at: Date.parse(raw.submitted_at ?? raw.created_at), edited: Boolean(raw.updated_at) && raw.updated_at !== raw.created_at, touched: Date.parse(raw.submitted_at ?? raw.updated_at ?? raw.created_at),
});
export const remarksOf = (reviews, lines) => [...reviews.map(raw => slimRemark(raw, 'review')), ...lines.map(raw => slimRemark(raw, 'line'))];

export const decodeContent = file => Buffer.from(file.content, 'base64').toString('utf8');

/** main 上的設定檔內容；沒有時 null。 */
export async function readConfigText(gh, ref) {
  const file = await gh.find(`/contents/${CONFIG_PATH}?ref=${encodeURIComponent(ref)}`);
  return file ? decodeContent(file) : null;
}

/** 檔案樹：路徑 → { mode, sha }；GitHub 截斷時 null。 */
async function treeOf(gh, sha) {
  const tree = await gh.get(`/git/trees/${sha}?recursive=1`);
  return tree.truncated ? null : new Map(tree.tree.map(({ path, mode, sha: blob }) => [path, { mode, sha: blob }]));
}

/**
 * GitHub 檢查的結果：pass｜fail｜pending。每個必要檢查至少要有一筆成功，而且那一筆是 Actions 的 job、
 * 來自這個 repo 的 pull_request 或 push run、流程檔路徑在 main 上已經有；只看名稱會被分支上的假流程檔騙過。
 * 沒有必要檢查清單時不算通過。since 是還在跑的檢查最晚的開始時間，沒有時 0。
 * names 是要看的檢查，沒給時讀主線的必要檢查。lenient（reviewer 模式）：沒有得出結果的當成還沒跑，不當成失敗，但也不算通過：
 *   被取消、逾時、過期，或 job 一個步驟都沒跑（例如 GitHub 分鐘用完）；之後重跑通過才算。別的 App 建的同名檢查不看，必要檢查綁的是 GitHub Actions。
 */
export async function githubChecks(gh, { sha, base, workflowOnMain, names, lenient = false }) {
  const required = names ?? await requiredNames(gh, base) ?? [];
  if (!required.length) return { state: 'pending', reason: 'no-required-checks', evidence: [] };
  const runs = await gh.list(`/commits/${sha}/check-runs?filter=latest`, 'check_runs');
  const evidence = [];
  let state = 'pass';
  let since = 0;
  for (const name of required) {
    const mine = runs.filter(run => run.name === name && !(lenient && run.app && run.app.slug !== 'github-actions'));
    const bad = mine.filter(run => run.status === 'completed' && !['success', 'skipped', 'neutral'].includes(run.conclusion));
    const stalled = [];
    if (lenient) for (const run of bad) if (['cancelled', 'timed_out', 'stale'].includes(run.conclusion) || (await gh.find(`/actions/jobs/${run.id}`))?.steps?.length === 0) stalled.push(run);
    if (bad.length > stalled.length) return { state: 'fail', reason: name, evidence };
    const running = mine.filter(run => run.status !== 'completed');
    if (running.length) { state = 'pending'; since = Math.max(since, ...running.map(run => Date.parse(run.started_at) || 0)); continue; }
    let trusted = null;
    for (const run of mine.filter(run => run.conclusion === 'success' && stalled.every(old => Date.parse(run.started_at) > Date.parse(old.started_at)))) {
      const job = await gh.find(`/actions/jobs/${run.id}`);
      if (!job || job.head_sha !== sha || job.conclusion !== 'success') continue;
      const workflow = await gh.get(`/actions/runs/${job.run_id}`);
      const path = workflow.path?.split('@')[0];
      if (workflow.head_sha !== sha || workflow.head_repository?.full_name !== gh.repo || !['pull_request', 'push'].includes(workflow.event)) continue;
      if (path && await workflowOnMain(path)) { trusted = run; break; }
    }
    if (trusted) evidence.push(`${name}：${trusted.html_url ?? trusted.id}`);
    else { state = 'pending'; since = Math.max(since, ...stalled.map(run => Date.parse(run.started_at) || 0)); }
  }
  return { state, reason: state === 'pass' ? 'ok' : 'waiting', evidence, since };
}

/** 主線保護要求的檢查名稱（不含 rulesets），沒有時是空陣列；回應裡沒有這份清單時 undefined。 */
const requiredNames = async (gh, base) => {
  const names = (await gh.get(`/branches/${encodeURIComponent(base)}`)).protection?.required_status_checks?.contexts;
  return Array.isArray(names) ? names : undefined;
};

/**
 * reviewer 模式：主線的必要檢查在這一版過了沒有。通過與否的依據還是審查附的完整檢查，這裡只看 GitHub 會不會擋下合併。
 * { state: pass｜fail｜pending, reason, since, unwritten }；讀不到就是 pending，不當成通過。主線沒有設必要檢查時沒有東西會擋，算 pass。
 * cloud-check 只看 commit 狀態，不是 success 一律 pending：完整檢查真的沒過時審查那邊就會退回修正，這裡只剩還沒寫好或寫的是舊結果。unwritten 表示只差它。
 */
export async function requiredChecks(gh, { sha, base, workflowOnMain }) {
  try {
    const required = await requiredNames(gh, base);
    if (!required) return { state: 'pending', reason: '讀不到主線的必要檢查', since: 0 };
    const names = required.filter(name => name !== CHECK_CONTEXT);
    const { state, reason, since = 0 } = names.length ? await githubChecks(gh, { sha, base, workflowOnMain, names, lenient: true }) : { state: 'pass' };
    if (state !== 'pass') return { state, reason: state === 'fail' ? reason : `還沒有通過：${names.join('、')}`, since };
    if (names.length < required.length && (await currentStatus(gh, sha))?.state !== 'success') return { state: 'pending', reason: `還沒有通過：${CHECK_CONTEXT}`, since, unwritten: true };
    return { state, reason: 'ok', since };
  } catch (error) { return { state: 'pending', reason: `讀不到必要檢查的結果（${error.status ?? error.name}）`, since: 0 }; }
}

/** 決定要用的留言：最近一段時間整個 repo 的，加上開著的單各自的全部；同一次執行裡只補抓新的。 */
class Comments {
  constructor(gh, now) { this.gh = gh; this.byId = new Map(); this.full = new Set(); this.since = now - FEED_MS; }
  async refresh(now) {
    const since = new Date(this.since).toISOString().replace(/\.\d+Z$/, 'Z');
    for (const raw of await this.gh.list(`/issues/comments?since=${since}`, undefined, 20000)) this.byId.set(raw.id, slimComment(raw));
    // 往回重疊兩分鐘：GitHub 的 since 看 updated_at，和這台的時鐘可能差一點。
    this.since = Math.max(this.since, now - 120_000);
  }
  async loadAll(n) {
    if (this.full.has(n)) return;
    for (const raw of await this.gh.list(`/issues/${n}/comments`)) this.byId.set(raw.id, slimComment(raw, n));
    this.full.add(n);
  }
  drop(id) { this.byId.delete(id); }
  all() { return [...this.byId.values()].sort((a, b) => a.at - b.at || a.id - b.id); }
}

export class Store {
  constructor({ gh, config, now }) {
    Object.assign(this, { gh, config, now });
    this.comments = new Comments(gh, now());
    this.workflows = new Map();
    this.files = new Map();
    this.bases = new Map();
  }

  /** 是不是總管寫的留言。 */
  fromCoordinator(comment) { return isCoordinator(comment, { owner: this.gh.repo.split('/')[0], coordinator: this.config.coordinator }); }

  async load() {
    const { gh, config } = this;
    const now = this.now();
    const [owner] = gh.repo.split('/');
    const repository = await gh.get('');
    const base = repository.default_branch;
    const mainSha = (await gh.get(`/branches/${encodeURIComponent(base)}`)).commit.sha;
    const slim = raw => ({
      number: raw.number, title: raw.title, author: raw.user.login, labels: raw.labels.map(({ name }) => name), assignees: raw.assignees.map(({ login }) => login),
      open: raw.state === 'open', createdAt: Date.parse(raw.created_at), url: raw.html_url,
      hasChildren: (raw.sub_issues_summary?.total ?? 0) > 0, blocked: (raw.issue_dependencies_summary?.blocked_by ?? 0) > 0,
    });
    const control = slim(await gh.get(`/issues/${config.control_issue}`));
    const labelled = (await gh.list(`/issues?state=open&labels=${LABELS.cloud}`)).filter(raw => !raw.pull_request).map(slim);
    const issues = labelled.filter(issue => issue.author === owner && issue.number !== control.number);
    const ignored = labelled.filter(issue => issue.author !== owner).map(({ number }) => number);

    await this.comments.refresh(now);
    for (const { number } of [control, ...issues]) await this.comments.loadAll(number);

    const pulls = await gh.list('/pulls?state=open');
    const prs = new Map();
    /** 草稿或目標不是主線的雲端 PR：不處理，只收回先前標的「可以合併」。 */
    const parked = [];
    for (const raw of pulls) {
      const n = Number(raw.head.ref.match(/^cloud\/issue-(\d+)$/)?.[1]);
      // 不收 fork：分支名稱誰都能取，要看 head 在不在同一個 repo。
      if (!n || raw.head.repo?.full_name !== gh.repo || raw.user.login !== owner || !issues.some(issue => issue.number === n)) continue;
      if (raw.base.ref !== base || raw.draft) parked.push({ issue: n, number: raw.number, sha: raw.head.sha, labels: (raw.labels ?? []).map(({ name }) => name) });
      else prs.set(n, await this.pull(raw.number, { base, mainSha }));
    }
    const closed = new Map();
    for (const { number } of issues) {
      if (prs.has(number)) continue;
      const last = await this.closedPull(number, owner, base);
      if (last) closed.set(number, last);
    }
    const finished = await this.finished({ owner, base, slim, control, now });
    for (const pr of [...prs.values(), ...parked]) await this.comments.loadAll(pr.number);
    const comments = this.comments.all();
    const mac = new Map();
    for (const { number } of issues) {
      const marker = comments.filter(comment => comment.number === number && this.fromCoordinator(comment)).map(comment => parse.mac(comment.body)).findLast(Boolean);
      if (marker) mac.set(number, { number: marker.issue, open: (await gh.get(`/issues/${marker.issue}`)).state === 'open' });
    }
    return { repo: gh.repo, owner, base, mainSha, now, config, control, issues, ignored, finished, prs, parked, closed, mac, comments };
  }

  /**
   * 送出合併前最後一次重讀：只換掉 state 裡這個 PR 自己的狀態、審查、逐行留言和留言，其他照舊。PR 已經不是 state 裡那一版時 null；讀不到就丟錯。
   * 只用四個請求（留言超過 100 則時多翻頁），擁有者帳號最常寫的一般留言最後讀，讓它離送出最近。
   */
  async reread(state, pr) {
    const { gh } = this;
    const raw = await gh.get(`/pulls/${pr.number}`);
    if (raw.state !== 'open' || raw.draft || raw.head.sha !== pr.sha || raw.base.ref !== state.base) return null;
    const remarks = remarksOf(await gh.list(`/pulls/${pr.number}/reviews`), await gh.list(`/pulls/${pr.number}/comments`));
    const comments = (await gh.list(`/issues/${pr.number}/comments`)).map(item => slimComment(item, pr.number));
    const fresh = { ...pr, remarks, mergeable: raw.mergeable, labels: (raw.labels ?? []).map(({ name }) => name) };
    return {
      ...state, now: this.now(), prs: new Map([...state.prs].map(([n, item]) => [n, item === pr ? fresh : item])),
      comments: [...state.comments.filter(({ number }) => number !== pr.number), ...comments].sort((a, b) => a.at - b.at || a.id - b.id),
    };
  }

  /** 這張單的雲端分支最近一個已關閉、目標是主線的 PR；沒有時 undefined。合進別的分支不算做完。 */
  async closedPull(n, owner, base) {
    const [last] = await this.gh.get(`/pulls?state=closed&head=${encodeURIComponent(`${owner}:cloud/issue-${n}`)}&base=${encodeURIComponent(base)}&sort=created&direction=desc&per_page=1`);
    return last && { number: last.number, merged: Boolean(last.merged_at), closedAt: Date.parse(last.closed_at) };
  }

  /** 最近關閉、可能還沒收尾的雲端單，附已合併的 PR 編號（沒有時 null）；已收好的不必讀全部留言。 */
  async finished({ owner, base, slim, control, now }) {
    const since = new Date(now - FEED_MS).toISOString().replace(/\.\d+Z$/, 'Z');
    const raws = await this.gh.list(`/issues?state=closed&labels=${LABELS.cloud}&since=${since}`);
    const mine = raws.filter(raw => !raw.pull_request).map(slim).filter(issue => issue.author === owner && issue.number !== control.number);
    const finished = [];
    for (const issue of mine) {
      const bodies = () => this.comments.all().filter(comment => comment.number === issue.number && this.fromCoordinator(comment)).map(({ body }) => body);
      const pending = issue.assignees.includes(owner) || [LABELS.run, LABELS.owner].some(label => issue.labels.includes(label))
        || (bodies().some(parse.dispatch) && !bodies().some(parse.done));
      if (!pending) continue;
      await this.comments.loadAll(issue.number);
      const last = bodies().some(parse.dispatch) ? await this.closedPull(issue.number, owner, base) : undefined;
      finished.push({ ...issue, merged: last && last.merged ? last.number : null });
    }
    return finished;
  }

  async pull(number, { base, mainSha }) {
    const { gh, config } = this;
    let raw = await gh.get(`/pulls/${number}`);
    // mergeable 是 GitHub 背景算的，剛推上去時是 null。總管在雲端時沒有下一個事件會叫醒它，所以等久一點。
    for (let i = 0; raw.mergeable === null && i < (config.coordinator === 'cloud' ? 15 : 3); i += 1) { await gh.sleep(2000); raw = await gh.get(`/pulls/${number}`); }
    const sha = raw.head.sha;
    // GitHub 最多給 3000 個檔，翻頁中途有人推送也可能重複或漏掉：不重複的檔數要和 changed_files 相同才算完整。
    const files = await gh.list(`/pulls/${number}/files`);
    const complete = new Set(files.map(({ filename }) => filename)).size === raw.changed_files;
    const commits = await gh.list(`/pulls/${number}/commits`);
    const { behind_by: behindBy } = await gh.get(`/compare/${mainSha}...${sha}?per_page=1`);
    const head = await treeOf(gh, (await gh.get(`/git/commits/${sha}`)).tree.sha);
    const main = await this.mainLinks(mainSha);
    const { files: protectedFiles, opaque } = classifyHits({
      files, complete: complete && main !== null, mainLinks: main ?? [],
      headModes: head && new Map([...head].map(([path, { mode }]) => [path, mode])),
    }, guardedPaths(config));
    // 改名的檔新舊路徑都算，symlink 指到的檔用每個名稱比對；清單不完整時當成什麼都可能改到。
    const touches = globs => globs.length > 0 && (!complete || files.some(file => [file.filename, file.previous_filename].some(path => path && namesOf(path, main ?? []).some(name => matchesAny(name, globs)))));
    const checks = config.checks_mode === 'github' ? await githubChecks(gh, { sha, base, workflowOnMain: path => this.onMain(path, mainSha) }) : null;
    const required = config.checks_mode === 'reviewer' ? await requiredChecks(gh, { sha, base, workflowOnMain: path => this.onMain(path, mainSha) }) : null;
    // PR 改了流程檔或檢查入口時，那些檢查跑的就是它自己改過的版本，不能單獨當證據。
    const changesChecks = touches(checkPaths(config));
    if (checks?.state === 'pass' && changesChecks) checks.state = 'untrusted';
    const read = (path, side) => this.file(path, side === 'base' ? mainSha : sha);
    const pick = field => async (...args) => { const found = await read(...args); return found && found[field]; };
    const reasons = await ownerReasons({ files, opaque, config, links: main ?? [], read: pick('text'), bytes: pick('bytes') });
    const strange = await this.strangeRuns(raw.head.ref, { mainSha, sha });
    reasons.push(...strange.map(path => ({ path, why: '這個分支執行過主線沒有、或內容不同的流程檔' })));
    return {
      number, sha, url: raw.html_url, mergeable: raw.mergeable, behindBy, checks, required, changesChecks,
      protectedFiles, protectedHits: [...opaque, ...protectedFiles], ownerReasons: reasons, labels: (raw.labels ?? []).map(({ name }) => name),
      commits: commits.map(({ sha: id, commit, parents }) => ({ sha: id, message: commit.message, merge: parents.length > 1 })),
      commitsComplete: commits.length === raw.commits,
      headAt: Date.parse(commits.find(({ sha: id }) => id === sha)?.commit.committer?.date),
      remarks: remarksOf(await gh.list(`/pulls/${number}/reviews`), await gh.list(`/pulls/${number}/comments`)),
      needsMac: touches(config.needs_mac_paths),
    };
  }

  /** 某個版本的檔案 { text, bytes, blob }；沒有時 null，太大或不是檔案時 undefined。 */
  async file(path, ref) {
    const key = `${ref}:${path}`;
    if (!this.files.has(key)) {
      const raw = await this.gh.find(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`);
      this.files.set(key, raw === null ? null : typeof raw.content !== 'string' || (raw.size > 0 && !raw.content) ? undefined : { text: decodeContent(raw), bytes: Buffer.from(raw.content, 'base64'), blob: raw.sha });
    }
    return this.files.get(key);
  }

  /**
   * 這條分支的 Actions 執行紀錄裡，用過而主線沒有、或內容不同的流程檔。
   * 和主線現在的、分支分岔點的、或 PR 最新版的內容相同都可以：最新版會經過審查與擁有者關卡，中途用過又改回去的不會。
   */
  async strangeRuns(branch, { mainSha, sha }) {
    const runs = await this.gh.list(`/actions/runs?branch=${encodeURIComponent(branch)}`, 'workflow_runs');
    const strange = new Set();
    for (const { path: raw, head_sha: at, event } of runs) {
      // GitHub 自己產生的執行沒有 repo 裡的流程檔。
      if (event === 'dynamic') continue;
      const path = raw?.split('@')[0] ?? '（不知道是哪個流程檔）';
      const key = `run:${mainSha}:${sha}:${at}:${path}`;
      if (!this.bases.has(key)) this.bases.set(key, await this.knownWorkflow(path, at, { mainSha, sha }));
      if (!this.bases.get(key)) strange.add(path);
    }
    return [...strange];
  }
  async knownWorkflow(path, at, { mainSha, sha }) {
    const used = await this.file(path, at);
    if (!used) return false;
    if (used.blob === (await this.file(path, mainSha))?.blob) return true;
    if (at === sha || used.blob === (await this.file(path, sha))?.blob) return true;
    const compared = await this.gh.find(`/compare/${mainSha}...${at}?per_page=1`);
    const fork = compared?.merge_base_commit?.sha;
    return Boolean(fork) && used.blob === (await this.file(path, fork))?.blob;
  }

  async onMain(path, mainSha) {
    if (!this.workflows.has(path)) this.workflows.set(path, Boolean(await this.gh.find(`/contents/${path}?ref=${mainSha}`)));
    return this.workflows.get(path);
  }

  /** main 上的 symlink 與它的目標；樹不完整時 null。 */
  async mainLinks(mainSha) {
    if (this.links?.sha !== mainSha) {
      const tree = await treeOf(this.gh, (await this.gh.get(`/git/commits/${mainSha}`)).tree.sha);
      const links = tree && [];
      for (const [path, { mode, sha }] of tree ?? []) {
        if (mode === '120000') links.push({ path, target: decodeContent(await this.gh.get(`/git/blobs/${sha}`)) });
      }
      this.links = { sha: mainSha, links };
    }
    return this.links.links;
  }
}
