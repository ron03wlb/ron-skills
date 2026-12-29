// PR 目前這一版有沒有可信的雲端完整檢查：寫狀態的小步驟與本機的申請程式用同一套判斷。
// 可信的意思：總管或申請程式的派工還在、沒有被編輯，結果由接手的那個 session 用擁有者帳號留在 PR、沒有被編輯，而且派工和結果都對著同一個 commit。
import { history } from './decide.mjs';
import { checkPassed, parse } from './protocol.mjs';

/** 這個派工是不是在檢查這個 PR 的這一版：審查的派工寫在 PR 自己的單，只跑檢查的派工寫在總開關 Issue。 */
const covers = (d, { pr, sha, issue, control }) => d.pr === pr && d.sha === sha
  && ((d.role === 'check' && d.issue === control) || (d.role === 'review' && issue !== null && d.issue === issue));

/** 分支名稱裡的單號；不是雲端流程的分支時 null。 */
export const issueOfBranch = ref => { const m = ref.match(/^cloud\/issue-([1-9]\d*)$/); return m ? Number(m[1]) : null; };

/**
 * state 要有 comments、owner、config、control；回傳 { h, dispatches, latest }。
 * dispatches 是這一版的檢查派工；latest 是最近一則可信的結果 { state: success｜failure, result, url }，沒有時 null。
 */
export function evidenceOf(state, { pr, sha, issue }) {
  const h = history(state);
  const dispatches = h.dispatches.filter(d => covers(d, { pr, sha, issue, control: state.control.number }));
  const found = dispatches.filter(d => d.ack && !d.taint).flatMap(d => [...h.checked, ...(d.role === 'review' ? h.reviews : [])]
    .filter(item => (d.role === 'review') === ('verdict' in item) && item.comment.number === pr && item.sha === sha && d.live(item) && !item.comment.edited)
    .flatMap(({ comment }) => {
      const check = parse.check(comment.body);
      return check?.sha === sha ? [{ at: comment.at, id: comment.id, url: comment.url, result: check.result, state: checkPassed(check, { sha, since: d.comment.at }) ? 'success' : 'failure' }] : [];
    }));
  return { h, dispatches, latest: found.sort((a, b) => a.at - b.at || a.id - b.id).at(-1) ?? null };
}
