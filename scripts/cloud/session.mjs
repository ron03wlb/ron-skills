#!/usr/bin/env node
// 雲端工作自己用的指令：接手派工、回報結果、貼審查結論。固定格式只在這裡組，角色檔不手寫。只用 gh 的 REST（gh api）。
// 用法：node scripts/cloud/session.mjs start <issue> [--id <d-…>]
//         讀總管最新的派工留言，留「已接手」；別的 session 先接手、派工已結束或沒有派工時印 `STOP <原因>`、exit 4：立刻結束，什麼都不要做。
//         成功印一行 `CLOUD_SESSION <d-…> role=… issue=… pr=… sha=… mode=… protected=…`，並把角色記在本機（lib/role-lock.mjs）給 hook 用；審查時接著每個保護檔案一行 `PROTECTED_FILE "<路徑>"`。
//         這台已經接手過別的派工時也是 STOP。
//       node scripts/cloud/session.mjs findings <issue> <d-…>
//         修正時要處理的內容：這個派工那一版 PR 的審查意見，加上擁有者的回答。只印擁有者帳號留的、代號與 SHA 都對得上總管派工的留言；
//         沒有審查意見時印 `NO_REVIEW_FINDINGS`；派工不是目前的印 `STOP <原因>`、exit 4。
//       node scripts/cloud/session.mjs result <issue> <d-…> <done|owner|blocked> --body-file <檔> [--sha <PR head>]
//       node scripts/cloud/session.mjs review <pr> <d-…> <sha> <pass|fix> --body-file <檔> [--check-file <verify.mjs 的輸出>] [--code-file <檔>]
//           [--owner-gate <none|needed|unsure> --owner-gate-reason <一句理由>] [--file-gates <JSON 檔：[{ "path", "verdict": "none|loosened|unsure", "reason" }]>]
//         只有接手審查派工的 session 能用，代號、PR、SHA 要和派工相同。pass 一定要有 --owner-gate；有保護檔案時 --file-gates 要逐檔寫，一檔一項。
//       node scripts/cloud/session.mjs checked <pr> <d-…> <sha> --check-file <verify.mjs 的輸出>
//         只有接手檢查派工的 session 能用：把完整檢查的結果貼在 PR，沒過也照貼。
//       node scripts/cloud/session.mjs main-checked <總開關 Issue> <d-…> <sha> --check-file <verify.mjs 的輸出>
//         只有接手每日主線檢查派工的 session 能用：把結果貼在總開關，沒過也照貼。演練只收 `drill-…` 的結果，平常只收不是 `drill-…` 的。
//       node scripts/cloud/session.mjs trailer     印這個 session 的 commit trailer（Claude-Session: <連結>）
// result 的內文：合併工作只留固定格式的結果行，blocked 拿掉網址、本機路徑與 git 的原始輸出；其他結果與審查留言拿掉鑰匙與信箱（lib/public.mjs）。
// result、review、checked 與 main-checked 的留言最後附 CLOUD_USAGE：這個 session 到這時用的 token，只有數字；讀不到寫 unknown，不影響回報（lib/usage.mjs）。
// session 連結取自 CLAUDE_CODE_REMOTE_SESSION_ID；不在雲端 session 裡時 exit 2。exit：0 完成、2 用法錯誤、4 STOP、1 gh 失敗。
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readRole, writeRole } from './lib/role-lock.mjs';
import { CONFIG_PATH, LABELS, parseConfig } from './lib/config.mjs';
import { mergeReport, redact, scrub } from './lib/public.mjs';
import { sessionUsage, usageLines } from './lib/usage.mjs';
import { drillAllowed, format, isCoordinator, isDispatchId, isOwner, isSession, isSha, isWorker, parse } from './lib/protocol.mjs';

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
    if (batch.length < 100) return comments.map(raw => ({ id: raw.id, login: raw.user?.login, type: raw.user?.type, appId: raw.performed_via_github_app?.id ?? null, body: raw.body ?? '' }));
  }
}
const post = (n, body, api = gh) => api(['--method', 'POST', `repos/{owner}/{repo}/issues/${n}/comments`, '--input', '-'], JSON.stringify({ body }));

/** 目前該做的派工；沒有時丟出原因字串。wanted 給了就要是同一個。 */
export function currentDispatch(comments, wanted, who = {}) {
  const bot = comments.filter(comment => isCoordinator(comment, who));
  const comment = bot.findLast(item => parse.dispatch(item.body));
  if (!comment) return { stop: 'no-dispatch' };
  const d = { ...parse.dispatch(comment.body), files: parse.protectedFiles(comment.body) };
  if (!drillAllowed(d, comment)) return { stop: `drill-not-from-owner ${d.id}` };
  if (wanted && d.id !== wanted) return { stop: `not-current ${wanted}` };
  if (bot.some(comment => parse.settled(comment.body)?.id === d.id)) return { stop: `settled ${d.id}` };
  return { dispatch: d };
}
/** 總管在哪裡跑、擁有者是誰：決定哪些留言算總管寫的。設定讀這個 clone（main）的檔案。 */
const identity = () => {
  let text;
  try { text = readFileSync(new URL(`../../${CONFIG_PATH}`, import.meta.url), 'utf8'); } catch { text = ''; }
  const { coordinator, start_mode: startMode } = parseConfig(text).config;
  return { owner: ownerLogin(), coordinator, startMode };
};
const ownerLogin = () => gh(['repos/{owner}/{repo}']).owner.login;
/** 接手了這個派工的 session，依先後。和總管同一套規則（isWorker）：雲端 session 留的、在派工留言之後；別人或本機搶先留言不算。 */
function ackers(comments, id, who) {
  const from = comments.findIndex(comment => isCoordinator(comment, who) && parse.dispatch(comment.body)?.id === id);
  return comments.slice(from + 1).filter(comment => isWorker(comment, who)).map(comment => parse.ack(comment.body)).filter(ack => ack?.id === id).map(ack => ack.session);
}

/**
 * 更新前就接手的工作沒有本機紀錄：照 GitHub 上的派工與接手留言認。最早接手的就是這個 session、派工還沒結束時補寫紀錄並回傳，否則 null。
 * 審查時 n 是 PR，單號由分支名稱來。
 */
function adopt(command, n, id, session) {
  const issue = command === 'review' ? Number(gh([`repos/{owner}/{repo}/pulls/${n}`]).head?.ref?.match(/^cloud\/issue-(\d+)$/)?.[1]) : n;
  if (!issue) return null;
  const comments = commentsOf(issue);
  const who = identity();
  const { dispatch: d } = currentDispatch(comments, id, who);
  if (!d || d.issue !== issue || ackers(comments, id, who)[0] !== session) return null;
  return remember(d, session);
}
/** 把接手的派工記在本機給 hook 用。 */
function remember(d, session) {
  const role = { id: d.id, role: d.role, issue: d.issue, pr: d.pr, sha: d.sha, mode: d.mode, session, files: d.files };
  writeRole(role);
  return role;
}

async function start(n, wanted, session) {
  const comments = commentsOf(n);
  const who = identity();
  const { dispatch: d, stop } = currentDispatch(comments, wanted, who);
  if (stop) return { stop };
  const held = readRole();
  if (held && held.id !== d.id) return { stop: `other-role ${held.id ?? '讀不出來'}` };
  const taken = ackers(comments, d.id, who);
  if (taken.length) return { stop: `taken ${d.id}` };
  post(n, format.ack(d.id, session));
  // 同時啟動兩個時，留言較早的繼續、另一個停下。
  await sleep(Number(process.env.CLOUD_ACK_SETTLE_MS || 5000));
  const [first] = ackers(commentsOf(n), d.id, who);
  // 自己剛貼的接手不算數（GitHub 沒標成雲端 session 貼的）：做了總管也不認，現在就停。
  if (!first) return { stop: `ack-not-counted ${d.id}` };
  if (first !== session) return { stop: `taken ${d.id}` };
  // 總管在雲端時沒有人會因為接手而醒來拿掉 cloud-run；留著的話，之後加任何標籤都會再啟動一次。
  if (who.coordinator === 'cloud') { try { gh(['--method', 'DELETE', `repos/{owner}/{repo}/issues/${n}/labels/${LABELS.run}`]); } catch (error) { if (!/404/.test(error.message)) throw error; } }
  remember(d, session);
  const line = `CLOUD_SESSION ${d.id} role=${d.role} issue=${d.issue} pr=${d.pr ?? '-'} sha=${d.sha ?? '-'} mode=${d.mode ?? '-'} protected=${d.protected ? 'yes' : 'no'}`;
  return { line: [line, ...d.files.map(path => `PROTECTED_FILE ${JSON.stringify(path)}`)].join('\n') };
}

/** 修正派工要處理的留言內文。PR 與 Issue 上誰都能留言，所以只挑身分、代號、SHA 都對的。 */
function findings(n, id) {
  const comments = commentsOf(n);
  const who = identity();
  const { dispatch: d, stop } = currentDispatch(comments, id, who);
  if (stop) return { stop };
  const { owner } = who;
  const bot = comments.filter(comment => isCoordinator(comment, who));
  const rounds = new Set(bot.map(comment => parse.dispatch(comment.body)).filter(item => item?.role === 'review' && item.pr === d.pr && item.sha === d.sha).map(item => item.id));
  const requests = new Set(bot.map(comment => parse.request(comment.body)?.id).filter(Boolean));
  const mine = list => list.filter(comment => isOwner(comment, owner));
  const reviews = d.pr === null ? [] : commentsOf(d.pr).filter(comment => isWorker(comment, who)).filter(comment => {
    const review = parse.review(comment.body);
    return review?.verdict === 'fix' && review.sha === d.sha && rounds.has(review.id);
  });
  const answers = mine(comments).filter(comment => requests.has(parse.answer(comment.body)?.id));
  const show = (title, list) => list.map(({ body }) => `# ${title}\n\n${body}`);
  return { text: [...(reviews.length ? show('審查意見', reviews) : ['NO_REVIEW_FINDINGS']), ...show('擁有者的回答', answers)].join('\n\n') };
}

/** 內文自己寫了固定格式行時不送：那會讓總管讀到兩行而整則作廢，或冒充別的訊息。 */
function bodyFrom(file, clean = redact) {
  if (!file) throw new Usage('要 --body-file');
  const body = clean(readFileSync(file, 'utf8')).trim();
  if (!body) throw new Usage('--body-file 是空的');
  if (/^(?:CLOUD_|認領：|釋放：|已接手 |owner_gate:|file_gate:)/m.test(body)) throw new Usage('內文不能有 CLOUD_、認領、釋放、已接手、owner_gate、file_gate 開頭的行：固定格式由這支加');
  return body;
}

/** 「要不要問擁有者」的固定欄位；通過時缺一項就不送，免得這次審查白做。 */
export function gateLines({ verdict, owner, reason, gates, files }) {
  const oneLine = text => typeof text === 'string' && /\S/.test(text) && !/[\r\n]/.test(text);
  if (owner === undefined && gates === undefined && verdict === 'fix') return [];
  if (!['none', 'needed', 'unsure'].includes(owner) || !oneLine(reason)) throw new Usage('要 --owner-gate <none|needed|unsure> 與一行 --owner-gate-reason');
  const list = gates ?? [];
  if (!Array.isArray(list) || list.some(item => typeof item?.path !== 'string' || !['none', 'loosened', 'unsure'].includes(item.verdict) || !oneLine(item.reason))) throw new Usage('--file-gates 要是 [{ path, verdict: none|loosened|unsure, reason: 一行 }]');
  const paths = list.map(({ path }) => path.normalize('NFC'));
  if (new Set(paths).size !== paths.length) throw new Usage('--file-gates 同一個檔寫了兩次');
  const missing = files.filter(path => !paths.includes(path.normalize('NFC')));
  if (verdict === 'pass' && missing.length) throw new Usage(`--file-gates 漏了保護檔案：${missing.join('、')}`);
  return [format.ownerGate(owner, redact(reason.trim())), ...list.map(item => format.fileGate(item.path, item.verdict, redact(item.reason.trim())))];
}

/** verify.mjs 輸出檔裡的 CLOUD_CHECK 行。 */
function checkFrom(file) {
  const check = parse.check(readFileSync(file, 'utf8'))?.raw;
  if (!check) throw new Usage('--check-file 沒有恰好一行 CLOUD_CHECK');
  return check;
}

/** 審查留言：結論與檢查結果分開寫；沒有檢查結果行時照實寫沒有。 */
export function reviewComment({ id, sha, verdict, session, code, body, check, gates = [], usage }) {
  return [`## 審查結論`, '', format.review(id, sha, verdict, session, code), ...gates, '', body, '', '## 檢查結果', '', check ?? '這次沒有跑完整檢查。', ...(usage ? ['', usage] : [])].join('\n');
}

export async function main(argv, env = process.env) {
  const flags = {};
  const args = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) { args.push(argv[i]); continue; }
    if (!['--id', '--body-file', '--sha', '--check-file', '--code-file', '--owner-gate', '--owner-gate-reason', '--file-gates'].includes(argv[i]) || argv[i + 1] === undefined) throw new Usage(`不認得的旗標：${argv[i]}`);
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
  const held = readRole() ?? (['result', 'review'].includes(command) ? adopt(command, Number(n), id, session) : null);
  const mine = held?.id === id && held.session === session;
  if (command === 'result' && rest.length === 1 && ['done', 'owner', 'blocked'].includes(rest[0]) && (flags.sha === undefined || isSha(flags.sha))) {
    if (!mine || held.issue !== Number(n)) { console.log(`STOP not-mine ${id}`); return 4; }
    // 合併工作和做不到的回報最容易貼進指令的原始輸出；留言是公開的，由程式拿掉，不靠角色檔。
    const body = bodyFrom(flags['body-file'], held.role === 'merge' ? mergeReport : rest[0] === 'blocked' ? scrub : redact);
    post(Number(n), `${format.result(id, rest[0], session, flags.sha)}\n\n${body}\n\n${usageLines(held, sessionUsage(env))}`);
    console.log(`REPORTED ${id} ${rest[0]}`);
    return 0;
  }
  if (command === 'review' && rest.length === 2 && isSha(rest[0]) && ['pass', 'fix'].includes(rest[1])) {
    const [sha, verdict] = rest;
    if (!mine || held.role !== 'review' || held.pr !== Number(n) || held.sha !== sha) { console.log(`STOP not-my-review ${id}`); return 4; }
    const check = flags['check-file'] && checkFrom(flags['check-file']);
    const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Usage('--file-gates 不是 JSON'); } };
    const gates = gateLines({ verdict, owner: flags['owner-gate'], reason: flags['owner-gate-reason'], gates: flags['file-gates'] && read(flags['file-gates']), files: held.files ?? [] });
    const code = flags['code-file'] && readFileSync(flags['code-file'], 'utf8').trim();
    post(Number(n), reviewComment({ id, sha, verdict, session, code, body: bodyFrom(flags['body-file']), check, gates, usage: usageLines(held, sessionUsage(env)) }));
    console.log(`REVIEWED ${id} ${sha} ${verdict}`);
    return 0;
  }
  if (command === 'checked' && rest.length === 1 && isSha(rest[0]) && flags['check-file']) {
    const [sha] = rest;
    if (!mine || held.role !== 'check' || held.pr !== Number(n) || held.sha !== sha) { console.log(`STOP not-my-check ${id}`); return 4; }
    const check = checkFrom(flags['check-file']);
    post(Number(n), ['## 雲端完整檢查', '', format.checked(id, sha, session), '', check, '', usageLines(held, sessionUsage(env))].join('\n'));
    console.log(`CHECKED ${id} ${sha} ${parse.check(check).result}`);
    return 0;
  }
  if (command === 'main-checked' && rest.length === 1 && isSha(rest[0]) && flags['check-file']) {
    const [sha] = rest;
    if (!mine || held.role !== 'main' || held.issue !== Number(n) || held.sha !== sha) { console.log(`STOP not-my-check ${id}`); return 4; }
    const drill = held.mode === 'drill';
    const raw = checkFrom(flags['check-file']);
    const check = parse.check(raw);
    if (check.sha !== sha || check.result.startsWith('drill-') !== drill) throw new Usage(drill ? '這是演練：--check-file 要是 verify.mjs main <sha> --drill 對這個 commit 的輸出' : '--check-file 要是 verify.mjs main <sha> 對這個 commit 的輸出，不能是演練的');
    post(Number(n), [drill ? '## 【演練】每日主線檢查' : '## 每日主線檢查', '', format.mainChecked(id, sha, { drill, session }), '', raw, '', usageLines(held, sessionUsage(env))].join('\n'));
    console.log(`CHECKED ${id} ${sha} ${check.result}`);
    return 0;
  }
  throw new Usage('用法見檔頭');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = error instanceof Usage ? 2 : 1; }
}
