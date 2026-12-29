#!/usr/bin/env node
// 把雲端的完整檢查結果寫成 commit 狀態 `cloud-check`；只在 .github/workflows/cloud-check-status.yml 裡用。不跑檢查、不執行 PR 的程式，每次都從 GitHub 重讀。
// 用法：GITHUB_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> node scripts/cloud/check-status.mjs <pr>
// 只寫 PR 目前最新的 commit：
//   success  擁有者帳號留的、沒被編輯過的結果，派工代號有效、由接手的 session 回報，CLOUD_CHECK 對著這個 commit 而且是 pass（lib/check-evidence.mjs）
//   failure  同樣可信，但結果不是 pass：沒過、逾時、有清單外的略過、缺工具……
//   pending  已經寫過 success，之後證據不成立了（留言被編輯或刪除）
//   其他情況（沒跑、代號無效、別人的留言、commit 不同）不寫：必要檢查沒有狀態時 GitHub 不給合併。
// 只處理同一個 repo、目標是主線、開著的 PR；設定停用或有錯時不寫 success。
// stdout 一行：`CHECK_STATUS <pr> <sha> <state>`、`CHECK_STATUS_SAME …`（已經是這個狀態）或 `CHECK_STATUS_NONE <pr> <原因>`。exit：0 正常、1 讀寫失敗、2 用法錯誤。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evidenceOf, issueOfBranch } from './lib/check-evidence.mjs';
import { CHECK_CONTEXT, parseConfig } from './lib/config.mjs';
import { GitHub } from './lib/github.mjs';
import { readConfigText, slimComment } from './lib/state.mjs';

const TEXT = { success: '雲端完整檢查通過', pending: '先前的結果不再有效，要重新檢查' };

export async function checkStatus(gh, number, log = console.log) {
  const none = reason => { log(`CHECK_STATUS_NONE ${number} ${reason}`); };
  const { default_branch: base } = await gh.get('');
  const pr = await gh.get(`/pulls/${number}`);
  if (pr.state !== 'open' || pr.base.ref !== base || pr.head.repo?.full_name !== gh.repo) return none('not-open-same-repo-to-main');
  const { config, errors } = parseConfig(await readConfigText(gh, base));
  const active = config.enabled && config.control_issue !== null && !errors.length;
  const { sha } = pr.head;
  const issue = issueOfBranch(pr.head.ref);
  let latest = null;
  if (active) {
    const comments = [];
    for (const n of new Set([config.control_issue, number, ...(issue ? [issue] : [])])) comments.push(...(await gh.list(`/issues/${n}/comments`)).map(raw => slimComment(raw, n)));
    comments.sort((a, b) => a.at - b.at || a.id - b.id);
    ({ latest } = evidenceOf({ comments, owner: gh.repo.split('/')[0], config, control: { number: config.control_issue } }, { pr: number, sha, issue }));
  }
  const current = (await gh.list(`/commits/${sha}/statuses`)).find(item => item.context === CHECK_CONTEXT);
  const state = latest?.state ?? (current?.state === 'success' ? 'pending' : null);
  if (!state) return none(active ? 'no-evidence' : 'not-active');
  const target = latest?.url ?? pr.html_url;
  if (current?.state === state && current.target_url === target) { log(`CHECK_STATUS_SAME ${number} ${sha} ${state}`); return undefined; }
  await gh.request('POST', `/statuses/${sha}`, { state, context: CHECK_CONTEXT, description: TEXT[state] ?? `雲端完整檢查沒有通過：${latest.result}`, target_url: target });
  log(`CHECK_STATUS ${number} ${sha} ${state}`);
  return undefined;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [number, ...rest] = process.argv.slice(2);
  if (rest.length || !/^[1-9]\d*$/.test(number ?? '')) { console.error('用法：node scripts/cloud/check-status.mjs <pr>'); process.exitCode = 2; } else {
    try { await checkStatus(new GitHub({ token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY }), Number(number)); } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
