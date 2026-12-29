#!/usr/bin/env node
// 替不是雲端流程開的 PR 申請雲端完整檢查：派一個只跑檢查的雲端工作（roles/check.md），結果由它貼在 PR。本機不能自己說通過。
// 用法：node scripts/cloud/request-check.mjs <pr> [--again] [--short]     本機用，經 `gh api` 讀寫，gh 要登入 repo 擁有者的帳號
//   可以重複跑：同一版已經在檢查、已經有結果、或上一次沒有結果時不會再派一次。`scripts/land.mjs` 等狀態時會自己呼叫它。
//   --again  上面幾種情況也再派一次（例如偶發的失敗）；先前是通過時，派出後會先改成 pending；--short  只給實測逾時用：檢查最多跑 1 分鐘
// 有結果但狀態 10 分鐘還沒寫上去時，在 PR 留一則 CLOUD_CHECK_RETRY 叫醒寫狀態的流程檔一次；再 10 分鐘還是沒有就停下。先前的通過已經失效（狀態是 pending 或 failure）時重派一次。
// 和其他雲端工作共用同時 1 個、每日上限與 `cloud-stop`，不能放寬。
// stdout 最後一行。exit 0：`CHECK_REQUESTED <pr> <sha> <d-…>`、`CHECK_RUNNING <d-…>`、`CHECK_REPORTED <success|failure> <連結>`（狀態也寫好了）、`CHECK_WRITING <連結>`（有結果，等 GitHub 寫狀態）、`CHECK_BUSY <正在做的工作>`（等一下再跑一次）；
//   exit 3，要先處理原因：`CHECK_STOPPED <原因>`、`CHECK_LIMIT <今天啟動幾個>`（另外替定時總管和每日主線檢查保留名額，不到 10 也可能到上限）、`CHECK_BEHIND <落後幾個 commit>`（先合入主線）、`CHECK_NOT_WRITTEN <連結> <原因>`、`CHECK_NO_RESULT <d-…> <結案> <原因>`（上一次派工結束卻沒有結果，不自動重派）、`CHECK_NOT_HERE <原因>`；1 讀寫失敗；2 用法錯誤。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Coordinator, loadConfig } from './coordinator.mjs';
import { currentStatus, evidenceOf, issueOfBranch, outdated } from './lib/check-evidence.mjs';
import { LABELS, LIMITS } from './lib/config.mjs';
import { dailyFull, evaluate, history, startedToday, stopReason } from './lib/decide.mjs';
import { GitHub, ghFetch } from './lib/github.mjs';
import { isOwner, format } from './lib/protocol.mjs';
import { checkRetryBody } from './lib/render.mjs';
import { labelStarter } from './lib/start.mjs';

/** { line, code }。 */
export async function requestCheck(gh, number, { again = false, short = false, log = () => {}, now, random } = {}) {
  const say = (line, code = 0) => ({ line, code });
  const { config, active } = await loadConfig(gh);
  if (!active || config.coordinator !== 'cloud') return say('CHECK_NOT_HERE 設定停用、有錯，或 coordinator 不是 cloud', 3);
  const coordinator = new Coordinator({ gh, config, starter: labelStarter(gh), log, ...(now ? { now } : {}), ...(random ? { random } : {}) });
  let state = await coordinator.load();
  const pr = await gh.get(`/pulls/${number}`);
  if (pr.state !== 'open' || pr.base.ref !== state.base || pr.head.repo?.full_name !== gh.repo) return say('CHECK_NOT_HERE PR 沒開著、目標不是主線，或來自 fork', 3);
  if (issueOfBranch(pr.head.ref)) return say('CHECK_NOT_HERE 雲端流程的 PR 由審查工作跑檢查', 3);
  // 沒有人接手或逾時的檢查派工（含每日主線檢查，它占著唯一的位子）：由這裡照總管的規則結案，不必等下一次定時的總管。
  for (const d of history(state).dispatches.filter(item => ['check', 'main'].includes(item.role) && !item.settled)) {
    const verdict = evaluate(state, history(state), d);
    if (!verdict) continue;
    await coordinator.settle({ dispatch: d, ...verdict }, state);
    state = await coordinator.load();
  }
  const { sha } = pr.head;
  const { h, dispatches, latest } = evidenceOf(state, { pr: number, sha, issue: null });
  const running = dispatches.find(d => !d.settled);
  if (running) return say(`CHECK_RUNNING ${running.id}`);
  const current = await currentStatus(gh, sha);
  // 舊的通過不能把已經寫成沒過或失效的狀態改回來：當成沒有結果，重派一次。
  if (latest && !again && !outdated(latest, current)) {
    if (current?.state === latest.state) return say(`CHECK_REPORTED ${latest.state} ${latest.url}`);
    const retry = state.comments.findLast(comment => comment.number === number && isOwner(comment, state.owner) && comment.at > latest.at && comment.body.startsWith(format.checkRetry(sha)));
    if (state.now - (retry ?? latest).at <= LIMITS.statusMs) return say(`CHECK_WRITING ${latest.url}`);
    if (retry) return say(`CHECK_NOT_WRITTEN ${latest.url} 重新觸發後狀態仍然沒有寫上去，看 Actions 的 Cloud check status 執行紀錄；修好後在那裡重跑，或用 --again 重新檢查`, 3);
    await gh.comment(number, checkRetryBody(sha, '檢查結果已經貼出，但 commit 狀態還沒寫上去，重新觸發一次。'));
    return say(`CHECK_WRITING ${latest.url}`);
  }
  // 上一次派工結束了卻沒有結果：再派多半一樣，還會用掉名額、累積到整條停下，所以交給人。
  const last = dispatches.at(-1)?.settled;
  if (last && last.outcome !== 'ok' && !again) return say(`CHECK_NO_RESULT ${last.id} ${last.outcome} ${last.reason} 上一次檢查沒有結果，看總開關 Issue 上這個代號的留言；處理好用 --again 重跑`, 3);
  const { behind_by: behind } = await gh.get(`/compare/${state.mainSha}...${sha}?per_page=1`);
  if (behind) return say(`CHECK_BEHIND ${behind}`, 3);
  const reason = stopReason(state, h);
  if (reason || state.control.labels.includes(LABELS.stop)) return say(`CHECK_STOPPED ${reason ?? LABELS.stop}`, 3);
  const busy = h.dispatches.filter(d => !d.settled);
  if (busy.length >= LIMITS.concurrent) return say(`CHECK_BUSY ${busy.map(d => `#${d.issue} ${d.role} ${d.id}`).join('、')}`);
  if (dailyFull(state, h)) return say(`CHECK_LIMIT ${startedToday(state, h)}`, 3);
  // 標籤還在時再加一次不會有事件，routine 就不會啟動。
  if (state.control.labels.includes(LABELS.run)) await gh.removeLabel(state.control.number, LABELS.run);
  const id = await coordinator.dispatch({ issue: state.control.number, role: 'check', pr: number, sha, mode: short ? 'short' : null, protected: false }, state);
  return id === 'stop' ? say('CHECK_BUSY 同時有別的工作先派出，或啟動失敗') : say(`CHECK_REQUESTED ${number} ${sha} ${history(await coordinator.load()).dispatches.findLast(d => d.role === 'check' && d.pr === number)?.id}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [number, ...flags] = process.argv.slice(2);
  if (!/^[1-9]\d*$/.test(number ?? '') || flags.some(flag => !['--again', '--short'].includes(flag))) { console.error('用法：node scripts/cloud/request-check.mjs <pr> [--again] [--short]'); process.exitCode = 2; } else {
    try {
      const fetch = ghFetch(process.env);
      const { full_name: repo } = await (await fetch('https://api.github.com/repos/{owner}/{repo}')).json();
      const { line, code } = await requestCheck(new GitHub({ repo, fetch }), Number(number), { again: flags.includes('--again'), short: flags.includes('--short'), log: text => console.error(text) });
      console.log(line);
      process.exitCode = code;
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
