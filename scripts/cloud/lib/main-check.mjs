// 每日主線檢查：總管在雲端時，每天對主線最新的 commit 跑一次完整檢查，沒過或沒有跑到就停下整條並開單。這裡只有判斷，純函式；說明見 docs/cloud-flow.md 的「每日主線檢查」。
// 派工（角色 main）與結果都寫在總開關 Issue。演練（mode=drill）只由擁有者在本機申請，結果一律是 `drill-…`，永遠不會是通過；它的停止和單子都另外標明，不和真的混在一起。
import { MAIN_CHECK, taipeiMidnight } from './config.mjs';
import { checkPassed, checkRan } from './protocol.mjs';

const sameDay = (a, b) => taipeiMidnight(a) === taipeiMidnight(b);
/** 平常的每日檢查與演練，各自依先後。 */
const daily = h => h.dispatches.filter(d => d.role === 'main' && d.mode !== 'drill');
const drills = h => h.dispatches.filter(d => d.role === 'main' && d.mode === 'drill');

/**
 * 一次派工的結果：{ state, check, comment }，還沒有貼時 null。state：
 *   pass 可信的通過；fail 跑了但沒過；caught、missed 演練抓到、沒抓到；none 沒有跑到檢查，或貼的東西不能採信。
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
    const state = passed ? 'pass' : !failed ? 'none' : !item.drill ? 'fail' : check.result === 'drill-fail' ? 'caught' : 'missed';
    return { state, check, comment };
  });
  return items.findLast(({ state }) => state === 'fail' || state === 'missed') ?? items.at(-1) ?? null;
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

/**
 * 要停下並開單的狀況，真的在前、演練在後；沒有時是空陣列。kind：failed 沒過；missing 沒有跑到；drill 演練跑完了。
 * 只看最近有派工的那一天：派滿次數都沒有跑到，或那天已經過去，才算沒有跑到。comment 是判定依據的那一則，用來比對擁有者回答 resume 的先後。
 */
export function mainTroubles(state, h) {
  const found = [];
  const all = daily(h);
  const last = all.at(-1);
  if (last?.settled) {
    const runs = all.filter(d => sameDay(d.comment.at, last.comment.at));
    const failed = runs.findLast(d => mainResult(d, h)?.state === 'fail');
    if (failed) found.push(trouble('failed', failed, h));
    else if (!runs.some(d => ran(d, h)) && (runs.length >= MAIN_CHECK.attempts || !sameDay(last.comment.at, state.now))) found.push({ ...trouble('missing', last, h), runs });
  }
  const drill = drills(h).at(-1);
  if (drill?.settled && ran(drill, h)) found.push(trouble('drill', drill, h));
  return found;
}
function trouble(kind, d, h) {
  const result = mainResult(d, h);
  const comment = [result?.comment, d.settled.comment].filter(Boolean).sort((a, b) => a.at - b.at || a.id - b.id).at(-1);
  return { kind, dispatch: d, result, comment, reason: `main-check-${kind} ${d.sha}` };
}

/** d 之前最近一次可信的每日檢查通過，沒有時 null。 */
export function lastMainPass(h, d) {
  const found = daily(h).findLast(item => item.comment.at < d.comment.at && mainResult(item, h)?.state === 'pass');
  return found ? { sha: found.sha, comment: mainResult(found, h).comment } : null;
}
/** 還沒開單的狀況；開過的在總開關有一則 CLOUD_MAIN_ISSUE。 */
export const unreported = (state, h) => mainTroubles(state, h).find(item => !h.mainIssues.some(({ id }) => id === item.dispatch.id));
/** 出過問題的演練對哪些 commit 跑過；用來認出「擁有者回答的是演練」。 */
export const drillReasons = h => [...new Set(drills(h).map(d => `main-check-drill ${d.sha}`))];
