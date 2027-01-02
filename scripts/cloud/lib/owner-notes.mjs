// 擁有者帳號在 PR 上寫過什麼，會不會擋下自動合併。不看有沒有 Claude App 標記，也不看是不是總管派的審查：寫的人可能是擁有者、別的工具，或另一個審查。
// 只用來擋下，不能當成通過。認得和認不出來的各有哪些，見 docs/cloud-flow.md 的「擁有者帳號在 PR 上寫的東西」。
import { CLOUD_FOOTER, format, isOwner, parse, seenKey } from './protocol.mjs';
import { RETRY_WHY, checkRetryBody, mergeBody, readyBody } from './render.mjs';

const KIND = { comment: '留言', review: '審查', line: '逐行留言' };
/** PR 上擁有者帳號寫的全部：一般留言，加上 GitHub 的審查與逐行留言（state.mjs 的 remarks）。 */
const written = (state, pr) => [...state.comments.filter(comment => comment.number === pr.number).map(comment => ({ kind: 'comment', ...comment })), ...(pr.remarks ?? [])].filter(item => isOwner(item, state.owner));
const plain = body => (body ?? '').replaceAll('\r', '');
/** 提到這個 commit 的 CLOUD_REVIEW 行；格式不完整、一則寫了好幾行的也算。 */
const reviewsOf = (item, sha) => (plain(item.body).match(/^CLOUD_REVIEW\b.*$/gm) ?? []).filter(line => line.includes(sha));

/** 這一版被寫過「要修正」的那些：格式完整的 CLOUD_REVIEW … fix，編輯過的也算。有任何一則，就要等新的 commit 重新審查。 */
export const ownerFixes = (state, pr) => written(state, pr).filter(item => { const review = parse.review(item.body); return review?.verdict === 'fix' && review.sha === pr.sha; });

/** 一則「雲端完整檢查」：標題、CLOUD_CHECKED、檢查結果與用量以外沒有別的行。 */
function isChecked(text) {
  const check = parse.check(text);
  if (!parse.checked(text) || !check || !(check.line === null || /^CHECK_PASS(?: |$)/.test(check.line))) return false;
  const known = ['', '## 雲端完整檢查', check.raw, ...parse.usage(text)];
  return text.split('\n').map(line => line.trimEnd()).every(line => known.includes(line) || Boolean(parse.checked(line)));
}
/**
 * 是不是流程自己貼的：整則要和流程會寫的一模一樣（結尾可以有雲端的附註），多了任何字都不是。
 * 例外是對 sha 這一版的通過審查：它的內文本來就是自由文字，程式看不出裡面寫了什麼；別的 commit 的不例外。
 */
export function isFlow(body, sha) {
  const all = plain(body).trim();
  const text = all.endsWith(CLOUD_FOOTER) ? all.slice(0, -CLOUD_FOOTER.length).trimEnd() : all;
  const retry = parse.marker(text, 'CLOUD_CHECK_RETRY');
  if (retry) return [format.checkRetry(retry), ...Object.values(RETRY_WHY).map(why => checkRetryBody(retry, why))].includes(text);
  const merge = parse.merge(text);
  if (merge) return Boolean(merge.review) && text === mergeBody(merge);
  const ready = parse.ready(text);
  if (ready) return text === readyBody(ready);
  const review = parse.review(text);
  if (review) return review.verdict === 'pass' && review.sha === sha && /^(?:## 審查結論|CLOUD_REVIEW .*)[ \t]*(?:\n|$)/.test(text);
  return isChecked(text);
}

/** 這一版最早可能是什麼時候推上來的：commit 的時間和實作回報的時間取早的；commit 時間是寫的人自己填的，讀不懂時當成一開始就有。 */
const pushedAt = (pr, reportedAt) => Math.min(Number.isFinite(pr.headAt) ? pr.headAt : 0, reportedAt ?? Infinity);

/**
 * 程式看不懂意思、要停下來問的：[{ text, key }]，key 含內容，改過就是新的一項。這一版推上來之後擁有者帳號寫的、不是流程固定格式的每一則；之前寫的、之後才編輯的也算。
 * GitHub 的審查沒有內文時，按「同意」不算，「要求修改」要問；只是用來裝逐行留言的由逐行留言自己算。
 */
export function unclearNotes(state, pr, reportedAt) {
  const since = pushedAt(pr, reportedAt);
  return written(state, pr).flatMap(item => {
    const at = item.touched ?? item.at;
    if (at < since && item.sha !== pr.sha && !reviewsOf(item, pr.sha).length) return [];
    if (item.state === 'PENDING' || (!plain(item.body).trim() && item.state !== 'CHANGES_REQUESTED')) return [];
    if (isFlow(item.body, pr.sha) && item.state !== 'CHANGES_REQUESTED') return [];
    return [{ text: `擁有者帳號在這一版寫了${KIND[item.kind]}，程式看不懂意思：${item.url}`, key: seenKey([item.id, item.state ?? null, item.body]) }];
  });
}

/** 欄位名稱與判定之間可以夾的：HTML 標籤，和字母數字以外的符號（粗體、反引號、空白）。 */
const GAP = '(?:<[^>]*>|[^\\p{L}\\p{N}<])*';
/** 行首（可以有縮排、清單符號、編號、粗體、反引號）是欄位名稱，後面接冒號、等號或判定。 */
const FIELD = /^(?:[^\p{L}\p{N}]|\d+[.)])*(?:owner|file)[_ -]?gate[^\p{L}\p{N}]*(?:[:：=]|none|needed|unsure|loosened)/iu;
/** 行內任何位置：欄位名稱、冒號、要問的判定。 */
const ASKING = new RegExp(`(?:owner[_ -]?gate${GAP}[:：]${GAP}(?:needed|unsure)|file[_ -]?gate${GAP}[:：]${GAP}(?:loosened|unsure))`, 'iu');
/** 有沒有哪一行像是在寫要不要問擁有者，但不是固定格式。句子中間只提到欄位名稱、或寫 none 的不算；固定格式的那一行只看它後面的理由。 */
const oddGates = body => plain(body).split('\n').some(line => {
  const clean = parse.ownerGate(line) || parse.fileGates(line).length;
  return clean ? ASKING.test(line.replace(/^\w+:/, '')) : FIELD.test(line) || ASKING.test(line);
});

/**
 * 同一版任何一次審查寫過的「要問擁有者」，跨次保留：[{ text, key }]。審查沒附檢查結果、晚回報、被編輯過、派工作廢或格式不完整都不影響，只有新的 commit 才重新算。
 * 編輯過的看不出原本寫什麼，本身就要問。current 是這次採用的審查留言，它寫得標準的部分另外列。
 */
export function earlierGates(state, pr, current) {
  return written(state, pr).filter(item => reviewsOf(item, pr.sha).length).flatMap(({ id, body, edited, url }) => {
    const found = id === current?.id ? [] : [
      ...[...plain(body).matchAll(/^owner_gate:[ \t]*(needed|unsure)\b(.*)$/gm)].map(([, verdict, reason]) => `這一版的另一次審查認為${verdict === 'needed' ? '要由擁有者決定' : '不確定要不要由擁有者決定'}：${reason.trim()}`),
      ...[...plain(body).matchAll(/^file_gate:[ \t]*(loosened|unsure)\b(.*)$/gm)].map(([, verdict, rest]) => `這一版的另一次審查寫「${verdict === 'loosened' ? '放寬' : '不確定'}」：${rest.trim()}`),
    ];
    if (!found.length && oddGates(body)) found.push(`這一版的審查有 owner_gate 或 file_gate 寫得不標準，程式看不懂：${url}`);
    if (edited && !found.length) found.push(`這一版的另一次審查被編輯過，看不出原本有沒有寫要問擁有者：${url}`);
    return found.map(text => ({ text, key: seenKey([id, text, body]) }));
  });
}
