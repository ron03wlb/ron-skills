#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// /issue-pilot 的 Entry：這個 session 成為 coordinator 時登記自己（PILOT-STORE.md 的 `coordinator` 與 `sessions.md`），coordinator 不手寫這兩個檔。
// 步驟：sessions.md 有這個 session 的 handoff 行就是已退役，STOP → 改寫 `coordinator` 為 pid 行（原本就是同一個 pid 時保留 since）
//   → sessions.md 還沒有這個 session 的 start 行才附加（舊格式的 start 行也算）→ 以 pilot-sources --record 記錄傳入的來源。
// 用法：node scripts/pilot-register.mjs <checkout> [--entry] [--name <session name>] --loop yes|no [--pid <pid>] [--session <id>] [--sources-file <path>] [--main <branch>] [--integration <branch>] [<source>...]
//   pid、session 預設取 $CLAUDE_PID、$CLAUDE_CODE_SESSION_ID；name 是 ListAgents 印的 "This session is <name>"，省略時取 session 檔（`$CLAUDE_CONFIG_DIR/sessions/<pid>.json`，沒設或空字串才用 `<HOME>/.claude/sessions/<pid>.json`，#787）的 `name`
//   （#782：coordinator 不必每輪 ListAgents），讀不到（檔不存在、不是 JSON、沒有 name 或含三個連續空白）時只印 `STOP name <檔> …--name <ListAgents 名稱>`、exit 4、不寫任何檔
//   （在退役與 yield 判定之後、清單檔檢查之前）；source 照 pilot-sources。
//   --sources-file（#240）：adapter 指定的來源清單檔，一行一個來源（相對 checkout 或絕對路徑，`~` 開頭展開成 $HOME；空行與 `#` 開頭的行略過），
//   清單檔本身的路徑同樣相對 checkout 或絕對、`~` 展開；讀出的來源接在位置參數後面一起記錄（帶這個旗標時重複的只記一次）。
// stdout：`REGISTERED pid <pid>   since <since>`；同一個 session 檔的 `name` 與 --name 不同時接 `NAME_CHECK <現名> registered <--name>`
//   （照常登記、exit 0，coordinator 該重取 ListAgents 名稱重跑，#364；檔案不存在、讀不成 JSON 或沒有 name 時不印），有附加 start 行時接 `SESSION_APPENDED`，再接 pilot-sources 的結果行（有來源時）；
//   最後（checkout 是 git repo 時）照 pilot-probe 的 ADAPTER_AHEAD 判斷 adapter ref（`- **Adapter ref.**`，沒有時是 --integration，預設 pilot/integration；
//   遠端 ref 先 fetch）比 --main（預設 main）新的 adapter 檔，把 adapter ref 那份寫到 `<checkout>/.scratch/pilot/adapter/<檔名>`，每檔印
//   `ADAPTER_FILE <存檔路徑> <repo 內路徑>`：Entry 讀這幾份，不讀 checkout 上的舊版（#467：investing Entry 先讀主 checkout 過期的 pilot.md，
//   再從 origin/develop 讀 50.6KB 整份）；已存且內容相同的照印。
//   那份有摘要條目時行尾接 ` ｜ <指令>`（#1010）：用 `<checkout>/scripts/adapter-line.mjs` 只印那份各條目的摘要，可直接執行；沒有摘要條目，或那支腳本讀不到這份副本時不接。
//   判斷失敗印 `ADAPTER_CHECK_FAILED <錯誤>`（照常登記、exit 0），fetch 失敗照上次 fetch 的 ref 比。
//   接著（#764：Entry 的第一次 Probe 用主 checkout 的舊版，SCRIPT_AHEAD 由 probe 自己印、晚了一步）照 pilot-probe 的 SCRIPT_AHEAD 判斷，只看 pilot-probe.mjs 與 pilot-register.mjs：
//   落後整合分支、stage worktree 有那個檔時每檔印 `PROBE_USE node <stage worktree>/scripts/<檔名>`（probe 在前；指令只換腳本路徑、參數不變；路徑含空白等字元時加單引號），
//   stage worktree 沒有的印 `SCRIPT_AHEAD sync-main <scripts/路徑>...`（與 probe 同形）；判斷失敗同樣印 `ADAPTER_CHECK_FAILED`。
//   已退役時只印 `STOP retired`（先於清單檔的檢查）；清單檔不存在時只印 `STOP sources-file <path>`（照傳入的寫法），不寫任何檔。
//   --entry（#592，skill Entry 的 entry 指令）：第一行是 Entry 判定。已退役改印 `ENTRY retired → <terminal>`（handoff 行交給的 terminal，讀不到印 `?`）；
//   `coordinator` 是別人的 pid 行且 `kill -0` 成功時只印 `ENTRY yield <name> pid=<pid>`（exit 4，不寫任何檔，先於清單檔的檢查）；其他情況（沒有檔、handoff 行、pid 是自己、
//   程序已不在）在清單檔檢查之後印 `ENTRY coordinator`（缺清單檔時改印 `STOP sources-file`），接著照常登記。不帶 --entry 時照舊（每輪 Reconcile 的重跑），不判 yield。
//   讀 sessions.md 到寫完都在 `coordinator` 與 `sessions.md` 的 checkpoint 鎖內（lib/pilot-store.mjs 的 withCheckpointLock，#345）：逾時印 `CHECKPOINT_LOCKED <lock> <持鎖內容>`，什麼都沒寫。
//   exit：0 成功；4 STOP（含 STOP name）、ENTRY retired 或 ENTRY yield；3 CHECKPOINT_LOCKED；2 用法錯誤。
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
// 同下一條 import：consumer 的舊版 adapter-line 可能沒有 summarizedNames。
import * as adapterLine from './adapter-line.mjs';
import { adapterAhead, adapterRef } from './pilot-probe.mjs';
// namespace：consumer 可能保留沒有這些 export 的舊版 probe，named import 會讓登記前就失敗（#764）。
import * as probe from './pilot-probe.mjs';
import { checkSources } from './pilot-sources.mjs';
import { exitIfLocked, isField, now, storeDir, usage, withCheckpointLock, writeCheckpoint } from './lib/pilot-store.mjs';

const USAGE = '用法：node scripts/pilot-register.mjs <checkout> [--entry] [--name <name>] --loop yes|no [--pid <pid>] [--session <id>] [--sources-file <path>] [--main <branch>] [--integration <branch>] [<source>...]';
const [checkout, ...args] = process.argv.slice(2);
if (!checkout || checkout.startsWith('--')) usage(USAGE);
const options = { pid: process.env.CLAUDE_PID, session: process.env.CLAUDE_CODE_SESSION_ID, main: 'main', integration: 'pilot/integration' };
const sources = [];
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--')) { sources.push(args[i]); continue; }
  if (args[i] === '--entry') { options.entry = true; continue; }
  const name = args[i].slice(2);
  if (!['name', 'loop', 'pid', 'session', 'sources-file', 'main', 'integration'].includes(name) || args[i + 1] === undefined) usage(USAGE, `參數錯誤：${args[i]}`);
  options[name] = args[++i];
}
if (!/^\d+$/.test(options.pid ?? '')) usage(USAGE, '缺少 pid（--pid 或 $CLAUDE_PID）');
if (!/^\S+$/.test(options.session ?? '')) usage(USAGE, '缺少 session（--session 或 $CLAUDE_CODE_SESSION_ID）');
if (options.name !== undefined && !isField(options.name)) usage(USAGE, '--name 含三個連續空白');
if (!['yes', 'no'].includes(options.loop)) usage(USAGE, '--loop 只能是 yes 或 no');

const dir = storeDir(checkout);
// Entry 會跑的兩支：其他腳本落後由 probe 的 SCRIPT_AHEAD 報。
const ENTRY_SCRIPTS = ['scripts/pilot-probe.mjs', 'scripts/pilot-register.mjs'];
// Claude Code 在設定目錄的 sessions/<pid>.json 記這個 pid 的 session 名稱（ListAgents 印的那個）；讀不到就回 undefined。
// 設定目錄是 $CLAUDE_CONFIG_DIR（Orca 開的 session 會設），沒設或空字串才是 ~/.claude；有設時不退回 ~/.claude，免得讀到別的 profile 的名稱（#787）。
const sessionFile = pid => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions', `${pid}.json`);
function sessionName(pid) {
  try {
    const { name } = JSON.parse(readFileSync(sessionFile(pid), 'utf8'));
    return typeof name === 'string' && name ? name : undefined;
  } catch {
    return undefined;
  }
}
// kill -0：EPERM 表示程序在、只是不屬於這個使用者，也算活著。
function alive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
function register() {
  const read = name => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
  const sessions = read('sessions.md').split('\n');
  const handoff = sessions.filter(line => line.includes(`   handoff from-session ${options.session} `)).pop();
  if (handoff !== undefined) {
    console.log(options.entry ? `ENTRY retired → ${handoff.match(/→ terminal (\S+)/)?.[1] ?? '?'}` : 'STOP retired');
    process.exit(4);
  }

  const [, oldPid, oldSince] = read('coordinator').match(/^pid (\d+)\b.*?\bsince (\S+)/) ?? [];
  // 第一行永遠是 Entry 判定：yield 先於清單檔檢查（#592）。
  if (options.entry && oldPid && oldPid !== options.pid && alive(oldPid)) {
    console.log(`ENTRY yield ${read('coordinator').match(/\bname (.+?)\s*$/m)?.[1] ?? '?'} pid=${oldPid}`);
    process.exit(4);
  }

  // 省略 --name（#782）：用 sessions 檔的 name；讀不到就停，什麼都不寫。
  if (options.name === undefined) {
    options.name = sessionName(options.pid);
    if (!isField(options.name)) {
      console.log(`STOP name 讀不到 ${sessionFile(options.pid)} 的 name：改帶 --name <ListAgents 名稱> 重跑`);
      process.exit(4);
    }
  }

  const expandHome = path => (path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path);
  if (options['sources-file'] !== undefined) {
    const file = expandHome(options['sources-file']);
    const path = isAbsolute(file) ? file : resolve(checkout, file);
    if (!existsSync(path)) { console.log(`STOP sources-file ${options['sources-file']}`); process.exit(4); }
    for (const line of readFileSync(path, 'utf8').split('\n').map(line => line.trim())) {
      if (line && !line.startsWith('#')) sources.push(expandHome(line));
    }
  }
  // 不帶 --sources-file 時照舊原樣交給 pilot-sources（#240：其他 repo 的顯式參數行為不變）。
  const recorded = options['sources-file'] === undefined ? sources : [...new Set(sources)];

  if (options.entry) console.log('ENTRY coordinator');
  const time = now();
  const since = oldPid === options.pid && oldSince ? oldSince : time;
  mkdirSync(dir, { recursive: true });
  writeCheckpoint(join(dir, 'coordinator'), `pid ${options.pid}   loop ${options.loop}   since ${since}   name ${options.name}\n`);
  console.log(`REGISTERED pid ${options.pid}   since ${since}`);
  const current = sessionName(options.pid);
  if (current !== undefined && current !== options.name) console.log(`NAME_CHECK ${current} registered ${options.name}`);

  const started = sessions.some(line => line.includes(`   session ${options.session}   `) || (line.endsWith('  coordinator start') && line.includes(`  ${options.session}  `)));
  if (!started) {
    const text = read('sessions.md');
    // 追加而不是整檔改寫：pilot-handoff 的 handoff 行不經這把鎖追加，整檔改寫會蓋掉它。
    appendFileSync(join(dir, 'sessions.md'), `${text && !text.endsWith('\n') ? '\n' : ''}${time}   session ${options.session}   pid ${options.pid}   ${options.name}\n`);
    console.log('SESSION_APPENDED');
  }
  if (recorded.length) for (const line of checkSources(checkout, recorded, { record: true })) console.log(line);
}

/**
 * adapter ref 比主分支新的 adapter 檔（`ahead` 是 adapterAhead 印的行）寫到 `.scratch/pilot/adapter/<檔名>`，
 * 每檔一行 `ADAPTER_FILE <存檔路徑> <repo 內路徑>`（#467），有摘要條目時接 ` ｜ <指令>`（#1010）。
 */
function adapterFiles(checkout, source, ahead) {
  const paths = ahead.map(line => line.split(' ')[1]);
  if (!paths.length) return [];
  const saved = join(checkout, '.scratch/pilot/adapter');
  mkdirSync(saved, { recursive: true });
  return paths.map(path => {
    const shown = spawnSync('git', ['-C', checkout, 'show', `${source.ahead}:${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (shown.status !== 0) throw new Error(`git show ${source.ref}:${path}：${shown.stderr.trim()}`);
    writeFileSync(join(saved, basename(path)), shown.stdout);
    const command = summaryCommand(checkout, basename(path), shown.stdout);
    return `ADAPTER_FILE ${join(saved, basename(path))} ${path}${command ? ` ｜ ${command}` : ''}`;
  });
}

/**
 * 印副本 `<檔名>` 各摘要的指令；沒有摘要條目時 undefined。先實跑一次，exit 0 且讀到副本才回傳：
 * register 可能是 stage worktree 的新版（PROBE_USE），主 checkout 的 adapter-line 還是只讀 checkout 的舊版，或根本沒有。
 */
function summaryCommand(checkout, name, content) {
  const names = adapterLine.summarizedNames?.(content) ?? [];
  if (!names.length) return undefined;
  const root = resolve(checkout);
  const args = [join(root, 'scripts/adapter-line.mjs'), '--root', root, ...names];
  const ran = spawnSync('node', args, { encoding: 'utf8' });
  return ran.status === 0 && ran.stdout.includes(`== .scratch/pilot/adapter/${name}:`) ? ['node', ...args].map(quoted).join(' ') : undefined;
}

/** 含空白等 shell 特殊字元的參數加單引號，讓印出的指令能直接跑。 */
const quoted = path => (/^[\w./@%+:,-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`);

/** scriptsAhead 的行只留 probe 與 register：`run-in` 的改成每檔一行 PROBE_USE，`sync-main` 的同形（#764）。stage 由 stageWorktree 取得，不從行裡拆（路徑可能含空白）。 */
function probeUse(checkout, lines, integration) {
  return lines.flatMap(line => {
    const sync = line.startsWith('SCRIPT_AHEAD sync-main ');
    const stage = sync ? undefined : probe.stageWorktree(checkout, integration);
    const paths = line.slice(`SCRIPT_AHEAD ${sync ? 'sync-main' : `run-in ${stage}`} `.length).split(' ').filter(path => ENTRY_SCRIPTS.includes(path));
    if (!paths.length) return [];
    return sync ? [`SCRIPT_AHEAD sync-main ${paths.join(' ')}`] : paths.map(path => `PROBE_USE node ${quoted(join(stage, path))}`);
  });
}

/** 登記後的 adapter 檢查；判斷與 pilot-probe 的 ADAPTER_AHEAD、SCRIPT_AHEAD 共用，不是 git repo 時不印，失敗印 ADAPTER_CHECK_FAILED。 */
function adapterLines(checkout, { main, integration }) {
  if (spawnSync('git', ['-C', checkout, 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status !== 0) return [];
  const out = [];
  try {
    const source = adapterRef(checkout, `refs/heads/${main}`, integration);
    const ahead = adapterAhead(checkout, { main, integration, source });
    out.push(...adapterFiles(checkout, source, ahead));
    out.push(...probeUse(checkout, probe.scriptsAhead(checkout, ahead, { main, integration }), integration));
  } catch (error) {
    out.push(`ADAPTER_CHECK_FAILED ${String(error.message).split('\n')[0]}`);
  }
  return out;
}

try {
  withCheckpointLock([join(dir, 'coordinator'), join(dir, 'sessions.md')], register);
} catch (error) {
  exitIfLocked(error);
  throw error;
}
// 鎖外做：fetch 可能要幾秒，不佔住 checkpoint 鎖。
for (const line of adapterLines(checkout, options)) console.log(line);
