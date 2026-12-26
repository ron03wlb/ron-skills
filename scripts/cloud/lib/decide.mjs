// 總管的判斷：輸入 Store.load() 的狀態，輸出下一個動作。純函式，不呼叫 GitHub；每做完一個動作就重讀狀態再問一次。
import { LABELS, LIMITS, taipeiMidnight } from './config.mjs';
import { checkPassed, codeMatches, isBot, isOwner, parse, requestId, reviewCode } from './protocol.mjs';

const after = (a, b) => a.at > b.at || (a.at === b.at && a.id > b.id);

/** 從留言重建的派工、結果、請求與認領。 */
export function history(state) {
  const { comments, owner } = state;
  const bot = comments.filter(isBot);
  const mine = comments.filter(comment => isOwner(comment, owner));
  const pick = (list, parser) => list.flatMap(comment => { const value = parser(comment.body); return value ? [{ ...value, comment }] : []; });
  // 派工留言所在的單就是它寫的那張，搬到別張的不算。
  const dispatches = pick(bot, parse.dispatch).filter(d => d.issue === d.comment.number);
  const settled = new Map(pick(bot, parse.settled).map(item => [item.id, item]));
  const acks = pick(mine, parse.ack);
  const results = pick(mine, parse.result);
  for (const d of dispatches) {
    d.settled = settled.get(d.id) ?? null;
    d.ack = acks.find(ack => ack.id === d.id && ack.comment.number === d.issue && after(ack.comment, d.comment)) ?? null;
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
    reviews: pick(mine, parse.review),
    retroRequests: pick(bot, parse.retroRequest).filter(item => item.comment.number === state.control.number),
    done: pick(bot, parse.done),
    merges: pick(bot, parse.merge),
    auditBad: bot.flatMap(comment => { const sha = parse.marker(comment.body, 'CLOUD_AUDIT_BAD'); return sha ? [{ sha, comment }] : []; }),
    // 雲端的認領只認總管寫的；擁有者帳號寫的是本機 session 的認領（ADR 0003），整則只有一行。依時間先後，最近一則說了算。
    claims: comments.flatMap(comment => {
      const m = comment.body.trim().match(/^(認領|釋放)：([^\n]+)$/);
      const cloud = isBot(comment);
      if (!m || (cloud ? m[2] !== `cloud／issue-${comment.number}` : !isOwner(comment, owner))) return [];
      return [{ claimed: m[1] === '認領', cloud, comment }];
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

const workOf = (h, issue) => h.dispatches.filter(d => d.issue === issue && d.role === 'work');

/**
 * 一次審查派工的結論留言，沒有時 undefined；結案與合併都用這一份判斷。secret 只有 api 模式用。
 * 有效的留言：在派工的 PR 上、對同一個 SHA、出自接手的 session、在接手之後，api 模式還要代碼正確。
 * 只要有一則有效的 fix 就是 fix：不論先後，也不論派工結案了沒有。pass 只算結案前的。
 */
function verdictOf(state, h, d, secret) {
  const coded = review => state.config.start_mode !== 'api'
    || Boolean(secret) && codeMatches(reviewCode(secret, { repo: state.repo, pr: d.pr, sha: d.sha, verdict: review.verdict }), review.code);
  const valid = h.reviews.filter(review => review.id === d.id && review.comment.number === d.pr && review.sha === d.sha
    && review.session === d.ack?.session && after(review.comment, d.ack.comment) && coded(review));
  return valid.find(review => review.verdict === 'fix') ?? valid.find(d.live);
}

/** 這一版 PR 的審查結論：{ verdict, dispatch, session, check }；沒有時 null。同一版審過多次時，任何一次的 fix 都算，pass 只看最近一次。 */
export function reviewOf(state, h, issue, pr, secret) {
  const workSessions = new Set(workOf(h, issue).flatMap(d => (d.ack ? [d.ack.session] : [])));
  const work = workOf(h, issue).findLast(d => d.result?.outcome === 'done');
  // 審查代號要在實作結束之後才產生，實作工作才不可能預先寫好結論。
  const rounds = !work?.settled ? [] : h.dispatches
    .filter(d => d.issue === issue && d.role === 'review' && d.pr === pr.number && d.sha === pr.sha && after(d.comment, work.settled.comment))
    .map(dispatch => ({ dispatch, verdict: verdictOf(state, h, dispatch, secret) }));
  const { dispatch, verdict } = rounds.findLast(round => round.verdict?.verdict === 'fix') ?? rounds.at(-1) ?? {};
  if (!verdict || (verdict.verdict === 'pass' && workSessions.has(verdict.session))) return null;
  return { verdict: verdict.verdict, dispatch, session: verdict.session, check: parse.check(verdict.comment.body) ?? null, url: verdict.comment.url };
}

/** PR 的 commit 是不是都出自這張單的實作工作：head 等於最近一次實作回報的 SHA，每個非合併 commit 的 Claude-Session 是實作工作自己的。 */
export function provenance(h, issue, pr) {
  const works = workOf(h, issue).filter(d => d.ack);
  const last = works.findLast(d => d.result?.outcome === 'done');
  if (!last?.settled || last.settled.outcome !== 'ok' || last.result.sha !== pr.sha) return { ok: false, reason: 'head-mismatch' };
  const sessions = new Set(works.map(d => d.ack.session));
  if (!pr.commitsComplete) return { ok: false, reason: 'commits-incomplete' };
  for (const commit of pr.commits) {
    const trailers = parse.sessionTrailers(commit.message);
    if (trailers.some(url => !sessions.has(url)) || (!commit.merge && !trailers.length)) return { ok: false, reason: 'commit-session' };
    if (commit.sha === pr.sha && !commit.merge && !trailers.includes(last.ack.session)) return { ok: false, reason: 'commit-session' };
  }
  return { ok: true, session: last.ack.session };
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
  if (state.config.checks_mode === 'github') {
    if (pr.checks?.state !== 'pass' && !(pr.checks?.state === 'untrusted' && pr.protectedHits.length)) missing.push('checks');
  } else if (!review || !checkPassed(review.check, { sha: pr.sha, since: review.dispatch.comment.at })) missing.push('checks');
  return missing;
}

/** 進行中的派工該不該結束：{ outcome, reason }，還在跑時 null。 */
export function evaluate(state, h, d, secret) {
  const issue = state.issues.find(({ number }) => number === d.issue);
  if (d.role !== 'retro' && !issue) return { outcome: 'cancelled', reason: 'issue-left' };
  const pr = state.prs.get(d.issue);
  if (d.role === 'review') {
    const verdict = verdictOf(state, h, d, secret);
    if (verdict) return { outcome: 'ok', reason: verdict.verdict };
    // PR 關掉或換了版本：這次審查的對象已經不在，不占著名額等逾時。
    if (pr?.sha !== d.sha) return { outcome: 'cancelled', reason: 'pr-moved' };
  }
  if (d.result) {
    if (d.result.outcome === 'blocked') return { outcome: 'failed', reason: 'blocked' };
    if (d.result.outcome === 'owner') return d.role === 'retro' ? { outcome: 'failed', reason: 'blocked' } : { outcome: 'owner', reason: 'question' };
    if (d.role === 'review') return { outcome: 'failed', reason: 'no-verdict' };
    if (d.role === 'work') {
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

/** 整條要不要停：原因代號，不必停時 null。擁有者回答 resume 之前的紀錄不再算。 */
export function stopReason(state, h) {
  const resumed = h.answered.filter(item => item.comment.number === state.control.number && item.kind === 'stop' && item.option === 'resume').at(-1);
  const fresh = item => !resumed || after(item.comment, resumed.comment);
  if (h.auditBad.some(fresh)) return `main-unverified ${h.auditBad.filter(fresh).at(-1).sha}`;
  const outcomes = h.dispatches.flatMap(d => (d.settled && fresh(d.settled) ? [d.settled] : [])).sort((a, b) => (after(a.comment, b.comment) ? 1 : -1));
  const refused = outcomes.findLast(item => item.reason.startsWith('refused-'));
  if (refused) return `start-${refused.reason}`;
  const counted = outcomes.filter(item => ['ok', 'owner', 'failed'].includes(item.outcome));
  const streak = counted.length - 1 - counted.findLastIndex(item => item.outcome !== 'failed');
  return streak >= LIMITS.consecutiveFailures ? `failures-${LIMITS.consecutiveFailures}` : null;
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
  return { type: 'stop', issue: number, id, kind: 'stop', sha: null, reason, options: ['resume'], comment: request?.comment.id ?? null, exists: request?.id === id, facts: {} };
}

export const dispatchesToday = (state, h) => h.dispatches.filter(d => d.comment.at >= taipeiMidnight(state.now)).length;

const dispatch = (issue, role, fields = {}) => ({ type: 'dispatch', issue, role, pr: null, sha: null, mode: null, protected: false, ...fields });

/** 這張單下一步：{ type: … }；要等的是 { type: 'wait', reason }。 */
function issueStep(state, h, issue, secret) {
  const n = issue.number;
  const on = list => list.filter(item => item.comment.number === n);
  const wait = reason => ({ type: 'wait', issue: n, reason });
  if (h.dispatches.some(d => d.issue === n && !d.settled)) return wait('running');

  const claimed = cloudClaimed(issue, h, state.owner);
  // 認領不是雲端的（含雲端放開後由本機接走、之後又加回 cloud 的）：不派工、不合併，也不動它。
  if (issue.assignees.length && !claimed) return wait('別的 session 認領中，放開後才由雲端接手');

  const lastAnswered = on(h.answered).at(-1);
  const round = on(h.answered).length;
  const fresh = item => !lastAnswered || after(item.comment, lastAnswered.comment);
  const attempts = h.dispatches.filter(d => d.issue === n && fresh(d));
  const count = predicate => attempts.filter(d => d.settled?.outcome !== 'lost' && predicate(d)).length;
  const open = on(h.requests).findLast(request => request.state === 'open' && !h.answered.some(item => item.id === request.id));
  const ask = (kind, reason, { sha = null, options = ['retry', 'drop'], ...facts } = {}) => {
    const id = requestId([n, kind, sha, reason, round]);
    if (open?.id === id) return issue.labels.includes(LABELS.owner) ? wait(`needs-owner ${reason}`) : { type: 'label-owner', issue: n };
    return { type: 'request', issue: n, id, kind, sha, reason, options, comment: on(h.requests).at(-1)?.comment.id ?? null, facts };
  };
  /** 沒有要問的事了：先作廢還開著的請求，再做 step。 */
  const go = step => (open ? { type: 'void', issue: n, request: open } : step);

  const last = attempts.at(-1);
  if (last?.settled?.outcome === 'owner') return ask('decision', `question-${last.id}`, { sha: state.prs.get(n)?.sha ?? null, question: last.result?.comment.body ?? '', options: null });

  const mac = state.mac.get(n);
  if (issue.labels.includes(LABELS.mac)) {
    if (!mac) return go({ type: 'mac-issue', issue: n, blocking: true });
    return mac.open ? go(wait('needs-mac')) : { type: 'unlabel', issue: n, label: LABELS.mac };
  }

  const failures = attempts.filter(d => d.settled && ['ok', 'failed'].includes(d.settled.outcome));
  if (failures.length - 1 - failures.findLastIndex(d => d.settled.outcome !== 'failed') >= LIMITS.consecutiveFailures) return ask('decision', 'repeated-failures');

  const pr = state.prs.get(n);
  if (pr) return prStep();

  const closed = state.closed.get(n);
  if (closed?.merged && !on(h.done).some(item => item.pr === closed.number)) return go({ type: 'done', issue: n, pr: closed.number });
  if (closed && !closed.merged && (!lastAnswered || closed.closedAt > lastAnswered.comment.at)) return ask('decision', `pr-closed-${closed.number}`);
  if (issue.hasChildren) return go(wait('parent'));
  if (issue.blocked) return go(wait('blocked'));
  if (issue.labels.includes('ready-for-human') || issue.labels.includes('needs-info')) return ask('decision', 'ready-for-human');
  if (issue.labels.includes('ready-for-agent')) return go(dispatch(n, 'work', { mode: 'new' }));
  if (count(d => d.role === 'refine') >= LIMITS.refines) return ask('decision', 'refine-limit');
  return go(dispatch(n, 'refine'));

  function prStep() {
    const base = { pr: pr.number, sha: pr.sha, protected: pr.protectedHits.length > 0 };
    const reviewOptions = ['merge', 'revise', 'drop'];
    const fix = reason => (count(d => d.mode === 'fix') >= LIMITS.fixes
      ? ask('decision', `fix-limit-${reason}`, { sha: pr.sha, pr })
      : go(dispatch(n, 'work', { ...base, mode: 'fix', reason })));
    const update = () => (count(d => d.mode === 'update') >= LIMITS.updates
      ? ask('decision', 'update-limit', { sha: pr.sha, pr })
      : go(dispatch(n, 'work', { ...base, mode: 'update' })));

    if (lastAnswered?.kind === 'merge' && lastAnswered.sha === pr.sha && lastAnswered.option === 'revise' && !attempts.some(d => d.role === 'work')) return fix('owner-revise');
    const source = provenance(h, n, pr);
    if (!source.ok) return fix(source.reason);
    if (pr.mergeable === null) return wait('mergeable-unknown');
    if (pr.mergeable === false) return update();
    const review = reviewOf(state, h, n, pr, secret);
    // 放在擁有者的同意之前：同意之後才補上的 fix 也要退回修正。
    if (review?.verdict === 'fix') return fix('review');
    const waitingMerge = lastAnswered?.kind === 'merge' && lastAnswered.sha === pr.sha && lastAnswered.option === 'merge';
    if (waitingMerge) return wait('owner-merge');
    // 已經在等擁有者合併時，main 前進不重來：只有衝突才更新，否則每次合併都會讓其他 PR 再審一次。
    const asked = open?.kind === 'merge' && open.sha === pr.sha;
    if (pr.behindBy > 0 && !asked) return update();
    const settledPr = asked ? { ...pr, behindBy: 0 } : pr;

    const checks = pr.checks?.state;
    if (state.config.checks_mode === 'github') {
      if (checks === 'fail') return fix('checks');
      if (checks === 'pending') {
        const since = workOf(h, n).findLast(d => d.settled)?.settled.comment.at ?? state.now;
        return state.now - since > LIMITS.timeoutMs ? ask('decision', 'checks-missing', { sha: pr.sha, pr }) : go(wait('checks'));
      }
    }
    if (review && state.config.checks_mode === 'reviewer' && review.check?.sha === pr.sha && review.check.result === 'fail') return fix('checks');
    const missing = mergeGate(state, h, issue, settledPr, secret).filter(item => item !== 'unclaimed');
    if (missing.length) {
      if (h.dispatches.filter(d => d.issue === n && d.role === 'review' && d.sha === pr.sha && fresh(d) && d.settled?.outcome === 'ok').length >= LIMITS.reviewsPerSha) return ask('decision', 'checks-unverified', { sha: pr.sha, pr });
      return go(dispatch(n, 'review', base));
    }
    if (!claimed) return { type: 'claim', issue: n };
    if (pr.needsMac && !mac) return { type: 'mac-issue', issue: n, blocking: false };
    // 已經試過合併而 PR 還開著：GitHub 拒絕了，不一直重試。
    if (h.merges.some(item => item.comment.number === n && item.pr === pr.number && item.sha === pr.sha && fresh(item))) return ask('decision', 'merge-refused', { sha: pr.sha, pr });
    if (state.config.merge_mode === 'auto' && !pr.protectedHits.length) return go({ type: 'merge', issue: n, pr: pr.number, sha: pr.sha });
    return ask('merge', 'merge', { sha: pr.sha, options: reviewOptions, pr, work: source.session, review, protectedHits: pr.protectedHits });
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

/** 擁有者對目前那個請求的回答；代號不是目前的、選項不在清單、帶 claude app 標記的都不算。 */
function acceptedAnswer(h, n) {
  const request = h.requests.filter(item => item.comment.number === n).at(-1);
  if (!request || request.state !== 'open' || h.answered.some(item => item.id === request.id)) return null;
  const answer = h.answers.findLast(item => item.comment.number === n && item.id === request.id && request.options.includes(item.option) && item.comment.app !== 'claude');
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
 * 順序：收結果 → 清掉已接手的 cloud-run → 已關閉的單收尾 → 擁有者的回答 → 整條停止 → 不占名額的步驟 → 啟動一個工作。
 */
export function decide(state, { secret } = {}) {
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

  const requested = retroRequested(h);
  if (requested) notes.push('擁有者要求的回顧已記下，還沒啟動');
  const steps = state.issues.filter(issue => !issue.labels.includes('retro-candidates')).map(issue => issueStep(state, h, issue, secret));
  for (const step of steps) {
    if (step.type === 'wait') notes.push(`#${step.issue} 等待：${step.reason}`);
    else if (step.type !== 'dispatch' && !(step.type === 'merge' && (stopped || reason))) return { action: step, notes };
  }
  if (stopped || reason) { notes.push(`停止中：${reason ?? '總開關有 cloud-stop 標籤'}`); return { action: null, notes }; }
  if (active.length >= LIMITS.concurrent) { notes.push(`進行中：${active.map(d => `#${d.issue} ${d.role} ${d.id}`).join('、')}`); return { action: null, notes }; }

  const candidates = steps.filter(step => step.type === 'dispatch');
  if (requested && !retroCandidates(state).length) return { action: { type: 'retro-empty', issue: state.control.number, id: requested.comment.id, run: requested.run }, notes };
  if (requested || retroDue(state, h)) candidates.push(dispatch(state.control.number, 'retro'));
  if (!candidates.length) return { action: null, notes };
  const today = dispatchesToday(state, h);
  if (today >= LIMITS.daily) { notes.push(`今天已啟動 ${today} 個，到每日上限`); return { action: null, notes }; }
  candidates.sort((a, b) => rank(state, h, a) - rank(state, h, b) || a.issue - b.issue);
  return { action: candidates[0], notes };
}
