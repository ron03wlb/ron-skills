// 每日主線檢查：總管在雲端時，每天對主線最新的 commit 跑一次完整檢查，沒過或沒有跑到就停下整條並開單。這裡只有判斷，純函式；說明見 docs/cloud-flow.md 的「每日主線檢查」。
// 派工（角色 main）與結果都寫在總開關 Issue。演練（mode=drill）只由擁有者在本機申請，結果一律是 `drill-…`，永遠不會是通過；它的停止和單子都另外標明，不和真的混在一起。
import { MAIN_CHECK, taipeiMidnight } from './config.mjs';
import { checkPassed, checkRan, requestId } from './protocol.mjs';

const DAY_MS = 24 * 3600_000;
const sameDay = (a, b) => taipeiMidnight(a) === taipeiMidnight(b);
/** 平常的每日檢查與演練，各自依先後。 */
const daily = h => h.dispatches.filter(d => d.role === 'main' && d.mode !== 'drill');
const drills = h => h.dispatches.filter(d => d.role === 'main' && d.mode === 'drill');

const DRILL_STATE = { 'drill-fail': 'caught', 'drill-other-fail': 'other' };
/**
 * 一次派工的結果：{ state, check, comment }，還沒有貼時 null。state：
 *   pass 可信的通過；fail 跑了但沒過；caught、missed、other 演練抓到、沒抓到、停在別的失敗；none 沒有跑到檢查，或貼的東西不能採信。
 * 要由接手的那個雲端 session 貼在總開關、對著派工的 commit。通過從嚴：派工後 3 小時內、結案前貼的，沒有編輯過，只有一個 session 接手。沒過只要有一則就算，晚貼也算。
 * 演練與平常各認各的結果：平常的派工收到 `drill-…`、演練收到不是 `drill-…` 的，都不採信。
 */
export function mainResult(d, h) {
  const items = h.mainChecked.filter(item => item.id === d.id && item.sha === d.sha && item.comment.number === d.issue && item.drill === (d.mode === 'drill')
    && item.session === d.ack?.session && item.comment.at >= d.ack.comment.at).map(item => {
    const { check, comment } = item;
    const trusted = check?.sha === d.sha && check.result.startsWith('drill-') === item.drill;
    const passed = trusted && !item.drill && !d.taint && !comment.edited && d.live(item) && checkPassed(check, { sha: d.sha, since: d.comment.at, at: comment.at });
    const failed = trusted && checkRan(check) && check.result !== 'pass';
    const state = passed ? 'pass' : !failed ? 'none' : !item.drill ? 'fail' : DRILL_STATE[check.result] ?? 'missed';
    return { state, check, comment };
  });
  return items.findLast(({ state }) => ['fail', 'missed', 'other'].includes(state)) ?? items.at(-1) ?? null;
}
const ran = (d, h) => !['none', undefined].includes(mainResult(d, h)?.state);

/** 今天還要不要為每日檢查留一個名額：還沒派，或派了一次沒有跑到。 */
export function mainPending(state, h) {
  if (state.config.coordinator !== 'cloud') return false;
  const runs = daily(h).filter(d => sameDay(d.comment.at, state.now));
  return runs.length < MAIN_CHECK.attempts && runs.every(d => d.settled && !ran(d, h));
}
/** 現在該不該派：今天的定時總管跑過才派第一次；沒有跑到時，再下一次定時總管跑過才派第二次。不看主線有沒有新的 commit。 */
export function mainDue(state, h) {
  if (!mainPending(state, h)) return false;
  const last = daily(h).findLast(d => sameDay(d.comment.at, state.now));
  return h.ticks.some(({ comment }) => sameDay(comment.at, state.now) && (!last || comment.at > last.comment.at));
}

const later = (a, b) => a.at > b.at || (a.at === b.at && a.id > b.id);
/** 總開關上擁有者回答過的 resume，舊的在前；round 是那之前回答過幾次，和 stopStep 算代號用的一樣。 */
export const resumesOf = (state, h) => h.answered.filter(item => item.comment.number === state.control.number).map((item, round) => ({ ...item, round })).filter(item => item.kind === 'stop' && item.option === 'resume');
/** 這個 resume 回答的是不是 reasons 其中一個問題：請求代號由原因算出來，換一個原因就對不上。 */
const answers = (state, item, reasons) => reasons.some(reason => requestId([state.control.number, 'stop', null, reason, item.round]) === item.id);
const reasonOf = (kind, sha) => `main-check-${kind} ${sha}`;
/** 總開關上有還沒回答的停止問題，而且問的不是 reason。 */
const otherStopOpen = (state, h, reason) => {
  const on = list => list.filter(item => item.comment.number === state.control.number);
  const request = on(h.requests).at(-1);
  return request?.kind === 'stop' && request.state === 'open' && !on(h.answered).some(item => item.id === request.id) && !answers(state, { id: request.id, round: on(h.answered).length }, [reason]);
};
/** 這個 resume 回答的是不是主線檢查自己的問題（kinds 是哪幾種）；不是的話，就是連續失敗、啟動被拒之類別的原因。 */
export const answersMain = (state, h, item, kinds = ['failed', 'missing', 'drill']) => {
  const shas = [...new Set(h.dispatches.filter(d => d.role === 'main').map(({ sha }) => sha))];
  return answers(state, item, kinds.flatMap(kind => shas.map(sha => reasonOf(kind, sha))));
};

/**
 * 要停下並開單、擁有者還沒回答的狀況，真的在前、演練在後；沒有時是空陣列。kind：failed 沒過；missing 沒有跑到；drill 演練跑完了。
 * 只看最近有派工的那一天：派滿次數都沒有跑到，或那天已經過去，才算沒有跑到。另外，昨天整天沒有派出也算（gap），因為別的停止問題而停著的不算；從來沒有派過的不算，才不會剛啟用就停。
 * comment 是判定依據的那一則。只有回答的就是這個問題、而且比那一則晚，才算處理過：擁有者回答別的原因時沒有看過這一件。
 */
export function mainTroubles(state, h) {
  const resumes = resumesOf(state, h);
  const open = item => !resumes.some(answer => later(answer.comment, item.comment) && answers(state, answer, [item.reason]));
  const found = [];
  const all = daily(h);
  const last = all.at(-1);
  if (last?.settled) {
    const runs = all.filter(d => sameDay(d.comment.at, last.comment.at));
    const failed = runs.findLast(d => mainResult(d, h)?.state === 'fail');
    if (failed) found.push(trouble('failed', failed, h));
    else if (!runs.some(d => ran(d, h)) && (runs.length >= MAIN_CHECK.attempts || !sameDay(last.comment.at, state.now))) found.push({ ...trouble('missing', last, h), runs });
    if (!found.some(open)) {
      // 停著的那幾天本來就不派：回答過任何停止問題，就從那一天重新算起；別的停止問題還沒回答時也不算，才不會蓋掉它。
      const answered = resumes.findLast(item => later(item.comment, last.settled.comment));
      const reason = reasonOf('missing', last.sha);
      const from = answered?.comment ?? last.settled.comment;
      if (!otherStopOpen(state, h, reason) && taipeiMidnight(answered ? from.at : last.comment.at) < taipeiMidnight(state.now) - DAY_MS) found.push({ kind: 'missing', gap: true, dispatch: last, result: null, runs: [], comment: from, reason });
    }
  }
  const drill = drills(h).at(-1);
  if (drill?.settled && ran(drill, h)) found.push(trouble('drill', drill, h));
  return found.filter(open);
}
function trouble(kind, d, h) {
  const result = mainResult(d, h);
  const comment = [result?.comment, d.settled.comment].filter(Boolean).sort((a, b) => a.at - b.at || a.id - b.id).at(-1);
  return { kind, dispatch: d, result, comment, reason: reasonOf(kind, d.sha) };
}

/**
 * 自動合併前主線算不算過：{ state, reason }，state 是 pass、fail、unproven、waiting、unclear 或 unread。state.main 是 main-verdict.mjs 的 mainGate 讀到的，沒有讀時當成讀不到。
 * 每日主線檢查對同一個 commit 沒過就是沒過，停止的問題回答過也一樣；當天通過的，補得上「沒有檢查結果」，補不了失敗或看不出來。
 */
export function mainReady(state, h) {
  const gate = state.main ?? { state: 'unread', reason: 'unreadable' };
  const runs = daily(h).filter(d => d.sha === state.mainSha).map(d => ({ at: d.comment.at, result: mainResult(d, h)?.state })).filter(({ result }) => ['pass', 'fail'].includes(result));
  if (runs.at(-1)?.result === 'fail') return { state: 'fail', reason: 'daily-failed' };
  return ['unproven', 'waiting'].includes(gate.state) && runs.some(({ at, result }) => result === 'pass' && sameDay(at, state.now)) ? { state: 'pass', reason: 'daily-passed' } : gate;
}
const MAIN_TEXT = {
  'main-check': path => `主線最新的 commit 有檢查沒過（${path}）`, 'main-failure': path => `主線有還沒處理好的失敗：${path} 最近一次真的跑過的結果是沒過`, 'daily-failed': () => '每日主線檢查對主線最新的 commit 沒過',
  'not-cloud-merge': () => '主線最新的 commit 沒有完整檢查的結果，而且它不是剛合併的雲端 PR', 'tree-differs': () => '主線最新的 commit 沒有完整檢查的結果，內容也和剛合併的雲端 PR 不同', 'no-review-check': () => '主線最新的 commit 沒有完整檢查的結果，剛合併的雲端 PR 也找不到可信的完整檢查',
  'history-unclear': path => `看不出 ${path} 最近一次真的跑過的結果`, 'checks-waiting': () => '主線的完整檢查還沒開始跑，下次再看', 'main-moved': () => '主線剛前進，下次再看', unreadable: () => '暫時讀不到主線的檢查結果，下次再看',
};
/** mainReady 的原因寫成給人看的一句。 */
export function mainText(reason) {
  const [code, ...rest] = reason.split(' ');
  return MAIN_TEXT[code]?.(rest.join(' ')) ?? `讀不到主線的檢查結果（${code}）`;
}

/** d 之前最近一次可信的每日檢查通過，沒有時 null。 */
export function lastMainPass(h, d) {
  const found = daily(h).findLast(item => item.comment.at < d.comment.at && mainResult(item, h)?.state === 'pass');
  return found ? { sha: found.sha, comment: mainResult(found, h).comment } : null;
}
/** 還沒開單的狀況；開過的在總開關有一則比判定依據晚的 CLOUD_MAIN_ISSUE。已經回答過的不再開，所以開單時一定還停著。 */
export const unreported = (state, h) => mainTroubles(state, h).find(item => !h.mainIssues.some(({ id, comment }) => id === item.dispatch.id && later(comment, item.comment)));
