#!/usr/bin/env node
// 重建 skill 連結：上游原版（Matt、pstack，皆唯讀）＋ overlays/ 補丁＋本 repo 自有 skills。
// 由 bin/sync-skills 呼叫；原本是 bash，macOS 內建 bash 3.2 沒有 `declare -A`，改寫成 node（#85）。
// 用法：bin/sync-skills [--check | --list] [--dest <dir>]；--help、-h、未知旗標或多餘參數印用法到 stderr 並 exit 2，不同步（retro spay2 8fb55a3a#4）。
//   --check  只檢查 overlay 能否套用在目前的上游 checkout，不改任何連結；也回報 SKILL_DIRS 裡的失效連結與 repo 外的來源（#287）、連結來源 repo 落後上次 fetch 的 upstream（#380），這是這台機器的狀態，不影響 exit。
//   --list   列出目前可用的 skill：user/model、名稱、來源（含目前目錄的 .claude/skills 專案 skill）。
//   --dest <dir>  三個目的地一起改到 <dir> 底下：overlay build 在 <dir>/data（取代 XDG_DATA_HOME）、連結在 <dir>/skills（取代 SKILL_DIRS）、
//            hook 在 <dir>/hooks（取代 HOOK_DIR），也不碰 Windows 目標；worktree 裡驗收 overlay 不會把全域連結指到 worktree（#462-2）。
// 匯出 upstreamSkill(name)、applyPatch(patch, dir) 給 scripts/overlay-edit.mjs；被 import 時不執行同步。
// 同步時也把 hooks/ 的檔案連到 HOOK_DIR：沒版控的全域 hook 只存在一台機器，換機就失效。實體檔內容相同才換成連結，不同就 SKIP。
// 沒帶 --dest 時，本 repo 的 skill 與 hooks/ 連結一律取自主 checkout（從 worktree 跑也一樣），worktree 刪掉後全域連結不會懸空（12-04 orca-tab-title.sh）。
// 環境變數：MATT_SKILLS（預設 ~/code/skills）、PSTACK_SKILLS（預設 ~/code/pstack）、
//           SKILL_DIRS（預設 ~/.claude/skills 與 ~/.agents/skills）、
//           HOOK_DIR（預設 ~/.claude/hooks）
//           SYNC_SKILLS_SORT_TIMEOUT_MS（系統 sort 的逾時，預設 60000；逾時 throw SORT_TIMEOUT，#977）
//           WIN_SKILL_DIR（Windows 目標的 WSL 路徑；預設在 WSL 裡取 %USERPROFILE%\.claude\skills；設成空字串、或有設 SKILL_DIRS 而沒設它時不碰 Windows）
// 清單檔：matt-skills.txt（相對 skills/，兩層 <類別>/<名稱>）、pstack-skills.txt（相對 skills/，一層 <名稱>）、
//         windows-skills.txt（本 repo 的 skills/，兩層 <類別>/<名稱>；overlay/<名稱> 是 overlay build 的 skill；連到 Windows ~/.claude/skills，給 Windows 上的 Claude Code，例如 Orca bot）。
// Windows 目標：透過 interop 以 `cmd.exe /c mklink /D` 建 Windows 原生 symlink，指向主 checkout（overlay 項目指向 overlay build）的 `\\wsl.localhost\<distro>\…`。
//   從 /mnt/c 用 ln -s 建的是 WSL 專用 symlink，Windows 打不開；junction 不能指向 UNC。建立 symlink 要開發人員模式或系統管理員權限。
//   只新增或更新清單上的項目；不在清單上的項目一律不碰（也不刪），連到本 repo 或 overlay build 的由 --check 印 WIN_ORPHAN 提示。
// 清單內 `# pin: <SHA>` 註明驗證過的上游版本。有設 MATT_SKILLS／PSTACK_SKILLS 時就用那份 checkout，HEAD 不是 pin 只警告（--upstream 與手動指定）。
//   沒設而預設 checkout 的 HEAD 不是 pin 時（#785：本機 fork 沒跟上 pin，overlay 套不上而誤報 OVERLAY_FAILED），改用主 checkout 的
//   `.scratch/upstream-pin/<matt|pstack>-<pin12>`（所有 worktree 共用）：沒有就 `git clone --shared --no-checkout` 本機 checkout，缺 pin 物件時
//   從本機 checkout 的 origin（沒有 origin 才用內建的上游 URL）fetch pin，再 checkout --detach；之後讀上游（含匯出的 upstreamSkill）與傳給
//   check-loop-invocable 的 MATT_SKILLS／PSTACK_SKILLS 都用快取。建不起來（離線等）時照舊用本機 HEAD，並印 UPSTREAM_PIN_UNAVAILABLE。
// stdout：--list 每個 skill 一行；--check 成功時 `CHECK_OK <n> skills`；同步成功時先印內容有變的 overlay `SKILL_CHANGED <名稱>`（已安裝的全域行為變了，retro spay2 b949589b#2），再印 `SYNCED <n> skills → <dirs>`。
// stderr：MISSING、DUPLICATE、OVERLAY_FAILED、WIN_LINK_FAILED、SORT_TIMEOUT（系統 sort 逾時，throw）（exit 1），NEW、SKIP、WARN、
//   UPSTREAM_PIN_CACHE <Matt|pstack> <pin12> <快取路徑>（改用 pin 版快取）、UPSTREAM_PIN_UNAVAILABLE <Matt|pstack> <pin12>：<原因與 git fetch 修法>（照舊用本機 HEAD）、
//   DANGLING <連結> -> <目標>、EXTERNAL <連結> -> <真實路徑>、SKILLS_BEHIND <repo> <落後 commit 數>（只提示）。exit 0 成功、1 有任何 exit 1 的行或檢查失敗、2 參數錯誤（印用法）。
//   Windows 目標：WIN_SKIP <原因>（不在 WSL 等，略過）；--check 回報 WIN_MISSING、WIN_WRONG <連結> -> <目前目標>（應為 …）、WIN_NOT_LINK、
//   WIN_ORPHAN <連結> -> <目標>（目標在本 repo 或 overlay build 底下、已不在 windows-skills.txt；只提示，這台機器的狀態）；同步時建立或更新印 WIN_LINKED <連結> -> <目標>。
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir, release, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 不用 import.meta.url：node 會解開 symlink，ROOT 要和 bash 版的 `cd "$(dirname "$0")/.." && pwd` 一樣是呼叫時的路徑。
const ROOT = resolve(dirname(process.argv[1]), '..');
const HOME = homedir();
const MATT = process.env.MATT_SKILLS || join(HOME, 'code/skills');
const PSTACK = process.env.PSTACK_SKILLS || join(HOME, 'code/pstack');
const WIN_LIST = join(ROOT, 'windows-skills.txt');
// 三個目的地由 configure() 設定：預設跟著環境變數；--dest <dir> 一次全改到 <dir>/data、<dir>/skills、<dir>/hooks（#462-2）。
let BUILD, HOOK_DIR, DESTS, DEST_ROOT;
/**
 * 本 repo 的 skill 與 hooks/ 連結的來源：帶 --dest 時是本 checkout（worktree 驗收用）；否則是主 checkout。
 * 從 worktree 沒帶 --dest 跑時若指向 ROOT，worktree 刪掉後全域連結就懸空（12-04：~/.claude/hooks/orca-tab-title.sh 指向已刪的 issue-787）。
 */
let LINK_ROOT;
/** 受管來源，依 --list 判斷來源的順序；同步時只清掉指向這些位置的舊連結。 */
let MANAGED;
function configure(destRoot) {
  DEST_ROOT = destRoot;
  LINK_ROOT = destRoot ? ROOT : mainCheckout();
  BUILD = join(destRoot ? join(destRoot, 'data') : process.env.XDG_DATA_HOME || join(HOME, '.local/share'), 'ron-skills/overlay');
  HOOK_DIR = destRoot ? join(destRoot, 'hooks') : process.env.HOOK_DIR || join(HOME, '.claude/hooks');
  DESTS = destRoot ? [join(destRoot, 'skills')] : (process.env.SKILL_DIRS || `${HOME}/.claude/skills ${HOME}/.agents/skills`).split('\n')[0].split(/[ \t]+/).filter(Boolean);
  const upstreams = SOURCES.flatMap(({ key, checkout, list }) => {
    const pin = pinOf(list);
    return [{ base: checkout, label: key }, ...(pin ? [{ base: pinCacheDir(key, pin), label: key }] : [])];
  });
  MANAGED = [{ base: BUILD, label: 'overlay' }, ...upstreams, ...[...new Set([LINK_ROOT, ROOT])].map(base => ({ base, label: 'ron-skills' }))];
}
// git hook（pre-commit 跑 bin/check）會匯出這些變數，`git -C <上游 checkout>` 繼承後讀到的是本 repo。
const env = { ...process.env };
for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[key];

/**
 * 上游來源：<標籤> <快取與 --list 的代號> <設定 checkout 的環境變數> <checkout> <清單檔名> <SKILL.md 相對 skills/ 的層數> <checkout 沒有 origin 時抓 pin 的 URL>。
 * 實際讀取的位置是 upstreamBase(source)：checkout 或 pin 版快取。
 */
const SOURCES = [
  { label: 'Matt', key: 'matt', envVar: 'MATT_SKILLS', checkout: MATT, list: 'matt-skills.txt', depth: 2, url: 'https://github.com/mattpocock/skills' },
  { label: 'pstack', key: 'pstack', envVar: 'PSTACK_SKILLS', checkout: PSTACK, list: 'pstack-skills.txt', depth: 1, url: 'https://github.com/backnotprop/pstack' },
];
/** 清單檔第一個 `# pin: <SHA>`；沒有 pin 或讀不到清單時回傳 undefined。 */
const pinOf = list => {
  try {
    return readFileSync(join(ROOT, list), 'utf8').match(/^# pin: *([0-9a-f]{40})/m)?.[1];
  } catch {
    return undefined;
  }
};
/** 清單檔的項目：`-<path>` 是刻意略過（disabled）。空行與 `#` 註解不算。 */
const listEntries = text => text.split('\n').map(line => line.trim()).filter(rel => rel && !rel.startsWith('#'))
  .map(rel => ({ rel: rel.replace(/^-/, ''), disabled: rel.startsWith('-') }));

/** overlay <name> 套用的上游 skill：{ label, dir }；清單沒有啟用這個名稱時回傳 null。scripts/overlay-edit.mjs 也用（#462-1）。 */
export function upstreamSkill(name, root = ROOT) {
  for (const source of SOURCES) {
    const { label, list } = source;
    const found = listEntries(readFileSync(join(root, list), 'utf8')).find(({ rel, disabled }) => !disabled && basename(rel) === name);
    if (found) return { label, dir: join(upstreamBase(source), 'skills', found.rel) };
  }
  return null;
}

/**
 * 在 dir 裡 `git apply <patch>`，和同步時套 overlay 的方式相同；回傳 spawnSync 結果。
 * dir 在某個 repo 底下（例如 .scratch/overlay-edit/）時，git apply 會以那個 repo 的根目錄解讀路徑，略過 dir 外的檔案、仍然 exit 0；
 * GIT_CEILING_DIRECTORIES 擋住往上找 repo。
 */
export const applyPatch = (patch, dir, stdio = ['ignore', 'inherit', 'inherit']) =>
  spawnSync('git', ['apply', patch], { cwd: dir, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(resolve(dir)) }, stdio, encoding: 'utf8' });

const warn = line => console.error(line);
const isDir = path => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isLink = path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
/** shell glob `*` 的一層：不含點開頭的項目。 */
const entries = dir => (isDir(dir) ? readdirSync(dir).filter(name => !name.startsWith('.')).map(name => join(dir, name)) : []);
const hasSkill = dir => isDir(dir) && isFile(join(dir, 'SKILL.md'));
const under = (path, base) => path.startsWith(`${base}/`);
/** 和 bash 的 `$(git … || echo <fallback>)` 一樣：失敗時接上 fallback，去掉結尾換行；stderr 預設丟掉（`2>/dev/null`）。 */
const git = (dir, args, { fallback = '', stderr = 'ignore' } = {}) => {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', stderr] });
  return ((result.stdout ?? '') + (result.status === 0 ? '' : fallback)).replace(/\n+$/, '');
};
/** sort 的逾時（毫秒）；SYNC_SKILLS_SORT_TIMEOUT_MS 只給測試縮短。 */
const SORT_TIMEOUT_MS = Number(process.env.SYNC_SKILLS_SORT_TIMEOUT_MS) || 60_000;
/**
 * 交給系統的 sort：排序跟著本機 locale，和 bash 的 glob 與 `sort` 一致，輸出才和 bash 版逐行相同。
 * 帶逾時並 SIGKILL：macOS CI 上 sort 曾卡 30 分鐘，同步呼叫鏈沒有逾時，測試也不會指名是哪一支（#977、#840）。
 * 逾時的錯誤帶 flags、輸入行數與 locale 變數，下次卡住時留下診斷。
 */
const localeSort = (lines, ...flags) => {
  const result = spawnSync('sort', flags, { input: lines.map(line => `${line}\n`).join(''), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], timeout: SORT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (result.error?.code === 'ETIMEDOUT') {
    const locale = ['LC_ALL', 'LC_COLLATE', 'LANG'].map(key => `${key}=${process.env[key] ?? ''}`).join('，');
    throw new Error(`SORT_TIMEOUT sort${flags.map(flag => ` ${flag}`).join('')} 超過 ${SORT_TIMEOUT_MS} ms 沒結束（${lines.length} 行輸入，${locale}），已 SIGKILL`);
  }
  if (result.status !== 0) throw new Error(`sort 失敗（exit ${result.status}）`, { cause: result.error });
  return result.stdout.split('\n').filter(Boolean);
};
/** bash 的 $PWD 是邏輯路徑；環境的 PWD 失效時才退回 getcwd。 */
const logicalCwd = () => {
  const pwd = process.env.PWD;
  try {
    if (pwd && realpathSync(pwd) === process.cwd()) return pwd;
  } catch {}
  return process.cwd();
};

/** 主 checkout：從 worktree 跑時 ROOT 是 worktree，已安裝的連結指向主 checkout 不算外部來源。 */
const mainCheckout = () => dirname(resolve(ROOT, git(ROOT, ['rev-parse', '--git-common-dir'], { fallback: '.git' })));
/** pin 版快取放在主 checkout 的 .scratch/（已 gitignore），所有 worktree 共用（#785）。 */
const pinCacheDir = (key, pin) => join(mainCheckout(), '.scratch/upstream-pin', `${key}-${pin.slice(0, 12)}`);
configure();

/** 每個上游實際讀取的位置，第一次用到才決定（--list 不 clone、不 fetch）；同一次執行只印一次 UPSTREAM_PIN_*。 */
const upstreamBases = new Map();
/** 印過 UPSTREAM_PIN_UNAVAILABLE 的上游：後面的 HEAD 警告與 OVERLAY_FAILED 改指向它。 */
const pinUnavailable = new Set();
function upstreamBase(source) {
  if (!upstreamBases.has(source)) upstreamBases.set(source, resolveUpstream(source));
  return upstreamBases.get(source);
}

/**
 * 有設環境變數、清單沒有 pin、checkout 不存在或不是 git、HEAD 已是 pin：用 checkout。
 * 否則用 pin 版快取；建不起來時印 UPSTREAM_PIN_UNAVAILABLE（原因與可複製的修法）並退回 checkout。
 */
function resolveUpstream(source) {
  const { label, key, envVar, checkout, list } = source;
  const pin = pinOf(list);
  if (process.env[envVar] || !pin || !isDir(checkout)) return checkout;
  const head = git(checkout, ['rev-parse', 'HEAD']);
  if (!head || head === pin) return checkout;
  const cache = pinCacheDir(key, pin), pin12 = pin.slice(0, 12);
  const ready = () => isDir(join(cache, '.git')) && git(cache, ['rev-parse', 'HEAD']) === pin && isDir(join(cache, 'skills'));
  if (!ready()) {
    // 先建在暫存名稱再改名：兩個 worktree 同時跑時不會讀到做一半的快取。
    const tmp = `${cache}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(dirname(cache), { recursive: true });
    const reason = buildPinCache(source, tmp, pin);
    if (!reason && !ready()) {
      rmSync(cache, { recursive: true, force: true });
      try {
        renameSync(tmp, cache);
      } catch {}
    }
    rmSync(tmp, { recursive: true, force: true });
    if (reason || !ready()) {
      warn(`UPSTREAM_PIN_UNAVAILABLE ${label} ${pin12}：本機 ${checkout} 的 HEAD ${head.slice(0, 12)} 不是 ${list} 的 pin，pin 版快取 ${cache} 建不起來（${reason || '快取不完整'}）；` +
        `以下照舊用本機 HEAD，OVERLAY_FAILED 多半只是上游沒跟上 pin，不是補丁壞了。修法：git -C ${checkout} fetch origin ${pin}，再重跑`);
      pinUnavailable.add(source);
      return checkout;
    }
  }
  warn(`UPSTREAM_PIN_CACHE ${label} ${pin12} ${cache}`);
  return cache;
}

/** 在 dir 建 pin 版的 shared clone；成功回傳空字串，失敗回傳原因。fetch 不問帳密、最多等兩分鐘。 */
function buildPinCache({ checkout, url }, dir, pin) {
  const run = args => spawnSync('git', args, { encoding: 'utf8', env: { ...env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  const why = (what, result) => `${what} 失敗：${(result.stderr || result.error?.message || `exit ${result.status}`).trim().split('\n').pop()}`;
  const clone = run(['clone', '-q', '--shared', '--no-checkout', checkout, dir]);
  if (clone.status !== 0) return why('git clone --shared', clone);
  if (run(['-C', dir, 'cat-file', '-e', `${pin}^{commit}`]).status !== 0) {
    const from = git(checkout, ['remote', 'get-url', 'origin']) || url;
    const fetch = run(['-C', dir, 'fetch', '-q', '--no-tags', from, pin]);
    if (fetch.status !== 0) return why(`git fetch ${from} ${pin.slice(0, 12)}`, fetch);
  }
  const checkoutPin = run(['-C', dir, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', pin]);
  return checkoutPin.status === 0 ? '' : why('git checkout --detach', checkoutPin);
}

/** --check 的提示：連結目標已不存在（DANGLING），或來源不在受管位置、也不在另一個 SKILL_DIRS 裡（EXTERNAL）。舊 repo 搬走時不會有別的東西提醒。 */
function reportLinks() {
  const known = [...MANAGED.map(({ base }) => base), mainCheckout(), ...DESTS];
  for (const dest of DESTS) {
    for (const link of entries(dest).filter(isLink)) {
      if (!existsSync(link)) warn(`DANGLING ${link} -> ${readlinkSync(link)}`);
      else if (!known.some(base => under(realpathSync(link), base))) warn(`EXTERNAL ${link} -> ${realpathSync(link)}`);
    }
  }
}

/**
 * --check 的提示：連結來源所在的 repo 落後 upstream 時印 SKILLS_BEHIND <repo> <n>（#380）。
 * 只比上次 fetch 的結果（`HEAD..@{upstream}`，不連網）；不在 repo 裡、沒有 upstream 或不落後的不印。
 */
function reportBehind() {
  // 兩個 SKILL_DIRS 連到同一份來源時只查一次。
  const sources = new Set(DESTS.flatMap(entries).filter(link => isLink(link) && existsSync(link)).map(link => realpathSync(link)));
  const repos = new Set([...sources].map(dir => git(dir, ['rev-parse', '--show-toplevel'])).filter(Boolean));
  for (const repo of repos) {
    const behind = Number(git(repo, ['rev-list', '--count', 'HEAD..@{upstream}'], { fallback: '0' }));
    if (behind > 0) warn(`SKILLS_BEHIND ${repo} ${behind}`);
  }
}

function list() {
  const pwd = logicalCwd();
  const sources = [...MANAGED, { base: join(pwd, '.claude'), label: 'project' }];
  const lines = [];
  for (const dir of [...entries(DESTS[0]), ...entries(join(pwd, '.claude/skills'))]) {
    if (!hasSkill(dir)) continue;
    const real = realpathSync(dir);
    const src = sources.find(({ base }) => under(real, base))?.label ?? 'other';
    const kind = /^disable-model-invocation: true/m.test(readFileSync(join(dir, 'SKILL.md'), 'utf8')) ? 'user' : 'model';
    lines.push(`${kind}\t${basename(dir)}\t${src}`);
  }
  for (const line of localeSort(lines, '-u')) console.log(line);
  return 0;
}

function sync(check) {
  const target = new Map();
  const tmp = mkdtempSync(join(tmpdir(), 'sync-skills-'));
  let failed = false;
  try {
    // 處理一個上游：<標籤> <checkout> <清單檔> <SKILL.md 相對 skills/ 的層數>
    const syncSource = source => {
      const { label, depth } = source, listFile = join(ROOT, source.list), base = upstreamBase(source);
      const listName = basename(listFile);
      const cached = base !== source.checkout;
      if (!isDir(join(base, 'skills'))) {
        warn(`MISSING ${label} checkout：${base}（git clone 後再同步）`);
        failed = true;
        return;
      }
      const branch = git(base, ['rev-parse', '--abbrev-ref', 'HEAD'], { fallback: '非 git 目錄' });
      // pin 版快取是 detached 的 pin，不必是 main。
      if (!cached && (branch !== 'main' || git(base, ['status', '--porcelain', '--', 'skills'], { stderr: 'inherit' }))) {
        warn(`WARN ${label} checkout 不是乾淨的 main（${branch}）；overlay 會套在目前內容上`);
      }
      const text = readFileSync(listFile, 'utf8');
      const pin = text.match(/^# pin: *([0-9a-f]{40})/m)?.[1];
      const head = git(base, ['rev-parse', 'HEAD']);
      if (pin && head !== pin && !pinUnavailable.has(source)) warn(`WARN ${label} HEAD ${head.slice(0, 12)} 不是 ${listName} 的 pin ${pin.slice(0, 12)}；驗證後更新 pin`);

      const listed = new Set();
      for (const { rel, disabled } of listEntries(text)) {
        listed.add(rel);
        if (disabled) continue;
        const name = basename(rel), src = join(base, 'skills', rel);
        if (!isDir(src)) {
          warn(`MISSING ${label} ${rel}（上游已移除或改名，請更新 ${listName}）`);
          failed = true;
          continue;
        }
        if (target.has(name)) {
          warn(`DUPLICATE ${name}（${label} 與其他來源同名）`);
          failed = true;
          continue;
        }
        const patch = join(ROOT, 'overlays', `${name}.patch`);
        if (isFile(patch)) {
          cpSync(src, join(tmp, name), { recursive: true, verbatimSymlinks: true });
          if (applyPatch(patch, join(tmp, name)).status !== 0) {
            warn(pinUnavailable.has(source)
              ? `OVERLAY_FAILED ${name}：${patch} 無法套用在本機 ${label} HEAD；本機上游不在 pin（見上面的 UPSTREAM_PIN_UNAVAILABLE），先照那行的修法對齊 pin 再判斷要不要重做補丁`
              : `OVERLAY_FAILED ${name}：${patch} 無法套用在目前的 ${label} 版本，請重做補丁`);
            failed = true;
            continue;
          }
          target.set(name, join(BUILD, name));
        } else {
          target.set(name, src);
        }
      }
      // 上游新增、清單未列的 skill 只提示：要用就加一行，不用就加 `-<path>`。
      let dirs = entries(join(base, 'skills'));
      if (depth === 2) dirs = dirs.flatMap(entries);
      // bash 排的是 glob 展開後的 `<dir>/SKILL.md`：`foo-bar/SKILL.md` 和 `foo/SKILL.md` 的順序與只排目錄時相反。
      for (const file of localeSort(dirs.map(dir => join(dir, 'SKILL.md')))) {
        const dir = dirname(file), rel = dir.slice(join(base, 'skills').length + 1);
        if (hasSkill(dir) && !listed.has(rel)) warn(`NEW ${label} ${rel}（上游新增；在 ${listName} 加入或以 -${rel} 略過）`);
      }
    };

    for (const source of SOURCES) syncSource(source);

    for (const dir of entries(join(LINK_ROOT, 'skills')).flatMap(entries)) {
      if (hasSkill(dir)) target.set(basename(dir), dir);
    }

    const checks = [
      ['node', [join(ROOT, 'scripts/check-loop-invocable.mjs')], { ...env, MATT_SKILLS: upstreamBase(SOURCES[0]), PSTACK_SKILLS: upstreamBase(SOURCES[1]) }],
      ['node', [join(ROOT, 'scripts/check-pilot-lines.mjs')], env],
    ];
    // 原本是 `… >&2`：檢查的 stdout 一律轉到 stderr，stdout 只留結果行。
    for (const [cmd, args, childEnv] of checks) {
      if (spawnSync(cmd, args, { env: childEnv, stdio: ['ignore', 2, 2] }).status !== 0) failed = true;
    }

    const win = windowsPlan();
    if (!win) failed = true;
    if (failed) return 1;
    if (check) {
      reportLinks();
      reportBehind();
      checkWindows(win);
      console.log(`CHECK_OK ${target.size} skills`);
      return 0;
    }

    mkdirSync(BUILD, { recursive: true });
    for (const patch of entries(join(ROOT, 'overlays')).filter(path => path.endsWith('.patch'))) {
      const name = basename(patch, '.patch');
      if (!isDir(join(tmp, name))) continue;
      if (!sameTree(join(BUILD, name), join(tmp, name))) console.log(`SKILL_CHANGED ${name}`);
      rmSync(join(BUILD, name), { recursive: true, force: true });
      move(join(tmp, name), join(BUILD, name));
    }

    for (const dest of DESTS) {
      mkdirSync(dest, { recursive: true });
      // 移除指向受管來源、但已不在清單內的舊連結；其他連結與實體目錄一律不碰。
      for (const link of entries(dest)) {
        if (!isLink(link)) continue;
        const to = readlinkSync(link);
        if (MANAGED.some(({ base }) => under(to, base)) && !target.has(basename(link))) unlinkSync(link);
      }
      for (const [name, to] of target) {
        const path = join(dest, name);
        if (existsSync(path) && !isLink(path)) {
          warn(`SKIP ${path}（實體目錄，不覆蓋）`);
          continue;
        }
        if (isLink(path)) unlinkSync(path);
        symlinkSync(to, path);
      }
    }
    syncHooks();
    linkPreCommit();
    const winOk = syncWindows(win);
    console.log(`SYNCED ${target.size} skills → ${DESTS.join(' ')}`);
    return winOk ? 0 : 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 跑 Windows interop 指令；cmd.exe 在 Linux 路徑的 cwd 會先警告 UNC 不支援，有 /mnt/c 就換過去。stdout 用 latin1：cmd 的中文是 Big5，只需要 ASCII 部分。 */
const interop = (cmd, args) => spawnSync(cmd, args, { encoding: 'latin1', cwd: isDir('/mnt/c') ? '/mnt/c' : undefined, stdio: ['ignore', 'pipe', 'pipe'] });
const toWin = path => {
  const result = interop('wslpath', ['-w', path]);
  if (result.status !== 0) throw new Error(`wslpath -w ${path} 失敗（exit ${result.status}）`, { cause: result.error });
  return result.stdout.trim();
};

/** Windows 目標的 WSL 路徑；不處理時印 WIN_SKIP 並回傳空字串。 */
function windowsDir() {
  if ('WIN_SKILL_DIR' in process.env) {
    if (!process.env.WIN_SKILL_DIR) warn('WIN_SKIP WIN_SKILL_DIR 是空字串，略過 Windows 目標');
    return process.env.WIN_SKILL_DIR;
  }
  if (process.env.SKILL_DIRS) {
    warn('WIN_SKIP 有設 SKILL_DIRS，Windows 目標要另設 WIN_SKILL_DIR，略過');
    return '';
  }
  if (DEST_ROOT) {
    warn('WIN_SKIP 有 --dest，Windows 目標要另設 WIN_SKILL_DIR，略過');
    return '';
  }
  if (!(process.env.WSL_DISTRO_NAME || /microsoft/i.test(release())) || !isDir('/mnt/c')) {
    warn('WIN_SKIP 不在 WSL 或沒有 /mnt/c，略過 Windows 目標');
    return '';
  }
  const profile = interop('cmd.exe', ['/c', 'echo %USERPROFILE%']).stdout.trim();
  const unix = profile && interop('wslpath', ['-u', profile]);
  if (!unix || unix.status !== 0) {
    warn('WIN_SKIP 取不到 Windows 的 %USERPROFILE%，略過 Windows 目標');
    return '';
  }
  return join(unix.stdout.trim(), '.claude/skills');
}

/**
 * 讀 windows-skills.txt：清單錯（不是本 repo 的 skill 或可用的 overlay、同名）回傳 null，由呼叫端 exit 1，CI 也驗得到；Windows 目標略過時 dir 是空字串。
 * 連結指向主 checkout：worktree 會被刪掉，Windows 端要跟著 main；overlay 項目指向 BUILD，同步時從主 checkout 或 worktree 重建的都是同一份。
 */
function windowsPlan() {
  const listed = [];
  let ok = true;
  for (const rel of readFileSync(WIN_LIST, 'utf8').split('\n').map(line => line.trim())) {
    if (!rel || rel.startsWith('#')) continue;
    // overlay/<名稱>：套了 overlays/<名稱>.patch 的上游 skill，連到 overlay build（#400 的 retro）。
    const overlay = rel.startsWith('overlay/') ? rel.slice('overlay/'.length) : null;
    if (overlay !== null && !(isFile(join(ROOT, 'overlays', `${overlay}.patch`)) && upstreamSkill(overlay))) {
      warn(`MISSING windows ${rel}（本 repo 沒有 overlays/${overlay}.patch，或上游清單沒有啟用 ${overlay}，請更新 windows-skills.txt）`);
      ok = false;
    } else if (overlay === null && !hasSkill(join(ROOT, 'skills', rel))) {
      warn(`MISSING windows ${rel}（本 repo 沒有 skills/${rel}/SKILL.md，請更新 windows-skills.txt）`);
      ok = false;
    } else if (listed.some(({ name }) => name === basename(rel))) {
      warn(`DUPLICATE ${basename(rel)}（windows-skills.txt 同名）`);
      ok = false;
    } else {
      listed.push({ name: basename(rel), source: overlay === null ? join(mainCheckout(), 'skills', rel) : join(BUILD, overlay) });
    }
  }
  if (!ok) return null;
  // 清單空了也要取目錄：--check 才看得到移除最後一項後留下的 WIN_ORPHAN。
  const dir = windowsDir();
  if (!dir) return { dir, entries: [] };
  return { dir, entries: listed.map(({ name, source }) => ({ name, path: join(dir, name), to: toWin(source) })) };
}

/** `dir /AL` 列出的 Windows 連結：名稱 → 目標（junction 的 `\??\` 前綴去掉）。沒有任何連結時 dir 回 exit 1，視為空。 */
function windowsLinks(dir) {
  const links = new Map();
  for (const line of interop('cmd.exe', ['/c', 'dir', '/AL', toWin(dir)]).stdout.split(/\r?\n/)) {
    const match = line.match(/<(?:SYMLINKD|SYMLINK|JUNCTION)>\s+(.+?) \[(.*)\]\s*$/);
    if (match) links.set(match[1], match[2].replace(/^\\\?\?\\/, ''));
  }
  return links;
}

/** 每個清單項目的狀態：ok、missing、wrong（Windows 連結指向別處，或 WSL 專用 symlink）、notLink（實體目錄或檔案）。 */
function windowsState({ dir, entries }) {
  const links = entries.length ? windowsLinks(dir) : new Map();
  return entries.map(entry => {
    const current = links.get(entry.name);
    if (current !== undefined) return { ...entry, state: current === entry.to ? 'ok' : 'wrong', current, windowsLink: true };
    if (isLink(entry.path)) return { ...entry, state: 'wrong', current: `${readlinkSync(entry.path)}（WSL 專用 symlink，Windows 打不開）` };
    if (lstatSync(entry.path, { throwIfNoEntry: false })) return { ...entry, state: 'notLink' };
    return { ...entry, state: 'missing' };
  });
}

function checkWindows(plan) {
  for (const { path, to, state, current } of windowsState(plan)) {
    if (state === 'missing') warn(`WIN_MISSING ${path}（bin/sync-skills 會建立，指向 ${to}）`);
    else if (state === 'wrong') warn(`WIN_WRONG ${path} -> ${current}（應為 ${to}）`);
    else if (state === 'notLink') warn(`WIN_NOT_LINK ${path}（實體目錄或檔案，不覆蓋）`);
  }
  reportWindowsOrphans(plan);
}

/**
 * 從 windows-skills.txt 移除的項目，同步不刪 Windows 端的連結（清單外一律不碰），所以只在 --check 提示（#389-2）。
 * 只看目標在本 repo（主 checkout 或目前 worktree）或 overlay build 底下的 Windows 連結；其他來源（例如 C:\Workspace\open_source\skills）不報。
 * Windows 路徑不分大小寫；`\\wsl$\` 是 `\\wsl.localhost\` 的舊寫法。
 */
function reportWindowsOrphans({ dir, entries }) {
  if (!dir || !isDir(dir)) return;
  const norm = path => path.toLowerCase().replace(/^\\\\wsl\$\\/, '\\\\wsl.localhost\\');
  const repos = [...new Set([mainCheckout(), ROOT, BUILD])].map(path => `${norm(toWin(path))}\\`);
  const listed = new Set(entries.map(({ name }) => name));
  for (const [name, to] of windowsLinks(dir)) {
    if (!listed.has(name) && repos.some(repo => norm(to).startsWith(repo))) warn(`WIN_ORPHAN ${join(dir, name)} -> ${to}（不在 windows-skills.txt；不再需要就在 Windows 端 rmdir）`);
  }
}

/** 建立或更新清單上的 Windows 連結；失敗回傳 false。 */
function syncWindows(plan) {
  let ok = true;
  if (plan.entries.length) mkdirSync(plan.dir, { recursive: true });
  for (const { path, to, state, windowsLink } of windowsState(plan)) {
    if (state === 'ok') continue;
    if (state === 'notLink') {
      warn(`SKIP ${path}（實體目錄或檔案，不覆蓋）`);
      continue;
    }
    if (state === 'wrong') {
      // Windows 連結用 rmdir 只移除連結本身；WSL 專用 symlink 從 WSL 刪。
      if (windowsLink) interop('cmd.exe', ['/c', 'rmdir', toWin(path)]);
      if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
    }
    const result = interop('cmd.exe', ['/c', 'mklink', '/D', toWin(path), to]);
    if (result.status === 0) {
      warn(`WIN_LINKED ${path} -> ${to}`);
    } else {
      warn(`WIN_LINK_FAILED ${path}：mklink /D 失敗（exit ${result.status}）；Windows 建 symlink 要開發人員模式（設定 → 系統 → 開發人員專用）或系統管理員權限，開啟後重跑 bin/sync-skills`);
      ok = false;
    }
  }
  return ok;
}

/** 兩個目錄的檔案清單與內容是否相同；不存在的目錄視為空。 */
function sameTree(a, b) {
  const listing = dir => (isDir(dir) ? readdirSync(dir, { recursive: true }).map(String).filter(name => isFile(join(dir, name))).sort() : []);
  const [left, right] = [listing(a), listing(b)];
  return left.length === right.length && left.every((name, i) => name === right[i] && readFileSync(join(a, name)).equals(readFileSync(join(b, name))));
}

/** LINK_ROOT 的 hooks/ 每個檔案連到 HOOK_DIR；內容不同的實體檔留著，交給人判斷。 */
function syncHooks() {
  const hooks = entries(join(LINK_ROOT, 'hooks'));
  if (hooks.length) mkdirSync(HOOK_DIR, { recursive: true });
  for (const from of hooks) {
    const path = join(HOOK_DIR, basename(from));
    if (isFile(path) && !isLink(path) && !readFileSync(path).equals(readFileSync(from))) {
      warn(`SKIP ${path}（實體檔內容不同，不覆蓋）`);
      continue;
    }
    rmSync(path, { force: true });
    symlinkSync(from, path);
  }
}

/**
 * 本 repo 的 pre-commit、commit-msg 與 pre-push 連到 git 的 hooks 目錄：手動 ln 的那一步每個 clone 都要記得，漏了也看不出來（#300）。已有的不動，自己的 hook 留著並提示。
 * commit-msg 擋主旨後第二行非空（retro spay2 ff00a288#2）；本 repo 沒設 core.hooksPath，所以同樣靠連結啟用。
 */
function linkPreCommit() {
  const hooks = process.env.GIT_HOOKS_DIR || git(ROOT, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  // pre-push 擋直接 push 到 main（#306-1）：別的 project 的 session 也會 cd 進來 push，Claude hook 擋不到。
  for (const name of ['pre-commit', 'commit-msg', 'pre-push']) {
    const from = join(mainCheckout(), '.githooks', name);
    if (!hooks || !existsSync(from)) continue;
    const path = join(hooks, name);
    if (isLink(path) && existsSync(path) && realpathSync(path) === realpathSync(from)) continue;
    if (isLink(path) || existsSync(path)) { warn(`SKIP ${path}（已有別的 hook，不覆蓋；要本 repo 把關就自己併入 .githooks/${name}）`); continue; }
    mkdirSync(hooks, { recursive: true });
    symlinkSync(relative(hooks, from), path);
    warn(`GIT_HOOK_LINKED ${path}`);
  }
}

/** 和 mv 一樣：暫存目錄與 BUILD 在不同檔案系統時改成複製再刪除。 */
function move(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

// 只認不帶旗標、--check、--list，可再加一個 --dest <dir>；其他（--help、-h、未知旗標、多餘參數）印用法並 exit 2，不同步（retro spay2 8fb55a3a#4：--help 直接執行了同步）。
const USAGE = `用法：bin/sync-skills [--check | --list] [--dest <dir>]
  （不帶旗標）  重建 skill 連結並套用 overlays/
  --check       只檢查 overlay 能否套用，不改任何連結
  --list        列出目前可用的 skill
  --dest <dir>  三個目的地都改到 <dir> 底下（data、skills、hooks），不碰全域連結與 Windows；worktree 裡驗收 overlay 用`;

/** 解析參數：回傳 { mode, dest }；不認得時回傳 null。 */
function parseArgs(args) {
  let mode, dest;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--check' || arg === '--list') && mode === undefined) mode = arg;
    else if (arg === '--dest' && dest === undefined && args[i + 1] && !args[i + 1].startsWith('-')) dest = resolve(args[++i]);
    else return null;
  }
  return { mode, dest };
}

// 被 scripts/overlay-edit.mjs import 時不執行；bin/sync-skills 以實際路徑呼叫本檔。
const invoked = (() => {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (invoked) {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    if (parsed.dest) configure(parsed.dest);
    process.exitCode = parsed.mode === '--list' ? list() : sync(parsed.mode === '--check');
  }
}
