#!/usr/bin/env node
// 把雲端流程（docs/cloud-flow.md）要用的檔案產生到一個 repo：流程程式與角色檔、三個流程檔、固定版本的 skill（上游 skill 套好 overlay，附上游授權文字），
// 並寫清單 .claude/cloud-flow-sync.json（來源 commit、套用的 overlay 與每個檔的 SHA-256）。雲端 session 沒有使用者層的 skill，只讀得到 repo 裡的 .claude/skills。
// 用法：node scripts/cloud-sync.mjs <目標 repo 的 checkout> [--signal <完成後要叫醒總管的流程名稱>]...
//   目標是 ron-skills 自己時：流程程式本來就在這裡、不複製；自家 skill 以 symlink 指到 skills/，改了不必重跑；只有上游 skill 是複製的。
//   --signal 沒帶時沿用清單上次記的；目標的檢查流程（GitHub Actions 的 workflow name）完成時會叫醒總管。
//   三個流程檔只在目標的設定檔已打開（enabled 是 true）而且 coordinator 是 actions 時產生，否則拿掉並印一行 NEXT：留著會定時和每次 push 白開機器。
//     設定檔改了這兩項要重跑；check-sync.mjs 會檢查有沒有對上。
//   不產生 .github/cloud-flow.json（每個 repo 自己寫，欄位見 docs/cloud-flow.md），也不改 .claude/settings.json：目標沒有設定檔、沒掛保護檔案的 hook 時各印一行 NEXT。
//   目標裡同名、但不在上次清單裡的 skill 目錄不覆寫：印 `STOP foreign-skill <路徑>`、exit 4，什麼都不寫。
//   複製來的 skill 指到沒同步的檔案時，自家 skill 的連結改成 ron-skills 的網址；寫出去之前用 check-markdown-links.mjs 核對，還有斷連結就失敗、什麼都不寫。
// 上游 skill 取 matt-skills.txt 的 pin 版（同 bin/sync-skills）。更新：pin 或 overlay 改了之後重跑；走樣由 scripts/cloud/check-sync.mjs 比對。
// stdout：`SYNCED <檔數> <目標>`，以及 NEXT 行。exit：0 完成、2 用法錯誤、4 STOP、1 其他失敗。
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, wantsWorkflows } from './cloud/lib/config.mjs';
import { MANIFEST, digest, filesIn } from './cloud/check-sync.mjs';
import { applyPatch, upstreamSkill } from './sync-skills.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
/** 流程用到的 skill：角色檔直接用的，加上 issue-run 與 retro-collect 會用到的；其他不放，免得每個 session 多讀。 */
const OWN = ['issue-run', 'retro-collect'];
const UPSTREAM = ['code-review', 'codebase-design', 'diagnosing-bugs', 'domain-modeling', 'implement', 'pr', 'retro', 'tdd', 'triage', 'writing-for-agents'];
const WORKFLOWS = ['cloud-coordinator', 'cloud-pr-signal', 'cloud-check-status'].map(name => `.github/workflows/${name}.yml`);
const LICENSE = '.claude/cloud-skills-LICENSE.txt';
const LINKS = join(ROOT, 'skills/engineering/setup-workflow/templates/check-markdown-links.mjs');
const SOURCE_URL = 'https://github.com/ron03wlb/ron-skills/blob/main';
const SIGNALS = /^( {4}workflows: \[Cloud PR signal).*\]$/m;

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args[0]} 失敗：${result.stderr.trim()}`);
  return result.stdout.trim();
};

/** 上游 skill 套好 overlay 的內容寫進 dir；回傳它的上游根目錄。 */
function buildUpstream(name, dir) {
  const found = upstreamSkill(name);
  if (!found) throw new Error(`matt-skills.txt、pstack-skills.txt 都沒有啟用 ${name}`);
  cpSync(realpathSync(found.dir), dir, { recursive: true, dereference: true });
  const patch = join(ROOT, 'overlays', `${name}.patch`);
  const overlay = existsSync(patch) ? digest(patch) : undefined;
  if (overlay && applyPatch(patch, dir).status !== 0) throw new Error(`overlay ${name} 套不上`);
  return { overlay, base: git(found.dir, 'rev-parse', '--show-toplevel'), label: found.label };
}

/** stage 裡斷掉的 Markdown 連結 [{ path, line, href, error }]；規則和目標 repo 跑的 check-markdown-links.mjs 是同一支。 */
function brokenLinks(stage) {
  // 從 git hook 呼叫時繼承的 GIT_* 指向別的 repo。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  spawnSync('git', ['init', '-q', stage], { env });
  const result = spawnSync(process.execPath, [LINKS], { cwd: stage, encoding: 'utf8', env });
  rmSync(join(stage, '.git'), { recursive: true, force: true });
  if (result.status === 0) return [];
  try { return result.stderr.trim().split('\n').map(line => JSON.parse(line)); } catch { throw new Error(`連結檢查跑不起來：${result.stderr.trim()}`); }
}
/** 自家 skill 裡指到沒同步的檔案的連結，改成 ron-skills 的網址；改完還有斷的就丟錯。 */
function fixLinks(stage) {
  for (const { path, line, href, error } of brokenLinks(stage)) {
    const [, name, inside] = path.match(/^\.claude\/skills\/([^/]+)\/(.+)$/) ?? [];
    const [file, anchor] = href.split('#');
    const source = OWN.includes(name) && relative(ROOT, join(ROOT, 'skills/engineering', name, dirname(inside), file));
    if (error === 'MISSING_ANCHOR' || !source || source.startsWith('..') || !existsSync(join(ROOT, source))) continue;
    const lines = readFileSync(join(stage, path), 'utf8').split('\n');
    lines[line - 1] = lines[line - 1].replaceAll(`](${href})`, `](${SOURCE_URL}/${source}${anchor ? `#${anchor}` : ''})`);
    writeFileSync(join(stage, path), lines.join('\n'));
  }
  const left = brokenLinks(stage);
  if (left.length) throw new Error(`同步出來的檔案有斷連結：${left.map(({ path, line, href }) => `${path}:${line} ${href}`).join('、')}`);
}

export function sync(target, signals) {
  const top = realpathSync(git(target, 'rev-parse', '--show-toplevel'));
  const self = top === realpathSync(ROOT);
  const previous = existsSync(join(top, MANIFEST)) ? JSON.parse(readFileSync(join(top, MANIFEST), 'utf8')) : { files: {}, managed: [], signals: [] };
  const wanted = signals.length ? signals : previous.signals;
  if (wanted.some(name => /[[\],\n'"#:]/.test(name))) throw new Error('--signal 的名稱不能有 [ ] , 引號 # :');
  const configured = existsSync(join(top, CONFIG_PATH));
  const actions = !self && configured && wantsWorkflows(readFileSync(join(top, CONFIG_PATH), 'utf8'));
  const skillDir = name => `.claude/skills/${name}`;
  for (const name of [...OWN, ...UPSTREAM]) {
    if (lstatSync(join(top, skillDir(name)), { throwIfNoEntry: false }) && !previous.managed.includes(skillDir(name))) return { stop: `foreign-skill ${skillDir(name)}` };
  }
  // 先在暫存目錄全部組好再換上去：中途失敗時目標不會只換一半。
  const stage = mkdtempSync(join(tmpdir(), 'cloud-sync-'));
  try {
    const managed = [...OWN, ...UPSTREAM].map(skillDir);
    const upstreams = {};
    const overlays = {};
    const licenses = new Map();
    for (const name of UPSTREAM) {
      const { base, label, overlay } = buildUpstream(name, join(stage, skillDir(name)));
      upstreams[label] = git(base, 'rev-parse', 'HEAD');
      if (overlay) overlays[name] = overlay;
      licenses.set(label, `${label}（部分 skill 套用了 ron-skills 的 overlays/）\n\n${readFileSync(join(base, 'LICENSE'), 'utf8').trim()}`);
    }
    for (const name of OWN) {
      const from = join(ROOT, 'skills/engineering', name);
      if (self) symlinkSync(relative(join(top, '.claude/skills'), from), join(stage, skillDir(name)));
      else cpSync(from, join(stage, skillDir(name)), { recursive: true });
    }
    writeFileSync(join(stage, LICENSE), `${[...licenses.values()].join('\n\n---\n\n')}\n`);
    const singles = [LICENSE];
    if (!self) {
      managed.push('scripts/cloud');
      cpSync(join(ROOT, 'scripts/cloud'), join(stage, 'scripts/cloud'), { recursive: true });
      if (actions) mkdirSync(join(stage, '.github/workflows'), { recursive: true });
      for (const path of actions ? WORKFLOWS : []) {
        const text = readFileSync(join(ROOT, path), 'utf8');
        if (path.endsWith('cloud-coordinator.yml') && !SIGNALS.test(text)) throw new Error(`${path} 找不到 workflows 清單`);
        writeFileSync(join(stage, path), text.replace(SIGNALS, (_, head) => `${[head, ...wanted].join(', ')}]`));
        singles.push(path);
      }
    }
    fixLinks(stage);
    const paths = [...managed, ...singles].flatMap(path => filesIn(stage, path)).sort();
    const files = Object.fromEntries(paths.map(path => [path, digest(join(stage, path))]));
    // 舊清單有、這次沒有的檔也拿掉。
    for (const path of new Set([...previous.managed, ...managed, ...Object.keys(previous.files), ...singles])) rmSync(join(top, path), { recursive: true, force: true });
    for (const path of [...managed, ...singles]) {
      mkdirSync(dirname(join(top, path)), { recursive: true });
      // cpSync 複製不了在暫存目錄裡指不到目標的 symlink，自己重建。
      if (lstatSync(join(stage, path)).isSymbolicLink()) symlinkSync(readlinkSync(join(stage, path)), join(top, path));
      else cpSync(join(stage, path), join(top, path), { recursive: true });
    }
    // 自家 repo 的來源就是目前這個 commit，記了反而每次都變。
    const source = self ? {} : { ronSkills: git(ROOT, 'rev-parse', 'HEAD') };
    writeFileSync(join(top, MANIFEST), `${JSON.stringify({ comment: '由 ron-skills 的 scripts/cloud-sync.mjs 產生，不要手改；用 scripts/cloud/check-sync.mjs 比對。', source: { ...source, ...upstreams }, overlays, signals: wanted, managed, files }, null, 2)}\n`);
    const settings = join(top, '.claude/settings.json');
    return {
      count: paths.length, top,
      next: [
        ...(self || actions ? [] : ['這次沒有產生 GitHub Actions 的流程檔：流程沒打開，或總管在 Claude 雲端執行。把 enabled 改成 true 或 coordinator 改成 actions 時，在同一個 PR 重跑這支']),
        ...(configured ? [] : [`寫 ${CONFIG_PATH}（欄位見 ron-skills 的 docs/cloud-flow.md，先設 "enabled": false）`]),
        ...(existsSync(settings) && /claude-hook-protected\.mjs[\s\S]*mcp__github__|mcp__github__[\s\S]*claude-hook-protected\.mjs/.test(readFileSync(settings, 'utf8')) ? [] : ['在 .claude/settings.json 的 PreToolUse（Edit|Write|Bash 與 mcp__github__.*）掛 node "$CLAUDE_PROJECT_DIR/scripts/cloud/claude-hook-protected.mjs"']),
      ],
    };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

export function main(argv) {
  const signals = [];
  const args = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--signal' && argv[i + 1]) signals.push(argv[i += 1]);
    else args.push(argv[i]);
  }
  if (args.length !== 1 || args[0].startsWith('-')) { console.error('用法：node scripts/cloud-sync.mjs <目標 repo 的 checkout> [--signal <流程名稱>]...'); return 2; }
  const { stop, count, top, next } = sync(args[0], signals);
  if (stop) { console.log(`STOP ${stop}`); return 4; }
  console.log(`SYNCED ${count} ${top}`);
  for (const line of next) console.log(`NEXT ${line}`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
