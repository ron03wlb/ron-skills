// 啟動一個雲端工作的兩種方式，介面相同：start(dispatch) 成功時回傳，失敗時丟 StartError。
//   label：替單子加 cloud-run 標籤，routine 的 GitHub 事件觸發器接手；角色與參數寫在總管的派工留言。
//   api：POST routine 的 /fire。格式見 https://platform.claude.com/docs/en/api/claude-code/routines-fire 。
import { LABELS } from './config.mjs';
import { ROLES, isDispatchId, isSha, reviewCode } from './protocol.mjs';

/** refused：對方明確拒絕（整條停下）；unknown：不知道有沒有啟動（留著派工，等結果或逾時，不能再啟動一次）。 */
export class StartError extends Error {
  constructor(reason, { unknown = false } = {}) { super(reason); this.reason = reason; this.unknown = unknown; }
}

export function labelStarter(gh) {
  return {
    async start(d) {
      // 標籤原本就在時再加不會產生事件；decide 在派工前已經先拿掉留下來的。
      try { await gh.addLabel(d.issue, LABELS.run); } catch (error) { throw new StartError(`label-${error.status ?? 'error'}`); }
    },
  };
}

/** 啟動文字：只有驗過格式的角色、編號、SHA 與代碼，不含 Issue 內文。 */
export function startText(d, { repo, secret }) {
  if (!isDispatchId(d.id) || !ROLES.includes(d.role) || !Number.isSafeInteger(d.issue) || (d.pr !== null && !Number.isSafeInteger(d.pr)) || (d.sha !== null && !isSha(d.sha)) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new StartError('bad-parameters');
  }
  const codes = d.role === 'review' ? ['pass', 'fix'].map(verdict => [verdict, reviewCode(secret, { repo, pr: d.pr, sha: d.sha, verdict })]) : [];
  const text = [`CLOUD_START ${d.id}`, `role=${d.role}`, `repo=${repo}`, `issue=${d.issue}`, `pr=${d.pr ?? '-'}`, `sha=${d.sha ?? '-'}`, ...codes.map(([verdict, code]) => `${verdict}_code=${code}`)].join('\n');
  return { text, codes: codes.map(([, code]) => code) };
}

const FIRE_URL = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]+\/fire$/;

export function apiStarter({ url, token, secret, repo, mask, fetch = globalThis.fetch }) {
  return {
    async start(d) {
      // 錯誤訊息只帶代號：網址、token、回應內容都不進紀錄。
      if (!FIRE_URL.test(url ?? '') || !token || !secret) throw new StartError('refused-missing-secret');
      const { text, codes } = startText(d, { repo, secret });
      for (const code of codes) mask(code);
      let response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
      } catch { throw new StartError('unknown-network', { unknown: true }); }
      if (response.ok) return;
      if (response.status >= 500) throw new StartError(`server-${response.status}`);
      throw new StartError(`refused-${response.status}`);
    },
  };
}
