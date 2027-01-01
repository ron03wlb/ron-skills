#!/usr/bin/env node
// 審查工作跑完整檢查：在全新的 clone 取得 PR head，核對 SHA 與工作樹，跑設定檔的 check_command，再核對一次，最後印一行 CLOUD_CHECK。
// 用法：node scripts/cloud/verify.mjs <pr> <sha> [--user <帳號，預設 ubuntu>] [--out <檔>] [--timeout-minutes <n>]
//       node scripts/cloud/verify.mjs main <sha> [--drill] [同上的旗標]     每日主線檢查：只檢查主線上的這個 commit，不取 PR；其他規則相同
//   --drill  演練：取出之後在 clone 的 tests/ 放一個一定會失敗的測試，再跑完整檢查，證明抓得到。結果一律是 `drill-…`，不會是 pass，exit 也不會是 0：
//     drill-fail（停在主要的 tests 步驟，`CHECK_FAIL tests …` 那一行有那個測試）、drill-other-fail（檢查沒過，但停在別的失敗，不算抓到）、drill-missed（檢查沒有不通過，沒抓到它）、drill-timeout、drill-setup-failed…。line 固定是 -。
//   設定讀 main 上的 .github/cloud-flow.json，不讀 PR 的版本；指令照 check_command 原樣跑，不加略過參數，也清掉會改變檢查範圍的環境變數與雲端 session 自己的變數，讓環境和 GitHub 上的檢查一致。
//   目前是 root 時以 runuser 換成 --user 跑（root 會讓權限相關的測試失準）；目前就是 --user 時直接跑；其他帳號不跑。
//   check_requires 缺的工具，在雲端工作裡而且是 root 時，INSTALLABLE 列到的由這支自己裝，裝完才取得 PR 的內容；本機、GitHub 上和清單外的不裝。裝不起來就是 missing-tool。
//   換帳號時，憑證變數（CERT_VARS）指到那個帳號讀不到的檔，就把裡面的公開憑證複製到這次的暫存資料夾，再改那幾個變數；檔案裡有私鑰，或找不到憑證時停下（setup-failed）。
//   PATH 拿掉跑檢查的帳號進不去的目錄；root 時在獨立的 PID namespace 裡跑，結束的行程馬上收掉（#1119）。開不了 namespace 時照常跑，並在 stderr 說明。
// stdout 最後一行（格式見 lib/protocol.mjs）：
//   CLOUD_CHECK sha=<sha> result=<結果> exit=<n|-> start=<ISO> end=<ISO> log_sha256=<hex|-> line=<CHECK_PASS 原文|->
//   結果只有 pass 算通過。其他：fail（檢查沒過）、timeout、skipped（有清單外的略過）、no-pass-line、sha-mismatch、dirty、missing-tool、wrong-user、setup-failed。
//   missing-tool、wrong-user、setup-failed 是沒有跑到檢查，不是檢查沒過；兩者一樣不能合併。
//   --timeout-minutes 只能把設定檔的時限縮短，比它長時照設定檔；實測逾時用。
//   --out 把那一行另存一份給 session.mjs review --check-file。紀錄檔路徑與略過的名稱印在 stderr。
// exit：0 只在 pass；1 其他結果；2 用法錯誤。
// 限制：這能防止漏跑、跑錯版本與看漏略過，不能證明審查 session 沒有說謊；checks_mode reviewer 加 merge_mode auto 是最弱的組合，見 docs/cloud-flow.md 的已知限制。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, parseConfig } from './lib/config.mjs';
import { format, isSha } from './lib/protocol.mjs';

/**
 * 輸出裡沒列在 allowed 的略過。認 node:test 的 `﹣ <名稱> (…ms)`、TAP 的 `ok n - <名稱> # SKIP` 與 `SKIP <名稱>`／`SKIPPED <名稱>` 行；
 * `ℹ skipped <n>` 的總數比認得出名稱的多時，多出來的也算清單外（寧可不通過）。
 */
export function unexpectedSkips(output, allowed) {
  const names = [];
  let counted = 0;
  for (const line of output.replace(/\u001b\[[\d;]*m/g, '').split(/\r?\n/)) {
    const total = line.match(/^\s*(?:ℹ|#) skipped (\d+)\s*$/);
    if (total) { counted += Number(total[1]); continue; }
    const name = line.match(/^\s*﹣ (.+?) \([\d.]+m?s\)(?: # .*)?$/)?.[1] ?? line.match(/^\s*ok \d+ - (.+?) # SKIP\b/)?.[1] ?? line.match(/^(?:SKIP|SKIPPED)[: ] *(\S.*?)\s*$/)?.[1];
    if (name) names.push(name);
  }
  const ok = new Set(allowed.map(({ name }) => name));
  const unexpected = [...new Set(names.filter(name => !ok.has(name)))];
  if (counted > names.length) unexpected.push(`（${counted - names.length} 個認不出名稱的略過）`);
  return unexpected;
}

/** 檢查跑完後的結論；每一項都要成立才是 pass。 */
export function conclude({ exit, timedOut, output, allowed, headAfter, sha, dirtyAfter }) {
  const line = [...output.replaceAll('\r', '').matchAll(/^CHECK_PASS(?: .*)?$/gm)].at(-1)?.[0].trimEnd() ?? null;
  const skips = unexpectedSkips(output, allowed);
  const result = timedOut ? 'timeout' : exit !== 0 ? 'fail' : headAfter !== sha ? 'sha-mismatch' : dirtyAfter ? 'dirty' : !line ? 'no-pass-line' : skips.length ? 'skipped' : 'pass';
  return { result, line, skips };
}

const CHANGES_CHECKS = /^(?:CHECK_|HEAVY_SLOT_|NODE_TEST_|LAND_|GIT_|GH_TRACKER_|CLAUDE|ANTHROPIC_)|^CI$|^(?:MATT|PSTACK)_SKILLS$/;
const SECRET = /TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL/i;
/** 給檢查用的環境：拿掉會改變檢查範圍的變數、雲端 session 的變數（CLAUDE_CODE_REMOTE…）與看起來像憑證的變數（PR 的程式會在裡面執行）。 */
export function checkEnv(env, { home, exists = existsSync } = {}) {
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !CHANGES_CHECKS.test(key) && !SECRET.test(key)));
  if (home) kept.HOME = home;
  if (exists('/opt/node24/bin')) kept.PATH = `/opt/node24/bin:${kept.PATH}`;
  if (exists('/usr/bin/google-chrome')) kept.CHROMIUM_PATH = '/usr/bin/google-chrome';
  return kept;
}

/**
 * PATH 裡 as 那個帳號真的進得去的目錄。root 的 PATH 有 /root 底下的目錄，換帳號後找不到指令會變成 EACCES 而不是 ENOENT。
 * as(command) 把指令換成用那個帳號跑；問不出來時丟錯。
 */
export function usablePath(path, as, run = spawnSync) {
  const dirs = [...new Set(path.split(':').filter(Boolean))];
  const [bin, ...args] = as(['/bin/sh', '-c', 'for d do if [ -d "$d" ] && [ -x "$d" ]; then echo 1; else echo 0; fi; done', 'sh', ...dirs]);
  const result = run(bin, args, { cwd: '/', encoding: 'utf8', env: { PATH: path } });
  const answers = (result.stdout ?? '').trim().split('\n');
  if (result.status !== 0 || answers.length !== dirs.length) throw new Error('查不出 PATH 裡哪些目錄進得去');
  return dirs.filter((_, at) => answers[at] === '1').join(':');
}

/** 值是 CA 憑證檔路徑的環境變數。寫死在這裡：不在清單上的變數指到什麼檔都不讀、不複製。 */
export const CERT_VARS = ['SSL_CERT_FILE', 'PIP_CERT', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'AWS_CA_BUNDLE', 'CARGO_HTTP_CAINFO', 'DENO_CERT', 'BUNDLE_SSL_CA_CERT', 'NPM_CONFIG_CAFILE', 'npm_config_cafile', 'CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE', 'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH'];
const CERT = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
const MAX_CERT_BYTES = 16 * 1024 * 1024;

/**
 * 換帳號之後讀不到的憑證：把公開憑證複製到 dir，回傳要改的變數，沒有要改的是空物件。as(command) 同 usablePath。
 * 只寫出 CERTIFICATE 區塊，檔案裡的其他文字不帶出去；有私鑰或沒有憑證時丟錯，什麼都不寫。不關 TLS 驗證，也不改原本那個檔和它上層目錄的權限。
 * 檔案本來就不存在、不是檔案或不是絕對路徑時照舊。錯誤訊息只寫變數名稱，不寫路徑。
 */
export function shareCerts(env, { as, dir, run = spawnSync }) {
  const named = CERT_VARS.filter(name => isAbsolute(env[name] ?? '') && statSync(env[name], { throwIfNoEntry: false })?.isFile());
  const files = [...new Set(named.map(name => env[name]))];
  if (!files.length) return {};
  const [bin, ...args] = as(['/bin/sh', '-c', 'for f do if [ -r "$f" ]; then echo 1; else echo 0; fi; done', 'sh', ...files]);
  const result = run(bin, args, { cwd: '/', encoding: 'utf8', env });
  const answers = (result.stdout ?? '').trim().split('\n');
  if (result.status !== 0 || answers.length !== files.length) throw new Error('查不出憑證檔讀不讀得到');
  const copies = files.filter((_, at) => answers[at] !== '1').map((file, at) => {
    const names = named.filter(name => env[name] === file);
    const stop = why => { throw new Error(`${names.join('、')} 指到的檔${why}，不複製，沒有跑到檢查`); };
    if (statSync(file).size > MAX_CERT_BYTES) stop('太大，不像憑證');
    const text = readFileSync(file, 'latin1');
    // 只認大寫的 PEM 標記：憑證的說明文字會有「X509v3 Private Key Usage Period」。
    if (/PRIVATE KEY/.test(text)) stop('裡面有私鑰');
    const certs = text.match(CERT);
    if (!certs) stop('裡面找不到憑證');
    return { names, path: join(dir, `ca-${at + 1}.pem`), text: `${certs.join('\n')}\n` };
  });
  // 全部看過都沒有問題才寫。
  for (const { path, text } of copies) writeFileSync(path, text, { flag: 'wx', mode: 0o644 });
  return Object.fromEntries(copies.flatMap(({ names, path }) => names.map(name => [name, path])));
}

/** 在獨立的 PID namespace 跑：sh 當 PID 1，會馬上收掉孤兒行程；容器原本的 PID 1 要約 2 秒。--kill-child 讓逾時時裡面的行程一起結束。 */
/** 後面的 exit 不能省：只有一個指令時 sh 會直接換成它，就沒有人收孤兒行程；而且要原樣傳回檢查的 exit code。 */
export const REAPER = ['/bin/sh', '-c', '"$@"; exit $?', 'sh'];
const ISOLATE = ['unshare', '--pid', '--fork', '--mount-proc', '--kill-child', '--', ...REAPER];
const canIsolate = () => spawnSync(ISOLATE[0], [...ISOLATE.slice(1), 'true'], { stdio: 'ignore' }).status === 0;

/**
 * 可以自己裝的工具 → apt 套件名。寫死在這裡：設定檔只能說需要什麼，不能指定要裝的套件。
 */
const INSTALLABLE = new Map([['zsh', 'zsh']]);
/** 更新套件清單加安裝合起來的時限。 */
export const INSTALL_TIMEOUT_MS = 5 * 60_000;
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/**
 * 雲端工作（CLAUDE_CODE_REMOTE）裡是 root 時，裝 missing 裡 INSTALLABLE 有列的；回傳試過的工具，不該裝時是空陣列。
 * 不看結果：清單更新失敗時套件可能還裝得起來，裝好了沒有由呼叫端重查一次。
 */
export function installTools(missing, { env, uid, run = spawnSync, now = Date.now }) {
  if (uid !== 0 || env.CLAUDE_CODE_REMOTE !== 'true' || env.GITHUB_ACTIONS) return [];
  const tools = missing.filter(tool => INSTALLABLE.has(tool));
  if (!tools.length) return [];
  const deadline = now() + INSTALL_TIMEOUT_MS;
  const lock = ['-o', 'DPkg::Lock::Timeout=60'];
  for (const args of [[...lock, 'update'], [...lock, 'install', '-y', '--no-install-recommends', ...tools.map(tool => INSTALLABLE.get(tool))]]) {
    const timeout = deadline - now();
    if (timeout <= 0) break;
    // 不接輸出：套件來源的錯誤訊息帶網址，而且子行程占著輸出時逾時收不掉。
    run('apt-get', args, { cwd: '/', env: { ...checkEnv(env), PATH: SYSTEM_PATH, APT_CONFIG: undefined, DEBIAN_FRONTEND: 'noninteractive' }, stdio: 'ignore', timeout, killSignal: 'SIGKILL' });
  }
  return tools;
}

/** required 裡 lacks 說沒有的工具；能裝的先裝再查一次。沒有缺時 note 是 null。 */
export function prepareTools(required, lacks, install) {
  const before = required.filter(lacks);
  const tried = before.length ? install(before) : [];
  const missing = tried.length ? before.filter(lacks) : before;
  const failed = tried.filter(tool => missing.includes(tool));
  return { missing, note: missing.length ? `沒有跑到檢查，缺少：${missing.join('、')}${failed.length ? `（試過安裝 ${failed.join('、')}，沒有成功）` : ''}` : null };
}

const must = (args, cwd) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args[0]} 失敗：${(result.stderr || result.error?.message || '').trim().split('\n').at(-1)}`);
  return result.stdout.trim();
};

function runLogged(command, { cwd, env, log, timeoutMs }) {
  return new Promise(resolve => {
    const fd = openSync(log, 'w');
    // 自己一個行程群組：逾時時連檢查開的子行程一起收掉。
    const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, timeoutMs);
    const finish = exit => { clearTimeout(timer); closeSync(fd); resolve({ exit, timedOut }); };
    child.on('error', () => finish(127));
    child.on('close', code => finish(code ?? 1));
  });
}

/** 演練放進 clone 的測試：檔名與測試名稱。 */
export const DRILL = { file: 'tests/zz-main-check-drill.test.mjs', name: '演練：這個測試一定會失敗' };
/** 在 clone 裡放一個一定會失敗的測試；這個 repo 的測試不是 tests/*.test.mjs 時丟錯。 */
function plantFailure(dir) {
  if (!existsSync(join(dir, 'tests')) || !readdirSync(join(dir, 'tests')).some(name => name.endsWith('.test.mjs'))) throw new Error('演練只支援測試放在 tests/*.test.mjs 的 repo');
  writeFileSync(join(dir, DRILL.file), `import assert from 'node:assert/strict';\n// bin/check 會把只讀檔案的測試提前到前段跑；多引入這一個，才會在主要的 tests 步驟跑。\nimport 'node:events';\nimport { test } from 'node:test';\ntest('${DRILL.name}', () => assert.fail('每日主線檢查的演練'));\n`, { flag: 'wx' });
}
/** 演練的結果一律加上 drill-，拿掉 CHECK_PASS 那一行：不論檢查說什麼，都寫不出通過。 */
export function drillOutcome(outcome, output) {
  const ran = !['setup-failed', 'missing-tool', 'wrong-user', 'timeout'].includes(outcome.result) && Number.isInteger(outcome.exit);
  const caught = output.split(/\r?\n/).some(line => line.startsWith('CHECK_FAIL tests ') && line.includes(DRILL.name));
  const result = !ran ? outcome.result : outcome.result !== 'fail' ? 'missed' : caught ? 'fail' : 'other-fail';
  return { ...outcome, result: `drill-${result}`, line: null };
}

/** pr 是 null 時檢查主線上的 sha；drill 只能用在這時候。 */
export async function verify({ drill = false, ...options }) {
  if (!drill) return check(options);
  if (options.pr !== null) throw new Error('演練只能用在主線檢查');
  const outcome = await check({ ...options, plant: plantFailure });
  return drillOutcome(outcome, outcome.logPath ? readFileSync(outcome.logPath, 'utf8') : '');
}

/** uid 與 run 只給安裝工具用，me 是目前的帳號，都由測試代入。 */
async function check({ pr, sha, plant, me = userInfo(), uid = userInfo().uid, run = spawnSync, user = 'ubuntu', origin = must(['remote', 'get-url', 'origin']), env = process.env, timeoutMinutes = Infinity, install = missing => installTools(missing, { env, uid, run }) }) {
  const start = new Date().toISOString();
  const done = (result, extra = {}) => ({ sha, result, start, end: new Date().toISOString(), skips: [], ...extra });
  const asRoot = me.uid === 0 && user !== me.username;
  if (!asRoot && me.username !== user) return done('wrong-user', { note: `目前是 ${me.username}，要 ${user}` });
  const temp = mkdtempSync(join(tmpdir(), 'cloud-verify-'));
  const dir = join(temp, 'repo');
  const log = join(temp, 'check.log');
  const childEnv = checkEnv(env, { home: asRoot ? `/home/${user}` : undefined });
  const as = command => (asRoot ? ['runuser', '-u', user, '--', ...command] : command);
  let config;
  try {
    must(['clone', '-q', origin, dir]);
    const parsed = parseConfig(must(['show', `origin/HEAD:${CONFIG_PATH}`], dir));
    if (parsed.errors.length) return done('setup-failed', { note: parsed.errors.join('；') });
    config = parsed.config;
    // 要在取得 PR 的內容之前：安裝用的是 root，不能和 PR 的檔案放在一起。
    childEnv.PATH = usablePath(childEnv.PATH ?? '', as);
    if (asRoot) Object.assign(childEnv, shareCerts(childEnv, { as, dir: temp }));
    const { missing, note } = prepareTools(config.check_requires, tool => {
      const [bin, ...args] = as(['sh', '-c', 'command -v "$1" >/dev/null', 'sh', tool]);
      return spawnSync(bin, args, { cwd: '/', env: childEnv }).status !== 0;
    }, install);
    if (missing.length) return done('missing-tool', { note });
    if (pr === null) {
      if (spawnSync('git', ['merge-base', '--is-ancestor', sha, 'origin/HEAD'], { cwd: dir, stdio: 'ignore' }).status !== 0) return done('sha-mismatch', { note: '這個 commit 不在主線上' });
    } else must(['fetch', '-q', 'origin', `refs/pull/${pr}/head`], dir);
    if (pr !== null && must(['rev-parse', 'FETCH_HEAD'], dir) !== sha) return done('sha-mismatch', { note: 'PR 的 head 已經不是這個 SHA' });
    must(['checkout', '-q', '--detach', sha], dir);
    if (must(['rev-parse', 'HEAD'], dir) !== sha) return done('sha-mismatch');
    if (must(['status', '--porcelain', '--untracked-files=all'], dir)) return done('dirty');
    plant?.(dir);
  } catch (error) { return done('setup-failed', { note: error.message }); }

  if (asRoot && spawnSync('chown', ['-R', user, temp]).status !== 0) return done('setup-failed', { note: 'chown 失敗' });
  const isolated = asRoot && canIsolate();

  const { exit, timedOut } = await runLogged([...(isolated ? ISOLATE : []), ...as(config.check_command)], { cwd: dir, env: childEnv, log, timeoutMs: Math.min(config.check_timeout_minutes, timeoutMinutes) * 60_000 });
  const bytes = readFileSync(log);
  // root 讀別人擁有的 repo 時 git 會拒絕，這裡只讀、不執行它的設定以外的東西。
  const inspect = args => must(['-c', `safe.directory=${dir}`, '-c', 'core.fsmonitor=false', ...args], dir);
  let headAfter, dirtyAfter;
  try { headAfter = inspect(['rev-parse', 'HEAD']); dirtyAfter = Boolean(inspect(['status', '--porcelain', '--untracked-files=all'])); } catch { dirtyAfter = true; }
  const { result, line, skips } = conclude({ exit, timedOut, output: bytes.toString('utf8'), allowed: config.allowed_skips, headAfter, sha, dirtyAfter });
  return done(result, { exit: timedOut ? undefined : exit, log: createHash('sha256').update(bytes).digest('hex'), line, skips, logPath: log, ...(asRoot && !isolated ? { note: '開不了獨立的 PID namespace，結束的行程可能要等幾秒才收掉' } : {}) });
}

export async function main(argv) {
  const args = [...argv];
  const options = {};
  for (const name of ['--user', '--out', '--timeout-minutes']) {
    const at = args.indexOf(name);
    if (at >= 0) { options[name.slice(2)] = args[at + 1]; args.splice(at, 2); }
  }
  const drill = args.includes('--drill');
  if (drill) args.splice(args.indexOf('--drill'), 1);
  const [target, sha] = args;
  const pr = target === 'main' ? null : target;
  if (args.length !== 2 || (pr === null ? false : drill || !/^[1-9]\d*$/.test(pr)) || !isSha(sha) || Object.values(options).includes(undefined) || !(Number(options['timeout-minutes'] ?? 1) > 0)) { console.error('用法：node scripts/cloud/verify.mjs <pr>|main <40 碼 sha> [--drill（只給 main）] [--user <帳號>] [--out <檔>] [--timeout-minutes <n>]'); return 2; }
  const outcome = await verify({ pr, sha, drill, user: options.user, ...(options['timeout-minutes'] ? { timeoutMinutes: Number(options['timeout-minutes']) } : {}) });
  if (outcome.note) console.error(outcome.note);
  if (outcome.logPath) console.error(`紀錄：${outcome.logPath}`);
  for (const skip of outcome.skips) console.error(`清單外的略過：${skip}`);
  const line = format.check(outcome);
  if (options.out) writeFileSync(options.out, `${line}\n`);
  console.log(line);
  return outcome.result === 'pass' ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
