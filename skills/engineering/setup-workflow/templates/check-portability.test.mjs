// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { repoFixture, source, run, git } from './test/repo-fixture.mjs';

// 違規 fixture 的內容本身就是違規寫法，所以這個檔的相關行都帶例外標記。
function scan(f, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(f.repo, path)), { recursive: true });
    writeFileSync(join(f.repo, path), content);
  }
  return run(f.repo, [process.execPath, join(source, 'check-portability.mjs')]);
}
/** 每個違規的 `<file>:<line>: <規則>`（去掉改法說明）。 */
const violations = result => {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  return result.stderr.trim().split('\n').map(line => line.split(' ').slice(0, 2).join(' '));
};
const passes = result => assert.equal(result.status, 0, result.stderr);

test('proc：讀 procfs 的違規回報 file:line，合法寫法通過', t => {
  const bad = scan(repoFixture(t), { 'lib/mem.mjs': "import { readFileSync } from 'node:fs';\nreadFileSync('/proc/self/status');\n" }); // portability-ok: 違規 fixture
  assert.deepEqual(violations(bad), ['lib/mem.mjs:2: proc']);
  passes(scan(repoFixture(t), { 'lib/mem.mjs': 'process.memoryUsage();\n' }));
});

test('tmpdir：測試檔直接呼叫 os 的 tmpdir 違規，realTmpdir 通過；非測試檔不管', t => {
  const bad = "import { tmpdir } from 'node:os';\nconst dir = tmpdir( );\n"; // portability-ok: 違規 fixture
  const result = scan(repoFixture(t), { 'tests/a.test.mjs': bad, 'test/helper.mjs': bad, 'lib/b.test.js': bad, 'scripts/build.mjs': bad });
  assert.deepEqual(violations(result), ['lib/b.test.js:2: tmpdir', 'test/helper.mjs:2: tmpdir', 'tests/a.test.mjs:2: tmpdir']);
  passes(scan(repoFixture(t), { 'tests/a.test.mjs': "import { realTmpdir } from './helpers/real-tmpdir.mjs';\nconst dir = mkdtempSync(join(realTmpdir(), 'a-'));\n" }));
});

test('realtmpdir-dir：測試把 realTmpdir() 整個當自己的暫存目錄違規，mkdtempSync、cwd 與 join 通過；非測試檔不管', t => {
  // retro 1101c 的真實錯誤：claude-hook-language.test.mjs 往系統暫存目錄建 .scratch，第二次跑 EEXIST。
  const bad = "  const dir = realTmpdir();\n  mkdirSync(join(dir, '.scratch'));\n"; // portability-ok: 違規 fixture
  const result = scan(repoFixture(t), { 'tests/a.test.mjs': bad, 'scripts/build.mjs': bad });
  assert.deepEqual(violations(result), ['tests/a.test.mjs:1: realtmpdir-dir']);
  passes(scan(repoFixture(t), { 'tests/a.test.mjs': [
    "const dir = mkdtempSync(join(realTmpdir(), 'hook-language-'));",
    'run(cmd, { cwd: realTmpdir() });',
    "const p = join(realTmpdir(), 'x');",
    'export const realTmpdir = () => realpathSync(tmpdir()); // portability-ok: helper 本身',
  ].join('\n') + '\n' }));
});

test('註解裡提到的寫法不算違規；引號裡的 # 與 // 不是註解', t => {
  passes(scan(repoFixture(t), {
    'bin/run': '#!/bin/sh\n# 不要用 sed -i 或 declare -A\necho ok # readlink -f 在舊 macOS 沒有\n',
    'tests/a.test.mjs': '// tmpdir() 在 macOS 是 symlink\n/**\n * 讀 /proc/self 不可攜\n */\nconst x = 1; // /proc/\n', // portability-ok: 違規 fixture
  }));
  const result = scan(repoFixture(t), {
    'bin/run': '#!/bin/sh\necho "step # 1"; sed -i s/a/b/ f\n',
    'lib/a.mjs': "const s = 'a //b'; readFileSync('/proc/x');\n", // portability-ok: 違規 fixture
  });
  assert.deepEqual(violations(result), ['bin/run:2: sed-i', 'lib/a.mjs:1: proc']);
});

test('例外：同一行 portability-ok 加理由才放行，沒理由照樣違規', t => {
  passes(scan(repoFixture(t), { 'bin/run': '#!/bin/sh\nsed -i "s/a/b/" f # portability-ok: 只在 CI 的 Linux 跑\n' }));
  const result = scan(repoFixture(t), { 'bin/run': '#!/bin/sh\nsed -i "s/a/b/" f # portability-ok:\n' });
  assert.deepEqual(violations(result), ['bin/run:2: sed-i']);
});

test('declare-A 只管 bash 系：zsh 有關聯陣列，其他 shell 規則照管', t => {
  passes(scan(repoFixture(t), { 'bin/run': '#!/bin/zsh\ntypeset -A seen\n' }));
  assert.deepEqual(violations(scan(repoFixture(t), { 'bin/run': '#!/bin/zsh\nsed -i s/a/b/ f\n' })), ['bin/run:2: sed-i']);
});

// #899 第 2 項：commit 07c20ecc 的 bin/check 第 199 行，Linux（bash 5.2）與 CI 的 ubuntu job 都過，
// 只有 PR #896 的 checks-macos（bash 3.2）漏印 CHECK_FAIL、後面的步驟照跑。
const SUBSHELL_EXIT_07C20ECC = `[[ $sync_status -eq 0 ]] || { step='bin/sync-skills --check'; (exit "$sync_status"); }`;
test('subshell-exit：07c20ecc 的那一行違規；註解、字串與 $(exit n) 只是提到，帶理由的例外放行', t => {
  const head = '#!/usr/bin/env bash\nset -euo pipefail\n';
  assert.deepEqual(violations(scan(repoFixture(t), { 'bin/check': `${head}${SUBSHELL_EXIT_07C20ECC}\n` })), ['bin/check:3: subshell-exit']);
  passes(scan(repoFixture(t), { 'bin/check': head + [
    // 修正（f1af177f）之後 bin/check 的註解與寫法。
    '# 不靠 ERR trap、直接印結果行再結束：bash 3.2（macOS）對 `|| { …; (exit n); }` 既不觸發 ERR trap 也不照 set -e 結束。',
    `if [[ $sync_status -ne 0 ]]; then step='bin/sync-skills --check'; check_fail "$step"; exit "$sync_status"; fi`,
    'echo ok # 不要寫 (exit 3)',
    'echo "bash 3.2 不管 (exit 3) 的失敗"',
    "echo '改掉 (exit \"$rc\")'",
    'rc=0; out=$(exit 3) || rc=$?',
    'echo "$(exit 3)"',
    '(exit "$rc") || check_fail "$step" # portability-ok: 狀態碼由 || 接手，不靠 set -e',
  ].join('\n') + '\n' }));
  // 沒寫理由不算例外。
  assert.deepEqual(violations(scan(repoFixture(t), { 'bin/check': `${head}(exit "$rc") || check_fail "$step" # portability-ok:\n` })), ['bin/check:3: subshell-exit']);
});

test('subshell-exit 只管 bash 系（含 sh）：zsh 檔不管', t => {
  passes(scan(repoFixture(t), { 'bin/run': '#!/bin/zsh\nset -e\n(exit 3)\n' }));
  assert.deepEqual(violations(scan(repoFixture(t), { 'bin/run': '#!/bin/sh\nset -e\n(exit 3)\n' })), ['bin/run:3: subshell-exit']);
});

test('case：兩個追蹤檔只差大小寫時違規，各自不同名時通過', t => {
  const f = repoFixture(t);
  // 在不分大小寫的檔案系統上兩個檔會互相覆蓋，所以直接寫進 index。
  const blob = git(f.repo, 'hash-object', '-w', 'source.md');
  git(f.repo, 'update-index', '--add', '--cacheinfo', `100644,${blob},docs/Readme.md`);
  git(f.repo, 'update-index', '--add', '--cacheinfo', `100644,${blob},docs/README.md`);
  assert.deepEqual(violations(scan(f, {})), ['docs/README.md: case']);
  passes(scan(repoFixture(t), { 'docs/README.md': 'a', 'docs/Guide.md': 'b' }));
});

// #408（investing#503 第 1 項）：解完衝突標記、還沒 `git add` 時，未解決的路徑在 index 有 stage 1/2/3 三筆，
// `ls-files -z` 列三次，舊版報成「case 與 <同一路徑>、<同一路徑> 只差大小寫」。
test('未解決的 merge：印 UNMERGED <path> 提示 git add，不報成只差大小寫；git add 後通過', t => {
  const f = repoFixture(t);
  writeFileSync(join(f.repo, 'docs.md'), 'base\n');
  git(f.repo, 'add', 'docs.md');
  git(f.repo, 'commit', '-qm', 'base');
  git(f.repo, 'checkout', '-qb', 'other');
  writeFileSync(join(f.repo, 'docs.md'), 'other\n');
  git(f.repo, 'commit', '-qam', 'other');
  git(f.repo, 'checkout', '-q', '-');
  writeFileSync(join(f.repo, 'docs.md'), 'mine\n');
  git(f.repo, 'commit', '-qam', 'mine');
  run(f.repo, ['git', 'merge', 'other']);
  writeFileSync(join(f.repo, 'docs.md'), 'resolved\n');
  const result = scan(f, {});
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, /大小寫/);
  assert.match(result.stderr, /^UNMERGED docs\.md：衝突未標記解決（git add）$/m);
  git(f.repo, 'add', 'docs.md');
  passes(scan(f, {}));
});

// [規則, 違規行, 合法行]；違規行放在 shell 檔的第 3 行。
const SHELL = [
  ['declare-A', 'declare -A seen', 'declare -a list'],
  ['sed-i', "sed -i 's/a/b/' docs/a.md", "sed -i.bak 's/a/b/' docs/a.md && rm docs/a.md.bak"],
  ['sed-i', "sed -i '' 's/a/b/' docs/a.md", "sed -n 's/ -i //p' docs/a.md"],
  ['sed-i', "sed --expression='s/a/b/' -i f", 'git commit -m "use sed -i here"'],
  ['sed-i', 'echo "$(sed -i s/a/b/ f)"', "echo 'not a sed -i call'"],
  ['readlink-f', 'dir=$(readlink -f "$0")', 'dir=$(cd "$(dirname "$0")" && pwd -P)'],
  ['readlink-f', 'readlink -nf x', 'readlink x'],
  ['date-d', 'date -d yesterday +%F', 'date -u +%F'],
  ['date-d', 'date -ud @0', 'date -Iseconds'],
  ['stat-c', 'stat -c %s file', 'wc -c < file'],
  ['xargs-r', 'git ls-files | xargs -0 -r rm', 'git ls-files | xargs rm -rf'],
  // #98：BSD paste 沒有檔案參數時只印 usage，錯誤藏在 $(…) 裡。
  ['paste-s', `echo "CHECK_PASS tests $(sed -n 's/^ℹ tests \\([0-9]*\\)$/\\1/p' "$tmp/tests.log" | paste -sd+)"`,
    `echo "CHECK_PASS tests $(sed -n 's/^ℹ tests \\([0-9]*\\)$/\\1/p' "$tmp/tests.log" | paste -sd+ -)"`],
  ['paste-s', 'seq 3 | paste -s -d ,', 'paste -s -d , list.txt'],
  ['paste-s', "seq 3 | paste -sd ' '", "seq 3 | paste -sd ' ' -"],
  ['paste-s', 'paste -sd, < f', 'seq 3 | paste -s -d "," f.txt'],
  ['paste-s', 'seq 3 | paste -s > out', 'seq 3 | paste -s -d"," -'],
  ['sed-i', 'echo a; sed -i s/a/b/ f', 'x="$(seq 3 | paste -s -d "," -)"; echo a;# sed -i x'],
  // #899：狀態碼的各種寫法（空白、變數、$?、省略、$(…)）；$(exit n) 是 command substitution，(exit) 後面接指令是 case 的樣式。
  ['subshell-exit', '( exit 1 )', 'exit 1'],
  ['subshell-exit', 'cmd || { step=sync; (exit $rc); }', 'cmd || { step=sync; check_fail "$step"; exit $rc; }'],
  ['subshell-exit', 'cmd || (exit 3)', 'cmd || exit 3'],
  ['subshell-exit', "(exit '2'); echo next", 'x=$(exit 3) || true'],
  ['subshell-exit', '! cmd; (exit)', 'case $word in (exit) echo bye ;; esac'],
  ['subshell-exit', 'cmd; (exit $?) && echo ok', 'cmd; rc=$?; (cd "$dir" && exit "$rc")'],
  ['subshell-exit', '(exit "$(cat "$tmp/rc")")', '(cmd; exit 3)'],
  ['subshell-exit', '(exit $((rc + 1)))', 'f() { exit 3; }'],
  // 路徑常放在引號裡，proc 比對保留引號內容的那一行；引號外的註解照樣不掃。
  ['proc', 'cat "/proc/cpuinfo"', 'echo "see /proc in docs"'], // portability-ok: 違規 fixture
  ['proc', "f='/proc/meminfo'", "echo ok # cat '/proc/meminfo'"], // portability-ok: 違規 fixture
  ['proc', 'f="/proc/$$/status"; echo "$f"', 'echo "a # b"; ps -o rss= -p $$'], // portability-ok: 違規 fixture
];
for (const [rule, bad, good] of SHELL) {
  test(`${rule}：${bad}`, t => {
    assert.deepEqual(violations(scan(repoFixture(t), { 'bin/run': `#!/usr/bin/env bash\nset -eu\n${bad}\n` })), [`bin/run:3: ${rule}`]);
    passes(scan(repoFixture(t), { 'bin/run': `#!/usr/bin/env bash\nset -eu\n${good}\n` }));
  });
}

// #92：給了路徑參數時只掃那些路徑（目錄含底下的檔案）；範圍外讀不到的檔案不讓它失敗。
test('路徑參數：只掃列出的檔案與目錄，範圍外的違規與讀不到的檔案不管', { skip: process.getuid?.() === 0 && 'root 讀得到 000 的檔案' }, t => {
  const f = repoFixture(t);
  const files = { 'bin/run': '#!/bin/sh\nsed -i s/a/b/ f\n', 'scripts/a.sh': '#!/bin/sh\nxargs -r echo\n', 'lib/x.sh': '#!/bin/sh\nreadlink -f x\n', 'notes.txt': 'x\n' };
  scan(f, files);
  chmodSync(join(f.repo, 'notes.txt'), 0o000);
  const result = run(f.repo, [process.execPath, join(source, 'check-portability.mjs'), 'bin', 'scripts/a.sh']);
  assert.deepEqual(violations(result), ['bin/run:2: sed-i', 'scripts/a.sh:2: xargs-r']);
});
