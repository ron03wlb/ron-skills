#!/usr/bin/env node
// Claude Code PreToolUse hook（Edit|Write|Bash）：雲端 session 不能改、也不能提交或推送保護檔案（.github/cloud-flow.json 的 protected_paths）。
// 只在 CLAUDE_CODE_REMOTE=true 時動作，本機行為不變。擋下時 exit 2，stderr 說明；其他 exit 0。
// Bash 分兩層：指令看起來會寫入，而且提到保護路徑時擋；`git commit`、`git push` 時看實際的差異，前一層漏掉的寫法在這裡擋。
// 這只防誤用：雲端 session 有推送權限，刻意繞過擋不住，所以總管另外核對 PR 的檔案清單，碰到就一定由擁有者合併。
// 設定檔讀不到時仍以內建的最小清單判斷；commit、push 的差異查不出來時擋下（寧可多擋）。
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, isProtected, parseConfig } from './lib/config.mjs';

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.replace(/\n$/, '') : undefined;
};

/** 路徑相對於它所在 repo 的根；目錄還不存在時往上找。不在 repo 裡時 undefined。 */
function inRepo(path) {
  let dir = dirname(path);
  let top;
  while ((top = git(dir, 'rev-parse', '--show-toplevel')) === undefined && dirname(dir) !== dir) dir = dirname(dir);
  if (top === undefined) return undefined;
  // macOS 的 /tmp 是 symlink，git 回真實路徑：把目錄也解開再算相對路徑。
  return relative(top, join(realpathSync(dir), relative(dir, path)));
}

const WRITES = /(?:^|[\s;&|(])(?:tee|cp|mv|rm|ln|install|truncate|touch|patch|dd|chmod|rsync|python3?|node|perl|ruby)\s|(?:^|[\s;&|(])sed\s+(?:-\S+\s+)*-\S*i|>|\bgit\s+(?:-\S+\s+)*(?:apply|checkout|restore|rm|mv)\b/;
const WORDS = /[^\s'"`;&|<>()=]+/g;

/** 指令要提交或推送的檔案；不是 commit／push 時 []，查不出來時 undefined。 */
function outgoing(command, cwd) {
  const at = command.match(/\bgit\s+(?:-C\s+(\S+)\s+)?(?:-c\s+\S+\s+)*(commit|push)\b/);
  if (!at) return [];
  const dir = at[1] ? resolve(cwd, at[1].replace(/^['"]|['"]$/g, '')) : cwd;
  // 同一條指令前面有 cd 時，以最後一個 cd 的目錄為準。
  const moved = [...command.slice(0, at.index).matchAll(/(?:^|[;&|]\s*)cd\s+(['"]?)([^\s;&|'"]+)\1/g)].at(-1)?.[2];
  const where = at[1] || !moved ? dir : resolve(cwd, moved);
  const lists = [git(where, 'diff', '--name-only', '--no-renames', '--cached', '-z'), git(where, 'diff', '--name-only', '--no-renames', 'origin/HEAD...HEAD', '-z') ?? git(where, 'diff', '--name-only', '--no-renames', 'origin/main...HEAD', '-z')];
  // commit -a 或 `git add … && git commit`：還沒暫存的改動也算。
  if (at[2] === 'commit') lists.push(git(where, 'diff', '--name-only', '--no-renames', '-z'));
  return lists.includes(undefined) ? undefined : [...new Set(lists.flatMap(list => list.split('\0').filter(Boolean)))];
}

/** 擋下的原因；放行時 null。 */
export function blocked({ tool_name: tool, tool_input: input = {}, cwd = process.cwd() }, config) {
  const deny = path => `CLOUD_PROTECTED ${path}：這是保護檔案，雲端工作不能改。需要改它時以 owner 結果回報，由擁有者決定。`;
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') {
    const target = input.file_path ?? input.notebook_path;
    const path = target && inRepo(resolve(cwd, target));
    return path && isProtected(path, config) ? deny(path) : null;
  }
  if (tool !== 'Bash' || typeof input.command !== 'string') return null;
  if (WRITES.test(input.command)) {
    for (const word of input.command.match(WORDS) ?? []) {
      const clean = word.replace(/^\.\//, '');
      if (!clean.includes('/')) continue;
      // 執行保護目錄裡的腳本不是寫入：`node scripts/cloud/session.mjs` 是角色檔要跑的指令。
      if (new RegExp(`\\bnode\\s+(?:\\./)?${clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`).test(input.command)) continue;
      const path = isAbsolute(clean) ? inRepo(clean) : clean;
      if (path && isProtected(path, config)) return deny(path);
    }
  }
  const files = outgoing(input.command, cwd);
  if (files === undefined) return 'CLOUD_PROTECTED 查不出這次要提交或推送的檔案，先確認目前目錄是工作用的 worktree、origin 已 fetch。';
  const hit = files.find(path => isProtected(path, config));
  return hit ? deny(hit) : null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.env.CLAUDE_CODE_REMOTE === 'true') {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { input = {}; }
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const text = git(root, 'show', `origin/HEAD:${CONFIG_PATH}`) ?? (() => { try { return readFileSync(join(root, CONFIG_PATH), 'utf8'); } catch { return ''; } })();
  const reason = blocked(input, parseConfig(text).config);
  if (reason) { console.error(reason); process.exitCode = 2; }
}
