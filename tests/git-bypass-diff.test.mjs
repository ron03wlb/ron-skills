// scripts/git-bypass-diff.mjs（#1041）。比的都是固定 commit（完整歷史：CI 的 fetch-depth 是 0），不看工作樹裡正在改的 hook；
// 條數與種子固定，不看時間。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/git-bypass-diff.mjs', import.meta.url));
/** #1037 的 hook：Issue #1041 兩個突變體的基準。 */
const AT_1037 = '4bfd42a8';
/** #1035 之前：JOINED 指令還放行。 */
const BEFORE_1035 = 'dbcf2103';
const JOINED = `python3 -c 'print("cd .; git push","echo --no-verify")' > x; sh x`;

const root = mkdtempSync(join(realTmpdir(), 'git-bypass-diff-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const temp = join(root, 'tmp');
mkdirSync(temp);

/** 一個 transcript 目錄，裡面每條指令一行 Bash tool_use。 */
function transcripts(name, commands) {
  const dir = join(root, name, 'project');
  mkdirSync(dir, { recursive: true });
  const lines = commands.map(command => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } }));
  writeFileSync(join(dir, 's.jsonl'), `${lines.join('\n')}\nnot json "Bash"\n`);
  return join(root, name);
}
function mutant(name, from, to) {
  const file = join(root, `${name}.json`);
  writeFileSync(file, JSON.stringify([from, to]));
  return file;
}
const run = (...args) => runIn(temp, ...args);
const runIn = (tmp, ...args) => new Promise(resolve => {
  execFile(process.execPath, [SCRIPT, ...args, '--seed', '1', '--jobs', '1'], { env: { ...process.env, TMPDIR: tmp }, timeout: 60_000, killSignal: 'SIGKILL' },
    (error, stdout, stderr) => resolve({ status: error ? error.code : 0, lines: stdout.trim().split('\n'), stdout, stderr }));
});
const same = [AT_1037, '--current', AT_1037];
const older = [BEFORE_1035, '--current', AT_1037, '--mode', 'real'];

describe('git-bypass-diff', { concurrency: 4 }, () => {
  test('同一版：RESULT SAME、exit 0，暫存目錄清掉', async () => {
    const own = mkdtempSync(join(root, 'own-'));
    const result = await runIn(own, ...same, '--mode', 'fuzz,aim', '--count', '200');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.lines[0], /^BASE 4bfd42a8 CURRENT 4bfd42a8 seed=1 jobs=1$/);
    assert.match(result.stdout, /^MODE fuzz count=200 denied=\d+ threw=0 diff=0 /m);
    assert.match(result.stdout, /^MODE aim count=200 denied=[1-9]\d* threw=0 diff=0 /m);
    assert.equal(result.lines.at(-1), 'RESULT SAME');
    assert.deepEqual(readdirSync(own).filter(name => name.startsWith('git-bypass-diff-')), []);
  });

  test('--max-steps 兩版一起縮小：步數用完算丟例外，判定仍相同', async () => {
    const result = await run(...same, '--mode', 'aim', '--count', '200', '--max-steps', '20');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, / threw=[1-9]\d* diff=0 /);
  });

  test('判定不同：exit 1，real 模式的反例只印長度與 hash', async () => {
    const result = await run(...older, '--transcripts', transcripts('differs', ['echo ok', JOINED, JOINED]));
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^MODE real count=2 .* diff=1 /m);
    assert.match(result.stdout, new RegExp(`^DIFF real bypassReason\\S* len=${JOINED.length} sha256=[0-9a-f]{12}$`, 'm'));
    assert.doesNotMatch(result.stdout + result.stderr, /cd \.;|echo --no-verify/);
    assert.equal(result.lines.at(-1), 'RESULT DIFF diff=1');
  });

  // 舊的誤擋（不繞過）：基準擋、之後的版本放行
  test('loosened 數放行方向的差異，real 模式只印長度與 hash；多擋不算', async () => {
    const [FLOOR, AFTER] = ['55de884e', 'f1fa9e85'];
    const dir = transcripts('loosened', ['git log v1.0^{commit} -n 3', 'echo ok']);
    const [loose, strict] = await Promise.all([[FLOOR, '--current', AFTER], [AFTER, '--current', FLOOR]].map(args => run(...args, '--mode', 'real', '--transcripts', dir)));
    assert.match(loose.stdout, /^MODE real count=2 .* loosened=1$/m);
    assert.match(loose.stdout, /^LOOSENED real len=26 sha256=[0-9a-f]{12}$/m);
    assert.match(strict.stdout, /^MODE real count=2 .* loosened=0$/m);
    assert.doesNotMatch(strict.stdout, /^LOOSENED/m);
  });

  test('--show-real 才印指令全文', async () => {
    const result = await run(...older, '--transcripts', transcripts('shown', [JOINED]), '--show-real');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stdout.includes(`cmd=${JSON.stringify(JOINED)} base=`), result.stdout);
  });

  test('超過 --max-commands 時說明有上限', async () => {
    const result = await run(...same, '--mode', 'real', '--transcripts', transcripts('capped', ['echo 1', 'echo 2', 'echo 3']), '--max-commands', '2');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^REAL_CAPPED files=1\/1 commands=2$/m);
  });

  test('比了 0 條不算通過', async () => {
    const [none, zero] = await Promise.all([
      run(...same, '--mode', 'real', '--transcripts', join(root, 'missing')),
      run(...same, '--mode', 'aim', '--count', '0'),
    ]);
    assert.equal(none.status, 2, none.stdout);
    assert.match(none.stdout, /^REAL_NONE .*missing$/m);
    assert.equal(none.lines.at(-1), 'RESULT INCOMPLETE real 比了 0 條');
    assert.equal(zero.status, 2, zero.stdout);
    assert.equal(zero.lines.at(-1), 'RESULT INCOMPLETE aim 比了 0 條');
  });

  for (const [name, from, to] of [['subs', '(inlineSubs || !first.subs)', 'true'], ['lone', ' && !(scoped && lone.found)', '']]) {
    test(`#1037 的突變體 ${name}：aim 抓到`, async () => {
      const result = await run(...same, '--mode', 'aim', '--count', '2000', '--mutant', mutant(name, from, to));
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.lines.at(-1), /^MUTANT_CAUGHT diff=[1-9]\d* aim=[1-9]\d*$/);
      assert.match(result.stdout, /^DIFF aim bypassReason cmd=".*" base=.* current=/m);
    });
  }

  test('突變體和沒突變的現行版比：基準與現行本來就不同時，沒改到判定的突變體不算抓到', async () => {
    const result = await run(...older, '--transcripts', transcripts('noop', [JOINED]), '--mutant', mutant('noop', 'export function writesFile(', 'export  function writesFile('));
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.lines.at(-1), 'MUTANT_MISSED count=1');
  });

  test('每條結果都一樣的 export 印 EXPORT_UNEXERCISED，有變化的不印', async () => {
    const result = await run(...same, '--mode', 'aim', '--count', '200');
    assert.match(result.stdout, /^EXPORT_UNEXERCISED symlinkedSedReason$/m);
    assert.doesNotMatch(result.stdout, /^EXPORT_UNEXERCISED bypassReason$/m);
  });

  test('shapes 打得到 symlinkedSedReason：關掉它抓得到', async () => {
    const result = await run(...same, '--mode', 'symlink', '--mutant', mutant('sed', 'export function symlinkedSedReason(command, cwd = process.cwd()) {', 'export function symlinkedSedReason(command, cwd = process.cwd()) { return null;'));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.lines.at(-1), /^MUTANT_CAUGHT /);
  });

  test('語料打不到的突變體：MUTANT_MISSED、exit 1', async () => {
    const result = await run(...same, '--mode', 'real', '--transcripts', transcripts('plain', ['echo ok']),
      '--mutant', mutant('missed', '(inlineSubs || !first.subs)', 'true'));
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.lines.at(-1), 'MUTANT_MISSED count=1');
  });

  test('只有一版有的 export 要報出來', async () => {
    const result = await run(...same, '--mode', 'aim', '--count', '10', '--mutant', mutant('extra', 'export function writesFile(', 'export function added() {}\nexport function writesFile('));
    assert.match(result.stdout, /^EXPORT_ONLY current added$/m);
  });

  test('子行程掛掉整次失敗，--mutant 也不算抓到', async () => {
    const result = await run(...same, '--mode', 'aim', '--count', '10', '--mutant', mutant('crash', 'export function bypassReason(command) {', 'export function bypassReason(command) { process.exit(0);'));
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.lines.at(-1), /^RESULT INCOMPLETE aim 第 \d 片子行程沒有交回結果/);
  });

  test('用法錯誤 exit 2：突變原文不是恰好一次、沒有 MAX_STEPS 行、沒有這個 commit', async () => {
    const cases = [
      [[...same, '--mutant', mutant('absent', '沒有這段原文', 'x')], /出現 0 次/],
      [[...same, '--mutant', mutant('twice', 'export function', 'function')], /出現 \d{2,} 次/],
      [[...same, '--max-steps', '5', '--mutant', mutant('steps', 'const MAX_STEPS = 3_000_000;', 'const MAX_STEPS = 3e6;')], /MAX_STEPS 行出現 0 次/],
      [['no-such-commit'], /git rev-parse/],
      [[...same, '--mode', 'nope'], /不認得的模式/],
      [[], /缺基準 commit/],
    ];
    await Promise.all(cases.map(async ([args, message]) => {
      const result = await run(...args);
      assert.equal(result.status, 2, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
      assert.match(result.stderr, message);
    }));
  });
});
