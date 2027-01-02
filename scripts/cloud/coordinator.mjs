#!/usr/bin/env node
// 雲端流程的總管：讀 GitHub 上的單、PR、標籤與留言，決定並執行下一步。固定程式，不是 Claude session；設計見 docs/cloud-flow.md 與 ADR 0006。
// 用法：node scripts/cloud/coordinator.mjs run      在 Actions 裡跑一輪：先核對主線，再一直做到沒有事
//       node scripts/cloud/coordinator.mjs merge    只負責合併的 job 用：自己重讀設定、狀態與最新 SHA，全部條件都過才合併一個 PR；
//                                                   merge_mode 不是 auto 或 start_mode 不是 label 時什麼都不做。不接受參數指定要合併誰
//       node scripts/cloud/coordinator.mjs tick [--timed]   總管在 Claude 雲端執行時用：拿鎖（lib/lock.mjs）、跑一輪、放開。
//                                                   雲端工作做完後最後跑它，接著啟動下一個；--timed 給定時的 session，另留一則 CLOUD_TICK 和 CLOUD_USAGE 量用量
//       node scripts/cloud/coordinator.mjs request-retro   記下擁有者手動要求的回顧，由下一輪執行來做；沒有候選時印 `NO_RETRO_CANDIDATES`，不記
//       node scripts/cloud/coordinator.mjs mode     只印 `start_mode=<label|api|off>` 與 `merge_mode=<auto|human>`，給流程檔挑 job；設定停用或有錯時是 off
// 設定的 coordinator 決定總管在哪裡跑：actions 時只有 Actions 裡的執行有作用，cloud 時只有雲端 session 裡的有作用，另一邊印 `NOT_HERE coordinator=…`、exit 0。
// 雲端 session 裡經 `gh api` 讀寫，不用 GITHUB_TOKEN。鎖一直被占著時印 `TICK_BUSY`、exit 0（--timed 的紀錄改成 state=busy，照樣算進每日上限）：拿著鎖的那一個會重讀狀態。
// 環境變數：GITHUB_TOKEN、GITHUB_REPOSITORY；start_mode 是 api 時另要 CLOUD_FIRE_URL、CLOUD_FIRE_TOKEN、CLOUD_REVIEW_SECRET。
// stdout：每個動作一行 `ACTION <種類> …`，沒事做時 `IDLE`；`DISABLED`、`CONFIG_ERROR <原因>` 時不啟動也不合併。
//   `READY_REFUSED PR #<n> …`：GitHub 不讓這次執行在 PR 上加標籤或留言，PR 停在可以合併，其他單照做、最後 exit 1。`MERGE_PENDING`：有 PR 等合併 job（GITHUB_OUTPUT 另寫 merge=yes）。
//   `WAITING …`：有 PR 只差主線的必要檢查，這一輪先留下來重看幾次（lib/config.mjs 的 POLL），整支可能要跑好幾分鐘。
//   審查代碼與 secrets 不印。
// exit：0 正常；1 設定錯誤、READY_REFUSED 或 GitHub 讀寫失敗（下一次觸發會重讀狀態接著做）；2 用法錯誤。
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { currentStatus } from './lib/check-evidence.mjs';
import { LABELS, POLL, parseConfig } from './lib/config.mjs';
import { GitHub, HttpError, ghFetch } from './lib/github.mjs';
import { Lock } from './lib/lock.mjs';
import { lastMainPass } from './lib/main-check.mjs';
import { cloudHeld, dailyFull, decide, history, mergeStep } from './lib/decide.mjs';
import { ON_CONTROL, format, newDispatchId, parse } from './lib/protocol.mjs';
import { MAIN_TITLES, RETRY_WHY, checkRetryBody, dispatchBody, mainIssueBody, mergeBody, questionParts, readyBody, requestBody, settledBody, voidBody } from './lib/render.mjs';
import { scrub } from './lib/public.mjs';
import { readRole } from './lib/role-lock.mjs';
import { sessionUsage, usageLines } from './lib/usage.mjs';
import { mainGate } from './main-verdict.mjs';
import { sessionUrl } from './session.mjs';
import { StartError, apiStarter, labelStarter } from './lib/start.mjs';
import { Store, readConfigText } from './lib/state.mjs';
import { auditMain } from './lib/audit.mjs';

/** 一輪最多做這麼多動作；正常一張單一輪不到十個，超過就是判斷在原地打轉。 */
const MAX_ACTIONS = 60;

export class Coordinator {
  /** hold：每個動作之前確認還拿著鎖，回 false 就停；不用鎖時一律 true。 */
  constructor({ gh, config, starter, secret, now = Date.now, log = console.log, random, hold = () => true, role = readRole }) {
    Object.assign(this, { gh, config, starter, secret, now, log, random, hold, role, actions: 0 });
    this.store = new Store({ gh, config, now });
    /** 這次執行裡，加標籤或留言被 GitHub 拒絕的 PR。 */
    this.refused = new Set();
  }

  async load() {
    const state = await this.store.load();
    if (this.config.start_mode === 'label' && state.control.author !== state.owner) throw new Error('總開關 Issue 要由 repo 擁有者開，不然 routine 的作者過濾擋下回顧');
    // 每次都重讀主線的檢查結果，派合併前和送出合併前看的就是同一份判斷。只有審查寫過通過的 PR 才可能走到合併，其他時候不讀。
    const passed = pr => state.comments.some(({ number, body }) => number === pr.number && body.includes(pr.sha) && parse.review(body)?.verdict === 'pass');
    if (this.config.merge_mode === 'auto' && [...state.prs.values()].some(passed)) state.main = await mainGate(this.gh, { base: state.base, sha: state.mainSha, config: this.config });
    return state;
  }

  /** 做到沒有事為止；回傳有沒有 PR 等合併 job。api 模式的 job 自己有合併權限，label 模式沒有。 */
  async run() {
    const merger = this.config.coordinator === 'cloud' ? 'work' : this.config.start_mode === 'api' ? 'here' : 'job';
    let previous;
    let polls = 0;
    await this.audit();
    for (let i = 0; i < MAX_ACTIONS; i += 1) {
      const state = await this.load();
      const { action, notes, merge = false, poll = false } = decide(state, { secret: this.secret, merger, refused: this.refused, patient: polls < POLL.times });
      if (poll) {
        if (!this.hold()) { this.log('LOCK_LOST'); return false; }
        if (!polls) this.log(`WAITING ${notes.find(note => note.includes('必要檢查'))}`);
        polls += 1;
        i -= 1;
        await this.gh.sleep(POLL.everyMs);
        continue;
      }
      if (!action) {
        for (const note of [...(state.ignored.length ? [`略過不是擁有者開的單：${state.ignored.join('、')}`] : []), ...notes]) this.log(note);
        this.log(merge ? 'MERGE_PENDING' : 'IDLE');
        return merge;
      }
      const key = JSON.stringify([action.type, action.issue, action.id, action.dispatch?.id, action.role, action.sha, action.label, action.option]);
      if (key === previous) throw new Error(`同一個動作連續出現兩次：${action.type} #${action.issue ?? action.dispatch?.issue}`);
      previous = key;
      if (!this.hold()) { this.log('LOCK_LOST'); return false; }
      this.actions += 1;
      if (await this[HANDLERS[action.type]](action, state) === 'stop') return false;
    }
    throw new Error(`一輪超過 ${MAX_ACTIONS} 個動作`);
  }

  /** 核對主線；不合格時先掛 cloud-stop，再記一則 CLOUD_AUDIT_BAD，請求留言由 decide 的停止判斷補上。 */
  async audit() {
    const { gh, config } = this;
    const { default_branch: base } = await gh.get('');
    const { bad, head, marker, checked } = await auditMain(gh, { base, control: config.control_issue, mergeMode: config.merge_mode, coordinator: config.coordinator });
    for (const { sha, reason } of bad) {
      await gh.addLabel(config.control_issue, LABELS.stop);
      await gh.comment(config.control_issue, `CLOUD_AUDIT_BAD ${sha}\n\n主線核對不合格（${reason}），整條已停下。`);
      this.log(`ACTION audit-bad ${sha} ${reason}`);
    }
    const body = `CLOUD_MAIN_AUDIT ${head}\n\n主線核對到這個 commit。這則由總管更新，不要刪。`;
    if (marker === null) await gh.comment(config.control_issue, body);
    else if (checked || bad.length) await gh.editComment(marker, body);
  }

  async settle({ dispatch: d, outcome, reason }, state) {
    // 先拿掉 cloud-run 再做別的：它還在時加其他標籤會再啟動一次。
    await this.gh.removeLabel(d.issue, LABELS.run);
    await this.gh.comment(d.issue, settledBody(d.id, outcome, reason));
    if ((outcome === 'failed' || outcome === 'cancelled') && !ON_CONTROL.includes(d.role)) await this.release(d.issue, state);
    this.log(`ACTION settle #${d.issue} ${d.role} ${d.id} ${outcome} ${reason}`);
  }

  /** 放開雲端的認領；已經放開或由本機 session 接走的不動。先拿掉負責人再留言：中途失敗時單子不會卡在「有人認領」。 */
  async release(n, state) {
    if (!cloudHeld(history(state), n)) return;
    await this.gh.request('DELETE', `/issues/${n}/assignees`, { assignees: [state.owner] });
    await this.gh.comment(n, format.release(n));
  }

  async claim({ issue }, state) {
    await this.gh.comment(issue, format.claim(issue));
    await this.gh.request('POST', `/issues/${issue}/assignees`, { assignees: [state.owner] });
    this.log(`ACTION claim #${issue}`);
  }

  /** 派工留言就是鎖：寫完重讀，整個 repo 還沒結束的派工裡最早的那一則不是自己就收回，不啟動。 */
  async dispatch(step, state) {
    const d = { ...step, id: newDispatchId(this.now(), this.random?.()) };
    const comment = await this.gh.comment(d.issue, dispatchBody(d));
    const fresh = await this.store.load();
    const h = history(fresh);
    const first = h.dispatches.find(item => !item.settled);
    if (first?.id !== d.id || dailyFull(fresh, h, 0)) {
      await this.gh.deleteComment(comment.id);
      this.log(`ACTION dispatch-lost #${d.issue} ${d.id}`);
      return 'stop';
    }
    if (!ON_CONTROL.includes(d.role)) await this.claim({ issue: d.issue }, state);
    if (['check', 'review'].includes(d.role)) await this.recheck(d);
    try {
      await this.starter.start(d);
      this.log(`ACTION dispatch #${d.issue} ${d.role} ${d.id}`);
    } catch (error) {
      if (!(error instanceof StartError)) throw error;
      this.log(`ACTION start-failed #${d.issue} ${d.role} ${d.id} ${error.reason}`);
      if (!error.unknown) await this.settle({ dispatch: d, outcome: 'failed', reason: error.reason }, await this.store.load());
      // 啟動失敗後這一輪就停：下一次觸發再試，不在同一輪連續撞同一個錯。
      if (!error.reason.startsWith('refused-')) return 'stop';
    }
    return undefined;
  }

  /** 這一版已經是 cloud-check 通過、又要重跑：叫醒寫狀態的流程檔，先把舊的通過改成 pending。只有它寫得了狀態；叫不醒時照樣重跑。 */
  async recheck({ pr, sha }) {
    try {
      if ((await currentStatus(this.gh, sha))?.state === 'success') await this.gh.comment(pr, checkRetryBody(sha, RETRY_WHY.rerun));
    } catch (error) { this.log(`WARN recheck ${error.message}`); }
  }

  /** 審查通過了，cloud-check 還沒寫好：叫醒寫狀態的流程檔。 */
  async wakeStatus({ issue, pr, sha }) {
    await this.gh.comment(pr, checkRetryBody(sha, RETRY_WHY.unwritten));
    this.log(`ACTION wake-status #${issue} PR #${pr} ${sha}`);
  }

  async request(step) {
    const asked = step.options ? [] : questionParts(step.facts.question).options.map(([key]) => key);
    const body = requestBody({ ...step, options: step.options ?? [...(asked.length ? asked : ['retry']), 'drop'] });
    if (step.comment) await this.gh.editComment(step.comment, body);
    else await this.gh.comment(step.issue, body);
    await this.labelOwner(step);
    await this.wake('needs-owner');
    this.log(`ACTION request #${step.issue} ${step.kind} ${step.id} ${step.reason}`);
  }

  async labelOwner({ issue }) { await this.gh.addLabel(issue, LABELS.owner); }

  /** 叫醒外部工具用的 Deployment，environment 和放鑰匙的那個分開；只在請求或「可以合併」剛寫好時送一次，失敗不影響流程。 */
  async wake(environment) {
    // 雲端 session 建 Deployment 會被擋（403）；外部工具改靠標籤與定時對帳發現。
    if (this.config.coordinator === 'cloud') return;
    try {
      const { default_branch: ref } = await this.gh.get('');
      const deployment = await this.gh.request('POST', '/deployments', { ref, environment, description: environment, required_contexts: [], auto_merge: false, production_environment: false });
      await this.gh.request('POST', `/deployments/${deployment.id}/statuses`, { state: 'success' });
    } catch (error) { this.log(`WARN wake ${error.message}`); }
  }

  async void({ issue, request }) {
    await this.gh.editComment(request.comment.id, voidBody(request));
    await this.gh.removeLabel(issue, LABELS.owner);
    this.log(`ACTION void #${issue} ${request.id}`);
  }

  async stop(step) {
    await this.gh.addLabel(step.issue, LABELS.stop);
    if (step.exists) await this.labelOwner(step);
    else await this.request(step);
  }

  async answer({ issue, request, option }, state) {
    // 先記下已回答再做後續：中斷後重跑不會把同一個回答套用兩次。
    // 問題那一則之後會改寫成下一個問題，所以這次列過哪些抄在這裡。
    const seen = format.seen(parse.seen(request.comment.body));
    await this.gh.comment(issue, `${format.answered(request, option)}${seen && `\n${seen}`}\n\n已收到擁有者的回答。`);
    if (request.kind === 'stop') await this.gh.removeLabel(issue, LABELS.stop);
    else if (option === 'drop') {
      await this.gh.removeLabel(issue, LABELS.cloud);
      await this.release(issue, state);
    } else if (request.kind === 'decision') for (const label of ['ready-for-human', 'needs-info']) await this.gh.removeLabel(issue, label);
    await this.gh.removeLabel(issue, LABELS.owner);
    this.log(`ACTION answer #${issue} ${request.id} ${option}`);
  }

  async unlabel({ issue, label }) {
    await this.gh.removeLabel(issue, label);
    this.log(`ACTION unlabel #${issue} ${label}`);
  }

  async macIssue({ issue, blocking }, state) {
    const { title } = state.issues.find(({ number }) => number === issue);
    const body = `來自 #${issue}：${blocking ? '這張要先在 Mac 上驗證，原單會等這張關閉後才繼續。' : '雲端會先完成並交付，這張只補 Mac 上的真機驗證。'}\n\n驗證 #${issue} 驗收條件裡需要真機的部分，把結果留在這裡再關閉。`;
    const created = await this.gh.request('POST', '/issues', { title: `Mac 驗證：${title}`, body, labels: ['needs-triage', LABELS.mac] });
    await this.gh.comment(issue, `CLOUD_MAC issue=${created.number}\n\nMac 驗證單：#${created.number}`);
    this.log(`ACTION mac-issue #${issue} → #${created.number}`);
  }

  /** 主線檢查沒過、沒有跑到或演練完：開一張單；同類的單還開著就補一則留言。總開關上的紀錄最後才寫，中斷時下一次會接著補。 */
  async mainIssue({ issue, report }, state) {
    const { gh } = this;
    const h = history(state);
    const title = MAIN_TITLES[report.kind];
    const body = mainIssueBody(report, { control: issue, lastPass: lastMainPass(h, report.dispatch) });
    const mine = raw => raw?.state === 'open' && !raw.pull_request && raw.title === title && raw.user.login === state.owner;
    // 開過的編號記在總開關；另外照標題找一次，補上開了單、還沒來得及記下的。
    let found = (await gh.list('/issues?state=open&labels=needs-triage')).find(mine);
    for (const { issue: number } of found ? [] : h.mainIssues.toReversed()) { const raw = await gh.find(`/issues/${number}`); if (mine(raw)) { found = raw; break; } }
    if (found) await gh.comment(found.number, body);
    else found = await gh.request('POST', '/issues', { title, body, labels: ['needs-triage'] });
    await gh.comment(issue, `${format.mainIssue(report.dispatch.id, found.number)}\n\n${title}：#${found.number}`);
    this.log(`ACTION main-issue ${report.kind} #${found.number} ${report.dispatch.sha}`);
  }

  async done({ issue, pr }, state) {
    // 先關單再留完成紀錄：中斷時由已關閉單的收尾接著做，不會把做完的單再派一次。
    if (state.issues.some(({ number }) => number === issue)) await this.gh.request('PATCH', `/issues/${issue}`, { state: 'closed', state_reason: 'completed' });
    await this.gh.comment(issue, `CLOUD_DONE pr=${pr}\n\nPR #${pr} 已合併。`);
    this.log(`ACTION done #${issue} PR #${pr}`);
    const { labels = [] } = await this.gh.get(`/pulls/${pr}`);
    if (labels.some(({ name }) => name === LABELS.ready)) await this.onPull(pr, () => this.gh.removeLabel(pr, LABELS.ready));
    await this.tidy({ issue }, state);
  }

  /** 做完或關掉的單：放開認領，拿掉流程自己加的標籤。 */
  async tidy({ issue }, state) {
    await this.release(issue, state);
    for (const label of [LABELS.run, LABELS.owner]) await this.gh.removeLabel(issue, label);
    this.log(`ACTION tidy #${issue}`);
  }

  /** 手動要求的回顧：寫成總開關上的留言，名額被占用、停止中或這次執行被取代都不會丟。自己不派工，由下一輪執行來做。 */
  async requestRetro(run) {
    const { gh, config } = this;
    const [owner] = gh.repo.split('/');
    const found = (await gh.list(`/issues?state=open&labels=${LABELS.cloud},retro-candidates`)).filter(raw => !raw.pull_request && raw.user.login === owner);
    if (!found.length) { this.log('NO_RETRO_CANDIDATES 沒有開著的雲端回顧候選，不啟動回顧'); return; }
    await gh.comment(config.control_issue, `${format.retroRequest(run)}\n\n擁有者要求跑一次回顧（目前 ${found.length} 張候選）。名額空出來就啟動，不看張數與時間門檻。`);
    this.log(`ACTION retro-request ${found.length} 張候選`);
    // GITHUB_TOKEN 寫的留言不會觸發流程；自己叫醒要多一個 actions 的寫入權限，所以交給下一輪。
    this.log('已記下，下一輪執行會做；要馬上做就再手動執行一次、不勾選回顧');
  }

  async retroEmpty({ id, run }) {
    await this.gh.editComment(id, `${format.retroRequest(run, 'empty')}\n\n輪到時已經沒有開著的雲端回顧候選，這次不跑回顧。`);
    this.log('ACTION retro-empty');
  }

  /** 在 PR 上加標籤或留言；GitHub 說沒有權限時印出來、記下這個 PR，回傳 false。不自己加權限，也不讓其他單跟著停。 */
  async onPull(pr, write) {
    try { await write(); return true; } catch (error) {
      if (error.status !== 403) throw error;
      this.refused.add(pr);
      this.log(`READY_REFUSED PR #${pr} GitHub 不讓這次執行在 PR 上加標籤或留言，可能要 pull-requests: write。PR 停在可以合併，增加權限要先問擁有者`);
      return false;
    }
  }

  async ready(step) {
    const { pr, comment, posted, from } = step;
    const body = readyBody({ ...step, ...from });
    const done = await this.onPull(pr, async () => {
      if (!posted) await (comment ? this.gh.editComment(comment, body) : this.gh.comment(pr, body));
      await this.gh.addLabel(pr, LABELS.ready);
    });
    if (!done) return;
    if (!posted) await this.wake(LABELS.ready);
    this.log(`ACTION ready #${step.issue} PR #${pr} ${step.sha}`);
  }

  async unready({ issue, pr, last }) {
    const done = await this.onPull(pr, async () => {
      await this.gh.removeLabel(pr, LABELS.ready);
      if (last?.state === 'open') await this.gh.editComment(last.comment.id, readyBody({ ...last, state: 'void' }));
    });
    if (done) this.log(`ACTION unready #${issue} PR #${pr}`);
  }

  /** 送出合併前最後再看一次；不合併時回傳原因。設定、停止標籤、PR 的版本與主線都可能在這次執行途中改變。 */
  async mergeProblem({ pr, sha }) {
    const { gh } = this;
    const { config, active } = await loadConfig(gh);
    if (!active || !isDeepStrictEqual(config, this.config)) return 'config-changed';
    if (config.merge_mode !== 'auto') return 'not-auto';
    if ((await gh.get(`/issues/${config.control_issue}`)).labels.some(({ name }) => name === LABELS.stop)) return 'stopped';
    const { default_branch: base } = await gh.get('');
    const now = await gh.get(`/pulls/${pr}`);
    if (now.state !== 'open' || now.head.sha !== sha || now.base.ref !== base) return 'pr-changed';
    const main = (await gh.get(`/branches/${encodeURIComponent(base)}`)).commit.sha;
    return (await gh.get(`/compare/${main}...${sha}?per_page=1`)).behind_by === 0 ? null : 'behind';
  }

  /** 照這份狀態，結論是不是還是合併同一個 PR 的同一版：審查留言、檢查、草稿、認領都可能剛剛改變。 */
  stillMerges({ pr, sha }, state) {
    const action = this.nextMerge(state);
    return action?.pr === pr && action.sha === sha;
  }

  /** 送出前最後一次：重讀這個 PR 的狀態與擁有者帳號寫的東西，用同一套規則再判斷。還能合併時 null，否則是原因；讀不到就不合併。 */
  async lastLook(step, state) {
    let fresh;
    try { fresh = await this.store.reread(state, state.prs.get(step.issue)); } catch (error) { this.log(`WARN reread ${error.message}`); return 'reread-failed'; }
    if (!fresh) return 'pr-changed';
    return this.stillMerges(step, fresh) ? null : 'state-changed';
  }

  /** 照這份狀態該合併的那一步，沒有時 null。雲端的合併工作只看派給它的那一個 PR 與版本，要合併誰看它接手的派工。 */
  nextMerge(state) {
    const role = this.config.coordinator === 'cloud' ? this.role() : null;
    const step = role ? mergeStep(state, { issue: role.issue, self: role.id }) : decide(state, { secret: this.secret, merger: 'here', refused: this.refused }).action;
    return step?.type === 'merge' && (!role || (step.pr === role.pr && step.sha === role.sha)) ? step : null;
  }

  /**
   * 合併一個 PR。慢的先做：重讀全部狀態（含主線的檢查）、核對設定與停止標籤、確認鎖。最後才重讀這個 PR，之後只剩留紀錄與合併兩個請求，
   * 這兩步之間不要再加別的：GitHub 只能用 sha 鎖住 commit，鎖不住留言，中間越久，剛寫的「不要合併」越容易漏掉。
   * 先留紀錄再合併，主線核對靠它認出自動合併。被拒時不重試，下一次判斷會改成交給外部工具。 */
  async putMerge(step) {
    const { issue, pr, sha, from } = step;
    const state = await this.load();
    const problem = await this.mergeProblem(step) ?? (this.stillMerges(step, state) ? null : 'state-changed')
      // 重讀狀態要一段時間：鎖已被別人接手時不寫也不合併。
      ?? (this.hold() ? null : 'lock-lost') ?? await this.lastLook(step, state);
    if (problem) { this.log(`ACTION merge-skipped PR #${pr} ${problem}`); return problem; }
    await this.gh.comment(pr, mergeBody({ pr, sha, ...from }));
    try {
      // sha 讓 GitHub 拒絕在最後一次核對之後才推上去的內容。
      await this.gh.request('PUT', `/pulls/${pr}/merge`, { sha, merge_method: 'merge' });
    } catch (error) {
      this.log(`ACTION merge-refused PR #${pr} ${error.status ?? 'error'}`);
      return 'refused';
    }
    this.log(`ACTION merge #${issue} PR #${pr} ${sha}`);
    return null;
  }

  async merge(step, state) {
    const problem = await this.putMerge(step);
    if (['config-changed', 'not-auto', 'stopped'].includes(problem)) return 'stop';
    if (problem) return undefined;
    await this.done(step, state);
    // GITHUB_TOKEN 的合併不會觸發 push 流程，所以在這裡核對主線，再接著派下一張。
    await this.audit();
    return undefined;
  }

  /** 只負責合併的 job：從頭重讀並重新判斷，不用前一個 job 的結論。收尾、核對主線與派下一張由後面的總管 job 做。 */
  async mergeOnly() {
    const { merge_mode: merge, start_mode: start } = this.config;
    if (merge !== 'auto' || start !== 'label') { this.log(`MERGE_SKIPPED merge_mode=${merge} start_mode=${start}`); return; }
    if (this.config.coordinator === 'cloud' && this.role()?.role !== 'merge') { this.log('MERGE_SKIPPED 這個 session 接手的不是合併派工'); return; }
    const action = this.nextMerge(await this.load());
    if (!action) { this.log('MERGE_SKIPPED 重新核對後沒有可以合併的 PR'); return; }
    await this.putMerge(action);
  }
}

/** 拿鎖，占著時等一下再試；拿不到時 false。 */
async function acquire(lock, sleep) {
  for (let i = 0; i < 8; i += 1) { if (lock.acquire()) return true; await sleep(15_000); }
  return false;
}

/**
 * 雲端 session 裡的一輪：全程拿著鎖。timed 時留一則紀錄，結束時補上做了幾個動作、幾次 GitHub 請求、幾秒。
 * 紀錄在拿鎖之前就寫，拿不到鎖或拿鎖時出錯的那一次才算得進每日上限。只新增、只改自己這一則，不影響拿著鎖的那一個。
 */
async function inCloud(coordinator, { command, timed, lock, session, sleep, env }) {
  const { gh, config, log, now } = coordinator;
  const start = now();
  const tick = { id: newDispatchId(start, coordinator.random?.()), session };
  const usage = () => usageLines({ id: tick.id, role: 'tick' }, sessionUsage(env));
  const record = timed && await gh.comment(config.control_issue, `${format.tick({ ...tick, state: 'started' })}\n\n定時總管開始。\n\n${usage()}`);
  if (!await acquire(lock, sleep)) {
    log('TICK_BUSY');
    if (record) await gh.editComment(record.id, `${format.tick({ ...tick, state: 'busy' })}\n\n定時總管拿不到鎖，這次什麼都沒做；拿著鎖的那一個會接著做。\n\n${usage()}`);
    return;
  }
  coordinator.hold = () => lock.renew();
  try {
    if (command === 'merge') { await coordinator.mergeOnly(); return; }
    await coordinator.run();
    if (record && lock.renew()) await gh.editComment(record.id, `${format.tick({ ...tick, state: 'done', actions: coordinator.actions, requests: gh.requests, seconds: Math.round((now() - start) / 1000) })}\n\n定時總管結束。這個 session 用了多少 token 見下一行，額度看上面的連結。\n\n${usage()}`);
  } finally { lock.release(); }
}

const HANDLERS = {
  settle: 'settle', claim: 'claim', dispatch: 'dispatch', request: 'request', 'label-owner': 'labelOwner', void: 'void', stop: 'stop',
  answer: 'answer', unlabel: 'unlabel', 'mac-issue': 'macIssue', 'main-issue': 'mainIssue', done: 'done', tidy: 'tidy', 'retro-empty': 'retroEmpty', merge: 'merge', ready: 'ready', unready: 'unready', 'wake-status': 'wakeStatus',
};

/** 各自能跑的指令；設定的 coordinator 不是自己時什麼都不做。 */
const COMMANDS = { actions: ['run', 'merge', 'request-retro'], cloud: ['tick', 'merge'] };

/** 讀 main 上的設定；停用、沒有總開關 Issue 或有錯時 active 是 false。 */
export async function loadConfig(gh) {
  const { default_branch: base } = await gh.get('');
  const { config, errors } = parseConfig(await readConfigText(gh, base));
  return { config, errors, active: config.enabled && config.control_issue !== null && !errors.length };
}

export async function main(argv, env, { fetch = globalThis.fetch, log = console.log, ...options } = {}) {
  const [command, flag] = argv;
  const timed = command === 'tick' && flag === '--timed';
  if (argv.length !== (timed ? 2 : 1) || !['run', 'merge', 'mode', 'tick', 'request-retro'].includes(command)) { console.error('用法：node scripts/cloud/coordinator.mjs run | merge | mode | tick [--timed] | request-retro'); return 2; }
  const here = env.CLAUDE_CODE_REMOTE === 'true' ? 'cloud' : 'actions';
  const cloudFetch = options.cloudFetch ?? ghFetch(env);
  const gh = here === 'cloud'
    ? new GitHub({ repo: options.repo ?? (await (await cloudFetch('https://api.github.com/repos/{owner}/{repo}', { method: 'GET' })).json()).full_name, fetch: cloudFetch, ...(options.sleep ? { sleep: options.sleep } : {}) })
    : new GitHub({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPOSITORY, fetch, ...(options.sleep ? { sleep: options.sleep } : {}) });
  const { config, errors, active } = await loadConfig(gh);
  if (command === 'mode') { log(`start_mode=${active && config.coordinator === here ? config.start_mode : 'off'}`); log(`merge_mode=${config.merge_mode}`); return 0; }
  if (!config.enabled) { log('DISABLED'); return 0; }
  if (errors.length) { log(`CONFIG_ERROR ${errors.join('；')}`); return 1; }
  if (!active) { log('DISABLED control_issue 是 null'); return 0; }
  if (config.coordinator !== here || !COMMANDS[here].includes(command)) { log(`NOT_HERE coordinator=${config.coordinator}`); return 0; }
  const secret = env.CLOUD_REVIEW_SECRET;
  const mask = value => { if (env.GITHUB_ACTIONS === 'true') process.stdout.write(`::add-mask::${value}\n`); };
  const starter = config.start_mode === 'api'
    ? apiStarter({ url: env.CLOUD_FIRE_URL, token: env.CLOUD_FIRE_TOKEN, secret, repo: gh.repo, mask, fetch })
    : labelStarter(gh);
  const coordinator = new Coordinator({ gh, config, starter, secret, log, now: options.now, random: options.random, role: options.role });
  if (here === 'cloud') {
    const session = sessionUrl(env);
    await inCloud(coordinator, { command, timed, session, env, lock: options.lock ?? new Lock({ owner: session, env }), sleep: options.sleep ?? (ms => new Promise(resolve => { setTimeout(resolve, ms); })) });
  } else if (command === 'request-retro') await coordinator.requestRetro(env.GITHUB_RUN_ID);
  else if (command === 'merge') await coordinator.mergeOnly();
  else if (await coordinator.run() && env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, 'merge=yes\n');
  return coordinator.refused.size ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2), process.env); } catch (error) {
    // 輸出可能被貼到公開的 Issue：GitHub 的錯誤只帶 API 路徑與狀態碼，其他的拿掉網址與本機路徑。
    console.error(error instanceof HttpError ? error.message : scrub(error.message));
    process.exitCode = 1;
  }
}
