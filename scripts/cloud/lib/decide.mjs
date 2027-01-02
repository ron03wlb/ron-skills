// 總管的判斷：輸入 Store.load() 的狀態，輸出下一個動作。純函式，不呼叫 GitHub；每做完一個動作就重讀狀態再問一次。
import { LABELS, LIMITS, TIMED_TICK, taipeiMidnight } from './config.mjs';
import { answersMain, mainDue, mainPending, mainReady, mainResult, mainText, mainTroubles, resumesOf, unreported } from './main-check.mjs';
import { earlierGates, isFlow, ownerFixes, unclearNotes } from './owner-notes.mjs';
import { ON_CONTROL, checkPassed, claimOf, codeMatches, drillAllowed, format as lineOf, isCloudSession, isCoordinator, isOwner, isWorker, parse, requestId, reviewCode, seenKey } from './protocol.mjs';

const after = (a, b) => a.at > b.at || (a.at === b.at && a.id > b.id);

/** 從留言重建的派工、結果、請求與認領。 */
export function history(state) {
  const { comments, owner } = state;
  const { coordinator } = state.config;
  const bot = comments.filter(comment => isCoordinator(comment, { owner, coordinator }));
  // 總管在 Actions 時，擁有者帳號寫的總管格式是在雲端執行的期間留下的（或冒充的）：只用來擋下與計數，不當成派工、認領或結論。
  const left = comments.filter(comment => coordinator !== 'cloud' && isOwner(comment, owner));
  const mine = comments.filter(comment => isOwner(comment, owner));
  const workers = mine.filter(comment => isWorker(comment, { owner, startMode: state.config.start_mode }));
  const pick = (list, parser) => list.flatMap(comment => { const value = parser(comment.body); return value ? [{ ...value, comment }] : []; });
  // 派工留言所在的單就是它寫的那張，搬到別張的不算。
  const dispatches = pick(bot, parse.dispatch).filter(d => d.issue === d.comment.number && drillAllowed(d, d.comment));
  const settled = new Map(pick(bot, parse.settled).map(item => [item.id, item]));
  const acks = pick(workers, parse.ack);
  const results = pick(workers, parse.result);
  const clashes = mine.flatMap(comment => parse.reviewClash(comment.body).map(id => ({ id, number: comment.number })));
  for (const d of dispatches) {
    d.settled = settled.get(d.id) ?? null;
    const taken = acks.filter(ack => ack.id === d.id && ack.comment.number === d.issue && after(ack.comment, d.comment));
    d.ack = taken[0] ?? null;
    // 兩個 session 都接手過，派工、接手、結案留言被改過，或同一則審查寫了兩種結論：說不清，這次的結果不拿來合併。
    d.taint = new Set(taken.map(ack => ack.session)).size > 1 ? 'two-ackers' : [d, d.settled, ...taken].some(item => item?.comment.edited) ? 'edited'
      : clashes.some(item => item.id === d.id && item.number === d.pr) ? 'conflict' : null;
    // 結果要出自接手的那個 session，而且派工還沒結束。
    const live = item => d.ack && item.id === d.id && item.session === d.ack.session && after(item.comment, d.ack.comment) && (!d.settled || after(d.settled.comment, item.comment));
    d.result = results.find(result => result.comment.number === d.issue && live(result)) ?? null;
    d.live = live;
  }
  return {
    dispatches,
    requests: pick(bot, parse.request),
    answered: pick(bot, parse.answered),
    answers: pick(mine, parse.answer),
    reviews: pick(workers, parse.review),
    checked: pick(mine.filter(comment => isCloudSession(comment, owner)), parse.checked),
    mainChecked: pick(mine.filter(comment => isCloudSession(comment, owner)), parse.mainChecked),
    mainIssues: pick(bot, parse.mainIssue).filter(item => item.comment.number === state.control.number),
    retroRequests: pick(bot, parse.retroRequest).filter(item => item.comment.number === state.control.number),
    done: pick(bot, parse.done),
    ticks: pick(bot, parse.tick).filter(item => item.comment.number === state.control.number),
    left: { dispatches: pick(left, parse.dispatch).filter(d => d.issue === d.comment.number), ticks: pick(left, parse.tick).filter(item => item.comment.number === state.control.number), acks: pick(mine, parse.ack) },
    merges: pick(bot, parse.merge),
    // 多了別的字的不當成總管那一則：總管會改寫自己那一則，會把別人寫的字蓋掉。
    readies: pick(bot, parse.ready).filter(item => isFlow(item.comment.body)),
    auditBad: bot.flatMap(comment => { const sha = parse.marker(comment.body, 'CLOUD_AUDIT_BAD'); return sha ? [{ sha, comment }] : []; }),
    // 雲端的認領只認總管寫的；擁有者帳號寫的是本機 session 的認領（ADR 0003），整則只有一行（雲端貼的可以多一段固定附註）。依時間先後，最近一則說了算。
    claims: comments.flatMap(comment => {
      const claim = claimOf(comment, owner);
      const format = claim?.holder === `cloud／issue-${comment.number}`;
      const cloud = format && isCoordinator(comment, { owner, coordinator });
      if (!claim || (!cloud && !isOwner(comment, owner))) return [];
      return [{ claimed: claim.claimed, cloud, left: format && !cloud, comment }];
    }),
  };
}

/** 這張單最近一則認領紀錄是雲端的認領：之後沒有釋放，也沒有本機 session 接走。 */
export function cloudHeld(h, n) {
  const last = h.claims.filter(claim => claim.comment.number === n).at(-1);
  return Boolean(last?.claimed && last.cloud);
}
/** 雲端認領還有效：紀錄還在，而且負責人還在。 */
export const cloudClaimed = (issue, h, owner) => cloudHeld(h, issue.number) && issue.assignees.includes(owner);

/**
 * 總管在雲端執行的期間留下、改回 actions 後要人處理的東西；沒有時 null。那時的紀錄是擁有者帳號寫的，這裡不採信，所以接不下去。
 * 認領：最近一則認領紀錄是雲端格式、又不是現在的總管寫的，只拿掉負責人不算處理好。
 * PR：這張單沒有現在的總管派過的實作，或 PR 裡有雲端期間那些工作的 commit。
 */
function leftover(h, n, pr) {
  const last = h.claims.filter(claim => claim.comment.number === n).at(-1);
  if (last?.claimed && last.left) return '總管在雲端執行時留下的認領還在';
  const ids = new Set(h.left.dispatches.filter(d => d.issue === n).map(({ id }) => id));
  if (!pr || !ids.size) return null;
  const sessions = new Set(h.left.acks.filter(ack => ids.has(ack.id)).map(({ session }) => session));
  const old = !workOf(h, n).length || pr.commits.some(({ message }) => parse.sessionTrailers(message).some(url => sessions.has(url)));
  return old ? `PR #${pr.number} 是總管在雲端執行時做的，審查與派工紀錄現在都不算` : null;
}

const workOf = (h, issue) => h.dispatches.filter(d => d.issue === issue && d.role === 'work');

/** `api` 模式的審查留言要帶對的代碼；沒有 secret 就核對不了，一律不算。其他模式沒有代碼，不看。 */
export const codeOk = (state, d, review, secret) => state.config.start_mode !== 'api'
  || Boolean(secret) && codeMatches(reviewCode(secret, { repo: state.repo, pr: d.pr, sha: d.sha, verdict: review.verdict }), review.code);

/**
 * 一次審查派工的結論留言，沒有時 undefined；結案與合併都用這一份判斷。secret 只有 api 模式用。
 * 有效的留言：在派工的 PR 上、對同一個 SHA、出自接手的 session、在接手之後，api 模式還要代碼正確。
 * 只要有一則有效的 fix 就是 fix：不論先後，也不論派工結案了沒有。pass 只算結案前、而且沒有編輯過的。
 */
function verdictOf(state, h, d, secret) {
  const valid = h.reviews.filter(review => review.id === d.id && review.comment.number === d.pr && review.sha === d.sha
    && review.session === d.ack?.session && after(review.comment, d.ack.comment) && codeOk(state, d, review, secret));
  return valid.find(review => review.verdict === 'fix') ?? valid.find(review => d.live(review) && !review.comment.edited);
}

/**
 * 通過的結論裡「要不要問擁有者」的部分：{ valid, asks }。每則都要寫 owner_gate，每個碰到的保護檔案都要有恰好一行 file_gate；
 * 漏寫或格式不對時 valid 是 false，這次審查無效。asks 是審查認為要問擁有者的原因。
 */
export function gatesOf(body, protectedFiles) {
  const owner = parse.ownerGate(body);
  const files = parse.fileGates(body);
  const same = (a, b) => a.normalize('NFC') === b.normalize('NFC');
  const written = body.replaceAll('\r', '').match(/^file_gate:/gm)?.length ?? 0;
  const valid = Boolean(owner) && written === files.length && protectedFiles.every(path => files.filter(item => same(item.path, path)).length === 1);
  const asks = !valid ? [] : [
    ...(owner.verdict === 'none' ? [] : [`審查認為${owner.verdict === 'needed' ? '要由擁有者決定' : '不確定要不要由擁有者決定'}：${owner.reason}`]),
    ...files.filter(({ verdict }) => verdict !== 'none').map(({ path, verdict, reason }) => `${path}：審查寫「${verdict === 'loosened' ? '放寬' : '不確定'}」，${reason}`),
  ];
  return { valid, asks };
}

/** 這一版 PR 的審查結論：{ verdict, dispatch, session, check, gates }；沒有時 null。同一版審過多次時，任何一次的 fix 都算，pass 只看最近一次。
 * 擁有者帳號在 PR 上寫的 fix 也算，不管是誰派的；那時 dispatch 是 null。 */
export function reviewOf(state, h, issue, pr, secret) {
  const workSessions = new Set(workOf(h, issue).flatMap(d => (d.ack ? [d.ack.session] : [])));
  const work = workOf(h, issue).findLast(d => d.result?.outcome === 'done');
  // 審查代號要在實作結束之後才產生，實作工作才不可能預先寫好結論。
  const rounds = !work?.settled ? [] : h.dispatches
    .filter(d => d.issue === issue && d.role === 'review' && d.pr === pr.number && d.sha === pr.sha && after(d.comment, work.settled.comment))
    .map(dispatch => ({ dispatch, verdict: verdictOf(state, h, dispatch, secret) }));
  const fixed = rounds.findLast(round => round.verdict?.verdict === 'fix');
  const [outside] = fixed ? [] : ownerFixes(state, pr).slice(-1);
  if (outside) return { verdict: 'fix', dispatch: null, session: null, gates: { valid: false, asks: [] }, check: null, at: outside.at, url: outside.url, comment: outside };
  const { dispatch, verdict } = fixed ?? rounds.at(-1) ?? {};
  if (!verdict || (verdict.verdict === 'pass' && (workSessions.has(verdict.session) || dispatch.taint))) return null;
  return { verdict: verdict.verdict, dispatch, session: verdict.session, gates: gatesOf(verdict.comment.body, pr.protectedFiles), check: parse.check(verdict.comment.body) ?? null, at: verdict.comment.at, url: verdict.comment.url, comment: verdict.comment };
}

/** PR 的 commit 是不是都出自這張單的實作工作：head 等於最近一次實作回報的 SHA，每個非合併 commit 的 Claude-Session 是實作工作自己的。 */
export function provenance(h, issue, pr) {
  const works = workOf(h, issue).filter(d => d.ack);
  const last = works.findLast(d => d.result?.outcome === 'done');
  if (!last?.settled || last.settled.outcome !== 'ok' || last.result.sha !== pr.sha) return { ok: false, reason: 'head-mismatch' };
  if (last.taint || last.result.comment.edited) return { ok: false, reason: last.taint ?? 'edited' };
  const sessions = new Set(works.map(d => d.ack.session));
  if (!pr.commitsComplete) return { ok: false, reason: 'commits-incomplete' };
  for (const commit of pr.commits) {
    const trailers = parse.sessionTrailers(commit.message);
    if (trailers.some(url => !sessions.has(url)) || (!commit.merge && !trailers.length)) return { ok: false, reason: 'commit-session' };
    if (commit.sha === pr.sha && !commit.merge && !trailers.includes(last.ack.session)) return { ok: false, reason: 'commit-session' };
  }
  return { ok: true, session: last.ack.session, dispatch: last };
}

/**
 * 能不能交付（自動合併或請擁有者合併）的全部條件；回傳沒過的條件代號，空陣列才算過。
 * 保護檔案不在這裡：碰到時仍可交付，但一定由擁有者合併。
 */
export function mergeGate(state, h, issue, pr, secret) {
  const review = reviewOf(state, h, issue.number, pr, secret);
  const missing = [];
  if (!cloudClaimed(issue, h, state.owner)) missing.push('unclaimed');
  if (!provenance(h, issue.number, pr).ok) missing.push('provenance');
  if (pr.mergeable !== true) missing.push('conflict');
  if (pr.behindBy !== 0) missing.push('behind');
  if (review?.verdict !== 'pass') missing.push('review');
  else if (!review.gates.valid) missing.push('gates');
  if (state.config.checks_mode === 'github') {
    if (pr.checks?.state !== 'pass' && !(pr.checks?.state === 'untrusted' && pr.changesChecks)) missing.push('checks');
  } else if (!review?.dispatch || !checkPassed(review.check, { sha: pr.sha, since: review.dispatch.comment.at, at: review.at })) missing.push('checks');
  // 審查附的檢查過了，GitHub 的必要檢查也要過：沒過時合併一定被拒。
  if (pr.required && pr.required.state !== 'pass') missing.push('required');
  return missing;
}

/**
 * 檢查與審查都過了，為什麼還要問擁有者；空陣列表示可以自動合併（主線另外看）。每項 { text, key }：text 給人看，key 是內容的摘要，用來認擁有者看過的是不是這一項。
 * 程式和這次審查判斷出來的，換一次審查就算新的。
 * reportedAt 是實作回報這一版的時刻。
 */
export function ownerAsks(state, review, pr, reportedAt) {
  const asks = [...pr.ownerReasons.map(({ path, why }) => `${path}：${why}`), ...review.gates.asks];
  if (pr.changesChecks && !checkPassed(review.check, { sha: pr.sha, since: review.dispatch.comment.at, at: review.at })) asks.push('改到流程檔或檢查入口，但審查沒有附上用主線版 verify.mjs 對這一版跑過的完整檢查');
  return [...asks.map(text => ({ text, key: seenKey([review.comment.id, text]) })), ...earlierGates(state, pr, review.comment), ...unclearNotes(state, pr, reportedAt)];
}

/** 進行中的派工該不該結束：{ outcome, reason }，還在跑時 null。 */
export function evaluate(state, h, d, secret) {
  const issue = state.issues.find(({ number }) => number === d.issue);
  // 合併工作做完時單子可能已經因 Closes 關了。
  if (d.role === 'merge' && (state.closed.get(d.issue) ?? state.finished.find(({ number }) => number === d.issue))?.merged) return { outcome: 'ok', reason: 'merged' };
  if (!ON_CONTROL.includes(d.role) && !issue) return { outcome: 'cancelled', reason: 'issue-left' };
  // 只跑檢查的工作：貼出結果就做完了，沒過也算做完；結果本身由狀態擋。
  if (d.role === 'check' && h.checked.some(item => item.comment.number === d.pr && item.sha === d.sha && d.live(item))) return { outcome: 'ok', reason: 'checked' };
  // 每日主線檢查：貼出結果就做完了，沒過也算做完，要不要停由 mainTroubles 決定；沒有跑到檢查才算這次派工失敗。
  if (d.role === 'main') {
    const result = mainResult(d, h);
    if (result) return result.state === 'none' ? { outcome: 'failed', reason: d.mode === 'drill' ? 'drill-not-run' : 'main-not-run' } : { outcome: 'ok', reason: d.mode === 'drill' ? `drill-${result.state}` : `main-${result.state}` };
  }
  const pr = state.prs.get(d.issue);
  if (d.role === 'review') {
    const verdict = verdictOf(state, h, d, secret);
    if (verdict?.verdict === 'pass') {
      if (d.taint) return { outcome: 'failed', reason: d.taint };
      // 算完成一次審查：同一版最多審 2 次，再漏寫就請擁有者看。
      if (pr?.sha === d.sha && !gatesOf(verdict.comment.body, pr.protectedFiles).valid) return { outcome: 'ok', reason: 'gates-missing' };
    }
    if (verdict) return { outcome: 'ok', reason: verdict.verdict };
    if (d.taint === 'conflict') return { outcome: 'failed', reason: 'conflict' };
    if (h.reviews.some(review => review.id === d.id && review.comment.number === d.pr && review.session === d.ack?.session && review.comment.edited)) return { outcome: 'failed', reason: 'edited' };
    // PR 關掉或換了版本：這次審查的對象已經不在，不占著名額等逾時。
    if (pr?.sha !== d.sha) return { outcome: 'cancelled', reason: 'pr-moved' };
  }
  if (d.result) {
    if (d.result.outcome === 'blocked') return { outcome: 'failed', reason: 'blocked' };
    if (d.result.outcome === 'owner') return ON_CONTROL.includes(d.role) ? { outcome: 'failed', reason: 'blocked' } : { outcome: 'owner', reason: 'question' };
    if (['review', 'check', 'main'].includes(d.role)) return { outcome: 'failed', reason: 'no-verdict' };
    if (d.role === 'work') {
      if (d.taint || d.result.comment.edited) return { outcome: 'failed', reason: d.taint ?? 'edited' };
      if (!pr) return { outcome: 'failed', reason: 'no-pr' };
      if (d.result.sha !== pr.sha) return { outcome: 'failed', reason: 'head-mismatch' };
      if (d.sha === pr.sha) return { outcome: 'failed', reason: 'no-change' };
    }
    return { outcome: 'ok', reason: 'done' };
  }
  const age = state.now - d.comment.at;
  if (state.config.start_mode === 'label' && !d.ack && age > LIMITS.ackMs) {
    // 事件被丟掉：重派一次；同一張單緊接著又沒人接手才算失敗。
    const previous = h.dispatches.filter(item => item.issue === d.issue && after(d.comment, item.comment)).at(-1);
    return previous?.settled?.outcome === 'lost' ? { outcome: 'failed', reason: 'not-acked' } : { outcome: 'lost', reason: 'not-acked' };
  }
  return age > LIMITS.timeoutMs ? { outcome: 'failed', reason: 'timeout' } : null;
}

/** 清單最後連續失敗幾次。 */
const failedStreak = settled => settled.length - 1 - settled.findLastIndex(({ outcome }) => outcome !== 'failed');

/** 整條要不要停：原因代號，不必停時 null。擁有者回答 resume 之前的紀錄不再算。 */
export function stopReason(state, h) {
  const resumes = resumesOf(state, h);
  // 主線檢查的問題只由回答它自己的 resume 解除（mainTroubles），那種回答也不解除主線核對和啟動被拒。
  const before = resume => item => !resume || after(item.comment, resume.comment);
  const fresh = before(resumes.findLast(item => !answersMain(state, h, item)));
  if (h.auditBad.some(fresh)) return `main-unverified ${h.auditBad.filter(fresh).at(-1).sha}`;
  const troubles = mainTroubles(state, h);
  const real = troubles.find(item => item.kind !== 'drill');
  // 演練自己的成敗不算進連續失敗，也不當成啟動被拒。回答過演練以外的任何問題，連續失敗就重新算。
  const settled = h.dispatches.flatMap(d => (d.mode !== 'drill' && d.settled ? [{ ...d.settled, role: d.role }] : [])).sort((a, b) => (after(a.comment, b.comment) ? 1 : -1));
  const refused = settled.findLast(item => fresh(item) && item.reason.startsWith('refused-'));
  if (refused) return `start-${refused.reason}`;
  if (real) return real.reason;
  const counted = before(resumes.findLast(item => !answersMain(state, h, item, ['drill'])));
  const outcomes = settled.filter(counted);
  // 檢查工作貼得出結果就是 ok，不代表別的工作好了：不能把連續失敗歸零。它自己失敗照樣算。
  if (failedStreak(outcomes.filter(item => ['ok', 'owner', 'failed'].includes(item.outcome) && !(['check', 'main'].includes(item.role) && item.outcome === 'ok'))) >= LIMITS.consecutiveFailures) return `failures-${LIMITS.consecutiveFailures}`;
  // 演練排最後：同時有真的問題時，顯示的一定是真的那個。
  return troubles.find(item => item.kind === 'drill')?.reason ?? null;
}

/** 該停而停止標籤、請求留言或 needs-owner 還沒到位時的動作；都到位或不必停時 null。 */
function stopStep(state, h) {
  const reason = stopReason(state, h);
  if (!reason) return null;
  const { number, labels } = state.control;
  const on = list => list.filter(item => item.comment.number === number);
  const id = requestId([number, 'stop', null, reason, on(h.answered).length]);
  const request = on(h.requests).at(-1);
  if (labels.includes(LABELS.stop) && labels.includes(LABELS.owner) && request?.id === id) return null;
  return { type: 'stop', issue: number, id, kind: 'stop', sha: null, reason, options: ['resume'], comment: request?.comment.id ?? null, exists: request?.id === id, facts: { drill: mainTroubles(state, h).find(item => item.reason === reason)?.result?.state } };
}

const today = (state, list) => list.filter(item => item.comment.at >= taipeiMidnight(state.now)).length;
/** 今天啟動了幾個雲端工作：派工加定時總管；改回 actions 後，雲端期間啟動的也算。 */
export const startedToday = (state, h) => today(state, [...h.dispatches, ...h.ticks, ...h.left.dispatches, ...h.left.ticks]);
/** 今天還不能再啟動 more 個：總管在雲端時，先替今天還沒跑的定時總管和每日主線檢查保留名額。 */
export function dailyFull(state, h, more = 1) {
  const reserved = state.config.coordinator === 'cloud' ? Math.max(0, TIMED_TICK.perDay - today(state, h.ticks)) + (mainPending(state, h) ? 1 : 0) : 0;
  return startedToday(state, h) + reserved + more > LIMITS.daily;
}

const dispatch = (issue, role, fields = {}) => ({ type: 'dispatch', issue, role, pr: null, sha: null, mode: null, protected: false, ...fields });

/** 必要檢查在這一版真的過了：還在跑、讀不到都不算。 */
const requiredPassed = (state, pr) => (state.config.checks_mode === 'github' ? ['pass', 'untrusted'].includes(pr?.checks?.state) : pr?.required?.state === 'pass');

/** keys 裡有沒有哪一項，是 body（問題或回答的紀錄）沒有列過的。 */
const unseen = (keys, body) => { const seen = parse.seen(body); return keys.some(key => !seen.includes(key)); };

/** reviewer 模式：審查附的完整檢查說這一版沒過。 */
const reviewCheckFailed = (state, review, pr) => state.config.checks_mode === 'reviewer' && review?.check?.sha === pr.sha && review.check.result === 'fail';

/**
 * 開著的問題能不能作廢，全部的原因都在這裡；沒有列名的原因就是 null，問題照原代號開著。step 是假如沒有這個問題時的下一步。
 * 已回答的不在「開著」裡；單子關掉由 finishedStep 收，拿掉 cloud 的不再處理。暫時讀不到、檢查重跑中、主線前進、cloud-stop、別張進行中都不是原因。
 */
function voidReason(state, h, issue, open, step, secret) {
  const { number: n, labels } = issue;
  const pr = state.prs.get(n);
  if (open.sha && (pr ?? state.parked.find(item => item.issue === n))?.sha !== open.sha) return 'commit 換了，或 PR 不在了';
  if (step.type === 'done') return 'PR 已合併';
  if (step.type === 'dispatch' && step.mode === 'fix') return '檢查或審查真的沒過，要修正';
  // PR 是草稿或改了目標：等它改回來。
  if (open.sha && !pr) return null;
  const round = h.answered.filter(item => item.comment.number === n).length;
  const is = reason => open.id === requestId([n, open.kind, open.sha, reason, round, ...(open.gen ? [open.gen] : [])]);
  if (open.kind === 'merge') {
    if (pr.mergeable === false) return '和主線有衝突，要更新';
    // 驗證前給的同意不能算數：驗證完再問一次。
    if (labels.includes(LABELS.mac)) return '要先在 Mac 上驗證';
    if (step.role === 'review') return '審查不再成立，要重審';
    // 次數用完時問題要換成「已達上限」：同意合併不等於同意再做一次。缺檢查結果的照樣留著等。
    if (step.type === 'request' && step.kind === 'decision' && step.reason !== 'checks-missing') return '要改問別的事';
    if (is('main-not-passed') && mainReady(state, h).state === 'pass') return '主線算通過了';
    if (step.type === 'request' && step.kind === 'merge' && unseen(step.facts.seen, open.comment.body)) return '有問題裡沒列過的內容';
    return is('merge') && state.config.merge_mode === 'auto' ? '設定改成自動合併' : null;
  }
  if (is('checks-missing')) return requiredPassed(state, pr) ? '必要檢查過了' : null;
  if (is('fix-limit-checks')) return requiredPassed(state, pr) && !reviewCheckFailed(state, reviewOf(state, h, n, pr, secret), pr) ? '檢查過了' : null;
  if (is('update-limit')) return pr.behindBy === 0 && pr.mergeable === true ? '已跟上主線' : null;
  if (is('ready-for-human')) return ['ready-for-human', 'needs-info'].some(label => labels.includes(label)) ? null : '標籤拿掉了';
  if (is('refine-limit')) return labels.includes('ready-for-agent') ? '已標成可以開工' : null;
  return is(`pr-closed-${pr?.number}`) ? 'PR 重新打開' : null;
}

/** 這張單下一步：{ type: … }；要等的是 { type: 'wait', reason }。有開著的問題時，只有 voidReason 說得出原因才往下走。 */
function issueStep(state, h, issue, options) {
  const n = issue.number;
  const wait = reason => ({ type: 'wait', issue: n, reason });
  if (h.dispatches.some(d => d.issue === n && !d.settled && d.id !== options.self)) return wait('running');

  const old = leftover(h, n, state.prs.get(n));
  if (old) return { ...wait(`${old}。不派工也不合併，做法見 docs/cloud-flow.md 的「改回 GitHub Actions」`), human: true };

  const claimed = cloudClaimed(issue, h, state.owner);
  // 認領不是雲端的（含雲端放開後由本機接走、之後又加回 cloud 的）：不派工、不合併，也不動它。
  if (issue.assignees.length && !claimed) return wait('別的 session 認領中，放開後才由雲端接手');

  const open = h.requests.findLast(request => request.comment.number === n && request.state === 'open' && !h.answered.some(item => item.comment.number === n && item.id === request.id));
  const step = nextStep(state, h, issue, { ...options, claimed, open });
  // 不影響問題的小步驟照做。
  if (!open || ['claim', 'wake-status', 'mac-issue', 'unlabel'].includes(step.type)) return step;
  const same = step.type === 'request' && step.id === open.id;
  if (!same && voidReason(state, h, issue, open, step, options.secret)) return step.type === 'request' ? step : { type: 'void', issue: n, request: open };
  if (!issue.labels.includes(LABELS.owner)) return { type: 'label-owner', issue: n };
  return wait(`needs-owner ${open.id}${step.type === 'wait' ? `（${step.reason}）` : ''}`);
}

/** 假如沒有開著的問題，這張單的下一步；要問擁有者的是 { type: 'request' }。只有「正在問要不要合併」時，主線前進不更新。 */
function nextStep(state, h, issue, { secret, merger, self, patient, claimed, open }) {
  const n = issue.number;
  const on = list => list.filter(item => item.comment.number === n);
  const wait = reason => ({ type: 'wait', issue: n, reason });

  const lastAnswered = on(h.answered).at(-1);
  const round = on(h.answered).length;
  const fresh = item => !lastAnswered || after(item.comment, lastAnswered.comment);
  const attempts = h.dispatches.filter(d => d.issue === n && fresh(d));
  const count = predicate => attempts.filter(d => d.settled?.outcome !== 'lost' && predicate(d)).length;
  const ask = (kind, reason, { sha = null, options = ['retry', 'drop'], ...facts } = {}) => {
    // 作廢過的代號不再用：同一版重問時換一個，舊回答就對不上。開著的問題要多列東西時也一樣，才不會把舊的回答算到新列的上。
    const previous = on(h.requests).at(-1);
    const gen = previous ? previous.gen + (previous.state === 'void' || (previous === open && facts.seen && unseen(facts.seen, open.comment.body)) ? 1 : 0) : 0;
    const id = requestId([n, kind, sha, reason, round, ...(gen ? [gen] : [])]);
    return { type: 'request', issue: n, id, kind, sha, reason, gen, options, comment: previous?.comment.id ?? null, facts };
  };

  const last = attempts.at(-1);
  if (last?.settled?.outcome === 'owner') return ask('decision', `question-${last.id}`, { sha: state.prs.get(n)?.sha ?? null, question: last.result?.comment.body ?? '', options: null });

  const mac = state.mac.get(n);
  if (issue.labels.includes(LABELS.mac)) {
    if (!mac) return { type: 'mac-issue', issue: n, blocking: true };
    return mac.open ? wait('needs-mac') : { type: 'unlabel', issue: n, label: LABELS.mac };
  }

  if (failedStreak(attempts.flatMap(d => (['ok', 'failed'].includes(d.settled?.outcome) ? [d.settled] : []))) >= LIMITS.consecutiveFailures) return ask('decision', 'repeated-failures');

  const pr = state.prs.get(n);
  if (pr) return prStep();

  // 標過可以合併之後才變成草稿或改了目標分支：等它改回來，不重做。
  if (state.parked.some(item => item.issue === n && readyOf(h, item))) return wait('PR 是草稿或目標不是主線');

  const closed = state.closed.get(n);
  if (closed?.merged && !on(h.done).some(item => item.pr === closed.number)) return { type: 'done', issue: n, pr: closed.number };
  if (closed && !closed.merged && (!lastAnswered || closed.closedAt > lastAnswered.comment.at)) return ask('decision', `pr-closed-${closed.number}`);
  if (issue.hasChildren) return wait('parent');
  if (issue.blocked) return wait('blocked');
  if (issue.labels.includes('ready-for-human') || issue.labels.includes('needs-info')) return ask('decision', 'ready-for-human');
  if (issue.labels.includes('ready-for-agent')) return dispatch(n, 'work', { mode: 'new' });
  if (count(d => d.role === 'refine') >= LIMITS.refines) return ask('decision', 'refine-limit');
  return dispatch(n, 'refine');

  function prStep() {
    const base = { pr: pr.number, sha: pr.sha, protected: pr.protectedHits.length > 0 };
    const reviewOptions = ['merge', 'revise', 'drop'];
    const fix = reason => (count(d => d.mode === 'fix') >= LIMITS.fixes
      ? ask('decision', `fix-limit-${reason}`, { sha: pr.sha, pr })
      : dispatch(n, 'work', { ...base, mode: 'fix', reason }));
    const update = () => (count(d => d.mode === 'update') >= LIMITS.updates
      ? ask('decision', 'update-limit', { sha: pr.sha, pr })
      : dispatch(n, 'work', { ...base, mode: 'update' }));

    if (lastAnswered?.kind === 'merge' && lastAnswered.sha === pr.sha && lastAnswered.option === 'revise' && !attempts.some(d => d.role === 'work')) return fix('owner-revise');
    const source = provenance(h, n, pr);
    if (!source.ok) return fix(source.reason);
    if (pr.mergeable === null) return wait('mergeable-unknown');
    if (pr.mergeable === false) return update();
    const review = reviewOf(state, h, n, pr, secret);
    // 放在擁有者的同意之前：同意之後才補上的 fix 也要退回修正。
    if (review?.verdict === 'fix') return fix('review');
    // 擁有者同意過這一版。檢查與審查照樣要成立：同意之後任何一項變了，就不是可以合併。
    const approved = lastAnswered?.kind === 'merge' && lastAnswered.sha === pr.sha && lastAnswered.option === 'merge';
    // 已經在等擁有者合併時，main 前進不重來：只有衝突才更新，否則每次合併都會讓其他 PR 再審一次。
    const asked = approved || (open?.kind === 'merge' && open.sha === pr.sha);
    if (pr.behindBy > 0 && !asked) return update();
    const settledPr = asked ? { ...pr, behindBy: 0 } : pr;

    const checks = pr.checks?.state;
    if (state.config.checks_mode === 'github') {
      if (checks === 'fail') return fix('checks');
      if (checks === 'pending') {
        // 從實作結束、擁有者上次回答、這次檢查開始之中最晚的算起：剛重跑的不急著問。
        const since = Math.max(workOf(h, n).findLast(d => d.settled)?.settled.comment.at ?? state.now, lastAnswered?.comment.at ?? 0, pr.checks.since ?? 0);
        return state.now - since > LIMITS.timeoutMs ? ask('decision', 'checks-missing', { sha: pr.sha, pr }) : wait('checks');
      }
    }
    // GitHub 的必要檢查紅了就退回修正，不必等審查。還在跑時不等，先審查，等到只差它才等。
    if (pr.required?.state === 'fail') return fix('checks');
    if (reviewCheckFailed(state, review, pr)) return fix('checks');
    const missing = mergeGate(state, h, issue, settledPr, secret).filter(item => item !== 'unclaimed');
    if (missing.some(item => item !== 'required')) {
      const reviewed = h.dispatches.filter(d => d.issue === n && d.role === 'review' && d.sha === pr.sha && fresh(d) && d.settled?.outcome === 'ok');
      if (reviewed.length >= LIMITS.reviewsPerSha) return ask('decision', reviewed.at(-1).settled.reason === 'gates-missing' ? 'gates-missing' : 'checks-unverified', { sha: pr.sha, pr });
      return dispatch(n, 'review', { ...base, files: pr.protectedFiles });
    }
    if (missing.length) return awaitRequired();
    if (!claimed) return { type: 'claim', issue: n };
    if (pr.needsMac && !mac) return { type: 'mac-issue', issue: n, blocking: false };
    const asks = ownerAsks(state, review, pr, source.dispatch.result.comment.at);
    // 同意只涵蓋那次問題真的列出來的：之後才出現、改過內容或重審過的，不論寫在回答之前或之後，都再問一次。
    const covered = approved ? asks.filter(({ key }) => !unseen([key], lastAnswered.comment.body)) : [];
    if (approved && covered.length === asks.length) return ready('owner');
    // 沒列過的排前面；列不下的不記成看過，回答之後接著問。
    const shown = [...asks.filter(item => !covered.includes(item)), ...covered].slice(0, LIMITS.shownAsks);
    const listed = { asks: shown.map(({ text }) => text), hidden: asks.length - shown.length, seen: [...new Set([...shown, ...covered].map(({ key }) => key))] };
    const question = (reason, extra = {}) => ask('merge', reason, { sha: pr.sha, options: reviewOptions, pr, work: source.session, review, ...listed, ...extra });
    if (state.config.merge_mode !== 'auto' || asks.length) return question(state.config.merge_mode === 'auto' ? 'owner-gate' : 'merge');
    // 從這裡往下都是自動合併：主線要過。暫時讀不到、或檢查還在排隊，就等下一次，不問。
    const main = mainReady(state, h);
    if (['unread', 'waiting'].includes(main.state)) return wait(mainText(main.reason));
    if (main.state !== 'pass') return question('main-not-passed', { main: mainText(main.reason) });
    // 已經試過而 GitHub 拒絕：不重試，交給外部工具。
    if (h.merges.some(item => item.comment.number === pr.number && item.pr === pr.number && item.sha === pr.sha)) return ready('auto');
    // 合併工作自己報告做不到（例如雲端環境不准），或同一版已經試過兩次：也交給外部工具。
    const merges = h.dispatches.filter(d => d.issue === n && d.role === 'merge' && d.sha === pr.sha && d.id !== self && d.settled?.outcome !== 'lost');
    if (merges.length >= 2 || merges.some(d => d.settled?.outcome === 'failed')) return ready('auto');
    if (merger === 'work') return dispatch(n, 'merge', { pr: pr.number, sha: pr.sha });
    return merger === 'here' ? { type: 'merge', issue: n, pr: pr.number, sha: pr.sha, from: sources() } : { ...wait('可以合併，交給合併 job'), merge: true };

    /**
     * 只差主線的必要檢查：等，不標成可以合併。poll 讓這一輪留下來多看幾次。
     * cloud-check 遲遲沒寫好時叫醒流程檔一次；流程檔只認擁有者帳號的留言，總管在 Actions 時叫不動。
     * 從審查、擁有者上次回答、檢查開始、叫醒之中最晚的算起，超過時限才問擁有者；先在這一輪重看過幾次，一次讀不到不算。
     */
    function awaitRequired() {
      const { reason, since: started, unwritten } = pr.required;
      const from = Math.max(review.at, lastAnswered?.comment.at ?? 0, started);
      const woken = state.comments.findLast(comment => comment.number === pr.number && comment.at > from && isOwner(comment, state.owner) && comment.body.startsWith(lineOf.checkRetry(pr.sha)));
      if (unwritten && !woken && state.config.coordinator === 'cloud' && state.now - from > LIMITS.wakeMs) return { type: 'wake-status', issue: n, pr: pr.number, sha: pr.sha };
      if (!patient && state.now - (woken?.at ?? from) > LIMITS.timeoutMs) return ask('decision', 'checks-missing', { sha: pr.sha, pr });
      return { ...wait(`必要檢查${reason}`), poll: true };
    }
    /** 事後核對用的出處。 */
    function sources() { return { work: source.dispatch.id, workSession: source.session, review: review.dispatch.id, reviewSession: review.session }; }
    /** 停在「可以合併」：標籤與留言都到位就等，沒到位就補。 */
    function ready(by) {
      const last = readyOf(h, pr);
      if (last?.state === 'open' && last.sha === pr.sha && pr.labels.includes(LABELS.ready)) return { ...wait('可以合併，等外部工具'), ready: true };
      return { type: 'ready', issue: n, pr: pr.number, sha: pr.sha, by, from: sources(), comment: last?.comment.id ?? null, posted: last?.state === 'open' && last.sha === pr.sha };
    }
  }
}

/**
 * 已關閉的單還沒收尾的部分；沒有時 null。總管自己合併的當場就收好，這裡處理擁有者或外部工具合併、單子因 Closes 先關掉、
 * 以及收尾到一半中斷的。本機認領的只清標籤，不動負責人。
 */
function finishedStep(h, { number: n, labels, merged }) {
  const on = list => list.filter(item => item.comment.number === n);
  const open = on(h.requests).findLast(request => request.state === 'open' && !h.answered.some(item => item.id === request.id));
  if (open) return { type: 'void', issue: n, request: open };
  if (merged && !on(h.done).some(item => item.pr === merged)) return { type: 'done', issue: n, pr: merged };
  return cloudHeld(h, n) || labels.includes(LABELS.run) || labels.includes(LABELS.owner) ? { type: 'tidy', issue: n } : null;
}

/** 這個 PR 的「可以合併」留言，沒有時 undefined；一個 PR 只有一則，之後都改同一則。 */
const readyOf = (h, pr) => h.readies.filter(item => item.comment.number === pr.number).at(-1);

/** 擁有者對目前那個請求的回答；代號不是目前的、選項不在清單、編輯過的、帶 claude app 標記的都不算。 */
function acceptedAnswer(h, n) {
  const request = h.requests.filter(item => item.comment.number === n).at(-1);
  if (!request || request.state !== 'open' || h.answered.some(item => item.id === request.id)) return null;
  const answer = h.answers.findLast(item => item.comment.number === n && item.id === request.id && request.options.includes(item.option) && item.comment.app !== 'claude' && !item.comment.edited);
  return answer ? { type: 'answer', issue: n, request, option: answer.option } : null;
}

/** 擁有者手動要求、還沒做到的回顧，沒有時 undefined。要求之後有一次回顧完成才算做到，名額滿、停止中或啟動失敗時都還記著。 */
const retroRequested = h => h.retroRequests.findLast(item => item.state === 'open' && !h.dispatches.some(d => d.role === 'retro' && d.settled?.outcome === 'ok' && after(d.comment, item.comment)));
const retroCandidates = state => state.issues.filter(issue => issue.labels.includes('retro-candidates'));

/** 雲端回顧：上次回顧之後的候選達 5 張，或最舊一張滿 8 小時。 */
function retroDue(state, h) {
  const last = h.dispatches.findLast(d => d.role === 'retro' && d.settled?.outcome === 'ok');
  const pending = retroCandidates(state).filter(issue => (!last || issue.createdAt > last.comment.at));
  return pending.length >= LIMITS.retroCount || pending.some(issue => state.now - issue.createdAt >= LIMITS.retroAgeMs);
}

/** 合併工作自己重新核對：這張單現在能不能合併，能的話回傳合併動作，否則 null。self 是它自己的派工代號，要還在進行中：已結案、逾時或回報過的都不能再合併。 */
export function mergeStep(state, { issue: n, self }) {
  const h = history(state);
  const issue = state.issues.find(({ number }) => number === n);
  if (!issue || state.control.labels.includes(LABELS.stop) || stopReason(state, h)) return null;
  const own = h.dispatches.find(d => d.id === self && d.role === 'merge' && d.issue === n);
  if (!own || own.settled || evaluate(state, h, own)) return null;
  const step = issueStep(state, h, issue, { merger: 'here', self });
  return step.type === 'merge' ? step : null;
}

/** 先收尾再開新的：PR 上的步驟、已認領的單、回顧、新的實作、整理。 */
function rank(state, h, step) {
  if (step.pr) return 0;
  if (step.role === 'retro') return 2;
  const issue = state.issues.find(({ number }) => number === step.issue);
  if (cloudClaimed(issue, h, state.owner)) return 1;
  const urgent = issue.labels.includes('retro') || issue.labels.includes('priority') ? 0 : 0.5;
  return (step.role === 'work' ? 3 : 4) + urgent;
}

/**
 * 下一個動作與這一輪的說明。action 是 null 表示這次執行沒有事要做。
 * merger：誰合併。'here' 是這次執行自己合併，'job' 是交給流程檔裡只負責合併的 job，'work' 是另外啟動一個只負責合併的雲端工作；回傳的 merge 是 true 時表示有 PR 等它，這時先不啟動新工作。
 * refused：這次執行裡加標籤或留言被 GitHub 拒絕的 PR，不再試。
 * patient：只差必要檢查的 PR 還要不要等；回傳的 poll 是 true 時，隔一下重讀狀態再問一次，先不啟動新工作。
 * 順序：收結果 → 清掉已接手的 cloud-run → 已關閉的單收尾 → 擁有者的回答 → 整條停止 → 不占名額的步驟 → 啟動一個工作。
 */
export function decide(state, { secret, merger = 'job', refused = new Set(), patient = false } = {}) {
  const h = history(state);
  const notes = [];
  const active = h.dispatches.filter(d => !d.settled);
  for (const d of active) {
    const verdict = evaluate(state, h, d, secret);
    if (verdict) return { action: { type: 'settle', dispatch: d, ...verdict }, notes };
  }
  // cloud-run 還在時再加任何標籤都可能重複啟動，所以接手後第一件事就是拿掉。
  for (const issue of [state.control, ...state.issues]) {
    const running = active.find(d => d.issue === issue.number);
    if (issue.labels.includes(LABELS.run) && (!running || running.ack)) return { action: { type: 'unlabel', issue: issue.number, label: LABELS.run }, notes };
  }
  for (const issue of state.finished) {
    const step = finishedStep(h, issue);
    if (step) return { action: step, notes };
  }
  for (const issue of [state.control, ...state.issues]) {
    const answer = acceptedAnswer(h, issue.number);
    if (answer) return { action: answer, notes };
  }

  const reason = stopReason(state, h);
  const stopped = state.control.labels.includes(LABELS.stop);
  const stop = stopStep(state, h);
  if (stop) return { action: stop, notes };
  // 先停下、問好了，才開單：開到一半中斷也不會繼續派工。
  const report = unreported(state, h);
  if (report) return { action: { type: 'main-issue', issue: state.control.number, id: report.dispatch.id, report }, notes };

  const requested = retroRequested(h);
  if (requested) notes.push('擁有者要求的回顧已記下，還沒啟動');
  const steps = state.issues.filter(issue => !issue.labels.includes('retro-candidates')).map(issue => issueStep(state, h, issue, { secret, merger, patient }));
  // 有新版本、審查作廢、重新在做、變成草稿、改了目標、或整條停下：先收回「可以合併」，再做別的。
  for (const pr of state.parked) {
    const last = readyOf(h, pr);
    if (!refused.has(pr.number) && (last?.state === 'open' || pr.labels.includes(LABELS.ready))) return { action: { type: 'unready', issue: pr.issue, pr: pr.number, sha: last?.sha ?? pr.sha, last }, notes };
  }
  for (const step of steps) {
    const pr = state.prs.get(step.issue);
    if (!pr || refused.has(pr.number)) continue;
    const last = readyOf(h, pr);
    const shown = last?.state === 'open' || pr.labels.includes(LABELS.ready);
    if (shown && (stopped || reason || !(step.ready || (step.type === 'ready' && step.posted)))) return { action: { type: 'unready', issue: step.issue, pr: pr.number, sha: last?.sha ?? pr.sha, last }, notes };
  }
  for (const step of steps) {
    if (step.type === 'ready' && refused.has(step.pr)) { notes.push(`#${step.issue} PR #${step.pr} 可以合併，但標不上 ${LABELS.ready}`); continue; }
    if (step.type === 'wait') notes.push(step.human ? `要人處理 #${step.issue}：${step.reason}` : `#${step.issue} 等待：${step.reason}`);
    else if (step.type !== 'dispatch' && !(['merge', 'ready'].includes(step.type) && (stopped || reason))) return { action: step, notes };
  }
  if (stopped || reason) { notes.push(`停止中：${reason ?? '總開關有 cloud-stop 標籤'}`); return { action: null, notes }; }
  if (steps.some(step => step.merge)) return { action: null, notes, merge: true };
  if (active.length >= LIMITS.concurrent) { notes.push(`進行中：${active.map(d => `#${d.issue} ${d.role} ${d.id}`).join('、')}`); return { action: null, notes }; }
  if (patient && steps.some(step => step.poll)) return { action: null, notes, poll: true };

  const candidates = steps.filter(step => step.type === 'dispatch');
  if (requested && !retroCandidates(state).length) return { action: { type: 'retro-empty', issue: state.control.number, id: requested.comment.id, run: requested.run }, notes };
  if (requested || retroDue(state, h)) candidates.push(dispatch(state.control.number, 'retro'));
  // 用的是替它保留的那個名額，排在所有派工之前。
  if (mainDue(state, h) && !dailyFull(state, h, 0)) return { action: dispatch(state.control.number, 'main', { sha: state.mainSha }), notes };
  if (!candidates.length) return { action: null, notes };
  if (dailyFull(state, h)) { notes.push(`今天已啟動 ${startedToday(state, h)} 個，加上保留給定時總管和每日主線檢查的，到每日上限 ${LIMITS.daily} 個`); return { action: null, notes }; }
  candidates.sort((a, b) => rank(state, h, a) - rank(state, h, b) || a.issue - b.issue);
  return { action: candidates[0], notes };
}
