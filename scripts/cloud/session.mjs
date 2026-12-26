#!/usr/bin/env node
// 雲端工作自己用的指令：接手派工、回報結果、貼審查結論。固定格式只在這裡組，角色檔不手寫。只用 gh 的 REST（gh api）。
// 用法：node scripts/cloud/session.mjs start <issue> [--id <d-…>]
//         讀總管最新的派工留言，留「已接手」；別的 session 先接手、派工已結束或沒有派工時印 `STOP <原因>`、exit 4：立刻結束，什麼都不要做。
//         成功印一行 `CLOUD_SESSION <d-…> role=… issue=… pr=… sha=… mode=… protected=…`。
//       node scripts/cloud/session.mjs findings <issue> <d-…>
//         修正時要處理的內容：這個派工那一版 PR 的審查意見，加上擁有者的回答。只印擁有者帳號留的、代號與 SHA 都對得上總管派工的留言；
//         沒有審查意見時印 `NO_REVIEW_FINDINGS`；派工不是目前的印 `STOP <原因>`、exit 4。
//       node scripts/cloud/session.mjs result <issue> <d-…> <done|owner|blocked> --body-file <檔> [--sha <PR head>]
//       node scripts/cloud/session.mjs review <pr> <d-…> <sha> <pass|fix> --body-file <檔> [--check-file <verify.mjs 的輸出>] [--code-file <檔>]
//       node scripts/cloud/session.mjs trailer     印這個 session 的 commit trailer（Claude-Session: <連結>）
// session 連結取自 CLAUDE_CODE_REMOTE_SESSION_ID；不在雲端 session 裡時 exit 2。exit：0 完成、2 用法錯誤、4 STOP、1 gh 失敗。
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { format, isBot, isDispatchId, isOwner, isSession, isSha, parse } from './lib/protocol.mjs';

class Usage extends Error {}

/** 這個 session 的連結；環境變數的 `cse_` 前綴換成網址用的 `session_`。 */
export function sessionUrl(env) {
  const url = `https://claude.ai/code/${(env.CLAUDE_CODE_REMOTE_SESSION_ID ?? '').replace(/^cse_/, 'session_')}`;
  if (!isSession(url)) throw new Usage('讀不到 CLAUDE_CODE_REMOTE_SESSION_ID：這支只在雲端 session 裡用');
  return url;
}

function gh(args, input) {
  const result = spawnSync('gh', ['api', ...args], { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh api 失敗：${(result.stderr || result.error?.message || '').trim().split('\n')[0]}`);
  return result.stdout ? JSON.parse(result.stdout) : null;
}

/** 一張單的全部留言，依時間先後。 */
export function commentsOf(n, api = gh) {
  const comments = [];
  for (let page = 1; ; page += 1) {
    const batch = api([`repos/{owner}/{repo}/issues/${n}/comments?per_page=100&page=${page}`]);
    comments.push(...batch);
    if (batch.length < 100) return comments.map(raw => ({ id: raw.id, login: raw.user?.login, type: raw.user?.type, body: raw.body ?? '' }));
  }
}
const post = (n, body, api = gh) => api(['--method', 'POST', `repos/{owner}/{repo}/issues/${n}/comments`, '--input', '-'], JSON.stringify({ body }));

/** 目前該做的派工；沒有時丟出原因字串。wanted 給了就要是同一個。 */
export function currentDispatch(comments, wanted) {
  const bot = comments.filter(isBot);
  const d = bot.map(comment => parse.dispatch(comment.body)).findLast(Boolean);
  if (!d) return { stop: 'no-dispatch' };
  if (wanted && d.id !== wanted) return { stop: `not-current ${wanted}` };
  if (bot.some(comment => parse.settled(comment.body)?.id === d.id)) return { stop: `settled ${d.id}` };
  return { dispatch: d };
}
const ownerLogin = () => gh(['repos/{owner}/{repo}']).owner.login;
/** 接手了這個派工的 session，依先後。和總管同一套規則：擁有者帳號留的、在派工留言之後；別人搶先留言不算。 */
function ackers(comments, id, owner) {
  const from = comments.findIndex(comment => isBot(comment) && parse.dispatch(comment.body)?.id === id);
  return comments.slice(from + 1).filter(comment => isOwner(comment, owner)).map(comment => parse.ack(comment.body)).filter(ack => ack?.id === id).map(ack => ack.session);
}

async function start(n, wanted, session) {
  const comments = commentsOf(n);
  const { dispatch: d, stop } = currentDispatch(comments, wanted);
  if (stop) return { stop };
  const owner = ownerLogin();
  const taken = ackers(comments, d.id, owner);
  if (taken.length) return { stop: `taken ${d.id}` };
  post(n, format.ack(d.id, session));
  // 同時啟動兩個時，留言較早的繼續、另一個停下。
  await sleep(Number(process.env.CLOUD_ACK_SETTLE_MS || 5000));
  if (ackers(commentsOf(n), d.id, owner)[0] !== session) return { stop: `taken ${d.id}` };
  return { line: `CLOUD_SESSION ${d.id} role=${d.role} issue=${d.issue} pr=${d.pr ?? '-'} sha=${d.sha ?? '-'} mode=${d.mode ?? '-'} protected=${d.protected ? 'yes' : 'no'}` };
}

/** 修正派工要處理的留言內文。PR 與 Issue 上誰都能留言，所以只挑身分、代號、SHA 都對的。 */
function findings(n, id) {
  const comments = commentsOf(n);
  const { dispatch: d, stop } = currentDispatch(comments, id);
  if (stop) return { stop };
  const owner = ownerLogin();
  const bot = comments.filter(isBot);
  const rounds = new Set(bot.map(comment => parse.dispatch(comment.body)).filter(item => item?.role === 'review' && item.pr === d.pr && item.sha === d.sha).map(item => item.id));
  const requests = new Set(bot.map(comment => parse.request(comment.body)?.id).filter(Boolean));
  const mine = list => list.filter(comment => isOwner(comment, owner));
  const reviews = d.pr === null ? [] : mine(commentsOf(d.pr)).filter(comment => {
    const review = parse.review(comment.body);
    return review?.verdict === 'fix' && review.sha === d.sha && rounds.has(review.id);
  });
  const answers = mine(comments).filter(comment => requests.has(parse.answer(comment.body)?.id));
  const show = (title, list) => list.map(({ body }) => `# ${title}\n\n${body}`);
  return { text: [...(reviews.length ? show('審查意見', reviews) : ['NO_REVIEW_FINDINGS']), ...show('擁有者的回答', answers)].join('\n\n') };
}

/** 內文自己寫了固定格式行時不送：那會讓總管讀到兩行而整則作廢，或冒充別的訊息。 */
function bodyFrom(file) {
  if (!file) throw new Usage('要 --body-file');
  const body = readFileSync(file, 'utf8').trim();
  if (!body) throw new Usage('--body-file 是空的');
  if (/^(?:CLOUD_|認領：|釋放：|已接手 )/m.test(body)) throw new Usage('內文不能有 CLOUD_、認領、釋放、已接手 開頭的行：固定格式由這支加');
  return body;
}

/** 審查留言：結論與檢查結果分開寫；沒有檢查結果行時照實寫沒有。 */
export function reviewComment({ id, sha, verdict, session, code, body, check }) {
  return [`## 審查結論`, '', format.review(id, sha, verdict, session, code), '', body, '', '## 檢查結果', '', check ?? '這次沒有跑完整檢查。'].join('\n');
}

export async function main(argv, env = process.env) {
  const flags = {};
  const args = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) { args.push(argv[i]); continue; }
    if (!['--id', '--body-file', '--sha', '--check-file', '--code-file'].includes(argv[i]) || argv[i + 1] === undefined) throw new Usage(`不認得的旗標：${argv[i]}`);
    flags[argv[i].slice(2)] = argv[i += 1];
  }
  const [command, n, id, ...rest] = args;
  const session = sessionUrl(env);
  if (command === 'trailer' && args.length === 1) { console.log(`Claude-Session: ${session}`); return 0; }
  if (!/^[1-9]\d*$/.test(n ?? '')) throw new Usage('要單號');
  if (command === 'start' && args.length === 2 && (flags.id === undefined || isDispatchId(flags.id))) {
    const { stop, line } = await start(Number(n), flags.id, session);
    console.log(stop ? `STOP ${stop}` : line);
    return stop ? 4 : 0;
  }
  if (!isDispatchId(id)) throw new Usage('要派工代號');
  if (command === 'findings' && !rest.length) {
    const { stop, text } = findings(Number(n), id);
    console.log(stop ? `STOP ${stop}` : text);
    return stop ? 4 : 0;
  }
  if (command === 'result' && rest.length === 1 && ['done', 'owner', 'blocked'].includes(rest[0]) && (flags.sha === undefined || isSha(flags.sha))) {
    post(Number(n), `${format.result(id, rest[0], session, flags.sha)}\n\n${bodyFrom(flags['body-file'])}`);
    console.log(`REPORTED ${id} ${rest[0]}`);
    return 0;
  }
  if (command === 'review' && rest.length === 2 && isSha(rest[0]) && ['pass', 'fix'].includes(rest[1])) {
    const [sha, verdict] = rest;
    let check;
    if (flags['check-file']) {
      check = parse.check(readFileSync(flags['check-file'], 'utf8'))?.raw;
      if (!check) throw new Usage('--check-file 沒有恰好一行 CLOUD_CHECK');
    }
    const code = flags['code-file'] && readFileSync(flags['code-file'], 'utf8').trim();
    post(Number(n), reviewComment({ id, sha, verdict, session, code, body: bodyFrom(flags['body-file']), check }));
    console.log(`REVIEWED ${id} ${sha} ${verdict}`);
    return 0;
  }
  throw new Usage('用法見檔頭');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = error instanceof Usage ? 2 : 1; }
}
