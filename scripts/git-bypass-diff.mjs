#!/usr/bin/env node
// git-bypass hook 兩版判定差分（#1041）：改 claude-hook-git-bypass.mjs 而宣稱判定不變時，比對基準版與現行版每個 export 的回傳值與例外種類。
// 只讀 git 物件、工作樹與本機 transcript；兩版各抄進暫存目錄（連同 lib/），跑完刪除。真實語料只在本機讀，不寫檔、不送出。
//
// 用法：node scripts/git-bypass-diff.mjs <基準 commit> [選項]
//   --current <commit>       現行版取自該 commit；預設是工作樹
//   --mode <清單>            shapes｜symlink｜real｜fuzz｜aim｜all（預設 all），逗號分隔可選多個
//                              shapes：heredoc-hook-pair.mjs 與 test/hook-timeout.mjs 的固定語料（取自工作樹）
//                              symlink：sed 經 symlink 讀 tool-results 的幾種寫法（要真的檔案，暫存目錄裡備好）
//                              real：本機 Claude transcript 裡的 Bash 指令（新檔優先，超過上限時印 REAL_CAPPED）
//                              fuzz：隨機拼接片段；aim：瞄準「重用第一趟視圖」這類捷徑的產生器（#1037 一般隨機抓不到的突變體靠它）
//   --seconds <n>            fuzz、aim 各自的時間預算（預設 8）
//   --count <n>              fuzz、aim 各比固定條數，不看時間（重現與測試用）
//   --seed <n>               亂數種子（預設隨機，印在第一行）。第 i 條只由 (seed, 模式, i) 決定，與 --jobs 無關
//   --jobs <n>               子行程數 1～4（預設 min(4, 核心數)）
//   --max-steps <n>          兩版的 MAX_STEPS 都換成 n（測步數上限附近的判定）
//   --mutant <json 檔>       內容是 ["原文", "替換"]，套在現行版，和沒突變的現行版比（基準 commit 不參與）；原文要恰好出現一次。
//                              用來確認語料抓得到這個改壞的版本：先不帶 --mutant 跑出 RESULT SAME，再帶著跑，每個新捷徑配一個突變體
//   --transcripts <目錄>     real 模式的 transcript 根目錄（預設 ~/.claude/projects）
//   --max-commands <n>       real 模式最多比幾條不同的指令（預設 4000）
//   --show-real              real 模式印出反例全文（可能含秘密）；預設只印長度、sha256 前 12 碼與不同的 export 名稱
//
// stdout：
//   `BASE <commit> CURRENT <commit|worktree> seed=<n> jobs=<n>`
//   `REAL_CAPPED files=<讀了>/<全部> commands=<n>`、`REAL_NONE <目錄>`（找不到任何 Bash 指令）
//   `EXPORT_ONLY <base|current> <名稱>`（只有一版有，算差異）、`EXPORT_DIFF <名稱>`（常數的值不同）、
//   `EXPORT_UNKNOWN <名稱>`（本腳本不知道怎麼呼叫的函式：沒比到，要補進 CALLS）、
//   `EXPORT_UNEXERCISED <名稱>`（這次選的模式裡每一條結果都相同：RESULT SAME 對它不算證據，只提醒、不影響 exit）
//   每個模式一行 `MODE <模式> count=<n> denied=<n> threw=<n> diff=<n> seconds=<n> loosened=<n>`
//     denied：基準版 bypassReason 或 heredocBacktickReason 非 null；threw：任一版有 export 丟例外
//     loosened：基準版整支 hook 會擋、現行版不擋的條數（放行方向）。整支 hook＝任一條拒絕規則命中或丟例外；該版有 hook-floor/ 時，底線的規則命中也算。
//       diff 只比各版自己的 export，不含底線：改判定而宣稱「不會少擋」時看 loosened=0，宣稱判定不變時看 RESULT SAME。
//   放行方向最短的反例 `LOOSENED <模式> cmd=<JSON>`（real 模式同樣只印長度與 sha256）
//   其後最短的反例 `DIFF <模式> <不同的 export> cmd=<JSON> base=<JSON> current=<JSON>`
//   最後一行：`RESULT SAME`｜`RESULT DIFF diff=<n>`｜`RESULT INCOMPLETE <原因>`｜`MUTANT_CAUGHT diff=<n> <模式>=<n>…`｜`MUTANT_MISSED count=<n>`
// exit：0 沒有差異（--mutant 時是抓到）；1 有差異（--mutant 時是沒抓到）；
//   2 用法錯誤（含突變原文或 MAX_STEPS 行找不到恰好一次、載入失敗），或比對不完整（某模式 0 條、子行程掛掉、有 EXPORT_UNKNOWN）。
import { fork, spawnSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitEnv } from './git-env.mjs';

const SELF = fileURLToPath(import.meta.url);
const REPO = join(dirname(SELF), '..');
const TEMPLATES = 'skills/engineering/setup-workflow/templates';
const HOOK = 'claude-hook-git-bypass.mjs';
const USAGE = '用法：node scripts/git-bypass-diff.mjs <基準 commit> [--current <commit>] [--mode shapes|symlink|real|fuzz|aim|all] [--seconds <n>] [--count <n>] [--seed <n>] [--jobs <n>] [--max-steps <n>] [--mutant <json 檔>] [--transcripts <目錄>] [--max-commands <n>] [--show-real]';
const MODES = ['shapes', 'symlink', 'real', 'fuzz', 'aim'];
const REAL_BYTES = 400_000_000;
const SHOWN = 3;
const SPECS = ['x.mjs', 'job.mjs --wait', 'node', 'a.sh'];

// ---- 每個函式 export 怎麼呼叫；順序照 hook 主程式（記住的掃描結果跨 export 沿用），最後兩個再問一次。
const trackSegments = (hook, command) => {
  const tracker = hook.segmentTracker();
  let states = '';
  for (const char of command) {
    tracker.add(char);
    states += (tracker.runsAll() ? 1 : 0) + (tracker.runsShell() ? 2 : 0) + (tracker.runsCode() ? 4 : 0);
  }
  return states;
};
const CALLS = [
  ['bypassReason', (h, c) => h.bypassReason(c)],
  ['heredocBacktickReason', (h, c) => h.heredocBacktickReason(c)],
  ['slowGitGrepReason', (h, c) => h.slowGitGrepReason(c)],
  ['wideGrepReason', (h, c) => h.wideGrepReason(c)],
  ['detachReason', (h, c, cwd) => h.detachReason(c, cwd)],
  ['selfMatchLoopReason', (h, c) => h.selfMatchLoopReason(c)],
  ['symlinkedSedReason', (h, c, cwd) => h.symlinkedSedReason(c, cwd)],
  ['backgroundJobReason', (h, c) => h.backgroundJobReason(c, SPECS)],
  ['chainedLongWaitReason', (h, c) => h.chainedLongWaitReason(c, SPECS)],
  ['probeFilterReason', (h, c) => h.probeFilterReason(c, SPECS)],
  ['exitGateReason', (h, c) => h.exitGateReason(c, SPECS)],
  ['exitGateRewrite', (h, c) => {
    const gate = h.exitGateReason?.(c, SPECS);
    return gate ? h.exitGateRewrite(c, gate.script, '/tmp/log', {}) : null;
  }],
  ['scratchpadDir', (h, c) => h.scratchpadDir({ session_id: 's', transcript_path: c }, { CLAUDE_CODE_TMPDIR: '/nonexistent' })],
  ['pipeStatusReason', (h, c) => h.pipeStatusReason(c, {})],
  ['foregroundReason', (h, c) => h.foregroundReason(c, SPECS)],
  ['chainedHandoff', (h, c) => h.chainedHandoff(c)],
  ['writesFile', (h, c) => h.writesFile(c)],
  ['chainedNote', (h, c) => h.chainedNote(c)],
  ['segmentTracker', trackSegments],
  ['heredocBacktickReason', (h, c) => h.heredocBacktickReason(c)],
  ['bypassReason', (h, c) => h.bypassReason(c)],
];

/** 命中就 exit 2 的規則；其餘 export 只組訊息或供測試。 */
const DENY = new Set(['bypassReason', 'heredocBacktickReason', 'slowGitGrepReason', 'wideGrepReason', 'detachReason', 'selfMatchLoopReason', 'symlinkedSedReason',
  'backgroundJobReason', 'chainedLongWaitReason', 'probeFilterReason', 'exitGateReason', 'pipeStatusReason', 'foregroundReason', 'chainedHandoff']);
const DENY_CALLS = CALLS.filter(([name], i) => DENY.has(name) && CALLS.findIndex(([first]) => first === name) === i);
/** 凍結的舊版 hook（底線）在一版裡的路徑；沒有這個檔的版本就沒有底線。 */
const FLOOR = 'hook-floor/git-bypass.mjs';

// ---- 隨機語料

/** (seed, 模式, i) → 這一條專用的亂數（mulberry32）。 */
function random(seed, mode, index) {
  let state = createHash('sha256').update(`${seed}/${mode}/${index}`).digest().readUInt32LE(0);
  return below => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const PIECES = [
  'git ', 'git commit ', 'git push ', '--no-verify', '-n', ' -n ', '-an ', '-c ', 'core.hooksPath=x ', 'core.hooksPath x ', 'config ', '--get ',
  'eval ', 'bash -c ', 'sh ', 'ssh h ', 'watch ', 'su -c ', 'node -e ', 'python3 -c ', 'perl ', 'python3.1', '--eval=', '-e', '-xc ',
  '<<<', '<<E\n', '<<-E\n', "<<'E'\n", '\nE\n', '\n\tE\n', 'python3 - <<E\n', "python3 -c '", '"true; git push",', '"echo --no-verify"',
  '`x`', '`', '\\`', '\\', '\\\n', '"', "'", '"', "'", "$'", "\\'", '$(', ')', '"$(', ')"', '"$((', '))', '((', '${x', '}', '[', ']',
  '#', ' #', ' ', '\t', '\n', '\u3000', '\u00a0', '\r', '\v', 'é', 'x', 'a', '/', '=', 'x=', '==', ';', '|', '||', '&', '&&', '>', '2>&1', '>&', '&>', '$$',
  '| tail ', '; echo $?', 'x.mjs', 'a.sh ', 'job.mjs --wait ', '| sh', '(', 'while ', 'do ', 'done', 'grep -o ', '.{0,60}', 'pgrep -f x', 'a"b"',
  'import(', 'require (', "'b' ", '"c d" ', 'watch/', 'eval', 'python', '3', 'git checkout --detach x', 'pilot-handoff.mjs ', 'sed -n ',
];
function fuzzCommand(pick, rnd) {
  let command = '';
  for (let left = 2 + rnd(18); left--;) command += pick(PIECES).repeat(rnd(12) ? 1 : 1 + rnd(4));
  return command;
}

const GIT_HEADS = ['git commit -m ', 'git push ', 'git -c x=y ', 'git config ', 'true; git push ', 'echo '];
const SUBSTITUTIONS = ['"$(echo a)"', '`echo a`', '"`echo a; b`"', '"$(echo "$(x; y)")"', '"a"', 'a', "'a;b'", '"$((1))"', '"$(cat <<\'E\'\nx; y\nE\n)"', '\n', '; ', '\\\n', '"$(git commit -m "$(a; b)" -n)"'];
const BYPASS_FLAGS = [' -n', ' --no-verify', ' -an', ' core.hooksPath x', ' -c core.hooksPath=x', ' --no-\\\nverify', ' -m x', ' -- n', ''];
const CODE_STRINGS = ['"true; git push"', '"echo --no-verify"', '"git commit"', '"a && git commit -m x"', '"test -n x"', '"echo -n x"', '"x"', "'''true; git commit'''", '1', 'x', '"$0"', '"%s"'];
const CODE_HEADS = ["python3 -c '", "node -e '", "uv run python3 -c '", "perl -e '", "python3 - <<'E'\n", "bash -c '", "python3 -xc '", "python3 <<'E'\n"];
const CODE_GLUE = [',', ', ', '+', ' ', '; ', ']['];
/** 兩種形狀各半：git 指令接替換再接繞過旗標；直譯器程式裡以各種方式串起字串。 */
function aimCommand(pick, rnd) {
  let command = '';
  if (rnd(2)) {
    for (let statements = 1 + rnd(2); statements--;) {
      command += pick(GIT_HEADS);
      for (let subs = rnd(4); subs--;) command += pick(SUBSTITUTIONS) + (rnd(2) ? ' ' : '');
      command += pick(BYPASS_FLAGS) + pick(['', ';', '\n', ' && ']);
    }
    return command;
  }
  const head = pick(CODE_HEADS);
  command = head + pick(['x=[', '[', '(', 'print(']);
  for (let strings = 1 + rnd(5); strings--;) command += pick(CODE_STRINGS) + (strings ? pick(CODE_GLUE) : '');
  command += pick([']', ')', '', ']; 1']);
  command += head.includes('<<') ? '\nE' : "'";
  return command + pick(['', '', '', ' | tail', ' -n', '; git commit -m "$(a)" -n']);
}
const GENERATORS = { fuzz: fuzzCommand, aim: aimCommand };

async function shapeCommands() {
  const load = name => import(pathToFileURL(join(REPO, TEMPLATES, name)).href);
  const [pair, timeout] = await Promise.all([load('heredoc-hook-pair.mjs'), load('test/hook-timeout.mjs')]);
  return [
    ...pair.differentialShapes(1), ...pair.SPLIT_SHAPES, ...pair.BLANK_SHAPES, ...pair.CASE_SHAPES, ...pair.HEREDOC_SHAPES, ...pair.JOINED_SHAPES, ...pair.CODE_SHAPES,
    ...pair.BLOCKED.map(entry => entry[1]), ...pair.ALLOWED.map(entry => entry[1]), ...timeout.SHELL_SHAPES, ...timeout.linearShapes(3000),
  ];
}

/** cwd 裡的 symlink 環境：link/projects → real/projects；symlinkedSedReason 只在檔案真的存在時判定。 */
const SAVED = 'projects/p/s/tool-results/x.txt';
function symlinkFixture(cwd) {
  mkdirSync(join(cwd, 'real', dirname(SAVED)), { recursive: true });
  writeFileSync(join(cwd, 'real', SAVED), 'a\nb\n');
  mkdirSync(join(cwd, 'link'));
  symlinkSync(join(cwd, 'real', 'projects'), join(cwd, 'link', 'projects'));
}
const symlinkCommands = () => ['link', 'real', 'missing'].flatMap(dir => {
  const file = `${dir}/${SAVED}`;
  return [
    `sed -n '/a/,/b/p' ${file}`, `f=${file}; sed -n '/a/,/b/p' $f | cut -c1-700`, `f="${file}"; sed 's/a/b/' "\${f}"`, `f=${file} true; sed 's/a/b/' $f`,
    `sed -n 1,5p ${file}`, `cat ${file} | sed 's/a/b/'`, `grep a ${file}`, `echo 'sed s/a/b/ ${file}'`,
  ];
});

// ---- 子行程：載入兩版，逐條比對

const outcome = run => {
  try { return JSON.stringify(run() ?? null); } catch (error) { return `THROW ${error?.name ?? 'Error'}`; }
};
const shorter = (a, b) => a.command.length - b.command.length || (a.command < b.command ? -1 : a.command > b.command ? 1 : 0);

const mergeConstant = (into, name, value) => {
  if (!(name in into)) into[name] = value;
  else if (into[name] !== value) into[name] = null;
};

async function runShard({ dir, mode, shard, jobs, seed, count, seconds, commands, names }) {
  const [base, current] = await Promise.all(['base', 'current'].map(side => import(pathToFileURL(join(dir, side, HOOK)).href)));
  const floors = await Promise.all(['base', 'current'].map(side => (existsSync(join(dir, side, FLOOR)) ? import(pathToFileURL(join(dir, side, FLOOR)).href) : null)));
  const calls = CALLS.filter(([name]) => names.includes(name));
  const cwd = join(dir, 'cwd');
  const hits = (hook, command) => DENY_CALLS.some(([name, call]) => hook[name] && !['null', 'false'].includes(outcome(() => call(hook, command, cwd))));
  const denies = (side, command) => hits([base, current][side], command) || Boolean(floors[side] && hits(floors[side], command));
  // constant：每個 export 到目前為止唯一的結果；出現第二種就是 null
  const result = { count: 0, denied: 0, threw: 0, diff: 0, loosened: 0, examples: [], loose: [], constant: {} };
  const compare = command => {
    const sides = [base, current].map(hook => calls.map(([, call]) => outcome(() => call(hook, command, cwd))));
    const [before, after] = sides;
    result.count++;
    calls.forEach(([name], i) => { for (const value of [before[i], after[i]]) mergeConstant(result.constant, name, value); });
    if (calls.some(([name], i) => (name === 'bypassReason' || name === 'heredocBacktickReason') && before[i] !== 'null' && !before[i].startsWith('THROW'))) result.denied++;
    if (sides.some(values => values.some(value => value.startsWith('THROW')))) result.threw++;
    const differing = calls.flatMap(([name], i) => (before[i] === after[i] ? [] : [{ name, base: before[i], current: after[i] }]));
    if (!differing.length) return;
    // 各 export 都相同時不必算：底線只會多擋
    if (denies(0, command) && !denies(1, command)) {
      result.loosened++;
      result.loose.push({ command, differing });
      result.loose.sort(shorter).splice(SHOWN);
    }
    result.diff++;
    result.examples.push({ command, differing });
    result.examples.sort(shorter).splice(SHOWN);
  };
  const generate = GENERATORS[mode];
  if (generate) {
    const deadline = count === undefined ? Date.now() + seconds * 1000 : Infinity;
    for (let index = shard; index < (count ?? Infinity) && Date.now() < deadline; index += jobs) {
      const rnd = random(seed, mode, index);
      compare(generate(list => list[rnd(list.length)], rnd));
    }
  } else {
    const list = commands ?? (mode === 'symlink' ? symlinkCommands() : await shapeCommands()).filter((_, i) => i % jobs === shard);
    list.forEach(compare);
  }
  return result;
}

// ---- 主行程

class Fail extends Error {}

function git(args) {
  const result = spawnSync('git', ['-C', REPO, ...args], { encoding: 'utf8', env: gitEnv(REPO), maxBuffer: 64_000_000 });
  if (result.status !== 0) throw new Fail(`git ${args.join(' ')} 失敗：${(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout;
}

/** 一版 hook 與它的 lib/：{ 相對路徑: 內容 }。commit 未給時讀工作樹。 */
function sources(commit) {
  if (commit === undefined) {
    const read = path => readFileSync(join(REPO, TEMPLATES, path), 'utf8');
    const lib = readdirSync(join(REPO, TEMPLATES, 'lib')).filter(name => name.endsWith('.mjs'));
    const floor = existsSync(join(REPO, TEMPLATES, FLOOR)) ? [FLOOR] : [];
    return Object.fromEntries([HOOK, ...floor, ...lib.map(name => `lib/${name}`)].map(path => [path, read(path)]));
  }
  const lib = git(['ls-tree', '--name-only', commit, `${TEMPLATES}/lib/`]).split('\n').filter(path => path.endsWith('.mjs'));
  const floor = git(['ls-tree', '--name-only', commit, `${TEMPLATES}/${FLOOR}`]).split('\n').filter(Boolean);
  return Object.fromEntries([`${TEMPLATES}/${HOOK}`, ...floor, ...lib].map(path => [path.slice(TEMPLATES.length + 1), git(['show', `${commit}:${path}`])]));
}

function applyMutant(source, file) {
  let pair;
  try { pair = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { throw new Fail(`讀不了突變檔 ${file}：${error.message}`); }
  if (!Array.isArray(pair) || pair.length !== 2 || pair.some(part => typeof part !== 'string') || !pair[0] || pair[0] === pair[1]) {
    throw new Fail(`突變檔要是 ["原文", "替換"]，原文非空且兩者不同：${file}`);
  }
  const parts = source.split(pair[0]);
  if (parts.length !== 2) throw new Fail(`突變原文在現行版出現 ${parts.length - 1} 次，要恰好 1 次`);
  return parts.join(pair[1]);
}

function shrinkSteps(source, steps, side) {
  const line = /^const MAX_STEPS = [\d_]+;$/gm;
  const found = source.match(line)?.length ?? 0;
  if (found !== 1) throw new Fail(`${side} 版的 MAX_STEPS 行出現 ${found} 次，要恰好 1 次`);
  return source.replace(line, `const MAX_STEPS = ${steps};`);
}

function realCommands(root, limit) {
  let files = [];
  try {
    files = readdirSync(root, { recursive: true }).filter(name => name.endsWith('.jsonl')).flatMap(name => {
      try { const path = join(root, name); const stat = statSync(path); return stat.isFile() ? [{ path, size: stat.size, at: stat.mtimeMs }] : []; } catch { return []; }
    });
  } catch { /* 目錄不存在：和沒有 transcript 一樣 */ }
  files.sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1));
  const commands = new Set();
  let read = 0;
  let bytes = 0;
  let capped = false;
  for (const { path, size } of files) {
    if (commands.size >= limit) { capped = true; break; }
    if (bytes + size > REAL_BYTES) { capped = true; continue; }
    let text;
    try { text = readFileSync(path, 'utf8'); } catch { continue; }
    read++;
    bytes += size;
    for (const line of text.split('\n')) {
      if (!line.includes('"Bash"')) continue;
      let content;
      try { content = JSON.parse(line)?.message?.content; } catch { continue; }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        const command = block?.type === 'tool_use' && block.name === 'Bash' ? block.input?.command : undefined;
        if (typeof command !== 'string' || !command || commands.has(command)) continue;
        if (commands.size >= limit) capped = true; else commands.add(command);
      }
    }
  }
  return { commands: [...commands], read, total: files.length, capped };
}

/** 一個子行程跑一片；沒有回報結果就結束（當掉、被殺、hook 裡呼叫 exit）一律算失敗。 */
function shardProcess(job) {
  return new Promise((resolve, reject) => {
    const child = fork(SELF, ['--shard'], { env: gitEnv(job.dir), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let result;
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.on('message', message => { result = message; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0 && result) return resolve(result);
      // real 模式的 stderr 可能帶指令內容，不轉印。
      const detail = job.mode === 'real' ? '' : `：${stderr.trim().split('\n').slice(-3).join(' ')}`;
      reject(new Fail(`${job.mode} 第 ${job.shard} 片子行程沒有交回結果（exit ${signal ?? code}）${detail}`));
    });
    child.send(job, () => {});
  });
}

const clip = (text, max = 600) => (text.length <= max ? text : `${text.slice(0, max)}…(${text.length} 字)`);

function looseLine(mode, { command }, showReal) {
  return mode === 'real' && !showReal
    ? `LOOSENED ${mode} len=${command.length} sha256=${createHash('sha256').update(command).digest('hex').slice(0, 12)}`
    : `LOOSENED ${mode} cmd=${clip(JSON.stringify(command))}`;
}

function exampleLine(mode, { command, differing }, showReal) {
  const names = [...new Set(differing.map(item => item.name))].join(',');
  if (mode === 'real' && !showReal) {
    return `DIFF ${mode} ${names} len=${command.length} sha256=${createHash('sha256').update(command).digest('hex').slice(0, 12)}`;
  }
  const [first] = differing;
  return `DIFF ${mode} ${names} cmd=${clip(JSON.stringify(command))} base=${clip(first.base, 200)} current=${clip(first.current, 200)}`;
}

function options(argv) {
  const parsed = { modes: MODES, seconds: 8, seed: randomInt(1_000_000), jobs: Math.min(4, availableParallelism()), transcripts: join(homedir(), '.claude', 'projects'), maxCommands: 4000, showReal: false };
  const integer = (flag, value, min, max = Number.MAX_SAFE_INTEGER) => {
    const number = Number(value);
    if (!/^\d+$/.test(value) || number < min || number > max) throw new Fail(`${flag} 要是 ${min}～${max} 的整數：${value}`);
    return number;
  };
  const flags = {
    '--current': value => { parsed.current = value; },
    '--mode': value => {
      const modes = value.split(',');
      if (modes.some(mode => mode !== 'all' && !MODES.includes(mode))) throw new Fail(`不認得的模式：${value}`);
      parsed.modes = modes.includes('all') ? MODES : [...new Set(modes)];
    },
    '--seconds': value => { parsed.seconds = integer('--seconds', value, 1); },
    '--count': value => { parsed.count = integer('--count', value, 0); },
    '--seed': value => { parsed.seed = integer('--seed', value, 0); },
    '--jobs': value => { parsed.jobs = integer('--jobs', value, 1, 4); },
    '--max-steps': value => { parsed.maxSteps = integer('--max-steps', value, 1); },
    '--mutant': value => { parsed.mutant = value; },
    '--transcripts': value => { parsed.transcripts = value; },
    '--max-commands': value => { parsed.maxCommands = integer('--max-commands', value, 1); },
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--show-real') parsed.showReal = true;
    else if (flags[arg]) {
      if (argv[i + 1] === undefined) throw new Fail(`${arg} 缺值`);
      flags[arg](argv[++i]);
    } else if (!arg.startsWith('-') && parsed.base === undefined) parsed.base = arg;
    else throw new Fail(`不認得的參數：${arg}`);
  }
  if (parsed.base === undefined) throw new Fail('缺基準 commit');
  return parsed;
}

async function main(opts, dir) {
  const commit = rev => git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]).trim();
  const baseCommit = commit(opts.base);
  const currentCommit = opts.current === undefined ? undefined : commit(opts.current);
  const sides = { base: sources(baseCommit), current: sources(currentCommit) };
  if (opts.mutant !== undefined) {
    // 和沒突變的現行版比：基準與現行本來的差異不能算成突變體被抓到
    sides.base = { ...sides.current };
    sides.current[HOOK] = applyMutant(sides.current[HOOK], opts.mutant);
  }
  if (opts.maxSteps !== undefined) for (const [side, files] of Object.entries(sides)) files[HOOK] = shrinkSteps(files[HOOK], opts.maxSteps, side);
  mkdirSync(join(dir, 'cwd'));
  symlinkFixture(join(dir, 'cwd'));
  for (const [side, files] of Object.entries(sides)) {
    mkdirSync(join(dir, side, 'lib'), { recursive: true });
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, side, path)), { recursive: true }); writeFileSync(join(dir, side, path), text); }
  }
  let base, current;
  try {
    [base, current] = await Promise.all(['base', 'current'].map(side => import(pathToFileURL(join(dir, side, HOOK)).href)));
  } catch (error) {
    throw new Fail(`hook 載入失敗：${error.message}`);
  }

  console.log(`BASE ${baseCommit.slice(0, 8)} CURRENT ${currentCommit?.slice(0, 8) ?? 'worktree'} seed=${opts.seed} jobs=${opts.jobs}`);
  // export 清單取自模組本身：新增的 export 不會默默漏比。
  const names = [];
  const unknown = [];
  let exportDiffs = 0;
  for (const name of [...new Set([...Object.keys(base), ...Object.keys(current)])].sort()) {
    if (!(name in base) || !(name in current)) {
      console.log(`EXPORT_ONLY ${name in base ? 'base' : 'current'} ${name}`);
      exportDiffs++;
    } else if (typeof base[name] !== 'function' && typeof current[name] !== 'function') {
      if (JSON.stringify(base[name]) !== JSON.stringify(current[name])) { console.log(`EXPORT_DIFF ${name}`); exportDiffs++; }
    } else if (CALLS.some(([known]) => known === name)) names.push(name);
    else { console.log(`EXPORT_UNKNOWN ${name}`); unknown.push(name); }
  }

  const perMode = [];
  const constant = {};
  const empty = [];
  let total = 0;
  for (const mode of opts.modes) {
    const started = Date.now();
    let commands;
    if (mode === 'real') {
      const real = realCommands(opts.transcripts, opts.maxCommands);
      commands = real.commands;
      if (!commands.length) console.log(`REAL_NONE ${opts.transcripts}`);
      else if (real.capped) console.log(`REAL_CAPPED files=${real.read}/${real.total} commands=${commands.length}`);
    }
    const shards = await Promise.all(Array.from({ length: opts.jobs }, (_, shard) => shardProcess({
      dir, mode, shard, jobs: opts.jobs, seed: opts.seed, count: opts.count, seconds: opts.seconds, names,
      commands: commands?.filter((_, i) => i % opts.jobs === shard),
    })));
    const sum = key => shards.reduce((all, shard) => all + shard[key], 0);
    const [count, diff] = [sum('count'), sum('diff')];
    console.log(`MODE ${mode} count=${count} denied=${sum('denied')} threw=${sum('threw')} diff=${diff} seconds=${Math.round((Date.now() - started) / 1000)} loosened=${sum('loosened')}`);
    for (const example of shards.flatMap(shard => shard.loose).sort(shorter).slice(0, SHOWN)) console.log(looseLine(mode, example, opts.showReal));
    for (const example of shards.flatMap(shard => shard.examples).sort(shorter).slice(0, SHOWN)) console.log(exampleLine(mode, example, opts.showReal));
    total += count;
    for (const shard of shards) for (const [name, value] of Object.entries(shard.constant)) mergeConstant(constant, name, value);
    if (!count) empty.push(mode);
    if (diff) perMode.push([mode, diff]);
  }

  for (const [name, value] of Object.entries(constant)) if (value !== null) console.log(`EXPORT_UNEXERCISED ${name}`);
  const diffs = perMode.reduce((all, [, diff]) => all + diff, 0);
  const incomplete = [...empty.map(mode => `${mode} 比了 0 條`), ...unknown.map(name => `沒比到 export ${name}`)].join('；');
  if (opts.mutant !== undefined) {
    // 只有指令的判定不同才算語料抓到。
    if (diffs) return [0, `MUTANT_CAUGHT diff=${diffs} ${perMode.map(([mode, diff]) => `${mode}=${diff}`).join(' ')}`];
    return incomplete ? [2, `RESULT INCOMPLETE ${incomplete}`] : [1, `MUTANT_MISSED count=${total}`];
  }
  if (diffs || exportDiffs) return [1, `RESULT DIFF diff=${diffs + exportDiffs}`];
  return incomplete ? [2, `RESULT INCOMPLETE ${incomplete}`] : [0, 'RESULT SAME'];
}

async function cli(argv) {
  let dir;
  const cleanup = () => { if (dir) rmSync(dir, { recursive: true, force: true }); };
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.on(signal, () => { cleanup(); process.exit(code); });
  try {
    const opts = options(argv);
    dir = mkdtempSync(join(tmpdir(), 'git-bypass-diff-'));
    const [code, line] = await main(opts, dir);
    console.log(line);
    process.exitCode = code;
  } catch (error) {
    if (!(error instanceof Fail)) throw error;
    console.error(`${error.message}\n${USAGE}`);
    console.log(`RESULT INCOMPLETE ${error.message.split('\n')[0]}`);
    process.exitCode = 2;
  } finally {
    cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv[2] === '--shard') {
    process.once('message', async job => {
      const result = await runShard(job);
      process.send(result, () => process.disconnect());
    });
  } else await cli(process.argv.slice(2));
}
