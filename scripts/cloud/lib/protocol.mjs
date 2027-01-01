// 總管與雲端工作在 GitHub 留言裡交換的固定格式。只認整行開頭的格式：引用（`> `）與散文裡提到的不算。
// 總管（github-actions[bot]）寫：
//   CLOUD_DISPATCH <d-…> role=<refine|work|review|retro|merge|check|main> issue=<n> pr=<n|-> sha=<sha|-> mode=<new|fix|update|short|drill|-> protected=<yes|no>
//   CLOUD_SETTLED <d-…> <ok|owner|failed|lost|cancelled> <原因代碼>
//   CLOUD_OWNER_REQUEST <r-…> kind=<merge|decision|stop> sha=<sha|-> options=<a,b> state=<open|void> [gen=<n>]（作廢後重問時 gen 加 1，代號跟著換）
//   CLOUD_ANSWERED <r-…> <選項> kind=<…> sha=<…>
//   CLOUD_RETRO_REQUEST <run 編號> state=<open|empty>（擁有者手動要求回顧；之後有一次回顧完成就算做到，沒有候選時改成 empty）
//   CLOUD_MERGE pr=<n> sha=<sha> work=<d-…> work_session=<連結> review=<d-…> review_session=<連結>（留在 PR；合併之前寫，事後核對用）
//   CLOUD_READY pr=<n> sha=<sha> work=… work_session=… review=… review_session=… by=<auto|owner> state=<open|void>（留在 PR；可以合併，等外部工具）
//   CLOUD_TICK <d-…> session=<連結> state=<started|done|busy> actions=<n> requests=<n> seconds=<n>（總管在雲端定時執行一次，算進每日上限；busy 是拿不到鎖，什麼都沒做）
//   CLOUD_MAIN_ISSUE <d-…> issue=<n>（留在總開關；這次主線檢查的狀況已經寫在那張單）
//   CLOUD_DONE pr=<n>、CLOUD_MAC issue=<n>、CLOUD_AUDIT_BAD <sha>、CLOUD_MAIN_AUDIT <sha>
//   認領：cloud／issue-<n>、釋放：cloud／issue-<n>（ADR 0003 的認領格式，整則只有這一行）
// 雲端工作（用擁有者的帳號）寫：
//   已接手 <d-…> session=<連結>
//   CLOUD_RESULT <d-…> <done|owner|blocked> session=<連結> [sha=<sha>]
//   CLOUD_REVIEW <d-…> <sha> <pass|fix> session=<連結> [code=<代碼>]（留在 PR）
//   owner_gate: <none|needed|unsure> <理由>、file_gate: <none|loosened|unsure> "<保護檔案>" <理由>（和 CLOUD_REVIEW 同一則；通過時一定要有）
//   CLOUD_CHECKED <d-…> <sha> session=<連結>（留在 PR；只跑檢查的工作貼的，和 CLOUD_CHECK 同一則）
//   CLOUD_MAIN_CHECK <d-…> <sha> mode=<daily|drill> session=<連結>（留在總開關；每日主線檢查的結果，和 CLOUD_CHECK 同一則；drill 是演練，result 一律 drill-…）
//   CLOUD_CHECK_RETRY <sha>（留在 PR；叫醒寫狀態的流程檔：結果貼了但狀態沒寫上去，或已經通過又要重跑時留一則，本身不是證據）
//   CLOUD_USAGE <d-…> role=<角色|tick> model=<模型> input=<n> cache_read=<n> cache_write=<n> output=<n>（和 CLOUD_RESULT、CLOUD_REVIEW、CLOUD_TICK 同一則，每個模型一行；讀不到時五個值都是 unknown。只給人和外部工具看，總管不讀）
//   CLOUD_CHECK sha=<sha> result=<pass|…> exit=<n|-> start=<ISO> end=<ISO> log_sha256=<hex|-> line=<CHECK_PASS 原文|->
// 擁有者回答：CLOUD_ANSWER <r-…> <選項>
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BOT_LOGIN, CLAUDE_APP_ID, LIMITS } from './config.mjs';

export const ROLES = ['refine', 'work', 'review', 'retro', 'merge', 'check', 'main'];
/** 派工寫在總開關 Issue、不認領任何單的角色。 */
export const ON_CONTROL = ['retro', 'check', 'main'];
const DISPATCH_ID = 'd-\\d{8}-[0-9a-f]{8}';
const REQUEST_ID = 'r-[0-9a-f]{12}';
const SHA = '[0-9a-f]{40}';
const SESSION = 'https://claude\\.ai/code/session_[A-Za-z0-9]{8,64}';
export const isSha = value => new RegExp(`^${SHA}$`).test(value ?? '');
export const isSession = value => new RegExp(`^${SESSION}$`).test(value ?? '');
export const isDispatchId = value => new RegExp(`^${DISPATCH_ID}$`).test(value ?? '');

export const newDispatchId = (now, random = randomBytes(4).toString('hex')) => `d-${new Date(now + 8 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '')}-${random}`;
/** 出處欄位：實作與審查的派工代號和 session。 */
const origin = o => `work=${o.work} work_session=${o.workSession} review=${o.review} review_session=${o.reviewSession}`;
export const requestId = parts => `r-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12)}`;

export const isBot = comment => comment.login === BOT_LOGIN && comment.type === 'Bot';
/**
 * 是不是總管寫的。總管在 Actions 時只認 github-actions[bot]；在 Claude 雲端時它用擁有者的帳號寫，和雲端工作分不開，
 * 所以那時擁有者帳號寫的總管格式都算（限制見 docs/cloud-flow.md）。
 */
export const isCoordinator = (comment, { owner, coordinator }) => isBot(comment) || (coordinator === 'cloud' && isOwner(comment, owner));
/** 演練的派工只由擁有者在本機申請：雲端 session 寫的不算數。其他派工不看。 */
export const drillAllowed = (d, comment) => d.mode !== 'drill' || (d.role === 'main' && comment.type === 'User' && comment.appId !== CLAUDE_APP_ID);
export const isOwner = (comment, owner) => comment.login === owner && comment.type === 'User';
/** 是不是雲端 session 貼的：擁有者帳號，而且 GitHub 標了 Claude App。讀不到標記就不算。擋得了本機，擋不了另一個雲端 session 存心造假。 */
export const isCloudSession = (comment, owner) => isOwner(comment, owner) && comment.appId === CLAUDE_APP_ID;
/** 雲端工作的回報（接手、結果、審查）算不算數；總管、session.mjs、main-verdict.mjs 與寫狀態的步驟都用這一支。`api` 模式的來源另外靠審查代碼核對，不看標記。 */
export const isWorker = (comment, { owner, startMode }) => (startMode === 'api' ? isOwner(comment, owner) : isCloudSession(comment, owner));

/** body 裡符合的整行（容許行尾空白）；回傳每個 match。 */
const lines = (body, source) => [...(body ?? '').replaceAll('\r', '').matchAll(new RegExp(`^${source}[ \\t]*$`, 'gm'))];
const single = (body, source) => { const found = lines(body, source); return found.length === 1 ? found[0] : undefined; };
const orNull = value => (value === '-' ? null : value);

export const format = {
  dispatch: d => `CLOUD_DISPATCH ${d.id} role=${d.role} issue=${d.issue} pr=${d.pr ?? '-'} sha=${d.sha ?? '-'} mode=${d.mode ?? '-'} protected=${d.protected ? 'yes' : 'no'}`,
  /** 審查派工列出的保護檔案，每檔一行，附在派工留言後面。 */
  protectedFile: path => `- 保護檔案 \`${JSON.stringify(path)}\``,
  settled: (id, outcome, reason) => `CLOUD_SETTLED ${id} ${outcome} ${reason}`,
  request: r => `CLOUD_OWNER_REQUEST ${r.id} kind=${r.kind} sha=${r.sha ?? '-'} options=${r.options.join(',')} state=${r.state ?? 'open'}${r.gen ? ` gen=${r.gen}` : ''}`,
  answered: (r, option) => `CLOUD_ANSWERED ${r.id} ${option} kind=${r.kind} sha=${r.sha ?? '-'}`,
  retroRequest: (run, state = 'open') => `CLOUD_RETRO_REQUEST ${run} state=${state}`,
  merge: m => `CLOUD_MERGE pr=${m.pr} sha=${m.sha} ${origin(m)}`,
  ready: m => `CLOUD_READY pr=${m.pr} sha=${m.sha} ${origin(m)} by=${m.by} state=${m.state ?? 'open'}`,
  tick: t => `CLOUD_TICK ${t.id} session=${t.session} state=${t.state} actions=${t.actions ?? 0} requests=${t.requests ?? 0} seconds=${t.seconds ?? 0}`,
  usage: u => `CLOUD_USAGE ${u.id} role=${u.role} model=${u.model ?? 'unknown'} input=${u.input ?? 'unknown'} cache_read=${u.cacheRead ?? 'unknown'} cache_write=${u.cacheWrite ?? 'unknown'} output=${u.output ?? 'unknown'}`,
  ownerGate: (verdict, reason) => `owner_gate: ${verdict} ${reason}`,
  fileGate: (path, verdict, reason) => `file_gate: ${verdict} ${JSON.stringify(path)} ${reason}`,
  claim: n => `認領：cloud／issue-${n}`,
  release: n => `釋放：cloud／issue-${n}`,
  ack: (id, session) => `已接手 ${id} session=${session}`,
  result: (id, outcome, session, sha) => `CLOUD_RESULT ${id} ${outcome} session=${session}${sha ? ` sha=${sha}` : ''}`,
  review: (id, sha, verdict, session, code) => `CLOUD_REVIEW ${id} ${sha} ${verdict} session=${session}${code ? ` code=${code}` : ''}`,
  checked: (id, sha, session) => `CLOUD_CHECKED ${id} ${sha} session=${session}`,
  mainChecked: (id, sha, { drill, session }) => `CLOUD_MAIN_CHECK ${id} ${sha} mode=${drill ? 'drill' : 'daily'} session=${session}`,
  mainIssue: (id, issue) => `CLOUD_MAIN_ISSUE ${id} issue=${issue}`,
  checkRetry: sha => `CLOUD_CHECK_RETRY ${sha}`,
  check: c => `CLOUD_CHECK sha=${c.sha} result=${c.result} exit=${c.exit ?? '-'} start=${c.start} end=${c.end} log_sha256=${c.log ?? '-'} line=${c.line ?? '-'}`,
};

export const parse = {
  dispatch(body) {
    const m = single(body, `CLOUD_DISPATCH (${DISPATCH_ID}) role=(${ROLES.join('|')}) issue=(\\d+) pr=(\\d+|-) sha=(${SHA}|-) mode=(new|fix|update|short|drill|-) protected=(yes|no)`);
    return m && { id: m[1], role: m[2], issue: Number(m[3]), pr: m[4] === '-' ? null : Number(m[4]), sha: orNull(m[5]), mode: orNull(m[6]), protected: m[7] === 'yes' };
  },
  protectedFiles: body => lines(body, '- 保護檔案 `("(?:[^"\\\\]|\\\\.)*")`').map(m => JSON.parse(m[1])),
  settled(body) {
    const m = single(body, `CLOUD_SETTLED (${DISPATCH_ID}) (ok|owner|failed|lost|cancelled) ([\\w-]+)`);
    return m && { id: m[1], outcome: m[2], reason: m[3] };
  },
  request(body) {
    const m = single(body, `CLOUD_OWNER_REQUEST (${REQUEST_ID}) kind=(merge|decision|stop) sha=(${SHA}|-) options=([\\w,-]+) state=(open|void)(?: gen=(\\d+))?`);
    return m && { id: m[1], kind: m[2], sha: orNull(m[3]), options: m[4].split(','), state: m[5], gen: Number(m[6] ?? 0) };
  },
  answered(body) {
    const m = single(body, `CLOUD_ANSWERED (${REQUEST_ID}) ([\\w-]+) kind=(merge|decision|stop) sha=(${SHA}|-)`);
    return m && { id: m[1], option: m[2], kind: m[3], sha: orNull(m[4]) };
  },
  answer(body) {
    const m = single(body, `CLOUD_ANSWER (${REQUEST_ID}) ([\\w-]+)`);
    return m && { id: m[1], option: m[2] };
  },
  ack(body) {
    const m = single(body, `已接手 (${DISPATCH_ID}) session=(${SESSION})`);
    return m && { id: m[1], session: m[2] };
  },
  result(body) {
    const m = single(body, `CLOUD_RESULT (${DISPATCH_ID}) (done|owner|blocked) session=(${SESSION})(?: sha=(${SHA}))?`);
    return m && { id: m[1], outcome: m[2], session: m[3], sha: m[4] ?? null };
  },
  /** 一則留言裡有兩行以上的結論（例如同時寫通過與要修正）就不成立。 */
  review(body) {
    const m = single(body, `CLOUD_REVIEW (${DISPATCH_ID}) (${SHA}) (pass|fix) session=(${SESSION})(?: code=([0-9a-f]{64}))?`);
    return m && { id: m[1], sha: m[2], verdict: m[3], session: m[4], code: m[5] ?? null };
  },
  /** 同一則寫了兩行以上結論時，裡面提到的派工代號；正常的一則是空陣列。那次派工的「通過」都不算。 */
  reviewClash(body) {
    const found = (body ?? '').match(/^CLOUD_REVIEW\b.*$/gm) ?? [];
    return found.length < 2 ? [] : found.flatMap(line => line.match(new RegExp(DISPATCH_ID, 'g')) ?? []);
  },
  checked(body) {
    const m = single(body, `CLOUD_CHECKED (${DISPATCH_ID}) (${SHA}) session=(${SESSION})`);
    return m && { id: m[1], sha: m[2], session: m[3] };
  },
  /** 每日主線檢查的結果，check 是同一則裡的 CLOUD_CHECK，沒有時 undefined。 */
  mainChecked(body) {
    const m = single(body, `CLOUD_MAIN_CHECK (${DISPATCH_ID}) (${SHA}) mode=(daily|drill) session=(${SESSION})`);
    return m && { id: m[1], sha: m[2], drill: m[3] === 'drill', session: m[4], check: parse.check(body) };
  },
  mainIssue(body) { const m = single(body, `CLOUD_MAIN_ISSUE (${DISPATCH_ID}) issue=(\\d+)`); return m && { id: m[1], issue: Number(m[2]) }; },
  check(body) {
    const m = single(body, `(CLOUD_CHECK sha=(${SHA}) result=([\\w-]+) exit=(\\d+|-) start=(\\S+) end=(\\S+) log_sha256=([0-9a-f]{64}|-) line=(.*\\S))`);
    return m && { raw: m[1], sha: m[2], result: m[3], exit: m[4] === '-' ? null : Number(m[4]), start: Date.parse(m[5]), end: Date.parse(m[6]), log: orNull(m[7]), line: orNull(m[8]) };
  },
  retroRequest(body) { const m = single(body, 'CLOUD_RETRO_REQUEST (\\d+) state=(open|empty)'); return m && { run: m[1], state: m[2] }; },
  marker: (body, name) => single(body, `${name} (${SHA})`)?.[1],
  /** 出處欄位少了也認得（第一版的格式沒有）；要用出處的地方自己確認有 review。 */
  merge(body) {
    const m = single(body, `CLOUD_MERGE pr=(\\d+) sha=(${SHA})(?: work=(${DISPATCH_ID}) work_session=(${SESSION}) review=(${DISPATCH_ID}) review_session=(${SESSION}))?(?: .*)?`);
    return m && { pr: Number(m[1]), sha: m[2], ...(m[3] ? { work: m[3], workSession: m[4], review: m[5], reviewSession: m[6] } : {}) };
  },
  ready(body) {
    const m = single(body, `CLOUD_READY pr=(\\d+) sha=(${SHA}) work=(${DISPATCH_ID}) work_session=(${SESSION}) review=(${DISPATCH_ID}) review_session=(${SESSION}) by=(auto|owner) state=(open|void)`);
    return m && { pr: Number(m[1]), sha: m[2], work: m[3], workSession: m[4], review: m[5], reviewSession: m[6], by: m[7], state: m[8] };
  },
  ownerGate(body) { const m = single(body, 'owner_gate: (none|needed|unsure) (\\S.*)'); return m && { verdict: m[1], reason: m[2].trimEnd() }; },
  fileGates: body => lines(body, 'file_gate: (none|loosened|unsure) ("(?:[^"\\\\]|\\\\.)*") (\\S.*)').flatMap(m => { try { return [{ verdict: m[1], path: JSON.parse(m[2]), reason: m[3].trimEnd() }]; } catch { return []; } }),
  tick(body) { const m = single(body, `CLOUD_TICK (${DISPATCH_ID}) session=(${SESSION}) state=(started|done|busy) actions=(\\d+) requests=(\\d+) seconds=(\\d+)`); return m && { id: m[1], session: m[2], state: m[3] }; },
  done(body) { const m = single(body, 'CLOUD_DONE pr=(\\d+)'); return m && { pr: Number(m[1]) }; },
  mac(body) { const m = single(body, 'CLOUD_MAC issue=(\\d+)'); return m && { issue: Number(m[1]) }; },
  /** commit message 的 Claude-Session trailer，全部列出。 */
  sessionTrailers: message => lines(message, `Claude-Session: (${SESSION})`).map(m => m[1]),
};

/** 派工超過時限才貼的結果；at 是結果留言的時刻，since 是派工的時刻。 */
export const isLate = ({ at, since }) => !(at - since <= LIMITS.timeoutMs);
/** 這次有沒有真的跑完整檢查：缺工具、環境準備失敗等在開始前就停下的，沒有 exit code（逾時也沒有，但它跑過）。 */
export const checkRan = check => check.exit !== null || check.result === 'timeout';
/** 檢查結果行算不算「在 sha 上通過完整檢查」；比派工早跑的、派工超過時限才貼的都不算。 */
export function checkPassed(check, { sha, since, at }) {
  return Boolean(check) && !isLate({ at, since }) && check.sha === sha && check.result === 'pass' && check.exit === 0 && check.log !== null
    && check.start >= since && check.end >= check.start && /^CHECK_PASS(?: |$)/.test(check.line ?? '');
}

/** 審查代碼：只由 repo、PR、SHA、結論種類決定，換一個就不同；公開之後也只對那個 SHA 有效。 */
export function reviewCode(secret, { repo, pr, sha, verdict }) {
  if (!secret) throw new Error('沒有審查代碼的 secret');
  return createHmac('sha256', secret).update(JSON.stringify([repo, pr, sha, verdict])).digest('hex');
}
export function codeMatches(expected, given) {
  const a = Buffer.from(expected), b = Buffer.from(given ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}
