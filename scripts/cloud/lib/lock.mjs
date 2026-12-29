// 總管在 Claude 雲端執行時的鎖：推送固定分支 cloud/lock。只用一般推送，不強推也不刪分支；GitHub 只收從目前最新位置接上去的 commit，
// 所以兩個同時搶時一定只有一個成功。最新的 commit 寫著現在是誰拿著；放開也是再接一個 commit。
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const LOCK_REF = 'refs/heads/cloud/lock';
/** 拿著這麼久沒有續期就可以接手。每個動作之前都會續期，正常不到一分鐘一次。 */
export const LOCK_MS = 10 * 60_000;
/** 空的檔案樹：鎖的 commit 不帶任何檔案。 */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MESSAGE = /^CLOUD_LOCK (held|free) (\S+) (\d+)$/;

export class Lock {
  /** owner：這次執行的 session；cwd：任何有 origin 的 clone。 */
  constructor({ owner, cwd = process.cwd(), now = Date.now, env = process.env, note = console.error }) {
    Object.assign(this, { cwd, now, env, note, id: `${owner}#${randomBytes(4).toString('hex')}`, tip: null });
  }

  git(args, input) { return spawnSync('git', ['-C', this.cwd, ...args], { encoding: 'utf8', input, env: { ...this.env, GIT_TERMINAL_PROMPT: '0' } }); }
  /**
   * 失敗的說明：訊息只寫哪個指令和 exit code，它可能被貼到公開的 Issue。git 的原始輸出帶網址或路徑，
   * 另外每行加上 `git: ` 印在 stderr，只留在這個 session 自己的紀錄；lib/public.mjs 會拿掉這樣開頭的行。
   */
  failed(name, { status, stderr }) {
    for (const line of (stderr ?? '').split('\n')) if (line.trim()) this.note(`git: ${line.trimEnd()}`);
    return `git ${name} 失敗（exit ${status ?? '-'}）`;
  }
  must(args, input) {
    const result = this.git(args, input);
    if (result.status !== 0) throw new Error(this.failed(args.find(arg => /^[a-z]+(?:-[a-z]+)*$/.test(arg)), result));
    return result.stdout.trim();
  }

  /** 遠端目前的鎖 { sha, state, id, at }；分支還沒建立時 null。訊息讀不懂時丟錯，不猜。 */
  read() {
    const line = this.must(['ls-remote', 'origin', LOCK_REF]);
    if (!line) return null;
    const sha = line.split(/\s/)[0];
    this.must(['fetch', '-q', '--no-tags', 'origin', LOCK_REF]);
    const m = this.must(['log', '-1', '--format=%s', sha]).match(MESSAGE);
    if (!m) throw new Error('cloud/lock 最新的 commit 不是鎖的格式');
    return { sha, state: m[1], id: m[2], at: Number(m[3]) };
  }

  /** 接在 parent 後面推一個 commit；別人先推了就回 false。 */
  push(state, parent) {
    const at = this.now();
    const who = ['-c', 'user.name=cloud-flow', '-c', 'user.email=cloud-flow@users.noreply.github.com'];
    const sha = this.must([...who, 'commit-tree', EMPTY_TREE, ...(parent ? ['-p', parent] : []), '-m', `CLOUD_LOCK ${state} ${this.id} ${at}`]);
    for (let attempt = 1; ; attempt += 1) {
      const pushed = this.git(['push', '-q', 'origin', `${sha}:${LOCK_REF}`]);
      if (pushed.status === 0) break;
      // 推送失敗可能是輸了，也可能是推上去之後才斷線：以遠端為準。遠端沒動就是推不上去，不當成別人拿著鎖。
      const tip = this.read()?.sha;
      if (tip === sha) break;
      if (tip !== parent) return false;
      if (attempt === 3) throw new Error(`推不上 cloud/lock，試了 ${attempt} 次：${this.failed('push', pushed)}`);
    }
    this.tip = sha;
    return true;
  }

  /** 拿鎖；別人拿著而且還沒過期、或同時搶輸時 false。 */
  acquire() {
    this.must(['hash-object', '-t', 'tree', '-w', '--stdin'], '');
    const current = this.read();
    if (current?.state === 'held' && this.now() - current.at < LOCK_MS) return false;
    return this.push('held', current?.sha);
  }

  /** 做下一個動作之前續期；鎖已被接手時 false，這時什麼都不能再寫。 */
  renew() { return this.tip !== null && this.push('held', this.tip); }

  /** 放開；已被接手時不動它。 */
  release() {
    if (this.tip === null) return;
    // 放不開也沒關係：過期後別人會接手。
    try { this.push('free', this.tip); } catch { /* 等過期 */ }
    this.tip = null;
  }
}
