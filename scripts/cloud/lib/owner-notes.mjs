// 擁有者帳號在 PR 上寫過什麼，會不會擋下自動合併。不看有沒有 Claude App 標記，也不看是不是總管派的審查：寫的人可能是擁有者、別的工具，或另一個審查。
// 只用來擋下，不能當成通過。認得和認不出來的各有哪些，見 docs/cloud-flow.md 的「擁有者帳號在 PR 上寫的東西」。
import { isOwner, isSha, parse } from './protocol.mjs';

const KIND = { comment: '留言', review: '審查', line: '逐行留言' };
/** PR 上擁有者帳號寫的全部：一般留言，加上 GitHub 的審查與逐行留言（state.mjs 的 remarks）。 */
const written = (state, pr) => [...state.comments.filter(comment => comment.number === pr.number).map(comment => ({ kind: 'comment', ...comment })), ...(pr.remarks ?? [])].filter(item => isOwner(item, state.owner));
const plain = body => (body ?? '').replaceAll('\r', '');
/** 提到這個 commit 的 CLOUD_REVIEW 行；格式不完整、一則寫了好幾行的也算。 */
const reviewsOf = (item, sha) => (plain(item.body).match(/^CLOUD_REVIEW\b.*$/gm) ?? []).filter(line => line.includes(sha));

/** 這一版被寫過「要修正」的那些：格式完整的 CLOUD_REVIEW … fix，編輯過的也算。有任何一則，就要等新的 commit 重新審查。 */
export const ownerFixes = (state, pr) => written(state, pr).filter(item => { const review = parse.review(item.body); return review?.verdict === 'fix' && review.sha === pr.sha; });

/** 是不是流程自己貼的固定格式：第一行就是它（審查和檢查的第一行是標題）。 */
function isFlow(body) {
  const first = plain(body).trimStart().split('\n')[0].trimEnd();
  if (/^CLOUD_(?:MERGE|READY) /.test(first)) return Boolean(parse.merge(first) ?? parse.ready(first));
  if (first.startsWith('CLOUD_CHECK_RETRY ')) return isSha(parse.marker(first, 'CLOUD_CHECK_RETRY'));
  if (first === '## 審查結論' || first.startsWith('CLOUD_REVIEW ')) return parse.review(body)?.verdict === 'pass';
  return (first === '## 雲端完整檢查' || first.startsWith('CLOUD_CHECKED ')) && Boolean(parse.checked(body));
}

/** 這一版最早可能是什麼時候推上來的：commit 的時間和實作回報的時間取早的；commit 時間是寫的人自己填的，讀不懂時當成一開始就有。 */
const pushedAt = (pr, reportedAt) => Math.min(Number.isFinite(pr.headAt) ? pr.headAt : 0, reportedAt ?? Infinity);

/**
 * 程式看不懂意思、要停下來問的：[{ text, at }]。這一版推上來之後擁有者帳號寫的、不是流程固定格式的每一則；之前寫的、之後才編輯的也算。
 * GitHub 的審查沒有內文時，按「同意」不算，「要求修改」要問；只是用來裝逐行留言的由逐行留言自己算。
 */
export function unclearNotes(state, pr, reportedAt) {
  const since = pushedAt(pr, reportedAt);
  return written(state, pr).flatMap(item => {
    const at = item.touched ?? item.at;
    if (at < since && item.sha !== pr.sha && !reviewsOf(item, pr.sha).length) return [];
    if (item.state === 'PENDING' || (!plain(item.body).trim() && item.state !== 'CHANGES_REQUESTED')) return [];
    if (isFlow(item.body) && item.state !== 'CHANGES_REQUESTED') return [];
    return [{ text: `擁有者帳號在這一版寫了${KIND[item.kind]}，程式看不懂意思：${item.url}`, at }];
  });
}

/**
 * 同一版任何一次審查寫過的「要問擁有者」，跨次保留：[{ text, at }]。審查沒附檢查結果、晚回報、被編輯過、派工作廢或格式不完整都不影響，只有新的 commit 才重新算。
 * 編輯過的看不出原本寫什麼，本身就要問。current 是這次採用的審查留言，它寫的另外列。
 */
export function earlierGates(state, pr, current) {
  return written(state, pr).filter(item => item.id !== current?.id && reviewsOf(item, pr.sha).length).flatMap(({ body, edited, at, url }) => {
    const found = [
      ...[...plain(body).matchAll(/^owner_gate:[ \t]*(needed|unsure)\b(.*)$/gm)].map(([, verdict, reason]) => `這一版的另一次審查認為${verdict === 'needed' ? '要由擁有者決定' : '不確定要不要由擁有者決定'}：${reason.trim()}`),
      ...[...plain(body).matchAll(/^file_gate:[ \t]*(loosened|unsure)\b(.*)$/gm)].map(([, verdict, rest]) => `這一版的另一次審查寫「${verdict === 'loosened' ? '放寬' : '不確定'}」：${rest.trim()}`),
    ];
    if (edited && !found.length) found.push(`這一版的另一次審查被編輯過，看不出原本有沒有寫要問擁有者：${url}`);
    return found.map(text => ({ text, at }));
  });
}
