#!/usr/bin/env node
// 演練每日主線檢查：派一個雲端工作，在它自己的 clone 裡放一個一定會失敗的測試再跑完整檢查，證明真的沒過時會停下並開單。不改 main，也不可能產生通過。
// 用法：node scripts/cloud/request-main-drill.mjs     本機用，經 `gh api` 讀寫；只有 repo 擁有者的帳號能申請，雲端 session 裡不能用
// 和其他雲端工作共用同時 1 個、每日上限與 `cloud-stop`，不能放寬；不算進每日主線檢查的次數。做完會掛上 `cloud-stop` 並開一張「【演練】」的單，擁有者回答 `resume` 才恢復。說明見 docs/cloud-flow.md 的「演練」。
// stdout 最後一行。exit 0：`DRILL_REQUESTED <d-…> <main 的 sha>`、`DRILL_RUNNING <d-…>`、`DRILL_BUSY <正在做的工作>`（等一下再跑一次）；
//   exit 3，要先處理原因：`DRILL_STOPPED <原因>`、`DRILL_LIMIT <今天啟動幾個>`、`DRILL_NOT_HERE <原因>`；1 讀寫失敗；2 用法錯誤。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Coordinator, loadConfig } from './coordinator.mjs';
import { LABELS, LIMITS } from './lib/config.mjs';
import { dailyFull, evaluate, history, startedToday, stopReason } from './lib/decide.mjs';
import { GitHub, ghFetch } from './lib/github.mjs';
import { labelStarter } from './lib/start.mjs';

/** login 是現在用的 GitHub 帳號；回傳 { line, code }。 */
export async function requestDrill(gh, login, { log = () => {}, env = process.env, now, random } = {}) {
  const say = (line, code = 0) => ({ line, code });
  if (env.CLAUDE_CODE_REMOTE === 'true') return say('DRILL_NOT_HERE 雲端 session 不能申請演練', 3);
  if (login !== gh.repo.split('/')[0]) return say('DRILL_NOT_HERE 只有 repo 擁有者的帳號能申請演練', 3);
  const { config, active } = await loadConfig(gh);
  if (!active || config.coordinator !== 'cloud') return say('DRILL_NOT_HERE 設定停用、有錯，或 coordinator 不是 cloud', 3);
  const coordinator = new Coordinator({ gh, config, starter: labelStarter(gh), log, ...(now ? { now } : {}), ...(random ? { random } : {}) });
  let state = await coordinator.load();
  // 沒有人接手或逾時的演練：由這裡照總管的規則結案，不必等下一次定時的總管。
  for (const d of history(state).dispatches.filter(item => item.mode === 'drill' && !item.settled)) {
    const verdict = evaluate(state, history(state), d);
    if (!verdict) return say(`DRILL_RUNNING ${d.id}`);
    await coordinator.settle({ dispatch: d, ...verdict }, state);
    state = await coordinator.load();
  }
  const h = history(state);
  const reason = stopReason(state, h);
  if (reason || state.control.labels.includes(LABELS.stop)) return say(`DRILL_STOPPED ${reason ?? LABELS.stop}`, 3);
  const busy = h.dispatches.filter(d => !d.settled);
  if (busy.length >= LIMITS.concurrent) return say(`DRILL_BUSY ${busy.map(d => `#${d.issue} ${d.role} ${d.id}`).join('、')}`);
  if (dailyFull(state, h)) return say(`DRILL_LIMIT ${startedToday(state, h)}`, 3);
  // 標籤還在時再加一次不會有事件，routine 就不會啟動。
  if (state.control.labels.includes(LABELS.run)) await gh.removeLabel(state.control.number, LABELS.run);
  const id = await coordinator.dispatch({ issue: state.control.number, role: 'main', pr: null, sha: state.mainSha, mode: 'drill', protected: false }, state);
  return id === 'stop' ? say('DRILL_BUSY 同時有別的工作先派出，或啟動失敗') : say(`DRILL_REQUESTED ${history(await coordinator.load()).dispatches.findLast(d => d.mode === 'drill')?.id} ${state.mainSha}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) { console.error('用法：node scripts/cloud/request-main-drill.mjs'); process.exitCode = 2; } else {
    try {
      const fetch = ghFetch(process.env);
      const { full_name: repo } = await (await fetch('https://api.github.com/repos/{owner}/{repo}')).json();
      const { login } = await (await fetch('https://api.github.com/user')).json();
      const { line, code } = await requestDrill(new GitHub({ repo, fetch }), login, { log: text => console.error(text) });
      console.log(line);
      process.exitCode = code;
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
