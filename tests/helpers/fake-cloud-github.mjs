// 雲端流程測試用的假 GitHub 與假 /fire：狀態在記憶體裡，總管經 fetch 讀寫，測試扮演擁有者與雲端工作。
// 每次寫入時鐘前進 1 秒，留言先後因此固定。requests 記下總管送出的每個請求，沒實作的路徑直接丟錯。
import { createHash } from 'node:crypto';
import { main } from '../../scripts/cloud/coordinator.mjs';
import { BOT_LOGIN, CLAUDE_APP_ID, CONFIG_PATH, parseConfig, guardedPaths } from '../../scripts/cloud/lib/config.mjs';
import { GitHub } from '../../scripts/cloud/lib/github.mjs';
import { format, parse, reviewCode } from '../../scripts/cloud/lib/protocol.mjs';
import { matchesAny } from '../../scripts/cloud/lib/paths.mjs';
import { Store } from '../../scripts/cloud/lib/state.mjs';

export const REPO = 'acme/demo';
export const OWNER = 'acme';
export const CONTROL = 1;
export const SECRET = 'review-secret-value';
export const FIRE_TOKEN = 'fire-token-value';
export const FIRE_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_abc123/fire';
export const HOUR = 3600_000;
/** 雲端 session 貼的留言，GitHub 會標上這個 App；本機的 gh 貼的沒有。 */
export const VIA_CLOUD = { app: 'claude', appId: CLAUDE_APP_ID };
export const session = n => `https://claude.ai/code/session_${String(n).padStart(10, '0')}`;

const user = login => (login === BOT_LOGIN ? { login, type: 'Bot' } : { login, type: 'User' });
const encode = text => ({ content: Buffer.from(text).toString('base64'), sha: createHash('sha1').update(text).digest('hex'), size: text.length });

export class World {
  constructor(config = {}) {
    this.now = Date.parse('2026-12-28T02:00:00Z');
    this.config = {
      enabled: true, merge_mode: 'human', checks_mode: 'github', start_mode: 'label', check_command: ['bin/check'], check_timeout_minutes: 45,
      check_requires: [], allowed_skips: [], protected_paths: ['docs/agents/**', 'hooks/**'], needs_mac_paths: ['mac/**'], control_issue: CONTROL, ...config,
    };
    this.issues = new Map();
    this.pulls = new Map();
    this.comments = [];
    this.labels = new Set();
    this.requests = [];
    this.fires = [];
    this.deployments = [];
    /** commit 狀態，舊的在前。 */
    this.statuses = [];
    this.log = [];
    this.ids = 1000;
    this.shas = 0;
    this.required = ['checks'];
    /** main 上的檔案內容；測試沒寫的檔讀起來就是不存在。 */
    this.files = new Map([['.github/workflows/checks.yml', 'on: pull_request\n']]);
    this.runs = [];
    /** main 上的執行紀錄，舊的在前；主線判定用。 */
    this.mainRuns = [];
    this.mainChecks = [];
    this.mainTree = new Map([['README.md', { mode: '100644' }]]);
    this.failures = [];
    this.fireStatus = 200;
    this.random = () => (this.ids += 1).toString(16).padStart(8, '0');
    this.main = [this.commit({ message: 'init', login: 'web-flow', verified: true })];
    this.issue(CONTROL, { labels: [] });
    this.comment(CONTROL, `CLOUD_MAIN_AUDIT ${this.mainSha}`, BOT_LOGIN);
  }

  // ── 測試扮演的角色 ──
  get cloud() { return this.config.coordinator === 'cloud'; }
  /** 總管寫入時用的帳號：在雲端跑時是擁有者。 */
  get writer() { return this.cloud ? OWNER : BOT_LOGIN; }
  get mainSha() { return this.main.at(-1).sha; }
  tick(ms = 1000) { this.now += ms; return this.now; }
  sha() { this.shas += 1; return this.shas.toString(16).padStart(40, '0'); }
  commit({ message, login = OWNER, verified = false, parents = [], sha = this.sha() }) {
    return { sha, parents: parents.map(parent => ({ sha: parent })), committer: { login }, commit: { message, tree: { sha }, verification: { verified } } };
  }
  issue(n, { labels = ['cloud', 'ready-for-agent'], author = OWNER, assignees = [], title = `第 ${n} 張`, children = 0, blocked = 0 } = {}) {
    this.issues.set(n, { number: n, title, author, labels: new Set(labels), assignees: new Set(assignees), state: 'open', created: this.tick(), children, blocked });
    return n;
  }
  comment(n, body, login = OWNER, extra = {}) {
    const entry = { id: this.ids += 1, issue: n, login, body, at: this.tick(), ...extra };
    this.comments.push(entry);
    return entry;
  }
  /** 雲端 session 貼的留言。 */
  say(n, body, login = OWNER) { return this.comment(n, body, login, VIA_CLOUD); }
  labelsOf(n) { return [...this.issues.get(n).labels].sort(); }
  bodies(n) { return this.comments.filter(comment => comment.issue === n).map(({ body }) => body); }
  dispatches() { return this.comments.filter(({ login }) => login === this.writer).map(({ body }) => parse.dispatch(body)).filter(Boolean); }
  settledIds() { return new Set(this.comments.map(({ body }) => parse.settled(body)?.id).filter(Boolean)); }
  active() { const settled = this.settledIds(); return this.dispatches().filter(({ id }) => !settled.has(id)); }
  outcomes() { return this.comments.map(({ body }) => parse.settled(body)).filter(Boolean).map(({ outcome, reason }) => `${outcome} ${reason}`); }
  request(n) { return this.comments.filter(({ issue, login }) => issue === n && login === this.writer).map(({ body }) => parse.request(body)).findLast(Boolean); }
  merges() { return this.requests.filter(({ method, path }) => method === 'PUT' && /\/merge$/.test(path)); }

  ack(d, who) { return this.say(d.issue, format.ack(d.id, session(who))); }
  result(d, who, outcome, { sha, body = '內文' } = {}) { return this.say(d.issue, `${format.result(d.id, outcome, session(who), sha)}\n\n${body}\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_`); }

  /** 某個版本的檔案內容，沒有時 undefined。PR 沒寫到的檔和 main 相同；texts 裡是 null 的表示刪掉了。 */
  textAt(path, ref) {
    const texts = [...this.pulls.values()].map(pr => pr.versions.get(ref)).find(Boolean);
    return texts?.has(path) ? texts.get(path) ?? undefined : this.files.get(path);
  }

  /** 推一個新版本到 cloud/issue-<n>，沒有 PR 時開一個；files 預設是一個一般檔案，texts 是這一版的檔案內容（路徑 → 內容）。 */
  push(n, who, { files, message = 'feat: x', trailer = `Claude-Session: ${session(who)}`, head = {}, tree = [], texts = {}, ...fields } = {}) {
    let pr = [...this.pulls.values()].find(item => item.issue === n && item.state === 'open');
    if (!pr) { pr = { number: 100 + this.pulls.size, issue: n, state: 'open', commits: [], ref: `cloud/issue-${n}`, headRepo: REPO, author: OWNER, mergeable: true, draft: false, labels: new Set(), versions: new Map() }; this.pulls.set(pr.number, pr); }
    const commit = this.commit({ message: trailer ? `${message}\n\n${trailer}` : message });
    pr.commits.push(commit);
    pr.sha = commit.sha;
    pr.versions.set(pr.sha, new Map(Object.entries(texts)));
    pr.files = files ?? [{ filename: 'src/a.mjs' }];
    pr.tree = new Map([...pr.files.map(({ filename }) => [filename, { mode: '100644' }]), ...tree]);
    pr.base = this.mainSha;
    pr.checks = [];
    Object.assign(pr, head, fields);
    this.tick();
    return pr;
  }
  /** 不是雲端流程開的 PR。 */
  otherPull(number = 900) {
    const pr = { number, issue: number, state: 'open', sha: this.sha(), files: [], commits: [], ref: 'x', headRepo: REPO, author: OWNER, labels: new Set(), versions: new Map() };
    Object.assign(pr, { base: this.mainSha, versions: new Map([[pr.sha, new Map()]]) });
    this.pulls.set(number, pr);
    return pr;
  }
  /** 檢查結果；預設是主線流程檔跑出來的 pull_request job。 */
  check(pr, conclusion = 'success', { name = 'checks', path = '.github/workflows/checks.yml', event = 'pull_request', sha = pr.sha, runSha = sha, job = true } = {}) {
    const id = this.ids += 1;
    pr.checks.push({ id, name, status: conclusion ? 'completed' : 'in_progress', conclusion: conclusion ?? null, started_at: new Date(this.now).toISOString(), html_url: `https://github.com/${REPO}/runs/${id}` });
    this.runs.push({ id, sha, runSha, conclusion, path, event, job, branch: pr.ref });
  }
  review(d, who, verdict, { code, check, sha = d.sha, login = OWNER, on = d.pr, gates = this.gates(d.pr) } = {}) {
    const given = code === undefined && this.config.start_mode === 'api' ? reviewCode(SECRET, { repo: REPO, pr: d.pr, sha: d.sha, verdict }) : code;
    return this.say(on, `## 審查結論\n\n${format.review(d.id, sha, verdict, session(who), given)}\n\n${gates}\n\n看過了。\n\n## 檢查結果\n\n${check ?? '這次沒有跑完整檢查。'}`, login);
  }
  /** 審查的固定欄位：預設都是「沒有放寬」；files 蓋掉個別檔案的判定。 */
  gates(pr, { owner = 'none', files = {} } = {}) {
    const globs = guardedPaths(parseConfig(JSON.stringify(this.config)).config);
    const paths = [...new Set((this.pulls.get(pr)?.files ?? []).flatMap(file => [file.previous_filename, file.filename]).filter(path => path && matchesAny(path, globs)))];
    return [format.ownerGate(owner, '看過整個差異'), ...paths.map(path => format.fileGate(path, files[path] ?? 'none', '條件不變'))].join('\n');
  }
  passLine(sha, fields = {}) {
    const at = new Date(this.now).toISOString();
    return format.check({ sha, result: 'pass', exit: 0, start: at, end: at, log: 'a'.repeat(64), line: 'CHECK_PASS abc 1s', ...fields });
  }
  answer(n, option, { id = this.request(n).id, login = OWNER, app } = {}) { this.comment(n, `CLOUD_ANSWER ${id} ${option}\n\n說明`, login, { app }); }
  /** 擁有者直接按合併：PR 內文的 `Closes #<n>` 讓 GitHub 當場關單。 */
  landAndClose(pr) { this.land(pr); this.issues.get(pr.issue).state = 'closed'; }
  /** 本機的 issue-pool.mjs claim：擁有者帳號留認領，再指派給自己。 */
  claimLocally(n) { this.comment(n, '認領：m-0a1b2c／5e55'); this.issues.get(n).assignees.add(OWNER); }
  /** 擁有者（或別人）在 main 上放一個 commit。merged：true 時是合格的 PR 合併。 */
  land(pr, { by = OWNER, login = 'web-flow', verified = true, merged = true, second = pr?.sha } = {}) {
    const commit = this.commit({ message: 'merge', login, verified, parents: [this.mainSha, ...(second ? [second] : [])] });
    this.main.push(commit);
    if (pr && merged) Object.assign(pr, { state: 'closed', merged: true, mergedBy: by, mergeSha: commit.sha, closedAt: this.tick() });
    return commit;
  }

  // ── 總管 ──
  env() { return { GITHUB_TOKEN: 'gh-token-value', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '4242', ...(this.config.start_mode === 'api' ? { CLOUD_FIRE_URL: FIRE_URL, CLOUD_FIRE_TOKEN: FIRE_TOKEN, CLOUD_REVIEW_SECRET: SECRET } : {}), ...this.extraEnv }; }
  async run(command = this.cloud ? 'tick' : 'run', ...flags) {
    this.tick();
    if (this.cloud) return this.runInCloud([command, ...flags]);
    return main([command], this.env(), { fetch: (url, init) => this.fetch(url, init), log: line => this.log.push(line), now: () => this.now, random: () => this.random(), sleep: async () => {} });
  }

  /** 在雲端 session 裡跑：role 是這個 session 接手的派工，lock 是假的鎖（真的鎖見 cloud-lock.test.mjs）。 */
  runInCloud(argv) {
    this.lock ??= { held: false, log: [], acquire() { if (this.busy) return false; this.held = true; this.log.push('acquire'); return true; }, renew() { return this.held && !this.lost?.(); }, release() { this.held = false; this.log.push('release'); } };
    return main(argv, { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_0000000099' }, { repo: REPO, cloudFetch: (url, init) => this.fetch(url, init), lock: this.lock, role: () => this.role ?? null, log: line => this.log.push(line), now: () => this.now, random: () => this.random(), sleep: async ms => { this.slept = (this.slept ?? 0) + ms; await this.onSleep?.(ms); } });
  }

  /** 流程檔的三個 job：總管、有 PR 等合併時的合併 job、之後再跑一輪總管。 */
  async cycle() {
    const code = await this.run();
    if (this.log.at(-1) !== 'MERGE_PENDING') return code;
    return Math.max(code, await this.run('merge'), await this.run());
  }

  /** 目前的完整狀態，給直接測 decide 與 mergeGate 的測試。 */
  state() { return new Store({ gh: new GitHub({ token: 't', repo: REPO, fetch: (url, init) => this.fetch(url, init), sleep: async () => {} }), config: parseConfig(JSON.stringify(this.config)).config, now: () => this.now }).load(); }

  async fetch(url, { method = 'GET', body, headers } = {}) {
    const data = body ? JSON.parse(body) : undefined;
    if (url === FIRE_URL) {
      this.fires.push({ text: data.text, headers });
      if (this.fireStatus === 'network') throw new TypeError('fetch failed');
      return this.reply(this.fireStatus, { type: 'routine_fire' });
    }
    const prefix = `https://api.github.com/repos/${REPO}`;
    if (!url.startsWith(prefix)) throw new Error(`假 GitHub 不認得 ${url}`);
    const { pathname, searchParams } = new URL(url);
    const path = decodeURIComponent(pathname.slice(`/repos/${REPO}`.length));
    this.requests.push({ method, path, body: data });
    if (method !== 'GET') this.tick();
    const failure = this.failures.find(item => item.method === method && item.path.test(path));
    if (failure) return this.reply(failure.status, {});
    const result = await this.route(method, path, searchParams, data);
    if (result === undefined) return this.reply(404, {});
    return this.reply(method === 'DELETE' ? 204 : 200, result);
  }
  reply(status, data) { return { ok: status < 300, status, json: async () => structuredClone(data) }; }

  route(method, path, query, data) {
    const at = pattern => path.match(pattern);
    const page = list => list.slice((Number(query.get('page') ?? 1) - 1) * 100, Number(query.get('page') ?? 1) * 100);
    const iso = ms => new Date(ms).toISOString();
    const issueOf = n => { const i = this.issues.get(Number(n)); return i && { number: i.number, title: i.title, user: user(i.author), labels: [...i.labels].map(name => ({ name })), assignees: [...i.assignees].map(login => ({ login })), state: i.state, created_at: iso(i.created), html_url: `https://github.com/${REPO}/issues/${i.number}`, sub_issues_summary: { total: i.children }, issue_dependencies_summary: { blocked_by: i.blocked } }; };
    const commentOf = c => ({ id: c.id, issue_url: `https://api.github.com/repos/${REPO}/issues/${c.issue}`, user: user(c.login), body: c.body, created_at: iso(c.at), updated_at: iso(c.edited ?? c.at), html_url: `https://github.com/${REPO}/issues/${c.issue}#issuecomment-${c.id}`, performed_via_github_app: c.app ? { slug: c.app, id: c.appId } : null });
    const pullOf = p => p && ({ number: p.number, state: p.state, draft: p.draft, user: user(p.author), html_url: `https://github.com/${REPO}/pull/${p.number}`, head: { ref: p.ref, sha: p.sha, repo: p.headRepo ? { full_name: p.headRepo } : null }, base: { ref: p.target ?? 'main' }, labels: [...p.labels].map(name => ({ name })), mergeable: p.mergeable, changed_files: p.changedFiles ?? p.files.length, commits: p.commits.length, merged_at: p.merged ? iso(p.closedAt) : null, closed_at: p.closedAt ? iso(p.closedAt) : null, merged_by: p.mergedBy ? user(p.mergedBy) : null, merge_commit_sha: p.mergeSha ?? null });
    let m;
    if (method === 'GET') {
      if (path === '') return { default_branch: 'main' };
      if (path === `/contents/${CONFIG_PATH}`) return this.configText === null ? undefined : encode(this.configText ?? JSON.stringify(this.config));
      if ((m = at(/^\/contents\/(.+)$/))) { const text = this.textAt(m[1], query.get('ref')); return text === undefined ? undefined : encode(text); }
      if (path === '/branches/main') return { commit: { sha: this.mainSha }, protection: { required_status_checks: { contexts: this.required } } };
      if (path === '/issues') return page([...this.issues.keys()].map(issueOf).filter(issue => issue.state === query.get('state') && query.get('labels').split(',').every(wanted => issue.labels.some(({ name }) => name === wanted))));
      if (path === '/issues/comments') return page(this.comments.filter(({ at: time, edited }) => (edited ?? time) >= Date.parse(query.get('since'))).map(commentOf));
      if ((m = at(/^\/issues\/(\d+)\/comments$/))) return page(this.comments.filter(({ issue }) => issue === Number(m[1])).map(commentOf));
      if ((m = at(/^\/issues\/(\d+)$/))) return issueOf(m[1]);
      if ((m = at(/^\/labels\/(.+)$/))) return this.labels.has(m[1]) ? {} : undefined;
      if (path === '/pulls') {
        const list = [...this.pulls.values()].filter(p => p.state === query.get('state') && (!query.get('head') || `${OWNER}:${p.ref}` === query.get('head')) && (!query.get('base') || (p.target ?? 'main') === query.get('base')));
        return page(query.get('direction') === 'desc' ? list.reverse() : list).map(pullOf);
      }
      if ((m = at(/^\/pulls\/(\d+)$/))) return pullOf(this.pulls.get(Number(m[1])));
      if ((m = at(/^\/pulls\/(\d+)\/files$/))) return page(this.pulls.get(Number(m[1])).files);
      if ((m = at(/^\/pulls\/(\d+)\/commits$/))) return page(this.pulls.get(Number(m[1])).commits);
      if ((m = at(/^\/compare\/(\w+)\.\.\.(\w+)$/))) {
        const [from, to] = [m[1], m[2]].map(sha => this.main.findIndex(commit => commit.sha === sha));
        if (to < 0) { const pr = [...this.pulls.values()].find(({ versions }) => versions.has(m[2])); return { behind_by: this.main.length - 1 - this.main.findIndex(commit => commit.sha === pr.base), merge_base_commit: { sha: pr.base } }; }
        const commits = from < 0 ? [] : this.main.slice(from + 1, to + 1);
        return { status: from < 0 ? 'diverged' : 'ahead', total_commits: commits.length, commits: page(commits) };
      }
      if ((m = at(/^\/git\/commits\/(\w+)$/))) return { tree: { sha: this.trees?.get(m[1]) ?? m[1] } };
      if ((m = at(/^\/git\/trees\/(\w+)$/))) {
        const pr = [...this.pulls.values()].find(({ sha }) => sha === m[1]);
        const tree = pr ? pr.tree : this.mainTree;
        return { truncated: Boolean(pr?.truncated), tree: [...tree].map(([name, { mode, target }]) => ({ path: name, mode, sha: target ? Buffer.from(target).toString('hex') : 'f' })) };
      }
      if ((m = at(/^\/git\/blobs\/(\w+)$/))) return encode(Buffer.from(m[1], 'hex').toString());
      if ((m = at(/^\/commits\/(\w+)\/check-runs$/))) { const pr = [...this.pulls.values()].find(({ sha }) => sha === m[1]); return { check_runs: page(pr?.checks ?? (m[1] === this.mainSha ? this.mainChecks : [])) }; }
      if ((m = at(/^\/commits\/(\w+)\/statuses$/))) return page(this.statuses.filter(({ sha }) => sha === m[1]).toReversed());
      if ((m = at(/^\/commits\/(\w+)\/pulls$/))) return [...this.pulls.values()].filter(pr => pr.mergeSha === m[1] || (pr.merged && pr.sha === m[1])).map(pullOf);
      if ((m = at(/^\/actions\/jobs\/(\d+)$/))) { const run = this.runs.find(({ id }) => id === Number(m[1])); return run?.job ? { head_sha: run.sha, conclusion: run.conclusion, run_id: run.id, ...(run.steps ? { steps: run.steps } : {}) } : undefined; }
      if (path === '/actions/runs' && query.has('head_sha')) return { workflow_runs: page(this.mainRuns.filter(({ head_sha: sha }) => sha === query.get('head_sha'))) };
      if (path === '/actions/workflows') return { workflows: page([...new Set(this.mainRuns.map(({ workflow_id: id }) => id))].map(id => ({ id, path: `.github/workflows/${id}.yml` }))) };
      if ((m = at(/^\/actions\/workflows\/(\w+)\/runs$/))) return { workflow_runs: page(this.mainRuns.filter(({ workflow_id: id }) => id === m[1]).toReversed()) };
      if ((m = at(/^\/actions\/runs\/(\d+)\/jobs$/))) { const run = this.mainRuns.find(({ id }) => id === Number(m[1])); return { jobs: page(query.get('filter') === 'all' ? [...(run.earlier ?? []), ...run.jobs] : run.jobs) }; }
      if (path === '/actions/runs') return { workflow_runs: page(this.runs.filter(({ branch }) => branch === query.get('branch')).map(run => ({ path: run.path, head_sha: run.runSha, event: run.event }))) };
      if ((m = at(/^\/actions\/runs\/(\d+)$/))) { const run = this.runs.find(({ id }) => id === Number(m[1])); return { path: run.path, event: run.event, head_sha: run.runSha, head_repository: { full_name: REPO } }; }
    }
    if (method === 'POST') {
      if ((m = at(/^\/statuses\/(\w+)$/))) { this.statuses.push({ sha: m[1], created_at: iso(this.now), ...data }); return {}; }
      if (path === '/labels') { this.labels.add(data.name); return {}; }
      if (path === '/issues') { const n = 500 + this.issues.size; this.issue(n, { labels: data.labels, title: data.title, author: this.writer }); return { number: n }; }
      if (path === '/deployments') { this.deployments.push({ ...data, labels: [...this.issues.values()].filter(issue => issue.labels.has('needs-owner')).map(({ number }) => number) }); return { id: this.deployments.length }; }
      if ((m = at(/^\/deployments\/(\d+)\/statuses$/))) { this.deployments[m[1] - 1].status = data.state; return {}; }
      if ((m = at(/^\/issues\/(\d+)\/comments$/))) { const entry = this.comment(Number(m[1]), data.body, this.writer); this.onComment?.(entry); return commentOf(entry); }
      if ((m = at(/^\/issues\/(\d+)\/labels$/))) { for (const label of data.labels) (this.issues.get(Number(m[1])) ?? this.pulls.get(Number(m[1]))).labels.add(label); return []; }
      if ((m = at(/^\/issues\/(\d+)\/assignees$/))) { for (const login of data.assignees) this.issues.get(Number(m[1])).assignees.add(login); return {}; }
    }
    if (method === 'PATCH') {
      if ((m = at(/^\/issues\/comments\/(\d+)$/))) { const entry = this.comments.find(({ id }) => id === Number(m[1])); entry.body = data.body; entry.edited = this.now; return commentOf(entry); }
      if ((m = at(/^\/issues\/(\d+)$/))) { this.issues.get(Number(m[1])).state = data.state; return issueOf(m[1]); }
    }
    if (method === 'DELETE') {
      if ((m = at(/^\/issues\/comments\/(\d+)$/))) { this.comments = this.comments.filter(({ id }) => id !== Number(m[1])); return {}; }
      if ((m = at(/^\/issues\/(\d+)\/labels\/(.+)$/))) return (this.issues.get(Number(m[1])) ?? this.pulls.get(Number(m[1]))).labels.delete(m[2]) ? {} : undefined;
      if ((m = at(/^\/issues\/(\d+)\/assignees$/))) { for (const login of data.assignees) this.issues.get(Number(m[1])).assignees.delete(login); return {}; }
    }
    if (method === 'PUT' && (m = at(/^\/pulls\/(\d+)\/merge$/))) {
      const pr = this.pulls.get(Number(m[1]));
      if (pr.sha !== data.sha) throw new Error('合併的 SHA 不是 PR head');
      this.land(pr, { by: this.writer });
      return { merged: true };
    }
    throw new Error(`假 GitHub 沒有實作 ${method} ${path}`);
  }

  // ── 走到某個階段的捷徑 ──
  /** 派出實作、開好 PR、檢查通過、實作回報；回傳 PR。之後再跑一次總管就會派審查。 */
  async implement(n, { who = 1, conclusion = 'success', ...push } = {}) {
    await this.run();
    const d = this.active().find(({ issue, role }) => issue === n && role === 'work');
    if (!d) throw new Error(`沒有派出 #${n} 的實作：${this.log.slice(-5).join(' | ')}`);
    this.ack(d, who);
    const pr = this.push(n, who, push);
    if (conclusion !== 'none') this.check(pr, conclusion);
    this.result(d, who, 'done', { sha: pr.sha });
    return pr;
  }
  /** 派出審查並接手；回傳派工。 */
  async startReview(n, who = 2) {
    await this.run();
    const d = this.active().find(({ issue, role }) => issue === n && role === 'review');
    if (!d) throw new Error(`沒有派出 #${n} 的審查：${this.log.slice(-5).join(' | ')}`);
    this.ack(d, who);
    return d;
  }
}
export const auto = { merge_mode: 'auto', start_mode: 'api' };
