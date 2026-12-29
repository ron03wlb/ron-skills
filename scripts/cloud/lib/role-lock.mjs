// 角色鎖：session.mjs 接手時把角色記在本機，保護檔案的 hook 依它擋下越界的動作。只防弄錯與角色越界，防不了存心繞過；真正的關卡在總管。
// 每個角色都不能：合併或核准 PR、推 main、用 API 直接改 repo 的檔案或分支、自己寫固定格式的留言（只由 session.mjs 送）、編輯或刪除留言、動流程自己的標籤、改角色紀錄。
// 審查、整理、回顧另外不能改 repo 裡的檔，也不能提交或推送。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const roleFile = () => join(homedir(), '.cloud-flow', 'role.json');
/** 接手的派工 { id, role, issue, pr, sha, mode, session, files }；沒接手過時 null，讀不懂時 role 是 null（當成什麼都不准改）。 */
export function readRole() {
  let text;
  try { text = readFileSync(roleFile(), 'utf8'); } catch { return null; }
  try { const role = JSON.parse(text); return typeof role?.role === 'string' ? role : { role: null }; } catch { return { role: null }; }
}
export function writeRole(role) {
  mkdirSync(dirname(roleFile()), { recursive: true });
  writeFileSync(roleFile(), `${JSON.stringify(role)}\n`);
}

/** 內文裡只能由總管、session.mjs 或擁有者寫的固定格式；行首、JSON 字串與 `body=` 開頭都算。 */
const FIXED = /(?:^|\\n|["'=])[ \t]*(CLOUD_[A-Z_]+|已接手 d-|認領：|釋放：|owner_gate:|file_gate:)/m;
const MERGES = /\/pulls\/[^/\s]+\/(?:merge|update-branch)\b|\/merges\b|enablePullRequestAutoMerge|mergePullRequest|enqueuePullRequest/;
const REPO_WRITES = /\/git\/(?:refs|commits|trees|blobs|tags)\b|\/contents\/|createCommitOnBranch|updateRef/;
const APPROVES = /\/pulls\/[^/\s]+\/reviews\b/;
/** 流程自己的標籤，只由總管或擁有者加減；`cloud` 可以加在新單上，不能拿掉。 */
const FLOW_LABEL = /^(?:cloud-run|cloud-stop|needs-owner|ready-to-merge)$/i;
const deny = text => `CLOUD_ROLE ${text}`;
const NO_MERGE = deny('雲端工作不能合併或核准 PR，由總管核對後處理。');
const NO_API = deny('雲端工作不能用 API 直接改 repo 的檔案或分支，走 git commit 與 push。');
const NO_FIXED = deny('固定格式的留言只由 scripts/cloud/session.mjs 送，CLOUD_ANSWER 只有擁有者能寫。改用 session.mjs，或拿掉那一行。');
const NO_EDIT = deny('雲端工作不能編輯或刪除留言，寫錯就再留一則。');
const NO_LABEL = deny('cloud、cloud-run、cloud-stop、needs-owner、ready-to-merge 由總管與擁有者管理，雲端工作不能動。');
const NO_MAIN = deny('雲端工作不能推 main，只推自己的 cloud/issue-<單號> 分支。');
const NO_WRITE = role => deny(`${role ?? '讀不出角色的'} 工作不改 repo 裡的檔，也不提交或推送；暫存檔放 /tmp。`);

const optionsOf = (args, pattern) => args.flatMap((arg, at) => { const m = arg.match(pattern); return m ? [m[1] || args[at + 1] || ''] : []; });

/** gh api 或 curl 這次是不是寫入。 */
function writesOut(name, args) {
  const method = optionsOf(args, name === 'curl' ? /^(?:-X|--request(?:=|$))(.*)$/ : /^(?:-X|--method(?:=|$))(.*)$/).at(-1);
  if (method) return !/^(?:GET|HEAD)$/i.test(method);
  const data = name === 'curl' ? /^(?:-[a-zA-Z]*[dFT]$|--(?:data|json|form|upload-file)|-[dFT].)/ : /^(?:-[fF]|--(?:field|raw-field|input)\b)/;
  return args.some(arg => data.test(arg));
}

/** 編輯或刪除留言、動到流程標籤的原因；沒有時 null。api：這是 gh api、curl 或 wget；text 是全部參數，all 另外含參數提到的檔案內容。 */
function flowReason(api, args, text, all) {
  if (args.some(arg => /^--(?:edit|delete)-last$/.test(arg))) return NO_EDIT;
  const names = pattern => optionsOf(args, pattern).flatMap(value => value.split(',')).map(value => value.trim());
  if (names(/^(?:-l|--(?:add-|remove-)?label(?:=|$))(.*)$/).some(label => FLOW_LABEL.test(label)) || names(/^--remove-label(?:=|$)(.*)$/).some(label => /^cloud$/i.test(label))) return NO_LABEL;
  // 網址只在呼叫 API 時才算：PR 說明或留言裡提到連結不是動作。
  if (!api) return null;
  if (/\/issues\/comments\/|(?:update|delete)IssueComment\b/.test(all)) return NO_EDIT;
  if (/\/labels\/cloud(?:-run|-stop)?(?![\w-])|\/labels\/(?:needs-owner|ready-to-merge)(?![\w-])|(?:remove|clear)LabelsFromLabelable|(?:delete|update)Label\b/i.test(all)) return NO_LABEL;
  if (!/\/issues\/[^/\s]+(?:\/labels)?(?=[\s?]|$)/.test(text)) return null;
  const method = optionsOf(args, /^(?:-X|--(?:method|request)(?:=|$))(.*)$/).at(-1) ?? 'POST';
  // 整批取代或清空標籤會連帶拿掉流程的標籤。
  if (/\/labels(?=[\s?]|$)/.test(text) ? /^(?:PUT|DELETE)$/i.test(method) : /\blabels\b/.test(all)) return NO_LABEL;
  return /\/labels(?=[\s?]|$)/.test(text) && all.split(/[\s"'=,[\]]+/).some(word => FLOW_LABEL.test(word)) ? NO_LABEL : null;
}

/** 參數，加上參數提到的檔案內容：`--input 檔`、`--body-file 檔`、`body=@檔`。 */
function contentOf({ args, dir, body }, readText) {
  const files = args.map(arg => arg.replace(/^(?:[\w-]+=)?@?/, '')).filter(Boolean);
  return [...args, body ?? '', ...files.map(path => readText(resolve(dir ?? '/', path)) ?? '')];
}

/** 一個指令越界的原因；沒有時 null。commands 來自 shellWrites。 */
function commandReason(command, role, readText) {
  const { name, args } = command;
  const text = args.join(' ');
  if (name === 'gh') {
    const at = args.findIndex(arg => !arg.startsWith('-'));
    const [group, action] = [args[at], args[at + 1]];
    if (group === 'pr' && action === 'merge') return NO_MERGE;
    if (group === 'pr' && action === 'review' && args.some(arg => /^(?:-a|--approve)$/.test(arg))) return NO_MERGE;
    const sends = (group === 'api' && (writesOut('gh', args) || /graphql/.test(text))) || (['pr', 'issue'].includes(group) && ['comment', 'create', 'edit', 'review', 'close'].includes(action));
    if (!sends) return null;
  } else if (name === 'curl' || name === 'wget') { if (!writesOut('curl', args) && !/--(?:post|body|method)/.test(text)) return null; }
  else if (/^node(?:js)?$/.test(name) && args.some(arg => /(?:^|\/)scripts\/cloud\/coordinator\.mjs$/.test(arg)) && args.includes('merge')) return role === 'merge' ? null : NO_MERGE;
  else if (/^node(?:js)?$/.test(name)) { if (!args.some(arg => basename(arg) === 'gh-tracker.mjs') || !args.some(arg => ['comment', 'edit', 'create', 'close'].includes(arg))) return null; }
  else return null;
  const content = contentOf(command, readText);
  const all = content.join('\n');
  if (MERGES.test(all) || (APPROVES.test(text) && /\bAPPROVE\b/.test(all))) return NO_MERGE;
  if (REPO_WRITES.test(all)) return NO_API;
  const flow = flowReason(name !== 'gh' ? !/^node/.test(name) : args.find(arg => !arg.startsWith('-')) === 'api', args, text, all);
  if (flow) return flow;
  return content.some(item => FIXED.test(item)) ? NO_FIXED : null;
}

/** 這個 push 會不會動到主線。branch(dir) 是目前分支，不知道時 undefined。 */
function pushesMain({ args, dir }, branch) {
  if (args.some(arg => /^--(?:all|mirror|branches)$/.test(arg))) return true;
  const plain = [];
  for (let at = 0; at < args.length; at += 1) {
    if (/^(?:-o|--push-option|--repo|--receive-pack|--exec)$/.test(args[at])) at += 1;
    else if (!args[at].startsWith('-')) plain.push(args[at]);
  }
  const refs = plain.slice(1);
  const current = () => branch(dir);
  const targets = refs.length ? refs.map(ref => ref.replace(/^\+/, '').split(':').at(-1)) : ['HEAD'];
  return targets.some(ref => { const name = (/^(?:HEAD|@)$|[$`]/.test(ref) ? current() ?? '' : ref).replace(/^refs\/heads\//, ''); return name === 'main'; });
}

const strings = value => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []);
/** GitHub MCP 工具越界的原因。 */
function mcpReason(tool, input) {
  const name = tool.replace(/^mcp__.*?__/, '');
  if (/merge/.test(name)) return NO_MERGE;
  if (/^(?:push_files|create_or_update_file|delete_file|update_ref|create_ref|create_commit)/.test(name)) return NO_API;
  if (/^(?:get|list|search)_|_read$/.test(name)) return null;
  if (/^(?:update|edit|delete)_.*comment/.test(name)) return NO_EDIT;
  const values = strings(input);
  if (values.some(value => FLOW_LABEL.test(value))) return NO_LABEL;
  if (/review/.test(name) && values.includes('APPROVE')) return NO_MERGE;
  return values.some(value => FIXED.test(value)) ? NO_FIXED : null;
}

/**
 * 依角色擋下的原因，放行時 null。role 是 readRole() 的結果。
 * commands、writes：shellWrites 的結果；editing：Edit／Write 的目標；repoPath(path, dir)：這個寫入在 repo 裡時的相對路徑，根目錄或不在 repo 裡時 undefined；
 * readText(path) 讀小的文字檔；branch(dir) 目前分支。
 */
export function roleReason({ tool, input = {}, role, commands = [], writes = [], editing }, { repoPath, readText, branch }) {
  if (!role) return null;
  if (tool.startsWith('mcp__')) return mcpReason(tool, input);
  const touched = [...writes, ...(editing ? [{ path: editing, dir: null }] : [])];
  if (touched.some(({ path, dir }) => { const full = path.replace(/^~(?=\/|$)/, homedir()); return (full.startsWith('/') || dir) && `${resolve(dir ?? '/', full)}/`.startsWith(`${dirname(roleFile())}/`); })) return deny('不能改角色紀錄。');
  for (const command of commands) { const reason = commandReason(command, role.role, readText); if (reason) return reason; }
  const gits = commands.flatMap(({ name, args, dir }) => (name === 'git' ? [{ dir, ...gitParts(args) }] : []));
  if (gits.some(item => item.action === 'push' && pushesMain(item, dir => branch(dir)))) return NO_MAIN;
  if (role.role === 'work') return null;
  if (gits.some(({ action }) => ['commit', 'push', 'merge', 'rebase', 'cherry-pick', 'revert', 'am'].includes(action))) return NO_WRITE(role.role);
  return touched.some(({ path, dir }) => repoPath(path, dir) !== undefined) ? NO_WRITE(role.role) : null;
}
/** git 的全域旗標之後的子指令與參數。 */
function gitParts(args) {
  let at = 0;
  while (at < args.length && args[at].startsWith('-')) at += /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(args[at]) ? 2 : 1;
  return { action: args[at], args: args.slice(at + 1) };
}
