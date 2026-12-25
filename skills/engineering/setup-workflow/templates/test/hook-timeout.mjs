// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// hook 測試的子行程一律帶逾時，加上一份 shell 形狀語料跑過每個切字的 export（ron-skills #687-1）：
// claude-hook-git-bypass 的前綴掃描寫成 `assigns ||= /^\w+=/.test(words[at++])`，第一個 `VAR=` 之後短路、`at++` 不再執行，
// `LC_ALL=C LANG=C git status` 讓 hook 無窮迴圈；測試的 hook() 沒有 timeout，88 個測試全綠，只有 reviewer 抓到（#548 commit aa37c4e）。
// spawnHook：spawnSync 帶 HOOK_TIMEOUT_MS，逾時丟出寫明指令的錯誤（測試失敗而不是掛住，也不是 `null !== 0` 這種看不懂的斷言）。
// unfinishedExports：每個 export 開一個子行程跑過整份語料，逾時的回報「<export> 卡在 <形狀>」。
// unfinishedHookRuns：整支 hook 以每個形狀當 Bash 指令跑一次，回報逾時的形狀。
// unexpectedHookExits：同樣跑整支 hook，回報 exit code 不是 0 或 2 的形狀；DEEP_SHAPES 是會讓遞迴 parser 爆堆疊的極深形狀（ron-skills #959）：
// 例外使行程 exit 1，Claude Code 只在 exit 2 才拒絕，exit 1 等於放行。
import { execFile, spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const HOOK_TIMEOUT_MS = 10_000;

/** shell 形狀語料：多個 `VAR=` 前綴、LEADING_WORD、`time`、`!`、`env`、子 shell、管線、here-doc、沒收尾的引號、由幾段引號接成的引數與只有關鍵字的指令。 */
export const SHELL_SHAPES = [
  '',
  ' ',
  'LC_ALL=C LANG=C git status',
  'A=1 B=2 C=3 echo x',
  'A=1 B=2 C=3 D=4 E=5 F=6 git checkout abc1234',
  'A=1',
  'A=1 B=2',
  'A=1 B=2 grep -n -o \'.\\{0,80\\}x.\\{0,80\\}\' f.md',
  'A=1 B=2 git commit --no-verify -m x',
  'A=1 B=2 git -C . checkout --detach develop',
  'A=1 B=2 node scripts/job-watch.mjs | tail -1',
  'A=1 B=2 node scripts/batch-merge.mjs restage 1 2>&1 | tail -n 25; echo "x $?"',
  // 寫檔後搬走、重導寫在指令前、替換裡的註解（#1029）
  'cat > f <<\'E\'\ngit push --no-verify\nE\nT=./t; cp f "$T"; </dev/null ./t',
  'echo "$(cat <<\'E\' # a)\ngit push --no-verify\nE\n)"',
  'eval ""git" push" origin',
  'eval a"',
  'eval "a"$(',
  'eval "a" >"$(b',
  'eval "a" > ; sh -c',
  'sh -c a\\',
  'bash -c ${x:-"a',
  'eval "a">&2 "b\\\nc"&>d >|',
  'time git status',
  'time A=1 B=2 git status',
  'time time time git status',
  '! git diff --quiet',
  '! ! A=1 B=2 git diff --quiet',
  '!',
  'time',
  'if',
  'then',
  'do then else elif if while until { ! time',
  'if A=1 B=2 git diff --quiet; then git checkout abc1234; elif true; then :; else :; fi',
  'while A=1 B=2 true; do sleep 1; done',
  'until ! pgrep -f "x y" >/dev/null; do sleep 1; done',
  'for f in *.md; do A=1 B=2 echo "$f"; done',
  'select x in a b; do break; done',
  'case x in a) A=1 B=2 echo a;; *) :;; esac',
  'function f { A=1 B=2 git status; }',
  'f() { A=1 B=2 git status; }',
  '{ A=1 B=2 git status; }',
  '{',
  '}',
  'env A=1 B=2 git status',
  'env -i A=1 B=2 git commit --no-verify',
  'command A=1 git status',
  'nohup A=1 B=2 git status &',
  '(cd /tmp && A=1 B=2 git status)',
  '((x++)); [[ -n x ]] && A=1 B=2 git status',
  'echo $(A=1 B=2 git rev-parse HEAD) `A=1 B=2 git status`',
  'echo $((1 + 2)) ${x:-y} ${x:h} $pipestatus',
  // #957：closingParen 掃進下一行的雙引號、雙引號又為 `$((` 呼叫 closingParen，起點不記住時每多一行耗時翻倍。
  '"$(( 1 #))"\n'.repeat(26),
  'echo "$((echo \'"\'\n) )"; git push --no-verify; : \'\n\'',
  'git log | head -5',
  'f=projects/p/s/tool-results/x.txt; sed -n \'/a/,/b/p\' $f | cut -c1-700',
  'd=projects/p/s f=$d/tool-results/x.txt; export g=${f} h="$g"; sed -n -e 1p -e 2p -- "$h" ${g} $f',
  'A=1 B=2 sed -i.bak -l 5 --line-length=3 --expression s/a/b/ -f x.sed a b',
  'sed', 'sed -n', 'sed -e', 'sed --expression', 'sed -- -n', 'f=$f; f=${f}$f sed "$f" $f',
  'A=1 B=2 bin/check | tail -1',
  // #1050、#1058、#1060、#1062
  'bin/check; exit $c', 'if bin/check; then', '{ bin/check; c=$?; exit', 'bin/check || {',
  '[[ a > b ]]', '[[ a >', '(( a > b', 'echo x > d/f-$s.log; cat d/f-*.log', 'cp a out/ 2>&1; ls out/*', 'a=$a$a; a=$a$a; echo $a*',
  'grep x docs/a.md | cut -c1-9', '{ cd; grep x docs/a.md | cut -c',
  'A=1 B=2 bin/check 2>&1 | grep -E x | tail -1',
  'a && b || c; d & e | f |& g',
  ';;',
  '&&',
  '|',
  '&',
  '( )',
  'git',
  'git -C',
  'git -c',
  'git checkout',
  'git checkout --',
  'git switch --detach',
  'git commit -m',
  'git commit -F',
  'grep',
  'grep -e',
  'grep -o',
  'echo =foo ==x x=y --opt=z',
  'for f in *.nomatch; do :; done; ls *.nomatch',
  'cat <<EOF\nA=1 B=2 git status\nEOF\nA=1 B=2 git status',
  "cat <<'EOF'\nx\nEOF",
  'cat <<-EOF\n\tx\n\tEOF',
  'cat <<EOF\nno end',
  'cat <<EOF\n\tEOF\n`x`\nEOF',
  'echo $((1<<2))\ncat <<EOF\n`x`\nEOF',
  'echo $((1<<2',
  'echo "$(((x=1<<2)); git status\n)"',
  "echo $'\\'' $'open",
  "(true)# it's\ncat <<E\"OF\"\nx\nEOF",
  'cat <<E${x:-"a"}\nx',
  '"$((x<<a" '.repeat(50),
  'echo "$(case "a b" in *) git status;; esac)" "$(ca\\\nse a in *) :;; esac)"',
  '((',
  "cat <<EOF it's\n`x`\nEOF",
  'echo "$((1<<2))"\ncat <<EOF "\nx',
  'cat <<',
  'cat <<< "A=1 B=2"',
  'git commit -F - <<EOF\n# subject\nEOF',
  'echo \'unterminated',
  'echo "unterminated',
  'echo `unterminated',
  'echo $(unterminated',
  'echo \\',
  'echo x \\\n  A=1 B=2 git status',
  '# A=1 B=2 git status',
  'echo x # A=1 B=2',
  'echo x > out 2>&1 &>/dev/null >&2 < in',
  '>',
  '2>',
  '<<<',
  'orca terminal rename --terminal "$ORCA_TERMINAL_HANDLE" --title "x"',
  'gh issue view 1 --comments',
  `${'A=1 '.repeat(50)}git status`,
  `${'if '.repeat(50)}git status`,
  `${'! '.repeat(50)}git status`,
  `${'( '.repeat(50)}git status`,
  `${'"'.repeat(51)}`,
  `${"'".repeat(51)}`,
  `${'\\'.repeat(51)}`,
  `echo $(( ${'(( '.repeat(30)}1${' ))'.repeat(30)} ))`,
  `echo $(( ${'((1+'.repeat(30)}1${')+1)'.repeat(30)} ))`,
  `echo $(( ${'(( '.repeat(30)}1${' ) )'.repeat(30)} ))`,
];

/** 極深的巢狀：遞迴的 closingParen → doubleQuoted → closingParen 丟 RangeError（#959）；每個形狀只跑整支 hook，不併入 SHELL_SHAPES（每個 export 都會再跑一遍）。 */
export const DEEP_SHAPES = [
  '"$(( 1 #))"\n'.repeat(9000),
  `echo ${'"$(( '.repeat(3000)}x${' ))"'.repeat(3000)}`,
];

/**
 * 重複片段到約 bytes 長（預設 100 KB），整支 hook 要在 1 秒內結束（ron-skills #993）：逾時不擋，平方成長等於放行。
 * @param {number} [bytes]
 */
export const linearShapes = (bytes = 100_000) => {
  const fill = unit => unit.repeat(Math.ceil(bytes / unit.length));
  return ['"$((" ', '"$(case a)" ', '$(( ', "$'\\'' ", '(")" ', '<<a ', 'eval a"b"; '].map(fill)
    // 讀法不確定時的原文比對也要線性
    .concat(['sh ', 'python '].map(unit => `${fill(unit)}-e x`))
    // 沒有 runner 與有 runner 的長清單：每個旗標後的字都要判定會不會執行（#1034）
    .concat(['-e a ', '-c a ', '-e "a" '].map(unit => `x ${fill(unit)}`), `node ${fill('-e a ')}`)
    .concat(['git;', 'git status;', 'git commit;'].map(unit => `: $(true)#x\n${fill(unit)}`))
    // here-doc 本文是一行很長的文字：去掉結尾標記行不能從行內每個位置重掃（#1038）
    .concat(['"git push" + ', '"true; git push" , '].map(unit => `python3 - <<'E'\nx=[${fill(unit)}]\nE`), `cat <<'E'\n${fill('\\')}\nE\ngit push`)
    // 寫檔後很多段搬檔、很長的引數清單：每段只看自己的引數（#1029）
    .concat(['cp f g; ', './t; ', 'cp f "$T" ', 'g{a,b} '].map(unit => `cat > f <<'E'\ngit push --no-verify\nE\necho x; cp f ${fill(unit)}`))
    // here-doc 開頭那行有很多 ssh：不能從每個 ssh 各掃到行尾找 `<<`（#1038）
    .concat(`cat <<E ${fill('ssh ')}\nx\nE`);
};

/** hookCpu 的逾時。 */
const CPU_TIMEOUT_MS = 30_000;
/**
 * 開子行程的 sh：逾時收到 TERM 時，先把子行程到此用掉的 CPU 時間寫進 $HOOK_CPU_FILE 再殺掉它（#1071）；spawnSync 逾時就關掉管線，寫 stderr 收不到。
 * 只看牆鐘分不出「迴圈不前進」（CPU 接近逾時）和「行程卡住或排不到 CPU」（幾乎沒用 CPU），後者曾擋下和 hook 無關的改動。
 */
const CPU_WATCH = `exec 3<&0
"$@" <&3 3<&- &
child=$!
trap 'ps -o time= -p "$child" > "$HOOK_CPU_FILE"; kill -9 "$child"; exit 124' TERM
wait "$child"`;

/** `ps -o time=` 的 `[[日-]時:]分:秒[.百分秒]` → 毫秒；讀不出來時 NaN。 */
export function psTimeMs(text) {
  const match = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(text ?? '');
  return match ? Math.round((((Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 60 + Number(match[3])) * 60 + Number(match[4])) * 1000) : NaN;
}

/**
 * 整支 hook 跑一條 Bash 指令用掉的 CPU 毫秒（含 node 啟動）。量 CPU 而不是牆鐘時間：機器忙時等排程的時間不算（#993，macOS CI 併發時牆鐘是單獨跑的八倍）；
 * `--single-threaded` 讓 V8 的平行編譯與 GC 不另外計入 CPU。
 * 逾時時錯誤帶子行程用掉的 CPU（#1071）：用不到逾時的一成就是卡住或排不到 CPU，沒有量到 hook，重跑一次；第二次還是這樣，或 CPU 用掉很多，才丟錯。
 * @param {string} script hook 路徑
 * @param {string} command
 * @param {{cwd?: string, timeout?: number}} [options]
 * @returns {{cpu: number, status: number|null, stderr: string}}
 */
export function hookCpu(script, command, { cwd, timeout = CPU_TIMEOUT_MS } = {}) {
  const report = "import { writeSync } from 'node:fs'; process.on('exit', () => { const { user, system } = process.cpuUsage(); writeSync(2, `\\n@@CPU ${user + system}`); });";
  const cpuFile = join(tmpdir(), `hook-cpu-${process.pid}-${Date.now()}`); // portability-ok: 只寫入再讀回同一個路徑，不比對
  const measure = () => spawnHook('sh', ['-c', CPU_WATCH, 'sh', process.execPath, '--single-threaded', '--import', `data:text/javascript,${encodeURIComponent(report)}`, script], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', cwd, timeout, killSignal: 'SIGTERM', env: { ...process.env, HOOK_CPU_FILE: cpuFile }, cpuFile,
  });
  let result;
  try { result = measure(); } catch (error) {
    if (!(error.cpuMs < timeout / 10)) throw error;
    console.error(`HOOK_STALLED ${error.message.split('\n')[0]}（重跑一次）`);
    result = measure();
  }
  const [stderr, micros] = result.stderr.split('\n@@CPU ');
  return { cpu: Number(micros) / 1000, status: result.status, stderr };
}

/**
 * spawnSync 加上逾時；逾時時丟出寫明指令與 stdin 開頭的錯誤，帶 cpuFile（CPU_WATCH 寫的）時一起寫明用掉的 CPU（錯誤的 cpuMs）。
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').SpawnSyncOptions} [options] 可帶 timeout 覆寫 HOOK_TIMEOUT_MS；cpuFile 是記 CPU 時間的檔，讀完就刪
 */
export function spawnHook(command, args, { cpuFile, ...options } = {}) {
  const timeout = options.timeout ?? HOOK_TIMEOUT_MS;
  const result = spawnSync(command, args, { killSignal: 'SIGKILL', ...options, timeout });
  if (result.error?.code === 'ETIMEDOUT') {
    const input = String(options.input ?? '').slice(0, 300);
    let cpuMs = NaN;
    if (cpuFile) { try { cpuMs = psTimeMs(readFileSync(cpuFile, 'utf8')); } catch { /* 沒記到 */ } rmSync(cpuFile, { force: true }); }
    const reason = Number.isNaN(cpuMs) ? '多半是切字迴圈不前進；CPU 時間不明'
      : `用了 ${cpuMs}ms CPU：${cpuMs < timeout / 10 ? '卡住或排不到 CPU，不是切字迴圈' : '切字迴圈不前進或耗時不是線性'}`;
    throw Object.assign(new Error(`hook 子行程 ${timeout}ms 內沒有結束（${reason}）：${[command, ...args].join(' ')}\nstdin：${input}`), { cpuMs });
  }
  return result;
}

const CHILD = `
import { writeSync } from 'node:fs';
const { url, name, extra, shapes } = JSON.parse(process.env.HOOK_SHAPES_JOB);
const fn = (await import(url))[name];
if (typeof fn !== 'function') { process.stderr.write('不是函式：' + name); process.exit(3); }
for (let i = 0; i < shapes.length; i++) {
  writeSync(1, i + '\\n');
  try { await fn(shapes[i], ...extra); } catch { /* 只量會不會結束，丟錯不算 */ }
}
writeSync(1, 'done\\n');
`;

/**
 * 每個 export 各開一個子行程，以語料的每個形狀當第一個參數呼叫一次；沒在逾時內跑完的回報卡住的形狀。
 * @param {string|URL} moduleUrl 被測模組的 file URL
 * @param {Record<string, unknown[]>} calls export 名稱 → 形狀之後的其他參數（JSON 可序列化）
 * @param {{timeout?: number, shapes?: string[], cwd?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {string[]} 每個沒結束或失敗的 export 一行
 */
export function unfinishedExports(moduleUrl, calls, { timeout = HOOK_TIMEOUT_MS, shapes = SHELL_SHAPES, cwd, env = process.env } = {}) {
  const failures = [];
  for (const [name, extra] of Object.entries(calls)) {
    const job = JSON.stringify({ url: String(moduleUrl), name, extra, shapes });
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
      cwd, env: { ...env, HOOK_SHAPES_JOB: job }, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
    });
    const last = result.stdout?.trim().split('\n').at(-1);
    if (result.error?.code === 'ETIMEDOUT') failures.push(`${name} ${timeout}ms 內沒有結束，卡在 ${JSON.stringify(shapes[Number(last)])}`);
    else if (result.status !== 0 || last !== 'done') failures.push(`${name} exit ${result.status}：${result.stderr?.trim()}`);
  }
  return failures;
}

/**
 * 整支 hook 以每個形狀當 Bash 指令各跑一次（同時最多 8 個），回報逾時的形狀。
 * @param {string} script hook 路徑
 * @param {{input?: (command: string) => object, args?: string[], timeout?: number, shapes?: string[], cwd?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<string[]>} 每個逾時的形狀一行
 */
export async function unfinishedHookRuns(script, { input = command => ({ tool_name: 'Bash', tool_input: { command } }), args = [], timeout = HOOK_TIMEOUT_MS, shapes = SHELL_SHAPES, cwd, env = process.env } = {}) {
  const failures = [];
  const queue = shapes.map((shape, i) => [shape, i]);
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [shape] = next;
      const timedOut = await new Promise(resolve => {
        const child = execFile(process.execPath, [script, ...args], { cwd, env, timeout, killSignal: 'SIGKILL' }, error => resolve(Boolean(error?.killed)));
        child.stdin.on('error', () => {});
        child.stdin.end(JSON.stringify(input(shape)));
      });
      if (timedOut) failures.push(`${timeout}ms 內沒有結束：${JSON.stringify(shape)}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return failures;
}

/**
 * 整支 hook 以每個形狀當 Bash 指令各跑一次，回報 exit code 不是 0（放行）或 2（拒絕）的形狀。
 * 丟例外的行程 exit 1，Claude Code 視為放行（#959）。逾時的形狀另由 unfinishedHookRuns 回報，這裡不算。
 * @param {string} script hook 路徑
 * @param {{input?: (command: string) => object, args?: string[], timeout?: number, shapes?: string[], cwd?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<string[]>} 每個異常 exit 的形狀一行
 */
export async function unexpectedHookExits(script, { input = command => ({ tool_name: 'Bash', tool_input: { command } }), args = [], timeout = HOOK_TIMEOUT_MS, shapes = [...SHELL_SHAPES, ...DEEP_SHAPES], cwd, env = process.env } = {}) {
  const failures = [];
  const queue = [...shapes];
  const worker = async () => {
    for (let shape = queue.shift(); shape !== undefined; shape = queue.shift()) {
      const outcome = await new Promise(resolve => {
        const child = execFile(process.execPath, [script, ...args], { cwd, env, timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }, (error, _out, stderr) => {
          if (error?.killed) resolve(null);
          else resolve({ code: error ? error.code : 0, stderr: String(stderr).split('\n')[0].slice(0, 200) });
        });
        child.stdin.on('error', () => {});
        child.stdin.end(JSON.stringify(input(shape)));
      });
      if (outcome && outcome.code !== 0 && outcome.code !== 2) {
        failures.push(`exit ${outcome.code}（只允許 0 或 2；${outcome.stderr}）：${JSON.stringify(shape.length > 80 ? `${shape.slice(0, 80)}…（共 ${shape.length} 字）` : shape)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return failures;
}
