#!/usr/bin/env node
// 雲端流程的總管：讀 GitHub 上的單、PR、標籤與留言，決定並執行下一步。固定程式，不是 Claude session；設計見 docs/cloud-flow.md 與 ADR 0006。
// 用法：node scripts/cloud/coordinator.mjs run      在 Actions 裡跑一輪：先核對主線，再一直做到沒有事
//       node scripts/cloud/coordinator.mjs request-retro   記下擁有者手動要求的回顧再叫醒一輪；沒有候選時印 `NO_RETRO_CANDIDATES`，不記
//       node scripts/cloud/coordinator.mjs mode     只印 `start_mode=<label|api|off>`，給流程檔挑 job；設定停用或有錯時是 off
// 環境變數：GITHUB_TOKEN、GITHUB_REPOSITORY；start_mode 是 api 時另要 CLOUD_FIRE_URL、CLOUD_FIRE_TOKEN、CLOUD_REVIEW_SECRET。
// stdout：每個動作一行 `ACTION <種類> …`，沒事做時 `IDLE`；`DISABLED`、`CONFIG_ERROR <原因>` 時不啟動也不合併。審查代碼與 secrets 不印。
// exit：0 正常；1 設定錯誤或 GitHub 讀寫失敗（下一次觸發會重讀狀態接著做）；2 用法錯誤。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LABELS, LIMITS, parseConfig } from './lib/config.mjs';
import { GitHub } from './lib/github.mjs';
import { cloudHeld, decide, dispatchesToday, history } from './lib/decide.mjs';
import { format, newDispatchId } from './lib/protocol.mjs';
import { dispatchBody, questionParts, requestBody, settledBody, voidBody } from './lib/render.mjs';
import { StartError, apiStarter, labelStarter } from './lib/start.mjs';
import { Store, readConfigText } from './lib/state.mjs';
import { auditMain } from './lib/audit.mjs';

/** 一輪最多做這麼多動作；正常一張單一輪不到十個，超過就是判斷在原地打轉。 */
const MAX_ACTIONS = 60;

export class Coordinator {
  constructor({ gh, config, starter, secret, now = Date.now, log = console.log, random }) {
    Object.assign(this, { gh, config, starter, secret, now, log, random });
    this.store = new Store({ gh, config, now });
  }

  async run() {
    let previous;
    await this.audit();
    for (let i = 0; i < MAX_ACTIONS; i += 1) {
      const state = await this.store.load();
      if (this.config.start_mode === 'label' && state.control.author !== state.owner) throw new Error('總開關 Issue 要由 repo 擁有者開，不然 routine 的作者過濾擋下回顧');
      const { action, notes } = decide(state, { secret: this.secret });
      if (!action) {
        for (const note of [...(state.ignored.length ? [`略過不是擁有者開的單：${state.ignored.join('、')}`] : []), ...notes]) this.log(note);
        this.log('IDLE');
        return;
      }
      const key = JSON.stringify([action.type, action.issue, action.id, action.dispatch?.id, action.role, action.sha, action.label, action.option]);
      if (key === previous) throw new Error(`同一個動作連續出現兩次：${action.type} #${action.issue ?? action.dispatch?.issue}`);
      previous = key;
      if (await this[HANDLERS[action.type]](action, state) === 'stop') return;
    }
    throw new Error(`一輪超過 ${MAX_ACTIONS} 個動作`);
  }

  /** 核對主線；不合格時先掛 cloud-stop，再記一則 CLOUD_AUDIT_BAD，請求留言由 decide 的停止判斷補上。 */
  async audit() {
    const { gh, config } = this;
    const { default_branch: base } = await gh.get('');
    const { bad, head, marker, checked } = await auditMain(gh, { base, control: config.control_issue, mergeMode: config.merge_mode });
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
    if ((outcome === 'failed' || outcome === 'cancelled') && d.role !== 'retro') await this.release(d.issue, state);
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
    if (first?.id !== d.id || dispatchesToday(fresh, h) > LIMITS.daily) {
      await this.gh.deleteComment(comment.id);
      this.log(`ACTION dispatch-lost #${d.issue} ${d.id}`);
      return 'stop';
    }
    if (d.role !== 'retro') await this.claim({ issue: d.issue }, state);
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

  async request(step) {
    const asked = step.options ? [] : questionParts(step.facts.question).options.map(([key]) => key);
    const body = requestBody({ ...step, options: step.options ?? [...(asked.length ? asked : ['retry']), 'drop'] });
    if (step.comment) await this.gh.editComment(step.comment, body);
    else await this.gh.comment(step.issue, body);
    await this.labelOwner(step);
    await this.wake();
    this.log(`ACTION request #${step.issue} ${step.kind} ${step.id} ${step.reason}`);
  }

  async labelOwner({ issue }) { await this.gh.addLabel(issue, LABELS.owner); }

  /** 叫醒外部工具用的 Deployment，environment 和放鑰匙的那個分開；只在請求剛寫好時送一次，失敗不影響流程。 */
  async wake() {
    try {
      const { default_branch: ref } = await this.gh.get('');
      const deployment = await this.gh.request('POST', '/deployments', { ref, environment: 'needs-owner', description: 'needs-owner', required_contexts: [], auto_merge: false, production_environment: false });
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
    await this.gh.comment(issue, `${format.answered(request, option)}\n\n已收到擁有者的回答。`);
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

  async done({ issue, pr }, state) {
    // 先關單再留完成紀錄：中斷時由已關閉單的收尾接著做，不會把做完的單再派一次。
    if (state.issues.some(({ number }) => number === issue)) await this.gh.request('PATCH', `/issues/${issue}`, { state: 'closed', state_reason: 'completed' });
    await this.gh.comment(issue, `CLOUD_DONE pr=${pr}\n\nPR #${pr} 已合併。`);
    this.log(`ACTION done #${issue} PR #${pr}`);
    await this.tidy({ issue }, state);
  }

  /** 做完或關掉的單：放開認領，拿掉流程自己加的標籤。 */
  async tidy({ issue }, state) {
    await this.release(issue, state);
    for (const label of [LABELS.run, LABELS.owner]) await this.gh.removeLabel(issue, label);
    this.log(`ACTION tidy #${issue}`);
  }

  /** 手動要求的回顧：寫成總開關上的留言，名額被占用、停止中或這次執行被取代都不會丟。自己不派工，另外叫醒一輪來做。 */
  async requestRetro(run) {
    const { gh, config } = this;
    const [owner] = gh.repo.split('/');
    const found = (await gh.list(`/issues?state=open&labels=${LABELS.cloud},retro-candidates`)).filter(raw => !raw.pull_request && raw.user.login === owner);
    if (!found.length) { this.log('NO_RETRO_CANDIDATES 沒有開著的雲端回顧候選，不啟動回顧'); return; }
    await gh.comment(config.control_issue, `${format.retroRequest(run)}\n\n擁有者要求跑一次回顧（目前 ${found.length} 張候選）。名額空出來就啟動，不看張數與時間門檻。`);
    this.log(`ACTION retro-request ${found.length} 張候選`);
    // GITHUB_TOKEN 寫的留言不會觸發流程，workflow_dispatch 可以。
    const { default_branch: ref } = await gh.get('');
    try { await gh.request('POST', '/actions/workflows/cloud-coordinator.yml/dispatches', { ref }); } catch (error) { this.log(`WARN 沒叫醒總管，下一次觸發再做：${error.message}`); }
  }

  async retroEmpty({ id, run }) {
    await this.gh.editComment(id, `${format.retroRequest(run, 'empty')}\n\n輪到時已經沒有開著的雲端回顧候選，這次不跑回顧。`);
    this.log('ACTION retro-empty');
  }

  async merge({ issue, pr, sha }, state) {
    if (this.config.merge_mode !== 'auto') throw new Error('merge_mode 不是 auto，不合併');
    // 合併前最後再看一次停止標籤；sha 讓 GitHub 拒絕這之後才推上去的內容。
    const control = await this.gh.get(`/issues/${this.config.control_issue}`);
    if (control.labels.some(({ name }) => name === LABELS.stop)) return 'stop';
    await this.gh.comment(issue, `CLOUD_MERGE pr=${pr} sha=${sha}\n\n檢查與獨立審查都通過，合併這一版。`);
    try {
      await this.gh.request('PUT', `/pulls/${pr}/merge`, { sha, merge_method: 'merge' });
    } catch (error) {
      this.log(`ACTION merge-refused PR #${pr} ${error.status ?? 'error'}`);
      return 'stop';
    }
    this.log(`ACTION merge #${issue} PR #${pr} ${sha}`);
    await this.done({ issue, pr }, state);
    // GITHUB_TOKEN 的合併不會觸發 push 流程，所以在這裡核對主線，再接著派下一張。
    await this.audit();
    return undefined;
  }
}

const HANDLERS = {
  settle: 'settle', claim: 'claim', dispatch: 'dispatch', request: 'request', 'label-owner': 'labelOwner', void: 'void', stop: 'stop',
  answer: 'answer', unlabel: 'unlabel', 'mac-issue': 'macIssue', done: 'done', tidy: 'tidy', 'retro-empty': 'retroEmpty', merge: 'merge',
};

/** 讀 main 上的設定；停用、沒有總開關 Issue 或有錯時 active 是 false。 */
export async function loadConfig(gh) {
  const { default_branch: base } = await gh.get('');
  const { config, errors } = parseConfig(await readConfigText(gh, base));
  return { config, errors, active: config.enabled && config.control_issue !== null && !errors.length };
}

export async function main(argv, env, { fetch = globalThis.fetch, log = console.log, ...options } = {}) {
  const [command] = argv;
  if (argv.length !== 1 || !['run', 'mode', 'request-retro'].includes(command)) { console.error('用法：node scripts/cloud/coordinator.mjs run | mode | request-retro'); return 2; }
  const gh = new GitHub({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPOSITORY, fetch, ...(options.sleep ? { sleep: options.sleep } : {}) });
  const { config, errors, active } = await loadConfig(gh);
  if (command === 'mode') { log(`start_mode=${active ? config.start_mode : 'off'}`); return 0; }
  if (!config.enabled) { log('DISABLED'); return 0; }
  if (errors.length) { log(`CONFIG_ERROR ${errors.join('；')}`); return 1; }
  if (!active) { log('DISABLED control_issue 是 null'); return 0; }
  const secret = env.CLOUD_REVIEW_SECRET;
  const mask = value => { if (env.GITHUB_ACTIONS === 'true') process.stdout.write(`::add-mask::${value}\n`); };
  const starter = config.start_mode === 'api'
    ? apiStarter({ url: env.CLOUD_FIRE_URL, token: env.CLOUD_FIRE_TOKEN, secret, repo: gh.repo, mask, fetch })
    : labelStarter(gh);
  const coordinator = new Coordinator({ gh, config, starter, secret, log, now: options.now, random: options.random });
  if (command === 'request-retro') await coordinator.requestRetro(env.GITHUB_RUN_ID);
  else await coordinator.run();
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2), process.env); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
