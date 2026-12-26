// GitHub REST 的最小用戶端：只用 fetch，沒有外部套件。錯誤訊息只帶方法、路徑與狀態碼，不帶標頭。
import { setTimeout as delay } from 'node:timers/promises';

export class HttpError extends Error {
  constructor(status, method, path) { super(`GitHub ${method} ${path} → ${status}`); this.status = status; }
}

export class GitHub {
  constructor({ token, repo, fetch = globalThis.fetch, api = 'https://api.github.com', sleep = delay }) {
    Object.assign(this, { token, repo, fetch, api, sleep });
  }

  async request(method, path, body) {
    const url = `${this.api}/repos/${this.repo}${path}`;
    // 只有 GET 重試：寫入失敗時不知道做了沒有，下一次執行會重讀狀態再決定。
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        response = await this.fetch(url, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'cloud-flow', ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        if (method === 'GET' && attempt < 3) { await this.sleep(attempt * 1000); continue; }
        throw new Error(`GitHub ${method} ${path} 連線失敗：${error.name}`);
      }
      if (response.ok) return response.status === 204 ? null : response.json();
      if (method === 'GET' && response.status >= 500 && attempt < 3) { await this.sleep(attempt * 1000); continue; }
      throw new HttpError(response.status, method, path);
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
