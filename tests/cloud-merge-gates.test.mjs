// 自動合併的三道關（docs/cloud-flow.md 的「誰決定合併」）：審查寫過要問就跨次保留、主線要過、擁有者帳號寫的要修正與看不懂的東西。
// 每一種都在兩個地方驗：派合併之前，以及合併工作核對完、真正送出之前。
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GitHub, ghFetch } from '../scripts/cloud/lib/github.mjs';
import { format, parse } from '../scripts/cloud/lib/protocol.mjs';
import { checkRetryBody, readyBody } from '../scripts/cloud/lib/render.mjs';
import { mainGate } from '../scripts/cloud/main-verdict.mjs';
import { reviewComment } from '../scripts/cloud/session.mjs';
import { CONTROL, FOOTER, HOUR, OWNER, REPO, VIA_CLOUD, World, session } from './helpers/fake-cloud-github.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const CONFIGS = {
  actions: { merge_mode: 'auto', start_mode: 'label' },
  cloud: { coordinator: 'cloud', merge_mode: 'auto', start_mode: 'label', checks_mode: 'reviewer' },
};
const OTHER = 'd-20261228-0000feed';
/** 走到審查寫好通過、總管還沒判斷要不要合併。before 在審查之前改世界。 */
const reviewed = async (config, before = () => {}) => {
  const w = new World(config);
  before(w);
  w.issue(7);
  const pr = await w.implement(7);
  const d = await w.startReview(7);
  w.review(d, 2, 'pass', { check: w.passLine(pr.sha) });
  return { w, pr, d };
};
/** 總管決定要不要合併；要的話 actions 是合併 job 等著，cloud 是合併工作派出並接手。 */
const decideMerge = async ({ w }) => {
  await w.run();
  if (!w.cloud) return w.log.at(-1) === 'MERGE_PENDING';
  const d = w.active().find(({ role }) => role === 'merge');
  if (!d) return false;
  w.ack(d, 3);
  w.role = { id: d.id, role: d.role, issue: d.issue, pr: d.pr, sha: d.sha, session: session(3) };
  return true;
};
const send = w => w.run('merge');
/** 合併工作讀完第一次、覺得可以合併之後才改變；每次讀狀態都從 /issues/comments 開始讀留言。 */
const later = (w, change) => {
  const real = w.route.bind(w);
  const seen = { reads: 0 };
  w.route = (method, path, ...rest) => {
    if (method === 'GET' && path === '/issues/comments' && (seen.reads += 1) === 2) change();
    return real(method, path, ...rest);
  };
  return seen;
};
const local = (w, pr, body, extra = {}) => w.comment(pr.number, body, OWNER, extra);
const gated = (w, pr, id, verdict, gate) => `${format.review(id, pr.sha, verdict, session(8))}\n\n${gate}\n\n看過了。`;
const RED = [{ status: 'completed', conclusion: 'failure', steps: [{ name: 'x' }] }];
const IDLE = { conclusion: 'failure', jobs: [{ status: 'completed', conclusion: 'failure', steps: [] }] };

/** 主線最新的 commit 只有一次還沒開始的執行。 */
const queued = (w, fields = {}) => { w.noMainRuns(); w.mainRun({ conclusion: null, status: 'queued', jobs: [], ...fields }); };
/** 流程檔有兩個 job，只有 checks 跑完整檢查。 */
const TWO_JOBS = 'jobs:\n  lint:\n    steps:\n      - run: lint\n  # 說明\n  checks:\n    name: "完整檢查" # 說明\n    steps:\n      - name: bin/check\n        run: |\n          bin/check\n';
const from = { work: OTHER, workSession: session(1), review: OTHER, reviewSession: session(2) };
const USAGE = 'CLOUD_USAGE d-20261228-0000feed role=review model=claude-opus-5-6 input=1 cache_read=2 cache_write=3 output=4\nCLOUD_USAGE d-20261228-0000feed role=review model=unknown input=unknown cache_read=unknown cache_write=unknown output=unknown';
const mergeText = pr => `${format.merge({ pr: pr.number, sha: pr.sha, ...from })}\n\n檢查與獨立審查都通過，合併這一版。`;
const readyText = (pr, state = 'open') => readyBody({ pr: pr.number, sha: pr.sha, ...from, by: 'auto', state });
const checkedText = (w, pr, sha = pr.sha) => `## 雲端完整檢查\n\n${format.checked(OTHER, sha, session(8))}\n\n${w.passLine(sha)}\n\n${USAGE}`;
const RETRIES = ['這個 commit 重新檢查中，先前的通過不再算數。', '審查與檢查結果已經貼出，但 commit 狀態還沒寫好，重新觸發一次。', '檢查結果已經貼出，但 commit 狀態還沒寫上去，重新觸發一次。'];
const STOP_TEXT = '等一下，不要合併';
/** 流程會在 PR 貼的固定格式，後面或中間多了一段字。 */
const APPENDED = {
  CLOUD_CHECK_RETRY: (w, pr) => `${format.checkRetry(pr.sha)}\n${STOP_TEXT}`,
  '完整的 CLOUD_CHECK_RETRY 留言': (w, pr) => `${checkRetryBody(pr.sha, RETRIES[0])}\n\n${STOP_TEXT}`,
  'CLOUD_CHECK_RETRY 的說明被換掉': (w, pr) => checkRetryBody(pr.sha, STOP_TEXT),
  CLOUD_MERGE: (w, pr) => `${format.merge({ pr: pr.number, sha: pr.sha, ...from })}\n\n${STOP_TEXT}`,
  'CLOUD_MERGE 同一行': (w, pr) => mergeText(pr).replace('\n', ` ${STOP_TEXT}\n`),
  '完整的 CLOUD_MERGE 留言': (w, pr) => `${mergeText(pr)}\n${STOP_TEXT}`,
  '完整的 CLOUD_READY 留言': (w, pr) => `${readyText(pr)}\n\n${STOP_TEXT}`,
  CLOUD_CHECKED: (w, pr) => `${checkedText(w, pr)}\n\n${STOP_TEXT}`,
  '別的 commit 的通過審查': (w, pr) => `${format.review(OTHER, 'd'.repeat(40), 'pass', session(8))}\n${STOP_TEXT}`,
  '雲端附註前面': (w, pr) => `${checkRetryBody(pr.sha, RETRIES[0])}\n${STOP_TEXT}${FOOTER}`,
  '雲端附註後面': (w, pr) => `${checkRetryBody(pr.sha, RETRIES[0])}${FOOTER}\n${STOP_TEXT}`,
};
/** 另一次審查的要不要問寫得不標準：都不能當成沒寫。 */
const ODD_GATES = ['- [x] owner_gate: needed', '1、owner_gate：needed', 'a) owner_gate: needed', '<b>owner_gate</b>: needed', '結論：owner_gate: needed', '## 判定 owner_gate: needed', '我認為 owner_gate: needed', '我認為 **owner_gate：** `unsure`', '結論：<b>file_gate</b>：<i>loosened</i>', '結論 `file_gate`: unsure', 'owner_gate: none 但上面的 file_gate: loosened 還在', '- owner_gate: needed 要先問', '**owner_gate:** needed 要先問', '  owner_gate: needed 要先問', 'owner_gate: Needed 要先問', 'owner_gate：needed 要先問', 'owner_gate：要先問', '`owner_gate`: unsure 看不出來', 'owner_gate: none', '1. owner_gate: needed 要先問', 'Owner_Gate needed', '- file_gate: loosened "docs/agents/a.md" 少一項', 'file_gate: loosened docs/agents/a.md 少一項'];
/** 會擋下的情況：名稱 → [改變, 結果]。結果是問題內文要有的字；'fix' 是退回修正；'wait' 是安靜地等。 */
const BLOCKS = {
  // 1. 同一版任何一次審查寫過要問
  '另一次審查寫 needed，沒有附檢查結果': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('needed', '要先問'))), /另一次審查認為要由擁有者決定：要先問/],
  '另一次審查寫 unsure': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('unsure', '看不出來'))), /另一次審查認為不確定要不要由擁有者決定：看不出來/],
  '另一次審查的 file_gate 寫放寬': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', `${format.ownerGate('none', 'x')}\n${format.fileGate('docs/agents/a.md', 'loosened', '少一項')}`)), /另一次審查寫「放寬」：.*少一項/],
  '另一次審查的 file_gate 寫不確定': [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', `${format.ownerGate('none', 'x')}\n${format.fileGate('docs/agents/a.md', 'unsure', '看不出來')}`)), /另一次審查寫「不確定」/],
  '寫 needed 的那次被編輯過': [(w, { pr }) => { w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('needed', '要先問'))).edited = w.tick(); }, /要先問/],
  '另一次審查被編輯過，已經看不到寫什麼': [(w, { pr }) => { w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('none', 'x'))).edited = w.tick(); }, /被編輯過，看不出原本/],
  ...Object.fromEntries(ODD_GATES.map(line => [`另一次審查寫得不標準：${line}`, [(w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', line)), /(?:owner_gate 或 file_gate 寫得不標準|這一版的另一次審查)/]])),
  // 2. 主線
  ...Object.fromEntries(['queued', 'waiting', 'pending', 'requested'].map(status => [`主線的檢查還沒開始：${status}`, [w => queued(w, { status }), 'queued']])),
  '主線的執行開始了，但沒有任何 job': [w => queued(w, { status: 'in_progress' }), 'queued'],
  '主線的 job 在排隊，一個步驟都沒跑': [w => queued(w, { status: 'in_progress', jobs: [{ name: 'checks', status: 'queued', conclusion: null, steps: [] }] }), 'queued'],
  '只有別的 job 開始跑，跑完整檢查的還在排隊': [w => { w.files.set('.github/workflows/checks.yml', TWO_JOBS); queued(w, { status: 'in_progress', jobs: [{ name: 'lint', status: 'in_progress', steps: [{ name: 'x' }] }, { name: '完整檢查', status: 'queued', steps: [] }] }); }, 'queued'],
  '重跑在排隊，只有上一次嘗試跑過': [w => queued(w, { run_attempt: 2, earlier: [{ name: 'checks', status: 'completed', conclusion: 'success', steps: [{ name: 'x' }] }] }), 'queued'],
  '檢查在排隊，別的流程有還沒處理好的失敗': [w => { queued(w); w.files.set('.github/workflows/weekly.yml', 'x'); w.mainRun({ workflow_id: 'weekly', path: '.github/workflows/weekly.yml', head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }); }, /還沒處理好的失敗/],
  '只有不是檢查的流程在排隊': [w => { w.files.set('.github/workflows/deploy.yml', 'jobs:\n  deploy:\n    steps:\n      - run: deploy\n'); queued(w, { workflow_id: 'deploy', path: '.github/workflows/deploy.yml' }); }, /沒有完整檢查的結果/],
  '執行算通過，但跑完整檢查的 job 被略過': [w => { w.files.set('.github/workflows/checks.yml', TWO_JOBS); w.noMainRuns(); w.mainRun({ jobs: [{ name: 'lint', status: 'completed', conclusion: 'success', steps: [{ name: 'x' }] }, { name: '完整檢查', status: 'completed', conclusion: 'skipped', steps: [] }] }); }, /沒有完整檢查的結果/],
  'GitHub 用 403 說太頻繁': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403, headers: { 'retry-after': '60' } }]; }, 'wait'],
  '主線最新的 commit 檢查沒過': [w => w.mainRun({ conclusion: 'failure', jobs: RED }), /主線最新的 commit 有檢查沒過/],
  '還在跑，但已經有 job 失敗': [w => w.mainRun({ conclusion: null, jobs: [...RED, { status: 'in_progress', conclusion: null, steps: [] }] }), /主線最新的 commit 有檢查沒過/],
  '主線之前的失敗還沒處理，最新的還在跑': [w => { w.mainRun({ head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }); w.mainRun({ conclusion: null }); }, /還沒處理好的失敗：.*checks\.yml/],
  '每週檢查的失敗還沒處理': [w => { w.files.set('.github/workflows/weekly.yml', 'x'); w.mainRun({ workflow_id: 'weekly', path: '.github/workflows/weekly.yml', head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }); }, /還沒處理好的失敗：.*weekly\.yml/],
  '別的檢查工具說沒過': [w => { w.mainChecks = [{ status: 'completed', conclusion: 'failure', app: { slug: 'other' } }]; }, /主線最新的 commit 有檢查沒過/],
  '檢查沒有開始，也證明不了': [w => { w.noMainRuns(); w.mainRun(IDLE); }, /沒有完整檢查的結果，而且它不是剛合併的雲端 PR/],
  '合併後本來就不跑檢查，也證明不了': [w => w.noMainRuns(), /沒有完整檢查的結果/],
  '主線只有部署流程通過': [w => { w.files.set('.github/workflows/deploy.yml', '# bin/check 在別處跑\nrun: deploy\n'); w.noMainRuns(); w.mainRun({ workflow_id: 'deploy', path: '.github/workflows/deploy.yml' }); }, /沒有完整檢查的結果/],
  '主線跑的是只檢查一部分的指令': [w => w.files.set('.github/workflows/checks.yml', 'jobs:\n  checks:\n    steps:\n      - name: bin/check\n        run: bin/check --changed\n      - run: bin/check-links\n      - run: other/bin/check\n'), /沒有完整檢查的結果/],
  '沒有權限讀主線的執行紀錄': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403 }]; }, /讀不到主線的檢查結果（unreadable-403）/],
  '暫時讀不到主線的執行紀錄': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 502 }]; }, 'wait'],
  // 3. 擁有者帳號在 PR 上寫的
  ...Object.fromEntries(Object.entries(APPENDED).map(([name, text]) => [`固定格式多了字：${name}`, [(w, { pr }) => local(w, pr, text(w, pr)), /程式看不懂意思/]])),
  '沒有 App 標記、不是總管派的要修正': [(w, { pr }) => local(w, pr, format.review(OTHER, pr.sha, 'fix', session(8))), 'fix'],
  '要修正被編輯過': [(w, { pr }) => { local(w, pr, format.review(OTHER, pr.sha, 'fix', session(8)), VIA_CLOUD).edited = w.tick(); }, 'fix'],
  '寫在 GitHub 審查裡的要修正': [(w, { pr }) => w.remark(pr, 'reviews', format.review(OTHER, pr.sha, 'fix', session(8))), 'fix'],
  '寫在逐行留言裡的要修正': [(w, { pr }) => w.remark(pr, 'lines', format.review(OTHER, pr.sha, 'fix', session(8))), 'fix'],
  '格式不完整的要修正': [(w, { pr }) => local(w, pr, `CLOUD_REVIEW ${pr.sha} fix`), /程式看不懂意思/],
  '對著別的 commit 的要修正': [(w, { pr }) => local(w, pr, format.review(OTHER, 'd'.repeat(40), 'fix', session(8))), /程式看不懂意思/],
  '一般文字的留言': [(w, { pr }) => local(w, pr, '這裡還有問題，先不要合併'), /擁有者帳號在這一版寫了留言，程式看不懂意思：https:/],
  '雲端 session 貼的一般文字': [(w, { pr }) => w.say(pr.number, '補充說明'), /寫了留言，程式看不懂意思/],
  'GitHub 審查寫了文字': [(w, { pr }) => w.remark(pr, 'reviews', '第 3 點沒改'), /寫了審查，程式看不懂意思/],
  'GitHub 審查按「要求修改」，沒有內文': [(w, { pr }) => w.remark(pr, 'reviews', '', { state: 'CHANGES_REQUESTED' }), /寫了審查，程式看不懂意思/],
  '逐行留言': [(w, { pr }) => w.remark(pr, 'lines', '這行不對'), /寫了逐行留言，程式看不懂意思/],
  'commit 的時間被填成未來，之後才寫的留言': [(w, { pr }) => { pr.commits.at(-1).commit.committer.date = new Date(w.now + 99 * HOUR).toISOString(); local(w, pr, '先不要合併'); }, /程式看不懂意思/],
  '以前的留言現在才編輯': [(w, { pr }) => { local(w, pr, '舊的').at = 0; w.comments.at(-1).edited = w.tick(); }, /寫了留言，程式看不懂意思/],
};
const check = (w, expected) => {
  assert.equal(w.merges().length, 0, '不合併');
  const request = w.request(7);
  if (expected === 'fix') assert.equal(w.active()[0]?.mode, 'fix', w.log.slice(-4).join(' | '));
  else if (expected === 'queued') { assert.equal(request, undefined, '不問'); assert.match(w.log.join('\n'), /主線的完整檢查還沒開始跑，下次再看/); }
  else if (expected === 'wait') { assert.equal(request, undefined, '不問'); assert.match(w.log.join('\n'), /暫時讀不到主線的檢查結果，下次再看/); }
  else { assert.equal(request?.kind, 'merge', w.log.slice(-4).join(' | ')); assert.match(w.bodies(7).join('\n'), expected); assert.ok(w.labelsOf(7).includes('needs-owner')); }
};
for (const [where, config] of Object.entries(CONFIGS)) for (const [name, [change, expected]] of Object.entries(BLOCKS)) {
  test(`${where}：派合併前擋下——${name}`, async () => {
    const all = await reviewed(config);
    await change(all.w, all);
    assert.equal(await decideMerge(all), false, '沒有派合併');
    check(all.w, expected);
  });
  test(`${where}：送出合併前擋下——${name}`, async () => {
    const all = await reviewed(config);
    const { w } = all;
    assert.equal(await decideMerge(all), true, '派的時候還可以合併');
    const seen = later(w, () => change(w, all));
    await send(w);
    assert.ok(seen.reads >= 2, '送出前又讀了一次');
    assert.ok(w.log.some(line => /^ACTION merge-skipped .*state-changed$/.test(line)), w.log.slice(-4).join(' | '));
    assert.equal(w.merges().length, 0);
    // 合併工作結束後，下一輪總管照同一份判斷問擁有者、退回修正或等。
    if (w.cloud) w.result(w.active()[0], 3, 'done');
    w.role = null;
    await w.run();
    check(w, expected);
  });
}

/** 正常情況：照樣合併。 */
const PASSES = {
  '主線的檢查通過': () => {},
  '主線的檢查還在跑，沒有別的失敗': w => { w.noMainRuns(); w.mainRun({ conclusion: null }); },
  '跑完整檢查的 job 有自己的名字，正在跑': w => { w.files.set('.github/workflows/checks.yml', TWO_JOBS); w.noMainRuns(); w.mainRun({ conclusion: null, jobs: [{ name: 'lint', status: 'queued', steps: [] }, { name: '完整檢查', status: 'in_progress', steps: [{ name: 'x' }] }] }); },
  '跑完整檢查的 job 是矩陣展開的': w => { w.noMainRuns(); w.mainRun({ jobs: [{ name: 'checks (24)', status: 'completed', conclusion: 'success', steps: [{ name: 'x' }] }] }); },
  '之前的失敗後來有新的一次通過': w => { w.mainRun({ head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }); w.mainRun(); },
  '別的流程只有略過的執行，多到看不完': w => { w.files.set('.github/workflows/busy.yml', 'x'); for (let i = 0; i < 1005; i += 1) w.mainRun({ workflow_id: 'busy', path: '.github/workflows/busy.yml', conclusion: 'skipped', jobs: [] }); },
  '失敗的流程檔已經從主線刪掉': w => w.mainRun({ workflow_id: 'gone', path: '.github/workflows/gone.yml', head_sha: 'd'.repeat(40), conclusion: 'failure', jobs: RED }),
  '外人寫的要修正、留言、審查、逐行留言': (w, { pr }) => { w.comment(pr.number, `${format.review(OTHER, pr.sha, 'fix', session(8))}\n${format.ownerGate('needed', 'x')}`, 'stranger'); w.comment(pr.number, '不要合併', 'stranger'); w.remark(pr, 'reviews', '不行', { login: 'stranger' }); w.remark(pr, 'lines', '不行', { login: 'stranger' }); },
  '最新 commit 之前寫的一般留言與逐行留言': (w, { pr }) => { local(w, pr, '舊的').at = 1; w.remark(pr, 'lines', '舊的', { at: 1, sha: 'd'.repeat(40) }); w.remark(pr, 'reviews', '舊的', { at: 1, sha: 'd'.repeat(40) }); },
  '別的 commit 的審查寫過 needed': (w, { pr }) => { w.say(pr.number, `${format.review(OTHER, 'd'.repeat(40), 'pass', session(8))}\n${format.ownerGate('needed', '舊版')}`).at = 1; },
  '審查內文只是提到欄位名稱': (w, { pr }) => { for (const text of ['我寫 `owner_gate: none`，因為沒有動到規則。', '改到 `owner-gate`：分類邏輯沒有變。', '另外 file_gate: none 的理由寫在上面。', 'owner_gate 欄位也看過。', '結論：<b>owner_gate</b>：none。', 'owner_gate 寫 needed 才會問，file_gate 不用 loosened。']) w.say(pr.number, gated(w, pr, OTHER, 'pass', `${format.ownerGate('none', 'x')}\n\n${text}`)); },
  '只有一行的 CLOUD_CHECK_RETRY': (w, { pr }) => { local(w, pr, format.checkRetry(pr.sha)); },
  ...Object.fromEntries(RETRIES.flatMap(why => [['本機', local], ['雲端', (w, pr, body) => w.say(pr.number, body)]].map(([who, write]) => [`${who}貼的 CLOUD_CHECK_RETRY：${why}`, (w, { pr }) => { write(w, pr, checkRetryBody(pr.sha, why)); }]))),
  '作廢的 CLOUD_READY，帶附註、CRLF': (w, { pr }) => { w.say(pr.number, readyText(pr, 'void')); local(w, pr, readyText(pr, 'void').replaceAll('\n', '\r\n')); },
  'session.mjs 貼的完整檢查結果，過的、沒過的、沒有用量的': (w, { pr }) => { w.say(pr.number, checkedText(w, pr)); w.say(pr.number, checkedText(w, pr, 'd'.repeat(40)).replace(/result=pass exit=0/, 'result=missing-tool exit=-').replace(/line=.*/, 'line=-')); w.say(pr.number, checkedText(w, pr).replace(USAGE, '')); },
  'session.mjs 貼的另一次通過審查，內文提到欄位名稱': (w, { pr }) => { w.say(pr.number, reviewComment({ id: OTHER, sha: pr.sha, verdict: 'pass', session: session(8), body: '每個檔的 file_gate 都看過，owner_gate 欄位也有寫。', check: w.passLine(pr.sha), gates: [format.ownerGate('none', '看過'), format.fileGate('docs/agents/a.md', 'none', '沒有少')], usage: USAGE })); },
  '同意、只裝著逐行留言、還沒送出的審查': (w, { pr }) => { w.remark(pr, 'reviews', '', { state: 'APPROVED' }); w.remark(pr, 'reviews', ''); w.remark(pr, 'reviews', '草稿', { state: 'PENDING', at: NaN }); },
};
for (const [where, config] of Object.entries(CONFIGS)) for (const [name, change] of Object.entries(PASSES)) test(`${where}：照樣合併——${name}`, async () => {
  const all = await reviewed(config);
  change(all.w, all);
  assert.equal(await decideMerge(all), true, all.w.log.slice(-4).join(' | '));
  await send(all.w);
  assert.equal(all.w.merges().length, 1, all.w.log.slice(-4).join(' | '));
  assert.equal(all.w.request(7), undefined);
});

// ── 1. 重審之後 ──
test('第一次審查寫 needed 但沒附檢查結果：重審寫 none 也不自動合併；新的 commit 才重新算', async () => {
  const w = new World(CONFIGS.cloud);
  w.issue(7);
  const pr = await w.implement(7);
  w.review(await w.startReview(7), 2, 'pass', { gates: format.ownerGate('needed', '要先問擁有者') });
  const again = await w.startReview(7, 4);
  w.review(again, 4, 'pass', { check: w.passLine(pr.sha) });
  await w.run();
  assert.deepEqual([w.active().length, w.request(7)?.kind], [0, 'merge']);
  assert.match(w.bodies(7).join('\n'), /要先問擁有者/);
  w.answer(7, 'revise');
  await w.run();
  const fix = w.active()[0];
  assert.equal(fix.mode, 'fix');
  w.ack(fix, 5);
  const next = w.push(7, 5);
  w.check(next);
  w.result(fix, 5, 'done', { sha: next.sha });
  const last = await w.startReview(7, 6);
  w.review(last, 6, 'pass', { check: w.passLine(next.sha) });
  assert.equal(await decideMerge({ w }), true, w.log.slice(-4).join(' | '));
  await send(w);
  assert.equal(w.merges().length, 1);
});

// ── 2. 主線 ──
const CLOUD = CONFIGS.cloud;
const daily = async (w, fields = {}) => {
  await w.run('tick', '--timed');
  const d = w.active().find(({ role }) => role === 'main');
  w.ack(d, 5);
  w.say(CONTROL, `${format.mainChecked(d.id, d.sha, { drill: false, session: session(5) })}\n\n${w.passLine(d.sha, fields)}`);
  await w.run();
  return d;
};
test('主線沒有檢查結果：剛合併的雲端 PR 內容相同就算過，下一張照樣自動合併', async () => {
  const first = await reviewed(CLOUD);
  const { w } = first;
  w.noMainRuns();
  await daily(w);
  assert.equal(await decideMerge(first), true, w.log.slice(-4).join(' | '));
  w.issue(8);
  await send(w);
  assert.equal(w.merges().length, 1);
  w.trees = new Map([[w.mainSha, first.pr.sha]]);
  w.result(w.active()[0], 3, 'done');
  w.role = null;
  const pr = await w.implement(8, { who: 11 });
  w.review(await w.startReview(8, 12), 12, 'pass', { check: w.passLine(pr.sha) });
  assert.equal(await decideMerge({ w }), true, w.log.slice(-4).join(' | '));
  await send(w);
  assert.equal(w.merges().length, 2);
  // 內容不同就不算。
  w.trees = new Map();
  assert.deepEqual(await gateOf(w), { state: 'unproven', reason: 'tree-differs' });
});
test('主線沒有檢查結果：當天的每日主線檢查對同一個 commit 通過才算；隔天、或主線又前進就不算', async () => {
  const today = await reviewed(CLOUD, w => w.noMainRuns());
  await daily(today.w);
  assert.equal(await decideMerge(today), true, today.w.log.slice(-4).join(' | '));
  const moved = await reviewed(CLOUD, w => w.noMainRuns());
  await daily(moved.w);
  assert.equal(await decideMerge(moved), true);
  moved.w.land(moved.w.otherPull());
  moved.pr.base = moved.w.mainSha;
  await send(moved.w);
  assert.equal(moved.w.merges().length, 0, '通過的是前一個 commit');
  // 隔天清晨、當天的檢查還沒跑：昨天的不算。
  const w = new World(CLOUD);
  w.noMainRuns();
  await daily(w);
  w.now += 15 * HOUR;
  w.issue(7);
  const pr = await w.implement(7);
  w.review(await w.startReview(7), 2, 'pass', { check: w.passLine(pr.sha) });
  assert.equal(await decideMerge({ w }), false);
  assert.match(w.bodies(7).join('\n'), /沒有完整檢查的結果/);
});
test('當天的每日主線檢查補不了看不出來的紀錄；因為主線在問時，暫時讀不到不會收回問題', async () => {
  const unclear = await reviewed(CLOUD, w => w.noMainRuns());
  await daily(unclear.w);
  unclear.w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403 }];
  const d = unclear.w.active()[0];
  unclear.w.ack(d, 3);
  unclear.w.role = { id: d.id, role: d.role, issue: d.issue, pr: d.pr, sha: d.sha, session: session(3) };
  await send(unclear.w);
  assert.equal(unclear.w.merges().length, 0);
  const { w } = await reviewed(CLOUD, world => world.noMainRuns());
  await w.run();
  const { id } = w.request(7);
  w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 502 }];
  await w.run();
  assert.deepEqual([w.request(7).id, w.request(7).state], [id, 'open']);
});
test('每日主線檢查對這個 commit 沒過：恢復之後，GitHub 的檢查通過也不自動合併', async () => {
  const all = await reviewed(CLOUD);
  const { w } = all;
  await daily(w, { result: 'fail', exit: 1, line: null });
  assert.ok(w.labelsOf(CONTROL).includes('cloud-stop'));
  w.answer(CONTROL, 'resume');
  await w.run();
  assert.equal(w.merges().length, 0);
  assert.match(w.bodies(7).join('\n'), /每日主線檢查對主線最新的 commit 沒過/);
});
test('因為主線停下來問之後：不重複問；主線過了自己往下走，不必回答；回答 merge 就交給外部工具', async () => {
  for (const [where, config] of Object.entries(CONFIGS)) {
    const all = await reviewed(config);
    const { w, pr } = all;
    w.mainRun({ conclusion: 'failure', jobs: RED });
    for (let i = 0; i < 3; i += 1) await w.run();
    const asked = () => w.bodies(7).filter(body => parse.request(body)).length;
    assert.equal(asked(), 1, where);
    const { id } = w.request(7);
    w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 502 }];
    await w.run();
    assert.deepEqual([w.request(7).id, w.request(7).state], [id, 'open'], '暫時讀不到時問題不變');
    w.failures = [];
    w.mainRun();
    // 失敗是這個 commit 自己的：要新的 commit 才算好。
    await w.run();
    assert.equal(w.request(7).state, 'open');
    w.land(w.otherPull());
    await w.run();
    assert.equal(w.request(7).state, 'void');
    assert.ok(!w.labelsOf(7).includes('needs-owner'));
    assert.equal(w.active()[0].mode, 'update', '主線前進了，先跟上再審一次');
    assert.equal(asked(), 1);

    const other = await reviewed(config);
    other.w.mainRun({ conclusion: 'failure', jobs: RED });
    await other.w.run();
    other.w.answer(7, 'merge');
    await other.w.run();
    assert.ok(other.pr.labels.has('ready-to-merge'), where);
    assert.equal(other.w.merges().length, 0);
  }
});
test('一般的 bot 合併之後，第一張雲端 PR 不會卡住：檢查還在跑就合併；沒有跑就等當天的每日主線檢查', async () => {
  const running = await reviewed(CLOUD, w => { w.mainChecked = false; w.land(w.otherPull()); w.mainRun({ conclusion: null }); });
  assert.equal(await decideMerge(running), true, running.w.log.slice(-4).join(' | '));
  const silent = await reviewed(CLOUD, w => { w.noMainRuns(); w.land(w.otherPull()); });
  const { w } = silent;
  assert.equal(await decideMerge(silent), false);
  assert.equal(w.request(7).state, 'open');
  await daily(w);
  assert.equal(w.request(7).state, 'void', '檢查通過後自己往下走');
  assert.equal(await decideMerge(silent), true, w.log.slice(-4).join(' | '));
  await send(w);
  assert.equal(w.merges().length, 1);
});

const gateOf = w => mainGate(new GitHub({ repo: REPO, fetch: (url, init) => w.fetch(url, init), sleep: async () => {} }), { base: 'main', sha: w.mainSha, config: { coordinator: 'cloud', start_mode: 'label', check_command: ['bin/check'] } });
test('主線判定：重跑、取消、總管自己的執行、列不完的紀錄', async () => {
  const COORDINATOR = { workflow_id: 'cloud-coordinator', path: '.github/workflows/cloud-coordinator.yml' };
  const cases = {
    重跑才通過仍算失敗: [w => w.mainRun({ run_attempt: 2, earlier: RED }), 'fail'],
    重跑中而之前真的失敗過: [w => w.mainRun({ conclusion: null, run_attempt: 2, earlier: RED }), 'fail'],
    ...Object.fromEntries(['# run: bin/check', '- name: bin/check', '- run: bin/check --changed', '- run: bin/check-links', '- run: other/bin/check', '- run: lint'].map(line => [`流程檔只有：${line}`, [w => w.files.set('.github/workflows/checks.yml', `jobs:\n  checks:\n    steps:\n      ${line}\n`), 'unproven']])),
    ...Object.fromEntries(['- run: ./bin/check', '- run: bin/check | tee log', '- run: bin/check # 完整'].map(line => [`流程檔有：${line}`, [w => w.files.set('.github/workflows/checks.yml', `jobs:\n    checks:\n        steps:\n          ${line}\n`), 'pass']])),
    '指令寫在 jobs 以外': [w => w.files.set('.github/workflows/checks.yml', 'env:\n  checks:\n    X: bin/check\njobs:\n  checks:\n    steps:\n      - run: lint\n'), 'unproven'],
    跑檢查的工作最後是略過: [w => { w.noMainRuns(); w.mainRun({ jobs: [{ name: 'checks', status: 'completed', conclusion: 'skipped', steps: [{ name: 'x' }] }] }); }, 'unproven'],
    檢查被取消: [w => w.mainRun({ conclusion: 'cancelled', jobs: [] }), 'fail'],
    總管的執行還沒開始就被取代: [w => { w.files.set(COORDINATOR.path, 'x'); w.mainRun({ ...COORDINATOR, conclusion: 'cancelled', jobs: [] }); }, 'pass'],
    總管的執行跑到一半被取消: [w => { w.files.set(COORDINATOR.path, 'x'); w.mainRun({ ...COORDINATOR, conclusion: 'cancelled', jobs: [{ status: 'completed', conclusion: 'cancelled', steps: [{ name: 'x' }] }] }); }, 'fail'],
    略過之前真的失敗過: [w => { w.files.set('.github/workflows/busy.yml', 'x'); const busy = { workflow_id: 'busy', path: '.github/workflows/busy.yml' }; w.mainRun({ ...busy, conclusion: 'failure', jobs: RED }); w.mainRuns.at(-1).head_sha = 'd'.repeat(40); for (let i = 0; i < 1005; i += 1) w.mainRun({ ...busy, conclusion: 'skipped', jobs: [] }); }, 'fail'],
    沒開始的執行多到列不完: [w => { w.files.set('.github/workflows/busy.yml', 'x'); for (let i = 0; i < 400; i += 1) w.mainRun({ workflow_id: 'busy', path: '.github/workflows/busy.yml', head_sha: 'd'.repeat(40), ...IDLE }); }, 'unclear'],
    斷線: [w => { const real = w.route.bind(w); w.route = (method, path, ...rest) => { if (path === '/actions/workflows') throw new TypeError('fetch failed'); return real(method, path, ...rest); }; }, 'unread'],
    '403：剩餘次數是 0': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403, headers: { 'x-ratelimit-remaining': '0' } }]; }, 'unread'],
    '403：secondary rate limit': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403, body: { message: 'You have exceeded a secondary rate limit.' } }]; }, 'unread'],
    '403：沒有權限': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 403, headers: { 'x-ratelimit-remaining': '4999' }, body: { message: 'Resource not accessible by integration' } }]; }, 'unclear'],
    'GitHub 說太頻繁': [w => { w.failures = [{ method: 'GET', path: /^\/actions\/workflows$/, status: 429 }]; }, 'unread'],
    回應看不懂: [w => { const real = w.route.bind(w); w.route = (method, path, ...rest) => (path === '/actions/workflows' ? {} : real(method, path, ...rest)); }, 'unclear'],
    讀的途中主線前進: [w => { const real = w.route.bind(w); w.route = (method, path, ...rest) => { if (path === '/actions/workflows') w.land(w.otherPull()); return real(method, path, ...rest); }; }, 'unread'],
  };
  for (const [name, [change, state]] of Object.entries(cases)) {
    const w = new World(CLOUD);
    change(w);
    assert.equal((await gateOf(w)).state, state, name);
  }
});

// ── 3. 擁有者的回答 ──
test('看不懂的留言：回答 merge 就照回答；回答之後又寫一則就再問', async () => {
  const all = await reviewed(CLOUD);
  const { w, pr } = all;
  local(w, pr, '這段怪怪的');
  await w.run();
  const { id } = w.request(7);
  w.answer(7, 'merge');
  await w.run();
  assert.ok(pr.labels.has('ready-to-merge'));
  await w.run();
  assert.ok(pr.labels.has('ready-to-merge'), '同一則不再問');
  local(w, pr, '等等，先別合併');
  await w.run();
  assert.ok(!pr.labels.has('ready-to-merge'));
  assert.notEqual(w.request(7).id, id);
  assert.equal(w.merges().length, 0);
});

/** 問出第一個問題：擁有者帳號先寫一則看不懂的。回傳問題的代號。 */
const askFirst = async config => {
  const all = await reviewed(config);
  const note = local(all.w, all.pr, '這段怪怪的');
  await all.w.run();
  return { ...all, note, id: all.w.request(7).id };
};
/** 問題沒有列過的內容：名稱 → 改變。 */
const UNSEEN = {
  '又一則留言': (w, { pr }) => local(w, pr, STOP_TEXT),
  '另一次審查寫 needed': (w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('needed', '要先問'))),
  '另一次審查寫 unsure': (w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', format.ownerGate('unsure', '看不出來'))),
  '另一次審查寫 loosened': (w, { pr }) => w.say(pr.number, gated(w, pr, OTHER, 'pass', `${format.ownerGate('none', 'x')}\n${format.fileGate('docs/agents/a.md', 'loosened', '少一項')}`)),
  '列過的留言改了內容': (w, { note }) => { note.body = STOP_TEXT; note.edited = w.tick(); },
  'GitHub 審查': (w, { pr }) => w.remark(pr, 'reviews', STOP_TEXT),
};
for (const [where, config] of Object.entries(CONFIGS)) for (const [name, change] of Object.entries(UNSEEN)) {
  test(`${where}：問題沒列過的都要再問——發問之後、回答之前：${name}`, async () => {
    const all = await askFirst(config);
    const { w, pr, id } = all;
    change(w, all);
    // 總管還沒看到新的內容，擁有者先回答了舊的問題。
    w.answer(7, 'merge', { id });
    for (let i = 0; i < 2; i += 1) await w.run();
    assert.ok(!pr.labels.has('ready-to-merge'), w.log.slice(-4).join(' | '));
    assert.deepEqual([w.request(7).state, w.request(7).id === id, w.merges().length], ['open', false, 0]);
    w.answer(7, 'merge');
    await w.run();
    await w.run();
    assert.ok(pr.labels.has('ready-to-merge'), '列給擁有者看過、回答了，就不再問');
  });
  test(`${where}：問題沒列過的都要再問——回答之後、總管記下之前：${name}`, async () => {
    const all = await askFirst(config);
    const { w, pr, id } = all;
    w.answer(7, 'merge', { id });
    change(w, all);
    for (let i = 0; i < 2; i += 1) await w.run();
    assert.ok(!pr.labels.has('ready-to-merge'));
    assert.deepEqual([w.request(7).state, w.request(7).id === id, w.merges().length], ['open', false, 0]);
  });
  test(`${where}：問題開著時多了沒列過的：換代號重寫問題，舊代號的回答不算：${name}`, async () => {
    const all = await askFirst(config);
    const { w, pr, id } = all;
    change(w, all);
    await w.run();
    const next = w.request(7).id;
    assert.notEqual(next, id);
    w.answer(7, 'merge', { id });
    for (let i = 0; i < 2; i += 1) await w.run();
    assert.equal(w.request(7).id, next, '同樣的內容不重複換代號');
    assert.ok(!pr.labels.has('ready-to-merge'));
  });
  test(`${where}：標成可以合併之後才出現的，收回再問：${name}`, async () => {
    const all = await askFirst(config);
    const { w, pr } = all;
    w.answer(7, 'merge');
    await w.run();
    assert.ok(pr.labels.has('ready-to-merge'));
    change(w, all);
    await w.run();
    assert.ok(!pr.labels.has('ready-to-merge'));
    assert.equal(w.request(7).state, 'open');
    assert.equal(w.merges().length, 0);
  });
}
test('因為主線問的問題沒有列出留言：問題開著時又有人寫，換成列得出來的問題；回答過主線的問題也不算看過留言', async () => {
  for (const config of Object.values(CONFIGS)) {
    const all = await reviewed(config);
    const { w, pr } = all;
    w.mainRun({ conclusion: 'failure', jobs: RED });
    await w.run();
    const { id } = w.request(7);
    local(w, pr, STOP_TEXT);
    w.answer(7, 'merge', { id });
    await w.run();
    await w.run();
    assert.ok(!pr.labels.has('ready-to-merge'));
    assert.notEqual(w.request(7).id, id);
    assert.match(w.bodies(7).join('\n'), /程式看不懂意思/);
  }
});
test('要問的超過一則問題列得下的：沒列出來的不算看過，回答之後接著問，問完才可以合併', async () => {
  const all = await reviewed(CLOUD);
  const { w, pr } = all;
  for (let i = 0; i < 60; i += 1) local(w, pr, `第 ${i} 點`);
  await w.run();
  const first = w.request(7).id;
  assert.match(w.bodies(7).join('\n'), /還有 10 項沒有列在這裡/);
  await w.run();
  assert.equal(w.request(7).id, first, '沒有新的就不換代號');
  w.answer(7, 'merge');
  for (let i = 0; i < 2; i += 1) await w.run();
  assert.ok(!pr.labels.has('ready-to-merge'));
  w.answer(7, 'merge');
  for (let i = 0; i < 2; i += 1) await w.run();
  assert.ok(pr.labels.has('ready-to-merge'), w.log.slice(-4).join(' | '));
});
test('這次採用的審查：欄位寫好了，內文又寫一行不標準的 owner_gate，停下來問', async () => {
  for (const config of Object.values(CONFIGS)) {
    const w = new World(config);
    w.issue(7);
    const pr = await w.implement(7);
    const d = await w.startReview(7);
    w.review(d, 2, 'pass', { check: w.passLine(pr.sha), gates: `${format.ownerGate('none', '看過')}\n\n**owner_gate:** needed 要先問` });
    assert.equal(await decideMerge({ w }), false);
    assert.match(w.bodies(7).join('\n'), /寫得不標準/);
  }
});
test('主線的檢查在排隊：剛合併的雲端 PR 內容相同、或當天的每日主線檢查通過，就不必等', async () => {
  const all = await reviewed(CLOUD);
  const { w } = all;
  queued(w);
  assert.equal((await gateOf(w)).state, 'waiting');
  await daily(w);
  assert.equal(await decideMerge(all), true, w.log.slice(-4).join(' | '));
  await send(w);
  assert.equal(w.merges().length, 1);
  w.trees = new Map([[w.mainSha, all.pr.sha]]);
  queued(w);
  assert.deepEqual(await gateOf(w), { state: 'pass', reason: 'cloud-proof' });
});
test('總管自己貼的 CLOUD_MERGE、CLOUD_READY：GitHub 拒絕合併之後照樣停在可以合併，不會把自己的留言當成看不懂', async () => {
  for (const config of Object.values(CONFIGS)) {
    const all = await reviewed(config);
    const { w, pr } = all;
    w.failures = [{ method: 'PUT', path: /\/merge$/, status: 405 }];
    assert.equal(await decideMerge(all), true);
    await send(w);
    if (w.cloud) w.result(w.active()[0], 3, 'blocked');
    w.role = null;
    for (let i = 0; i < 3; i += 1) await w.run();
    assert.match(w.bodies(pr.number).join('\n'), /^CLOUD_MERGE /m);
    assert.match(w.bodies(pr.number).join('\n'), /^CLOUD_READY .*state=open$/m);
    assert.ok(pr.labels.has('ready-to-merge'), w.log.slice(-4).join(' | '));
    assert.equal(w.request(7), undefined);
  }
});
test('標成可以合併之後，擁有者帳號在總管那一則 CLOUD_READY 後面加字：拿掉標籤再問，不蓋掉那段字；回答之後另外留一則', async () => {
  const { w, pr } = await askFirst(CLOUD);
  w.answer(7, 'merge');
  await w.run();
  const ready = w.comments.find(({ body }) => parse.ready(body));
  Object.assign(ready, { body: `${ready.body}\n${STOP_TEXT}`, edited: w.tick() });
  for (let i = 0; i < 2; i += 1) await w.run();
  assert.ok(!pr.labels.has('ready-to-merge'));
  assert.equal(w.request(7).state, 'open');
  assert.ok(ready.body.includes(STOP_TEXT));
  w.answer(7, 'merge');
  for (let i = 0; i < 2; i += 1) await w.run();
  assert.ok(pr.labels.has('ready-to-merge'), w.log.slice(-4).join(' | '));
  assert.ok(ready.body.includes(STOP_TEXT));
  assert.equal(w.bodies(pr.number).filter(body => parse.ready(body)).length, 2);
});
test('同意之後：同一句理由的重審，或列過的審查只改了別處，都算沒看過，再問一次', async () => {
  for (const config of Object.values(CONFIGS)) {
    const ask = async () => {
      const w = new World(config);
      w.issue(7);
      const pr = await w.implement(7);
      const d = await w.startReview(7);
      return { w, pr, d, needed: { check: w.passLine(pr.sha), gates: format.ownerGate('needed', '同一句') } };
    };
    const again = await ask();
    const old = again.w.review(again.d, 2, 'pass', again.needed);
    await again.w.run();
    again.w.answer(7, 'merge');
    await again.w.run();
    assert.ok(again.pr.labels.has('ready-to-merge'));
    again.w.comments.splice(again.w.comments.indexOf(old), 1);
    again.w.review(await again.w.startReview(7, 4), 4, 'pass', { ...again.needed, check: again.w.passLine(again.pr.sha) });
    await again.w.run();
    assert.ok(!again.pr.labels.has('ready-to-merge'));
    assert.equal(again.w.request(7).state, 'open');

    const edited = await reviewed(config);
    const other = edited.w.say(edited.pr.number, gated(edited.w, edited.pr, OTHER, 'pass', format.ownerGate('needed', '同一句')));
    await edited.w.run();
    edited.w.answer(7, 'merge');
    await edited.w.run();
    assert.ok(edited.pr.labels.has('ready-to-merge'));
    Object.assign(other, { body: other.body.replace('看過了。', STOP_TEXT), edited: edited.w.tick() });
    await edited.w.run();
    assert.ok(!edited.pr.labels.has('ready-to-merge'));
  }
});
test('經 gh api 讀：403 帶限流標頭是太頻繁，沒有的是沒有權限；內容照樣讀得到', async () => {
  const dir = mkdtempSync(join(realTmpdir(), 'cloud-gh-'));
  try {
    const gh = new GitHub({ repo: REPO, fetch: ghFetch({ PATH: `${dir}:/usr/bin:/bin` }), sleep: async () => {} });
    const answer = (status, headers, body) => { writeFileSync(join(dir, 'gh'), `#!/bin/sh\nprintf 'HTTP/2.0 ${status} X\\r\\n${headers.map(line => `${line}\\r\\n`).join('')}\\r\\n${body}'\n`); chmodSync(join(dir, 'gh'), 0o755); };
    const limited = async () => { try { await gh.get('/x'); } catch (error) { return [error.status, error.limited]; } };
    answer(403, ['Content-Type: application/json', 'Retry-After: 60'], '{}');
    assert.deepEqual(await limited(), [403, true]);
    answer(403, ['X-Ratelimit-Remaining: 0'], '{}');
    assert.deepEqual(await limited(), [403, true]);
    answer(403, ['X-Ratelimit-Remaining: 40'], '{"message":"Resource not accessible"}');
    assert.deepEqual(await limited(), [403, false]);
    answer(403, [], 'not json');
    assert.deepEqual(await limited(), [403, false]);
    answer(200, ['X: y'], '{"a":1}');
    assert.deepEqual(await gh.get('/x'), { a: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 真正送出前的最後一段 ──
/** 這次送出會讀幾次 path；另外開一個一樣的世界量。 */
const readsOf = async (config, path) => {
  const all = await reviewed(config);
  assert.equal(await decideMerge(all), true);
  const from = all.w.requests.length;
  await send(all.w);
  assert.equal(all.w.merges().length, 1);
  return { all, sent: all.w.requests.slice(from), count: all.w.requests.slice(from).filter(item => item.method === 'GET' && item.path === path).length };
};
/** 第 nth 次讀 path 之前做 change。 */
const before = (w, path, nth, change) => {
  const real = w.route.bind(w);
  let reads = 0;
  w.route = (method, at, ...rest) => {
    if (method === 'GET' && at === path && (reads += 1) === nth) change();
    return real(method, at, ...rest);
  };
};
const LATE = {
  '一般留言': [(w, { pr }) => local(w, pr, STOP_TEXT), /程式看不懂意思/],
  'CLOUD_REVIEW fix': [(w, { pr }) => local(w, pr, format.review(OTHER, pr.sha, 'fix', session(8))), 'fix'],
  'GitHub 審查按「要求修改」': [(w, { pr }) => w.remark(pr, 'reviews', '', { state: 'CHANGES_REQUESTED' }), /寫了審查，程式看不懂意思/],
  '逐行留言': [(w, { pr }) => w.remark(pr, 'lines', STOP_TEXT), /寫了逐行留言/],
};
/** 送出那一輪最後一次讀主線、最後一次讀總開關：都在最後一次讀全部留言之後。 */
const GAPS = { 讀主線的檢查時: '/actions/workflows', 核對總開關時: `/issues/${CONTROL}` };
for (const [where, config] of Object.entries(CONFIGS)) {
  for (const [gap, path] of Object.entries(GAPS)) for (const [name, [change, expected]] of Object.entries(LATE)) test(`${where}：送出前最後才寫的也擋下，不留 CLOUD_MERGE——${gap}：${name}`, async () => {
    const { count } = await readsOf(config, path);
    const all = await reviewed(config);
    const { w, pr } = all;
    assert.equal(await decideMerge(all), true);
    let changed = false;
    before(w, path, count, () => { changed = true; change(w, all); });
    await send(w);
    assert.ok(changed);
    assert.equal(w.merges().length, 0);
    assert.ok(!w.bodies(pr.number).some(body => parse.merge(body)), '沒有留下合併紀錄');
    assert.ok(w.log.some(line => /^ACTION merge-skipped .*state-changed$/.test(line)), w.log.slice(-4).join(' | '));
    if (w.cloud) w.result(w.active()[0], 3, 'done');
    w.role = null;
    await w.run();
    check(w, expected);
  });
  test(`${where}：最後重讀之後到送出合併，只有貼 CLOUD_MERGE 一個請求；重讀也只有四個`, async () => {
    const { all, sent } = await readsOf(config, '/x');
    const n = all.pr.number;
    const put = sent.findIndex(({ method }) => method === 'PUT');
    assert.deepEqual(sent.slice(put - 5, put + 1).map(({ method, path }) => `${method} ${path}`), [
      `GET /pulls/${n}`, `GET /pulls/${n}/reviews`, `GET /pulls/${n}/comments`, `GET /issues/${n}/comments`, `POST /issues/${n}/comments`, `PUT /pulls/${n}/merge`,
    ]);
  });
  for (const suffix of ['', '/reviews', '/comments', 'issue']) test(`${where}：最後重讀讀不到就不合併，不留 CLOUD_MERGE——${suffix || 'PR'}`, async () => {
    const path = ({ pr }) => (suffix === 'issue' ? `/issues/${pr.number}/comments` : `/pulls/${pr.number}${suffix}`);
    const first = await readsOf(config, path({ pr: { number: 100 } }));
    assert.equal(first.all.pr.number, 100);
    const all = await reviewed(config);
    const { w, pr } = all;
    assert.equal(await decideMerge(all), true);
    const real = w.route.bind(w);
    let reads = 0;
    w.route = (method, at, ...rest) => { if (method === 'GET' && at === path(all) && (reads += 1) >= first.count) throw new TypeError('fetch failed'); return real(method, at, ...rest); };
    await send(w);
    assert.ok(reads >= first.count);
    assert.equal(w.merges().length, 0);
    assert.ok(!w.bodies(pr.number).some(body => parse.merge(body)));
    assert.ok(w.log.some(line => /^ACTION merge-skipped .*reread-failed$/.test(line)), w.log.slice(-4).join(' | '));
  });
  for (const [name, change] of Object.entries({ 轉成草稿: pr => { pr.draft = true; }, 關掉: pr => { pr.state = 'closed'; }, 有衝突: pr => { pr.mergeable = false; }, 還沒算出有沒有衝突: pr => { pr.mergeable = null; }, 改了目標分支: pr => { pr.target = 'other'; }, '推了新的 commit': pr => { pr.sha = 'e'.repeat(40); } })) test(`${where}：最後重讀時 PR ${name}就不合併`, async () => {
    const { count } = await readsOf(config, '/pulls/100');
    const all = await reviewed(config);
    const { w, pr } = all;
    assert.equal(await decideMerge(all), true);
    before(w, '/pulls/100', count, () => change(pr));
    await send(w);
    assert.equal(w.merges().length, 0);
    assert.ok(!w.bodies(pr.number).some(body => parse.merge(body)));
  });
}
for (const [where, config] of Object.entries(CONFIGS)) test(`${where}：留言超過 100 則時，最後重讀讀到最後一頁`, async () => {
  const { count } = await readsOf(config, `/issues/${CONTROL}`);
  const all = await reviewed(config);
  const { w, pr } = all;
  for (let i = 0; i < 130; i += 1) local(w, pr, format.checkRetry(pr.sha));
  assert.equal(await decideMerge(all), true);
  before(w, `/issues/${CONTROL}`, count, () => local(w, pr, STOP_TEXT));
  await send(w);
  assert.equal(w.merges().length, 0);
  assert.ok(w.log.some(line => /^ACTION merge-skipped .*state-changed$/.test(line)), w.log.slice(-4).join(' | '));
});
test('cloud：鎖在最後重讀之前確認；鎖沒了就不重讀也不合併', async () => {
  const all = await reviewed(CLOUD);
  const { w, pr } = all;
  assert.equal(await decideMerge(all), true);
  let at = -1;
  w.lock.lost = () => { at = w.requests.length; return true; };
  await send(w);
  assert.ok(w.log.some(line => /merge-skipped .*lock-lost$/.test(line)), w.log.slice(-3).join(' | '));
  assert.equal(w.merges().length, 0);
  assert.ok(!w.bodies(pr.number).some(body => parse.merge(body)));
  assert.equal(w.requests.length, at);
});
test('cloud：確認鎖的時候才寫的「不要合併」也擋下', async () => {
  const all = await reviewed(CLOUD);
  const { w, pr } = all;
  assert.equal(await decideMerge(all), true);
  w.lock.lost = () => { local(w, pr, STOP_TEXT); w.lock.lost = null; return false; };
  await send(w);
  assert.equal(w.merges().length, 0);
  assert.ok(!w.bodies(pr.number).some(body => parse.merge(body)));
});
