// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 從 git hook 呼叫、又要對某個 repo 下 git 指令時用的環境（#929）。各支腳本先前各自手寫 GIT_* 過濾，做法不一：
// #924 的 copy-templates.mjs 修好了一處，另一處仍繼承 GIT_*，清單寫出 `"commit":""`；前例 #25、#568。
// git 給 pre-commit 的環境（#925 實測）：一般 repo 只有相對 cwd 的 GIT_INDEX_FILE（`commit -a` 時是絕對的 .git/index.lock）；
// linked worktree 另設絕對的 GIT_DIR=<repo>/.git/worktrees/<w>，不設 GIT_WORK_TREE。所以「比對 toplevel 再原樣繼承」
// 與「只看 -C 目錄的 git-dir」都會判錯：原樣帶 GIT_DIR 到 -C 別的 repo，查到的仍是 hook 所在的 worktree。
//
// gitEnv(target, { env, cwd })：回傳對 target 目錄下 git 指令用的環境（新物件，不改 env）。
//   清掉 env 裡所有 GIT_*；只有呼叫端（cwd 加 env）解析出的 git-dir 等於 target 的 git-dir 時，帶回 GIT_INDEX_FILE（以 cwd 絕對化）：
//   這時 target 就是 hook 所在的 worktree，--staged 一類讀取要讀這次 commit 的 index。target 不是 git repo 時一律清光。
//   env 沒有任何 GIT_* 時不跑 git，直接回傳複本。env 預設 process.env，cwd 預設 process.cwd()。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const isGitKey = key => key.startsWith('GIT_');

/** 在 cwd 以 env 跑 `git [-C dir] rev-parse --absolute-git-dir` 得到的 git-dir（真實路徑）；不是 git repo 時空字串。 */
function gitDir(cwd, env, dir) {
  // dir 原樣交給 git -C：先 path.resolve 會以字串消去 `link/..`，指到的不是 git 實際走到的目錄。
  const result = spawnSync('git', [...(dir === undefined ? [] : ['-C', dir]), 'rev-parse', '--absolute-git-dir'], { cwd, env, encoding: 'utf8' });
  const found = result.status === 0 ? result.stdout.replace(/\n$/, '') : ''; // 只去掉 git 加的換行：路徑本身可以以空白結尾
  if (!found) return '';
  try {
    return realpathSync(found); // macOS 的 /var 是 /private/var 的 symlink：GIT_DIR 原樣傳回，探索出來的是真實路徑
  } catch {
    return found;
  }
}

export function gitEnv(target, { env = process.env, cwd = process.cwd() } = {}) {
  if (!Object.keys(env).some(isGitKey)) return { ...env };
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !isGitKey(key)));
  if (!env.GIT_INDEX_FILE) return clean;
  const own = gitDir(cwd, clean, target);
  if (own && gitDir(cwd, env) === own) clean.GIT_INDEX_FILE = resolve(cwd, env.GIT_INDEX_FILE);
  return clean;
}
