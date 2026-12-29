#!/usr/bin/env node
// Claude Code PreToolUse hook（Edit|Write|Bash 與 mcp__github__.*）：雲端 session 不能改、也不能提交或推送第一級保護檔案（.github/cloud-flow.json 的 protected_paths）；第二級（review_paths）可以改，由審查逐檔說明；
// 接手派工之後另依角色擋下越界的動作（lib/role-lock.mjs）：合併、推 main、手寫固定格式，審查等角色另外不能改檔、提交、推送。
// 只在 CLAUDE_CODE_REMOTE=true 時動作，本機行為不變。擋下時 exit 2，stderr 說明；其他 exit 0。
// Bash 分兩層：從指令找出真正會寫入的路徑（lib/shell-writes.mjs），碰到保護檔案就擋，只讀的放行；
// `git commit`、`git push` 看這個分支相對於主線自己改了什麼，前一層漏掉的寫法在這裡擋，合併主線帶進來的不算。
// 這只防誤用：雲端 session 有推送權限，刻意繞過擋不住，所以總管另外核對 PR 的檔案清單，碰到就一定由擁有者合併。
// 設定檔讀不到或有錯、主線的檔案樹讀不到、判斷中途出錯時，repo 裡的改動一律擋下；commit、push 的差異查不出來時也擋（寧可多擋）。
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, hookConfig, isProtected } from './lib/config.mjs';
import { readRole, roleReason } from './lib/role-lock.mjs';
import { ANY, shellWrites } from './lib/shell-writes.mjs';

// 預設上限是 1 MB，大的 repo 光檔案清單就會超過；超過時和失敗一樣回 undefined，由呼叫端擋下。
const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return result.status === 0 ? result.stdout.replace(/\n$/, '') : undefined;
};

/** Edit／Write 的路徑相對於它所在 repo 的根；目錄還不存在時往上找。不在 repo 裡時 undefined。 */
function inRepo(path) {
  let dir = dirname(path);
  let top;
  while ((top = git(dir, 'rev-parse', '--show-toplevel')) === undefined && dirname(dir) !== dir) dir = dirname(dir);
  if (top === undefined) return undefined;
  // macOS 的 /tmp 是 symlink，git 回真實路徑：把目錄也解開再算相對路徑。
  return relative(top, join(realpathSync(dir), relative(dir, path)));
}

/** repo 裡的檔案清單；讀不到時丟錯，不當成沒有檔案。 */
function listed(top) {
  const text = git(top, 'ls-files', '-z');
  if (text === undefined) throw new Error(`讀不到 ${top} 的檔案清單`);
  return text.split('\0').filter(Boolean);
}

/** 這個目錄所在 repo 的根，與裡面現有的保護檔案；不在 repo 裡時 undefined。 */
function repoAt(dir, config, cache) {
  if (!cache.has(dir)) {
    let at = dir;
    while (!isDir(at) && dirname(at) !== at) at = dirname(at);
    const top = git(at, 'rev-parse', '--show-toplevel');
    const files = top && (cache.get(`top:${top}`) ?? listed(top).filter(path => isProtected(path, config)));
    if (top) cache.set(`top:${top}`, files);
    cache.set(dir, top && { top, files, dir: join(realpathSync(at), relative(at, dir)) });
  }
  return cache.get(dir);
}
const isDir = path => { try { return statSync(path).isDirectory(); } catch { return false; } };
const real = path => { try { return realpathSync(path); } catch { return path; } };

/** 符合樣式的第一個檔；樣式是 glob，ANY 那一段可以跨目錄。tree 時資料夾符合就算。 */
function matching(files, path, tree) {
  const source = path.replace(new RegExp(`${ANY}/|\\[[^\\]/]+\\]|[\\s\\S]`, 'g'), token => ({ [`${ANY}/`]: '(?:[\\s\\S]*/)?', [ANY]: '[\\s\\S]*', '*': '[^/]*', '?': '[^/]' })[token] ?? (token.length > 1 ? '[^/]' : token.replace(/[.*+?^${}()|[\]\\/]/, '\\$&')));
  const wanted = new RegExp(`^${source}${tree ? '(?:/|$)' : '$'}`, 'is');
  return files.find(file => wanted.test(file));
}

/** 這個寫入會碰到的保護檔案；沒有時 undefined。 */
function protectedTarget({ path, dir, tree, root }, { cwd, config, cache }) {
  // 完全不知道是哪個檔：不猜，交給 commit 與 push 的檢查。
  if (!path.replaceAll(ANY, '').replace(/^\/+$/, '')) return undefined;
  const expanded = path.replace(/^~(?=\/|$)/, homedir());
  // 目錄不知道，或開頭那一段不知道：任何一層底下都算。
  if (expanded.startsWith(ANY) || (dir === null && !isAbsolute(expanded))) {
    const repo = repoAt(cwd, config, cache);
    const tail = normalize(expanded.replace(new RegExp(`^${ANY}?/*`), ''));
    return repo && (dir === null && isProtected(tail, config) ? tail : matching(repo.files, `${ANY}/${tail}`, tree));
  }
  const full = resolve(dir ?? cwd, expanded);
  const vague = full.search(new RegExp(`[*?[${ANY}]`));
  const fixed = vague < 0 ? (isDir(full) ? full : dirname(full)) : full.slice(0, vague).replace(/[^/]*$/, '');
  const repo = repoAt(fixed.replace(/(.)\/$/, '$1'), config, cache);
  if (!repo) return undefined;
  const rel = relative(repo.top, join(repo.dir, relative(fixed, full)));
  if (vague >= 0) {
    const sample = rel.replace(new RegExp(`[*?${ANY}]|\\[[^\\]]*\\]`, 'g'), 'x');
    return isProtected(sample, config) ? rel.replaceAll(ANY, '…') : matching(repo.files, rel, tree);
  }
  for (const item of new Set([rel, relative(repo.top, real(full))])) {
    if (item && !item.startsWith('..') && isProtected(item, config)) return item;
    // 整個資料夾搬走或刪掉：裡面有保護檔案就算。
    const inside = tree && !(item === '' && root) && !item.startsWith('..') && repo.files.find(file => item === '' || file.startsWith(`${item}/`));
    if (inside) return inside;
  }
  return undefined;
}

/**
 * commit 之後（或 push 出去）PR 會有的差異裡的檔案；查不出來時 undefined。
 * 比的是分支和主線的分岔點：合併主線時，主線帶進來的保護檔案和主線相同，不算；在合併時順手改掉的仍然算。
 */
function outgoing({ action, dir, adds }) {
  if (dir === null) return undefined;
  const main = ['origin/HEAD', 'origin/main'].find(ref => git(dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`));
  let base = main && git(dir, 'merge-base', main, 'HEAD');
  if (!base) return undefined;
  const lists = [];
  if (action === 'push') lists.push(git(dir, 'diff', '--name-only', '--no-renames', '-z', base, 'HEAD'));
  else {
    // 合併還沒提交時，分岔點以正要合進來的那一邊為準；它不含目前的分岔點時不換。
    const merging = git(dir, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD');
    const next = merging && git(dir, 'merge-base', main, merging);
    if (next && git(dir, 'merge-base', '--is-ancestor', base, next) !== undefined) base = next;
    // commit -a 或 `git add … && git commit`：還沒暫存的改動也算，後者連新檔案。
    lists.push(git(dir, 'diff', '--name-only', '--no-renames', '--cached', '-z', base), git(dir, 'diff', '--name-only', '--no-renames', '-z', base));
    if (adds) lists.push(git(dir, 'ls-files', '--others', '--exclude-standard', '--full-name', '-z', ':/'));
  }
  return lists.includes(undefined) ? undefined : [...new Set(lists.flatMap(list => list.split('\0').filter(Boolean)))];
}

/** 引號不完整、解析不了的指令：看起來會寫入，而且提到保護路徑就算。 */
const COARSE = /(?:^|[\s;&|(])(?:tee|cp|mv|rm|ln|install|truncate|touch|patch|dd|chmod|rsync|python3?|node|perl|ruby|sed|git)\s|>/;
function parsed(command, options) {
  try { return shellWrites(command, options); } catch {
    const words = COARSE.test(command) ? command.match(/[^\s'"`;&|<>()=]+/g) ?? [] : [];
    const action = command.match(/\bgit\b[^\n;&|]*?\s(commit|push)\b/)?.[1];
    return { writes: words.filter(word => word.includes('/')).map(path => ({ path, dir: options.cwd, tree: false })), git: action ? [{ action, dir: options.cwd, adds: true }] : [],
      commands: command.split(/[\n;&|]+/).map(line => line.trim().split(/\s+/)).map(([name, ...args]) => ({ name, args, dir: options.cwd })) };
  }
}

/** 擋下的原因；放行時 null。role 是 session.mjs 接手時記下的派工，沒接手過時 null。 */
export function blocked({ tool_name: tool, tool_input: input = {}, cwd = process.cwd() }, config, role = null) {
  const deny = path => config.broken ? `CLOUD_PROTECTED ${path}：判斷不了哪些檔受保護（${config.broken}），先全部擋下。以 owner 結果回報這個原因。` : `CLOUD_PROTECTED ${path}：這是保護檔案，雲端工作不能改。需要改它時以 owner 結果回報，由擁有者決定；沒有要改這個檔就換個寫法再試。`;
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') {
    const target = input.file_path ?? input.notebook_path;
    const path = target && inRepo(resolve(cwd, target));
    return path && isProtected(path, config) ? deny(path) : roleReason({ tool, role, editing: target && resolve(cwd, target) }, roleTools);
  }
  if (tool?.startsWith('mcp__')) return roleReason({ tool, input, role }, roleTools);
  if (tool !== 'Bash' || typeof input.command !== 'string') return null;
  const cache = new Map();
  const top = dir => repoAt(dir, config, cache)?.top;
  // 執行 repo 裡的腳本不看內容：`node scripts/cloud/session.mjs` 是角色檔要跑的指令。
  const read = path => {
    if (top(dirname(path))) return null;
    try { return statSync(path).size < 1024 * 1024 ? readFileSync(path, 'utf8') : undefined; } catch { return undefined; }
  };
  const { writes, git: actions, commands } = parsed(input.command, { cwd, env: { TMPDIR: '/tmp', ...process.env, HOME: homedir() }, read, isDir, top });
  for (const item of writes) {
    const hit = protectedTarget(item, { cwd, config, cache });
    if (hit) return deny(hit);
  }
  for (const action of actions) {
    const files = outgoing(action);
    if (files === undefined) return 'CLOUD_PROTECTED 查不出這次要提交或推送的檔案，先確認目前目錄是工作用的 worktree、origin 已 fetch。';
    const hit = files.find(path => isProtected(path, config));
    if (hit) return deny(hit);
  }
  return roleReason({ tool, role, commands, writes }, roleTools);
}

/** 主線上的 symlink [{ path, target }]，和總管讀的是同一份；沒有 origin/HEAD 時看目前的 commit。讀不到檔案樹或其中一個 symlink 時 null。 */
export function linksOf(root, run = git) {
  const ref = ['origin/HEAD', 'origin/main', 'HEAD'].find(name => run(root, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`));
  const tree = ref && run(root, 'ls-tree', '-r', '-z', '--full-tree', ref);
  if (!tree) return null;
  const links = tree.split('\0').flatMap(line => { const m = line.match(/^120000 blob (\w+)\t([\s\S]+)$/); return m ? [{ path: m[2], target: run(root, 'cat-file', 'blob', m[1]) }] : []; });
  return links.some(({ target }) => target === undefined) ? null : links;
}

/** 角色鎖要用的查詢。 */
const roleTools = {
  repoPath(path, dir) {
    // 不知道是哪個檔時不猜；/dev/null 這類不在 repo 裡。
    if (path.includes(ANY) || (dir === null && !isAbsolute(path) && !path.startsWith('~'))) return undefined;
    return inRepo(resolve(dir ?? '/', path.replace(/^~(?=\/|$)/, homedir()))) || undefined;
  },
  readText(path) { try { const { size } = statSync(path); return size < 1024 * 1024 ? readFileSync(path, 'utf8') : null; } catch { return null; } },
  branch: dir => (dir === null ? undefined : git(dir, 'symbolic-ref', '--short', '--quiet', 'HEAD')),
};

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.env.CLAUDE_CODE_REMOTE === 'true') {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { input = {}; }
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const text = git(root, 'show', `origin/HEAD:${CONFIG_PATH}`) ?? (() => { try { return readFileSync(join(root, CONFIG_PATH), 'utf8'); } catch { return ''; } })();
  let reason;
  // 沒接住的錯誤是 exit 1，Claude Code 會照樣執行那個動作。
  try { reason = blocked(input, hookConfig(text, linksOf(root)), readRole()); } catch (error) { reason = `CLOUD_PROTECTED 判斷時出錯，先擋下：${error.message}`; }
  if (reason) { console.error(reason); process.exitCode = 2; }
}
