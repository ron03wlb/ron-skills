// 總管留言的內文。第一行是固定格式，後面是給人看的說明；公開 repo 看得到，不放任何秘密。
import { LIMITS } from './config.mjs';
import { format } from './protocol.mjs';

/** 引用雲端工作寫的文字：不讓它標註人、夾帶 HTML 或固定格式行。 */
export const quote = text => text.replaceAll('@', '＠').replaceAll('<', '＜').replace(/^(?:CLOUD_|認領：|釋放：|已接手 )/gm, '· $&').slice(0, 400);

const QUESTION = /^(發生|要決定|選項 [A-Z]|建議)：(.+)$/;
/** 雲端工作的提問裡認得的欄位；沒寫選項時由呼叫端給預設。 */
export function questionParts(body) {
  const found = body.replaceAll('\r', '').split('\n').map(line => line.trim().match(QUESTION)).filter(Boolean).map(([, key, text]) => [key, quote(text.trim())]);
  const get = key => found.find(([name]) => name === key)?.[1];
  const options = found.filter(([key]) => key.startsWith('選項 ')).map(([key, text]) => [key.slice(3), text]);
  return { happened: get('發生'), decide: get('要決定'), options: [...new Map(options)], suggest: get('建議') };
}

/** 主線檢查開的單。標題就是同一類的依據，演練和真的分開。 */
export const MAIN_TITLES = { failed: '每日主線檢查沒過', missing: '每日主線檢查沒有跑到', drill: '【演練】每日主線檢查' };
const MAIN_WHAT = {
  failed: '主線這個 commit 沒有通過完整檢查。',
  missing: '每日主線檢查**沒有跑到**，不是沒過：主線現在好不好還不知道。',
  caught: '這是**演練**，不是主線真的沒過。程式在 clone 裡放了一個一定會失敗的測試，完整檢查有抓到。',
  other: '這是**演練**，不是主線真的沒過。完整檢查沒過，但停在別的失敗，紀錄裡沒有看到放進去的那個測試在 `tests` 步驟失敗：這次**沒有證明**抓得到，要先查那個失敗。',
  missed: '這是**演練**。程式在 clone 裡放了一個一定會失敗的測試，但完整檢查**沒有抓到它**：每日主線檢查現在不可靠，要先查原因。',
};
/** 主線檢查開的單，或補在同一張單上的內容。report 來自 mainTroubles，lastPass 是前一次通過。 */
export function mainIssueBody({ kind, dispatch: d, result, runs = [d], gap = false }, { control, lastPass }) {
  const lines = [MAIN_WHAT[kind === 'drill' ? result.state : kind], '', gap ? `- 最近一次派工：${d.id}，commit ${d.sha}。之後至少有一整天沒有派出每日主線檢查。` : `- 檢查的 commit：${d.sha}`];
  if (kind === 'missing') lines.push(...runs.map((run, at) => `- 第 ${at + 1} 次派工：${run.id}，${run.settled.outcome} ${run.settled.reason}`));
  else lines.push(`- 派工：${d.id}`);
  if (result?.check) lines.push(`- 結果：\`${result.check.result}\`（exit ${result.check.exit ?? '-'}）`, `- 紀錄的 SHA-256：${result.check.log ?? '（沒有）'}`);
  if (result) lines.push(`- 結果留言：${result.comment.url}`);
  if (kind !== 'drill') lines.push(`- 前一次通過的 commit：${lastPass ? `${lastPass.sha}（${lastPass.comment.url}）` : '還沒有紀錄'}`);
  lines.push('', kind === 'drill' ? `看完就可以關掉這張單。要恢復，到總開關 #${control} 回答 \`resume\`。` : `雲端已停下：不派工也不合併。處理好之後，到總開關 #${control} 回答 \`resume\` 才會恢復。`);
  return lines.join('\n');
}

const OPTION_TEXT = {
  retry: '再試一輪（修正與重試的次數重新計算）', drop: '這張不交給雲端做（拿掉 cloud 標籤，回到本機流程）', resume: '恢復運作',
  merge: '同意合併這一版（由外部工具核對同一個 commit 後合併，你也可以自己按）', revise: '退回修正（把要改的寫在回答的說明裡）',
};
const REASONS = [
  [/^merge$/, () => ['PR 的檢查與獨立審查都通過了。', '要不要合併這一版？', 'merge']],
  [/^owner-gate$/, () => ['PR 的檢查與獨立審查都通過了，但有下面這些要由擁有者決定的改動。', '要不要合併這一版？', undefined]],
  [/^main-not-passed$/, (m, { main }) => [`PR 的檢查與獨立審查都通過了，但主線現在不算通過，所以不自動合併：${main}。`, '先看主線。主線算通過之後，不回答也會在總管下次執行時自己往下走。等不及，或這張就是修主線的，才需要回答要不要合併這一版。', undefined]],
  [/^gates-missing$/, () => ['審查做了兩次，都沒有照格式寫出有沒有放寬規則。', '要再試一輪，還是不交給雲端？', 'retry']],
  [/^question-/, () => ['雲端工作遇到只有擁有者能決定的事。', '見下面的提問。', undefined]],
  [/^fix-limit-(.*)$/, m => [`修正已達上限，PR 仍沒過（${m[1]}）。`, '要再試一輪，還是不交給雲端？', 'drop']],
  [/^update-limit$/, () => ['分支一直落後主線，更新已達上限。', '要再試一輪，還是不交給雲端？', 'retry']],
  [/^checks-missing$/, () => ['必要檢查超過 3 小時沒有可信的結果，可能是被取消、逾時，或根本沒跑。', '到 PR 的 Checks 頁重跑那個檢查（`cloud-check` 沒寫好時，到 Actions 重跑 **Cloud check status**），再回答 `retry` 重新計時。重跑通過的話，不回答也會在總管下次執行時自己往下走。不想再交給雲端就選 `drop`。', 'retry']],
  [/^checks-unverified$/, () => ['審查做了兩次，還是沒有可信的通過結論或檢查結果。', '要再試一輪，還是不交給雲端？', 'drop']],
  [/^repeated-failures$/, () => ['這張單的雲端工作連續失敗 3 次。', '要再試一輪，還是不交給雲端？', 'drop']],
  [/^refine-limit$/, () => ['整理了兩次，仍沒有標成可以開工。', '要再試一輪，還是不交給雲端？', 'drop']],
  [/^ready-for-human$/, () => ['這張單標了要由人處理或還缺資料。', '補上資料或決定後要不要繼續？', 'retry']],
  [/^pr-closed-(\d+)$/, m => [`PR #${m[1]} 沒有合併就關掉了。`, '要重做，還是不交給雲端？', 'drop']],
  [/^failures-(\d+)$/, m => [`連續 ${m[1]} 個雲端工作失敗，整條已停下。`, '看過原因後，要不要恢復？', 'resume']],
  [/^start-refused-([\w-]+)$/, m => [`啟動雲端工作被拒絕（${m[1]}），整條已停下。可能是額度用完、鑰匙失效或 routine 暫停。`, '處理完原因後，要不要恢復？', 'resume']],
  [/^main-check-failed (\w+)$/, m => [`每日主線檢查沒過：主線的 commit ${m[1]} 沒有通過完整檢查，整條已停下。細節在另外開的單「${MAIN_TITLES.failed}」。`, '修好主線之後，要不要恢復？', 'resume']],
  [/^main-check-missing (\w+)$/, m => [`每日主線檢查沒有跑到（不是沒過）：最近一次派工的 commit 是 ${m[1]}，主線現在好不好還不知道，整條已停下。細節在另外開的單「${MAIN_TITLES.missing}」。`, '看過沒有跑到的原因後，要不要恢復？', 'resume']],
  [/^main-check-drill (\w+)$/, (m, { drill }) => [`【演練】這是擁有者申請的每日主線檢查演練（用的 commit 是 ${m[1]}），不是主線真的沒過。整條已照規則停下。${drill === 'caught' ? '' : `這次**沒有證明抓得到**${drill === 'missed' ? '：放進去的測試沒有被檢查抓到' : '：檢查停在別的失敗'}，細節在另外開的單「${MAIN_TITLES.drill}」。`}`, drill === 'caught' ? '確認停下和開單都有做到之後，要不要恢復？' : '查出這次沒有證明抓得到的原因之後，要不要恢復？', 'resume']],
  [/^main-unverified (\w+)$/, m => [`主線的 commit ${m[1]} 不屬於任何合格的 PR 合併，整條已停下。`, '確認這個變動沒有問題後，要不要恢復？', 'resume']],
];

function describe(reason, facts) {
  for (const [pattern, text] of REASONS) { const m = reason.match(pattern); if (m) return text(m, facts); }
  return [`需要擁有者決定（${reason}）。`, '要怎麼處理？', undefined];
}

/** 請求留言；step.options 是最後採用的選項代碼。 */
export function requestBody(step) {
  const { facts = {} } = step;
  const [happened, decide, suggest] = describe(step.reason, facts);
  const question = facts.question ? questionParts(facts.question) : null;
  const own = new Map(question?.options ?? []);
  const pr = facts.pr;
  const lines = [
    format.request(step), ...(facts.seen?.length ? [format.seen(facts.seen)] : []), '', '## 需要擁有者', '',
    `**發生什麼：** ${question?.happened ?? happened}`,
    `**要決定什麼：** ${question?.decide ?? decide}`,
    '**選項：**', ...step.options.map(option => `- \`${option}\`：${own.get(option) ?? OPTION_TEXT[option] ?? option}`),
    `**建議：** ${question?.suggest ?? suggest ?? '看過說明再決定'}`,
    ...(pr ? [`**PR：** #${pr.number}`] : []),
    `**對應版本：** ${step.sha ?? '（沒有）'}`,
    `**請求代號：** ${step.id}`,
  ];
  if (step.kind === 'merge') {
    const { review } = facts;
    lines.push('', '### 佐證', `- 實作 session：${facts.work}`, `- 審查 session：${review.session}`, `- 審查對的 SHA：${review.dispatch.sha}`, `- 審查留言：${review.url}`);
    if (pr.checks) lines.push(`- 檢查結果：${pr.checks.state === 'untrusted' ? '這個 PR 改了（或無法確認有沒有改）GitHub 流程檔或檢查入口，檢查跑的可能是它自己改過的版本，不能單獨當證據' : pr.checks.evidence.join('；')}`, '- 檢查紀錄 SHA-256：（GitHub Actions 的紀錄，見上面的連結）');
    else lines.push(`- 檢查結果：\`${review.check.raw.replaceAll('`', "'")}\``, `- 檢查紀錄 SHA-256：${review.check.log}`);
    const list = items => items.slice(0, LIMITS.shownAsks).map(text => `- \`${text.replaceAll('`', "'").replaceAll('\n', ' ')}\``);
    if (facts.asks.length) lines.push('', '### 要由擁有者決定的改動', ...list(facts.asks), ...(facts.hidden ? ['', `還有 ${facts.hidden} 項沒有列在這裡，回答之後會接著問。`] : []));
    if (pr.protectedHits.length) lines.push('', '### 碰到的保護檔案', ...list(pr.protectedHits));
    lines.push('', 'session 連結是雲端工作自己報的，總管只核對了格式、先後與兩者不同。');
  }
  lines.push('', `回答方式：在這張單留言 \`CLOUD_ANSWER ${step.id} <選項>\` 加一行說明，再拿掉 \`needs-owner\` 標籤。只有上面這個代號有效；PR 有新的 commit 就要重問。`);
  return lines.join('\n');
}

// 下面三種留在 PR 上，owner-notes.mjs 逐字比對整則，才分得出是不是流程貼的：改字時兩邊一起變，改字之前貼的那些會被當成看不懂而多問一次。
/** 送出合併之前留的紀錄。 */
export const mergeBody = m => `${format.merge(m)}\n\n檢查與獨立審查都通過，合併這一版。`;
/** PR 上的「可以合併」留言；state 是 void 時表示不可再合併。 */
export const readyBody = r => `${format.ready(r)}\n\n${r.state === 'void' ? '這一則作廢：PR 有新版本、審查不再成立，或整條已停下。不要合併。'
  : `檢查與獨立審查都通過${r.by === 'owner' ? '，擁有者也同意了' : ''}。外部工具合併前要再核對：PR 最新的 commit 等於上面的 sha、總開關沒有 \`cloud-stop\`、設定的 \`enabled\` 還是 \`true\`。`}`;

export const voidBody = request => `${format.request({ ...request, state: 'void' })}\n\n情況已改變，這個請求（${request.id}）作廢，不用回答。`;

const MODE = { new: '實作', fix: '修正', update: '跟上主線', short: '完整檢查（實測逾時）', drill: '【演練】每日主線檢查' };
const ROLE = { refine: '整理需求', work: '實作', review: '獨立審查', retro: '回顧', merge: '合併', check: '完整檢查', main: '每日主線檢查' };
/** 叫醒寫狀態的流程檔的原因。 */
export const RETRY_WHY = {
  rerun: '這個 commit 重新檢查中，先前的通過不再算數。',
  unwritten: '審查與檢查結果已經貼出，但 commit 狀態還沒寫好，重新觸發一次。',
  requested: '檢查結果已經貼出，但 commit 狀態還沒寫上去，重新觸發一次。',
};
/** 叫醒寫 cloud-check 狀態的流程檔；它看到就從頭重讀。why 是 RETRY_WHY 裡的一句。 */
export const checkRetryBody = (sha, why) => `${format.checkRetry(sha)}\n\n${why}這一則不是檢查結果。`;
export const dispatchBody = d => `${format.dispatch(d)}\n\n派工：${d.mode ? MODE[d.mode] : ROLE[d.role]}。規則在 \`scripts/cloud/roles/${d.role}.md\`。${d.reason ? `原因代碼：\`${d.reason}\`。` : ''}${d.files?.length ? `\n\n通過時每個檔都要寫一行 \`file_gate\`（共 ${d.files.length} 個）：\n\n${d.files.slice(0, 300).map(format.protectedFile).join('\n')}` : ''}`;
export const settledBody = (id, outcome, reason) => `${format.settled(id, outcome, reason)}\n\n這次派工已結束（${{ ok: '完成', owner: '有事要問擁有者', failed: '失敗', lost: '沒有人接手', cancelled: '取消' }[outcome]}：${reason}）。`;
