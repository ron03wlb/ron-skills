// PR 目前這一版有沒有可信的雲端完整檢查：寫狀態的小步驟與本機的申請程式用同一套判斷。
// 可信的意思：總管或申請程式的派工還在、沒有被編輯，結果由接手的那個雲端 session 留在 PR、沒有被編輯，派工和結果都對著同一個 commit，而且在派工後的時限內貼出來。
import { codeOk, history } from './decide.mjs';
import { CHECK_CONTEXT } from './config.mjs';
import { checkPassed, checkRan, isLate, parse } from './protocol.mjs';

/** 這個派工是不是在檢查這個 PR 的這一版：審查的派工寫在 PR 自己的單，只跑檢查的派工寫在總開關 Issue。 */
const covers = (d, { pr, sha, issue, control }) => d.pr === pr && d.sha === sha
  && ((d.role === 'check' && d.issue === control) || (d.role === 'review' && d.issue === issue));

/** 分支名稱裡的單號；不是雲端流程的分支時 null。 */
export const issueOfBranch = ref => { const m = ref.match(/^cloud\/issue-([1-9]\d*)$/); return m ? Number(m[1]) : null; };

/**
 * state 要有 comments、owner、config、control（api 模式另外要 repo）；secret 只有 api 模式用。回傳 { h, dispatches, latest }。
 * dispatches 是這一版的檢查派工；latest 是現在算數的結果 { state: success｜failure, result, ran, url, at }，沒有時 null。
 * 只看最近一次派工，不退回更早的（沒有人接手而收回的不算）：它還沒跑完、沒有結果、有第二個 session 接手、結果被編輯過，更早的通過也不算。
 * 「沒過」從嚴認：被編輯過，或那次派工說不清（兩個 session 接手……）時仍然算沒過。
 */
export function evidenceOf(state, { pr, sha, issue }, secret) {
  const h = history(state);
  const dispatches = h.dispatches.filter(d => covers(d, { pr, sha, issue, control: state.control.number }));
  const d = dispatches.findLast(item => item.settled?.outcome !== 'lost');
  const items = !d ? [] : (d.role === 'check' ? h.checked : h.reviews.filter(review => codeOk(state, d, review, secret)))
    .filter(item => item.id === d.id && item.comment.number === pr && item.sha === sha);
  const last = items.flatMap(item => {
    const { at, id, url, body, edited } = item.comment;
    const check = parse.check(body);
    if (check?.sha !== sha) return [];
    const when = { sha, since: d.comment.at, at };
    const failed = !checkPassed(check, when);
    const clean = !d.taint && !edited && d.live(item);
    return [{ at, id, url, result: failed && check.result === 'pass' && isLate(when) ? 'late' : check.result, ran: checkRan(check), state: failed ? 'failure' : clean ? 'success' : null }];
  }).sort((a, b) => a.at - b.at || a.id - b.id).at(-1);
  return { h, dispatches, latest: last?.state ? last : null };
}

/** 這個 commit 現在的 cloud-check 狀態，沒寫過時 undefined；GitHub 給的順序是新的在前。 */
export const currentStatus = async (gh, sha) => (await gh.list(`/commits/${sha}/statuses`)).find(item => item.context === CHECK_CONTEXT);

/** 已經寫成沒過或失效之後，只有比那個狀態更新的結果才能改成通過。時間看不懂時當成更舊。 */
export const outdated = (latest, current) => latest?.state === 'success' && Boolean(current) && current.state !== 'success' && !(latest.at > Date.parse(current.created_at));
