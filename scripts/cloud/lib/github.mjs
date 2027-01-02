// GitHub REST 的最小用戶端：只用 fetch，沒有外部套件。錯誤訊息只帶方法、路徑與狀態碼，不帶標頭。
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export class HttpError extends Error {
  /** limited：GitHub 說太頻繁，等一下就好；它有時用 403 回，和沒有權限同一個狀態碼。 */
  constructor(status, method, path, limited = false) { super(`GitHub ${method} ${path} → ${status}`); Object.assign(this, { status, limited }); }
}

/** 這個失敗的回應是不是「太頻繁」：429，或 403 帶著限流的標頭或訊息。讀不出來就不算。 */
async function isLimited(response) {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (response.headers?.get('retry-after') || response.headers?.get('x-ratelimit-remaining') === '0') return true;
  try { return /\brate limit\b/i.test((await response.json())?.message); } catch { return false; }
}

/** 和 fetch 同樣的介面，但經 `gh api`：雲端 session 的憑證只在 gh 的代理裡，程式拿不到 token。 */
export const ghFetch = env => async (url, { method = 'GET', body } = {}) => {
  const path = url.replace('https://api.github.com/', '');
  const result = spawnSync('gh', ['api', '--include', '--method', method, path, ...(body ? ['--input', '-'] : [])], { encoding: 'utf8', input: body, env, maxBuffer: 64 * 1024 * 1024 });
  // --include 先印狀態行與標頭，空行之後才是內容；HTTP 錯誤時 exit 1，但狀態行一樣在。
  const m = result.stdout?.match(/^HTTP\/[\d.]+ (\d{3})[^\n]*\n((?:[^\r\n]+\r?\n)*)\r?\n?([\s\S]*)$/);
  if (!m) throw new TypeError('gh api 沒有回應');
  const status = Number(m[1]);
  const headers = new Map(m[2].split(/\r?\n/).filter(line => line.includes(':')).map(line => [line.slice(0, line.indexOf(':')).trim().toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
  return { ok: status >= 200 && status < 300, status, headers, json: async () => JSON.parse(m[3]) };
};

export class GitHub {
  constructor({ token, repo, fetch = globalThis.fetch, api = 'https://api.github.com', sleep = delay }) {
    /** 送出過幾次請求，量用量用。 */
    Object.assign(this, { token, repo, fetch, api, sleep, requests: 0 });
  }

  async request(method, path, body) {
    const url = `${this.api}/repos/${this.repo}${path}`;
    // 只有 GET 重試：寫入失敗時不知道做了沒有，下一次執行會重讀狀態再決定。
    for (let attempt = 1; ; attempt += 1) {
      let response;
      this.requests += 1;
      try {
        response = await this.fetch(url, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'cloud-flow', ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        if (method === 'GET' && attempt < 3) { await this.sleep(attempt * 1000); continue; }
        throw Object.assign(new Error(`GitHub ${method} ${path} 連線失敗：${error.name}`), { offline: true });
      }
      if (response.ok) return response.status === 204 ? null : response.json();
      if (method === 'GET' && response.status >= 500 && attempt < 3) { await this.sleep(attempt * 1000); continue; }
      throw new HttpError(response.status, method, path, await isLimited(response));
    }
  }

  get(path) { return this.request('GET', path); }

  /** 404 時回 null，其他錯誤照丟。 */
  async find(path) {
    try { return await this.get(path); } catch (error) { if (error.status === 404) return null; throw error; }
  }

  /** 每頁 100 筆讀到沒有為止；key 是物件回應裡的陣列欄位。 */
  async list(path, key, limit = 5000) {
    const items = [];
    for (let page = 1; ; page += 1) {
      const data = await this.get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      const batch = key ? data[key] : data;
      items.push(...batch);
      if (batch.length < 100) return items;
      if (items.length >= limit) throw new Error(`GitHub ${path} 超過 ${limit} 筆，不猜`);
    }
  }

  comment(n, body) { return this.request('POST', `/issues/${n}/comments`, { body }); }
  editComment(id, body) { return this.request('PATCH', `/issues/comments/${id}`, { body }); }
  deleteComment(id) { return this.request('DELETE', `/issues/comments/${id}`); }

  /** label 不存在時先建立再加。 */
  async addLabel(n, name) {
    if (!await this.find(`/labels/${encodeURIComponent(name)}`)) {
      try { await this.request('POST', '/labels', { name, color: 'd4c5f9' }); } catch (error) { if (error.status !== 422) throw error; }
    }
    await this.request('POST', `/issues/${n}/labels`, { labels: [name] });
  }

  async removeLabel(n, name) {
    try { await this.request('DELETE', `/issues/${n}/labels/${encodeURIComponent(name)}`); } catch (error) { if (error.status !== 404) throw error; }
  }
}
