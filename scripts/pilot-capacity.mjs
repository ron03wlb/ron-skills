#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// setup-workflow 正本（#178）：整台機器同時跑的 pilot worker 合計上限。同一台機器上的多個 coordinator（不同 repo 的 /issue-pilot、
// /issue-cycle）共用一本帳，每個 coordinator 每輪只改寫自己那一列，派工前合計所有 repo 的列再加上這次要派的人數。
// 上限依據：`bin/check` 的 node --test 預設開 availableParallelism()-1 個並行程序，worker 越多 load 疊得越高，
// 10 核的機器上 8 個 worker 時 load 約 90，計時測試會失敗（#178）。
//
// 帳本：$PILOT_WORKERS_LEDGER，沒設時 ~/.local/state/pilot-workers.tsv；每列 `<repo>\t<running>\t<ISO 時間>`。
//   超過 2 小時沒更新的列（coordinator 已經停了）與解析不了的列不算進合計，也不刪。改寫時先寫暫存檔再 rename，讀的一方不會讀到半份；
//   讀、改、寫整段持有 `<帳本>.lock` 目錄鎖（mkdir），兩個 coordinator 同時 report 也不會蓋掉對方的列；鎖超過 30 秒沒放（持有者被殺）視為遺留、拿掉重來，
//   等 10 秒還拿不到就失敗（exit 1）。
// 上限：$PILOT_MACHINE_WORKER_CAP，沒設時 4；CLI 的 report、check、open 這時先印 `CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP default 4 → 告訴人：設在 ~/.claude/settings.json 的 env` 再用 4（#396）。
// 環境變數（#396）：Bash tool 的 shell 不讀 ~/.zshrc，寫在那裡的變數在 coordinator 那裡是空的，容量檢查會默默用預設值或略過別的 repo；
//   每台機器把這些變數設在 Bash tool 讀得到的地方（使用者層級 ~/.claude/settings.json 的 `env`）。
//   `env [<名稱>...]` 檢查 $PILOT_MACHINE_WORKER_CAP 與帶入的名稱（例如 INVESTING_DATA_ROOT），空白（未設或空字串）的各印一行
//   `CAPACITY_ENV_MISSING <名稱>[ default <預設>] → 告訴人：設在 ~/.claude/settings.json 的 env`（#494：處理方式寫在行裡，coordinator 看到行就知道要在 Report 告訴人設哪裡，
//   不自己改使用者的設定；有預設值的變數附 `default <預設>`），都有值時印 `CAPACITY_ENV ok`；只回報，exit 0。
// 匯出的 report 另有 `add` 選項（#353，pilot-dispatch.mjs 派出後用）：寫入的是那一列的現值（2 小時內更新過才算）加上人數，讀寫在同一把鎖裡。
// session 列（#622）：batch 成員以外、同樣跑完整檢查的分頁（tooling fix unit、`/retro-collect` 收集者）各記一列
//   `session\t<repo>\t<kind>\t<handle>\t<ISO 時間>`（kind 是 fix 或 retro），每列算 1 個，和 repo 列同一本帳、同一把鎖；
//   orca-session-split.mjs `--capacity <repo> --kind <kind>` 開分頁前以 reserveSession 預留（handle `pending:` 開頭）、開成功後 renameSession 換成分頁的 handle，pilot-probe.mjs `--capacity <repo>` 每輪對自己 repo 的 session 列
//   讀 terminal：已 exited 或分頁已不在就 close，還在跑就刷新時間。超過 2 小時沒刷新的 session 列不計，任何一次改寫帳本時順手刪掉。
//   session 列預設只算進全機合計；pilot-dispatch.mjs、pilot-probe.mjs 帶 `--repo-cap-sessions <kind>[,<kind>]` 時（#1025，各 repo 自己選），
//   本 repo、kind 在清單內、2 小時內刷新過的列（含 `pending:` 預留列）也算進 `--repo-cap` 的單一 repo 合計（repoSessions，兩支共用）。
//   開 session 分頁時的單一 repo 上限（#1032，選用）：reserveSession 帶 `repoCap` 時，在同一把鎖裡先以 repoTotal（本 repo 那一列加所有 kind 的 session 列）加 1 比它，
//   超過就不預留，stopLine 印 `STOP capacity repo <合計>/<n>`；orca-session-split.mjs `--repo-cap` 與 pilot-retro-due.mjs 的 `repo-cap=<n>` 宣告用它。
//   第一欄 `session` 是保留字，不能當 repo 名稱；還沒同步這一版的副本把 session 列當成解析不了的列（不計、原樣保留）。
//
// 用法：node scripts/pilot-capacity.mjs report <repo> <running>
//       node scripts/pilot-capacity.mjs check <新增人數>
//       node scripts/pilot-capacity.mjs open <repo> fix|retro <handle>
//       node scripts/pilot-capacity.mjs close <handle>
//       node scripts/pilot-capacity.mjs env [<環境變數名稱>...]
//       node scripts/pilot-capacity.mjs wait [<新增人數>] [--cap-minutes <分鐘>]（retro 8bb6eb83#2）：名額滿時放背景跑（Bash run_in_background），等其他 repo 釋出名額。
//         每 30 秒用和 check 相同的加總（含 session 列）讀一次帳本，放得下 <新增人數>（預設 1）就結束；只讀、不預留、不改帳本，所以醒來後派工前仍要 check
//         （派工腳本的 --capacity 本來就會查）。--cap-minutes 是最多等幾分鐘（大於 0，可帶小數，預設 120）；
//         $PILOT_CAPACITY_POLL_MS（正整數毫秒）改輪詢間隔，測試用。<新增人數> 大於上限時永遠等不到，當用法錯誤：分批派。
// stdout：$PILOT_MACHINE_WORKER_CAP 空白時 report、check、open、wait 先印 `CAPACITY_ENV_MISSING PILOT_MACHINE_WORKER_CAP default 4 → 告訴人：…`（同上）；env 見上；report 印 `REPORTED <repo> <running> <合計>/<上限> [<repo>=<n>...]`
//         （行尾明細和 STOP capacity 同格式、含自己那一列；retro 8bb6eb83#2：只印 `REPORTED spay2 3 4/3` 時看不出第 4 個是 ron-skills，被當成殘留列）；
//         check 在「合計＋新增人數」不超過上限時印 `CAPACITY ok <合計>/<上限>`，超過時印 `STOP capacity <合計>/<上限> [<repo>=<n>...] +<新增人數> → node scripts/pilot-capacity.mjs wait <新增人數>`（合計已含新增人數；中間列出計入且 running 大於 0 的列，#408；
//         session 列依 repo 與 kind 合成 `<repo>:<kind>=<n>`，#622；箭頭後是等名額的指令，人數相同，在主 checkout 放背景跑，新增人數大於上限時不附）；
//         wait 有空位時印 `SLOT_FREE <合計>/<上限>`（合計已含新增人數，同 CAPACITY ok；actionable：重跑剛才被擋的派工），
//         等滿時限仍沒有空位印 `SLOT_WAIT_TIMEOUT <合計>/<上限> [<repo>=<n>...] +<新增人數>`（actionable：重跑派工或再 wait 一次；明細看得出是誰占著）；
//         open 印 `SESSION_OPENED <handle> <repo> <kind> <合計>/<上限>`（同一個 handle 再 open 只刷新那一列）；close 印 `SESSION_CLOSED <handle>`，沒有這列時 `SESSION_NONE <handle>`。
//         open 只記帳、不檢查上限：開之前先 check 1（orca-session-split.mjs 的 --capacity 這樣做）。
// exit：0 report、open、close 完成、CAPACITY ok、SLOT_FREE 或 env；3 SLOT_WAIT_TIMEOUT；4 STOP capacity；2 用法錯誤；1 其他失敗（讀寫帳本失敗）。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const USAGE = '用法：node scripts/pilot-capacity.mjs report <repo> <running> | check <新增人數> | open <repo> fix|retro <handle> | close <handle> | env [<環境變數名稱>...] | wait [<新增人數>] [--cap-minutes <分鐘>]（帳本 $PILOT_WORKERS_LEDGER，上限 $PILOT_MACHINE_WORKER_CAP，預設 4）';
export const DEFAULT_CAP = 4;
const FRESH_MS = 2 * 60 * 60 * 1000;
const COUNT = /^\d+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const CAP_ENV = 'PILOT_MACHINE_WORKER_CAP';
/** wait：預設新增人數、最多等幾分鐘、輪詢間隔。 */
const WAIT_ADD = 1;
const WAIT_CAP_MINUTES = 120;
const WAIT_POLL_MS = 30 * 1000;
const MINUTES = /^\d+(\.\d+)?$/;
const LOCK_STALE_MS = 30 * 1000;
const LOCK_WAIT_MS = 10 * 1000;
/** session 列的第一欄（#622）。 */
export const SESSION = 'session';
/** session 列的 kind：tooling fix unit 與 /retro-collect 收集者。 */
export const SESSION_KINDS = ['fix', 'retro'];
const HANDLE = /^[^\s]+$/;
/** 預留列的 handle 前綴：split 開分頁之前先占的名額，還沒有 terminal 可讀（Probe 不碰，開好後換成真的 handle）。 */
export const PENDING = 'pending:';

/** repo 名稱寫進帳本的一格：不能空、不能有 tab 或換行，也不能是 session 列的保留字。 */
export function validRepo(repo) {
  return typeof repo === 'string' && repo !== '' && repo !== SESSION && !/[\t\n\r]/.test(repo);
}

/** session 列的 handle：不能空、不能有空白。 */
export const validHandle = handle => typeof handle === 'string' && HANDLE.test(handle);

/** 持有 `<file>.lock` 目錄鎖執行 fn。 */
function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      // 先改名成自己的名稱再刪：兩個等待者同時判定遺留時，只有一個 rename 得到，另一個不會刪掉對方剛拿到的新鎖。
      if (age > LOCK_STALE_MS) {
        const stale = `${lock}.stale.${process.pid}`;
        try { renameSync(lock, stale); } catch { continue; }
        rmSync(stale, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`帳本鎖 ${lock} 等了 ${LOCK_WAIT_MS / 1000} 秒還在`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** 帳本路徑。 */
export function ledgerPath(env = process.env) {
  return env.PILOT_WORKERS_LEDGER || join(homedir(), '.local/state/pilot-workers.tsv');
}

/** names 裡值空白（未設或空字串）的環境變數名稱，順序不變（#396）。 */
export function missingEnv(names, env = process.env) {
  return names.filter(name => env[name] === undefined || env[name] === '');
}

/** 缺變數時告訴人的處理方式（#494）：設定位置見檔頭的環境變數段。 */
export const ENV_HOWTO = '→ 告訴人：設在 ~/.claude/settings.json 的 env';

/**
 * names（預設只有 $PILOT_MACHINE_WORKER_CAP）裡空白的各一行 `CAPACITY_ENV_MISSING <名稱>[ default <預設>] <ENV_HOWTO>`，都有值時是空陣列
 * （#396：不再默默用預設值；#494：行裡自帶預設值與處理方式）。
 */
export function envMissingLines(names = [CAP_ENV], env = process.env) {
  return missingEnv(names, env).map(name => ['CAPACITY_ENV_MISSING', name, ...(name === CAP_ENV ? ['default', DEFAULT_CAP] : []), ENV_HOWTO].join(' '));
}

/** 上限；設了卻不是正整數時傳回 undefined（用法錯誤）。 */
export function machineCap(env = process.env) {
  const value = env[CAP_ENV];
  if (value === undefined || value === '') return DEFAULT_CAP;
  return /^[1-9]\d*$/.test(value) ? Number(value) : undefined;
}

/**
 * 帳本的每一列 `{ repo, running, time, line }`；解析不了的列 running 是 NaN，原文留在 line。
 * session 列另有 `session: true`、`kind`、`handle`，running 是 1（kind 或 handle 不合法時 NaN）。
 */
export function readLedger(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const cells = line.split('\t');
    if (cells[0] === SESSION) {
      const [, repo, kind, handle, time] = cells;
      const ok = cells.length === 5 && validRepo(repo) && SESSION_KINDS.includes(kind) && validHandle(handle);
      return { session: true, repo, kind, handle, running: ok ? 1 : NaN, time: Date.parse(time ?? ''), line };
    }
    const [repo, running, time] = cells;
    return { repo, running: COUNT.test(running ?? '') ? Number(running) : NaN, time: Date.parse(time ?? ''), line };
  });
}

const fresh = (row, now) => Number.isFinite(row.time) && now.getTime() - row.time <= FRESH_MS;

/** 算進合計的列：2 小時內更新過、格式正確。 */
const counted = (rows, now) => rows.filter(row => Number.isFinite(row.running) && fresh(row, now));

/** 帳本裡的 session 列（不論新舊）。 */
export const sessionRows = rows => rows.filter(row => row.session);

/** `--repo-cap-sessions` 的值 `<kind>[,<kind>]` → kind 陣列；有未知、重複或空的一項時 undefined（用法錯誤，#1025）。 */
export function sessionKinds(value) {
  const kinds = value.split(',');
  return kinds.every((kind, i) => SESSION_KINDS.includes(kind) && kinds.indexOf(kind) === i) ? kinds : undefined;
}

/** 帳本裡 <repo> 的 session 列有幾列算進單一 repo 上限：kind 在 kinds 內、2 小時內刷新過（含 `pending:` 預留列，#1025）。只讀。 */
export function repoSessions(file, repo, kinds, { now = new Date() } = {}) {
  return counted(sessionRows(readLedger(file)), now).filter(row => row.repo === repo && kinds.includes(row.kind)).length;
}

/** 本 repo 佔用的名額（#1032）：帳本裡 <repo> 那一列的 running（`running` 給了就用它，呼叫者剛數過、還沒寫回帳本時）加上所有 kind 的 session 列；只算 2 小時內更新過的。只讀。 */
export function repoTotal(file, repo, { now = new Date(), running = machineTotal(readLedger(file).filter(row => !row.session && row.repo === repo), now) } = {}) {
  return running + repoSessions(file, repo, SESSION_KINDS, { now });
}

/** 寫回帳本（先寫暫存檔再 rename）；超過 2 小時沒刷新的 session 列不寫回（#622）。 */
function writeLedger(file, rows, now) {
  const lines = rows.filter(row => !row.session || fresh(row, now)).map(row => row.line);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, lines.length ? `${lines.join('\n')}\n` : '');
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 合計：只算 2 小時內更新過、格式正確的列。 */
export function machineTotal(rows, now = new Date()) {
  return counted(rows, now).reduce((sum, row) => sum + row.running, 0);
}

/** 計入且 running 大於 0 的列，依帳本順序；session 列依 repo 與 kind 合成一列 `{ repo: '<repo>:<kind>', running: <列數> }`（#622）。 */
export function holders(rows, now = new Date()) {
  const out = [];
  const merged = new Map();
  for (const row of counted(rows, now).filter(row => row.running > 0)) {
    if (!row.session) { out.push({ repo: row.repo, running: row.running }); continue; }
    const label = `${row.repo}:${row.kind}`;
    if (merged.has(label)) merged.get(label).running++;
    else { const entry = { repo: label, running: 1 }; merged.set(label, entry); out.push(entry); }
  }
  return out;
}

/** 合計與計入的列：`<合計>/<上限> [<repo>=<n>...]`，STOP capacity、REPORTED、SLOT_WAIT_TIMEOUT 共用。 */
const tally = ({ total, cap, rows }) => [`${total}/${cap}`, ...rows.map(row => `${row.repo}=${row.running}`)].join(' ');

/** REPORTED 行：行尾附各 repo 明細，看得出佔名額的是誰（retro 8bb6eb83#2）；參數是 repo 加 report 的回傳值。 */
export const reportedLine = ({ repo, running, ...result }) => `REPORTED ${repo} ${running} ${tally(result)}`;

/**
 * STOP capacity 行：合計之後列出計入的列（running 大於 0 的 `<repo>=<n>`，依帳本順序）與這次新增的人數，一眼看出佔名額的是誰（#408）；
 * 行尾附同人數的等名額指令（retro 8bb6eb83#2）。新增人數大於上限時永遠等不到，不附。
 * 被單一 repo 上限擋下（reserveSession 的 `repo`，#1032）時印 `STOP capacity repo <合計>/<n>`，格式同 pilot-dispatch.mjs；wait 只看全機名額，所以不附。
 */
export function stopLine({ total, cap, rows, add, repo }) {
  if (repo) return `STOP capacity repo ${repo.total}/${repo.cap}`;
  const wait = add > cap ? '' : ` → node scripts/pilot-capacity.mjs wait ${add}`;
  return `STOP capacity ${tally({ total, cap, rows })} +${add}${wait}`;
}

/**
 * 改寫 <repo> 那一列（沒有就加在最後），其他列原樣保留；傳回改寫後的 `{ running, total, cap, rows }`（rows 同 check）。
 * `add` 為真時寫入的是那一列的現值（2 小時內更新過才算，否則 0）加上 `running`，讀與寫在同一把鎖裡（#353：dispatch 派出後加上派出人數）。
 */
export function report(file, repo, running, { now = new Date(), cap = machineCap(), add = false } = {}) {
  if (cap === undefined) throw new Error('上限不是正整數（$PILOT_MACHINE_WORKER_CAP）');
  if (!validRepo(repo)) throw new Error(`repo 名稱不能空、不能有 tab 或換行：${JSON.stringify(repo)}`);
  mkdirSync(dirname(file), { recursive: true });
  const rows = withLock(file, () => {
    const before = readLedger(file);
    const own = row => !row.session && row.repo === repo;
    if (add) running += machineTotal(before.filter(own), now);
    const mine = { line: `${repo}\t${running}\t${now.toISOString()}` };
    writeLedger(file, before.some(own) ? before.map(row => (own(row) ? mine : row)) : [...before, mine], now);
    return readLedger(file);
  });
  return { running, total: machineTotal(rows, now), cap, rows: holders(rows, now) };
}

/** 持有帳本鎖改寫 session 列：fn(rows) 回新的列；沒有帳本時建出來。傳回改寫後的列。 */
function rewrite(file, now, fn) {
  mkdirSync(dirname(file), { recursive: true });
  return withLock(file, () => {
    writeLedger(file, fn(readLedger(file)), now);
    return readLedger(file);
  });
}

const sessionLine = ({ repo, kind, handle }, now) => [SESSION, repo, kind, handle, now.toISOString()].join('\t');

/** 記一筆 session（同一個 handle 已有就改寫那一列）；傳回 `{ total, cap }`（#622）。不檢查上限，開分頁前由呼叫者先 check。 */
export function openSession(file, { repo, kind, handle }, { now = new Date(), cap = machineCap() } = {}) {
  if (cap === undefined) throw new Error('上限不是正整數（$PILOT_MACHINE_WORKER_CAP）');
  if (!validRepo(repo)) throw new Error(`repo 名稱不能空、不能有 tab 或換行、不能是 ${SESSION}：${JSON.stringify(repo)}`);
  if (!SESSION_KINDS.includes(kind)) throw new Error(`kind 只能是 ${SESSION_KINDS.join('|')}：${JSON.stringify(kind)}`);
  if (!validHandle(handle)) throw new Error(`handle 不能空、不能有空白：${JSON.stringify(handle)}`);
  const mine = { session: true, repo, kind, handle, line: sessionLine({ repo, kind, handle }, now), time: now.getTime() };
  const rows = rewrite(file, now, rows => (rows.some(row => row.session && row.handle === handle)
    ? rows.map(row => (row.session && row.handle === handle ? mine : row)) : [...rows, mine]));
  return { total: machineTotal(rows, now), cap };
}

/**
 * 預留一個 session 名額（#622 review：check 與記帳分開時，兩個 coordinator 會各自通過最後一個名額）：在同一把鎖裡算合計＋1，
 * 不超過上限才寫一筆 handle 為 `pending:<pid>.<uuid>` 的列。傳回 check 的形狀 `{ ok, total, cap, rows, add: 1 }`，ok 時另有 `handle`。
 * 帶 `repoCap` 時同一把鎖裡也查本 repo 的合計＋1（repoTotal，#1032），超過時 ok 是 false、另有 `repo: { total, cap }`（兩項都超過時也是）。
 * 開好分頁後以 renameSession 換成真的 handle，開不成時以 closeSession 刪掉；都沒做到的預留列 2 小時後不計。
 */
export function reserveSession(file, { repo, kind }, { now = new Date(), cap = machineCap(), repoCap } = {}) {
  if (cap === undefined) throw new Error('上限不是正整數（$PILOT_MACHINE_WORKER_CAP）');
  if (!validRepo(repo)) throw new Error(`repo 名稱不能空、不能有 tab 或換行、不能是 ${SESSION}：${JSON.stringify(repo)}`);
  if (!SESSION_KINDS.includes(kind)) throw new Error(`kind 只能是 ${SESSION_KINDS.join('|')}：${JSON.stringify(kind)}`);
  const handle = `${PENDING}${process.pid}.${randomUUID()}`;
  let result;
  rewrite(file, now, rows => {
    const total = machineTotal(rows, now) + 1;
    const own = repoCap === undefined ? 0 : repoTotal(file, repo, { now }) + 1;
    const repoFull = repoCap !== undefined && own > repoCap;
    result = { ok: total <= cap && !repoFull, total, cap, rows: holders(rows, now), add: 1, ...(repoFull ? { repo: { total: own, cap: repoCap } } : {}) };
    return result.ok ? [...rows, { session: true, repo, kind, handle, line: sessionLine({ repo, kind, handle }, now), time: now.getTime() }] : rows;
  });
  return result.ok ? { ...result, handle } : result;
}

/** 把 from 的 session 列換成 handle to（時間刷新成 now）；有換到時 true。 */
export function renameSession(file, from, to, { now = new Date() } = {}) {
  if (!validHandle(to)) throw new Error(`handle 不能空、不能有空白：${JSON.stringify(to)}`);
  let found = false;
  rewrite(file, now, rows => rows.map(row => {
    if (!row.session || row.handle !== from) return row;
    found = true;
    return { ...row, handle: to, time: now.getTime(), line: sessionLine({ ...row, handle: to }, now) };
  }));
  return found;
}

/** 刪掉 handle 的 session 列；有刪到時 true。 */
export function closeSession(file, handle, { now = new Date() } = {}) {
  let found = false;
  rewrite(file, now, rows => rows.filter(row => {
    const hit = row.session && row.handle === handle;
    found ||= hit;
    return !hit;
  }));
  return found;
}

/** 把 handles 的 session 列時間刷新成 now；傳回刷新到的 handle（依帳本順序）。 */
export function touchSessions(file, handles, { now = new Date() } = {}) {
  const touched = [];
  rewrite(file, now, rows => rows.map(row => {
    if (!row.session || !handles.includes(row.handle)) return row;
    touched.push(row.handle);
    return { ...row, time: now.getTime(), line: sessionLine(row, now) };
  }));
  return touched;
}

/** 派工前檢查：`{ ok, total, cap, rows, add }`，total 已含新增人數，rows 是計入且 running 大於 0 的列（session 列合成 `<repo>:<kind>`，見 holders）。 */
export function check(file, add, { now = new Date(), cap = machineCap() } = {}) {
  const ledger = readLedger(file);
  const total = machineTotal(ledger, now) + add;
  return { ok: total <= cap, total, cap, rows: holders(ledger, now), add };
}

/**
 * 等到放得下 add 個（retro 8bb6eb83#2）：每 pollMs 毫秒 check 一次，有空位或等滿 capMs 毫秒就回那一次 check 的結果（逾時時 ok 是 false；到時限那一刻會再查一次）。
 * 只讀帳本，不預留、不拿鎖（改寫帳本是 rename，讀不到半份）。sleep 可注入，測試不必真的等。
 */
export async function waitForSlot(file, add = WAIT_ADD, { cap = machineCap(), capMs = WAIT_CAP_MINUTES * 60_000, pollMs = WAIT_POLL_MS, sleep = delay } = {}) {
  const deadline = Date.now() + capMs;
  for (;;) {
    const left = deadline - Date.now();
    const result = check(file, add, { cap });
    if (result.ok || left <= 0) return result;
    await sleep(Math.min(pollMs, left));
  }
}

/** wait 的參數 → `{ add, capMs, pollMs }`；用法錯誤（含新增人數大於上限）回 null。 */
function waitArgs(rest, cap, env = process.env) {
  const args = [...rest];
  const at = args.indexOf('--cap-minutes');
  const minutes = at < 0 ? String(WAIT_CAP_MINUTES) : args.splice(at, 2)[1];
  const add = args.length ? args[0] : String(WAIT_ADD);
  const poll = env.PILOT_CAPACITY_POLL_MS || String(WAIT_POLL_MS);
  if (args.length > 1 || !COUNT.test(add) || Number(add) > cap) return null;
  if (!MINUTES.test(minutes ?? '') || Number(minutes) === 0 || !/^[1-9]\d*$/.test(poll)) return null;
  return { add: Number(add), capMs: Number(minutes) * 60_000, pollMs: Number(poll) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...rest] = process.argv.slice(2);
  const cap = machineCap();
  // env 只檢查名稱，上限寫壞也照跑；report、check、wait 要上限是正整數。
  const validators = {
    env: () => rest.every(name => ENV_NAME.test(name)),
    report: () => cap !== undefined && rest.length === 2 && validRepo(rest[0]) && COUNT.test(rest[1]),
    check: () => cap !== undefined && rest.length === 1 && COUNT.test(rest[0]),
    open: () => cap !== undefined && rest.length === 3 && validRepo(rest[0]) && SESSION_KINDS.includes(rest[1]) && validHandle(rest[2]),
    close: () => rest.length === 1 && validHandle(rest[0]),
    wait: () => cap !== undefined && waitArgs(rest, cap) !== null,
  };
  const valid = Object.hasOwn(validators, command) && validators[command]();
  if (!valid) {
    console.error(USAGE);
    process.exit(2);
  }
  if (command === 'env') {
    const lines = envMissingLines([...new Set([CAP_ENV, ...rest])]);
    console.log(lines.length ? lines.join('\n') : 'CAPACITY_ENV ok');
    process.exit(0);
  }
  try {
    const file = ledgerPath();
    if (command === 'close') {
      console.log(`${closeSession(file, rest[0]) ? 'SESSION_CLOSED' : 'SESSION_NONE'} ${rest[0]}`);
      process.exit(0);
    }
    for (const line of envMissingLines()) console.log(line);
    if (command === 'open') {
      const { total } = openSession(file, { repo: rest[0], kind: rest[1], handle: rest[2] }, { cap });
      console.log(`SESSION_OPENED ${rest[2]} ${rest[0]} ${rest[1]} ${total}/${cap}`);
    } else if (command === 'report') {
      console.log(reportedLine({ repo: rest[0], ...report(file, rest[0], Number(rest[1]), { cap }) }));
    } else if (command === 'wait') {
      const { add, ...options } = waitArgs(rest, cap);
      const result = await waitForSlot(file, add, { cap, ...options });
      console.log(result.ok ? `SLOT_FREE ${result.total}/${cap}` : `SLOT_WAIT_TIMEOUT ${tally(result)} +${add}`);
      if (!result.ok) process.exit(3);
    } else {
      const result = check(file, Number(rest[0]), { cap });
      console.log(result.ok ? `CAPACITY ok ${result.total}/${cap}` : stopLine(result));
      if (!result.ok) process.exit(4);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
