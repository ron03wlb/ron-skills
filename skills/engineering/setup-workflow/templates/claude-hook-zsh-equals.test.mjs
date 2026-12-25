// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnHook, unfinishedExports, unfinishedHookRuns } from './test/hook-timeout.mjs';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argGlobWords, bareLogWords, equalsWords, forGlobWords, modifierWords, nomatchWords, splitWords, unmatchedArgGlobs, unmatchedForGlobs, usesPipestatus } from './claude-hook-zsh-equals.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const HOOK = fileURLToPath(new URL('./claude-hook-zsh-equals.mjs', import.meta.url));
// $SHELL 預設 zsh：整支 hook 只在 zsh 才擋，測試結果不該跟著跑測試的機器變。
const run = (input, shell = '/bin/zsh') => spawnHook('node', [HOOK], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, SHELL: shell } });
const bash = command => run({ tool_name: 'Bash', tool_input: { command } });

// session 2ebf77bf 的原指令形狀：`echo ===` 當分隔線，zsh 印 `(eval):1: == not found`，後面的 pilot-probe 沒跑（#203）。
test('未加引號、以 = 開頭的字被擋下，exit 2 並說明 EQUALS 展開與改法', () => {
  const result = bash('node scripts/pilot-register.mjs . ; echo ===; node scripts/pilot-probe.mjs . --apply --status');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /EQUALS/);
  assert.match(result.stderr, /`===`/);
  assert.match(result.stderr, /echo '==='/);
  assert.deepEqual(equalsWords('cat a.md; echo === ; grep x b'), ['===']);
  assert.deepEqual(equalsWords('for f in a b; do echo "$f"; echo ==; done'), ['==']);
  assert.deepEqual(equalsWords('ls =node'), ['=node']);
  assert.deepEqual(equalsWords('[ "$a" == b ]'), ['==']);
});

test('引號、heredoc、註解、[[ ]]、(( )) 裡的 == 與 VAR=x、--opt=x、單獨的 = 放行', () => {
  for (const command of [
    "echo '==='",
    'echo "==="',
    'echo ---',
    '[[ $a == b ]] && echo ok',
    'if [[ "$x" == y ]]; then echo ok; fi',
    'echo $((1 == 1)); (( a == b ))',
    'A=1 node x.mjs --opt=x a==b',
    '[ "$a" = b ]',
    "python3 - <<'EOF'\nif a == b:\n    print('===')\nEOF\necho done",
    'cat <<-END\n\t== x\n\tEND\necho ok',
    'echo ok # === 註解',
    'echo \\=\\=\\=',
  ]) {
    assert.deepEqual(equalsWords(command), [], command);
    assert.equal(bash(command).status, 0, command);
  }
});

test('heredoc 結束之後的字照樣檢查', () => {
  assert.deepEqual(equalsWords("cat <<'EOF'\n==\nEOF\necho ==="), ['===']);
});

test('不是 Bash 或沒有 command 時 exit 0 不輸出', () => {
  for (const input of [{ tool_name: 'Edit', tool_input: { command: 'echo ===' } }, { tool_name: 'Bash', tool_input: {} }]) {
    const result = run(input);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
  }
});

test('輸入不是 JSON 或 command 不是字串時 exit 2：判斷不了就不放行', () => {
  for (const input of ['not json', '', { tool_name: 'Bash', tool_input: { command: 5 } }]) {
    const result = run(input);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /判斷不了/);
  }
});

// session 19341230 的原指令：zsh 對 `--include=*.md` 做檔名展開，找不到就印 `no matches found: --include=*.md`、exit 1，整串作廢（#209）。
test('未加引號、含 * 或 ? 的 --opt=pattern 被擋下，exit 2 並說明 NOMATCH 與改法', () => {
  const result = bash('git status --short; grep -rln "claude-hook-unbare\\|claude-hook-language" --include=*.md . | head');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /NOMATCH/);
  assert.match(result.stderr, /`--include=\*\.md`/);
  assert.match(result.stderr, /--include='\*\.md'/);
  assert.deepEqual(nomatchWords('grep -r x --include=*.md --exclude=*.log .'), ['--include=*.md', '--exclude=*.log']);
  assert.deepEqual(nomatchWords('find . --name=a?.txt'), ['--name=a?.txt']);
});

test('加引號或跳脫的 pattern、一般的 *.md 參數、不含萬用字元的 --opt=x 放行', () => {
  // 一般參數在 zsh 要看檔案系統，下面的 unmatchedArgGlobs 案例驗；這裡只驗它不算 NOMATCH 字。
  assert.deepEqual(nomatchWords('ls *.md docs/*.md'), []);
  for (const command of [
    "grep -r x --include='*.md' .",
    'grep -r x --include="*.md" .',
    'grep -r x --include=\\*.md .',
    'node x.mjs --opt=x --base-branch=main',
    "cat <<'EOF'\n--include=*.md\nEOF\necho ok",
    'echo ok # --include=*.md',
    '[[ $a == --x=* ]] && echo ok',
  ]) {
    assert.deepEqual(nomatchWords(command), [], command);
    assert.equal(bash(command).status, 0, command);
  }
});

// session cbef7b39 的原指令：分支名稱不是檔案，zsh 把沒加引號的 `issue/193-*` 當 glob，印 `(eval):1: no matches found: issue/193-*`（#218）。
test('未加引號、含 * 或 ? 的 ref 字（issue/、pilot/、retro/、origin/ 開頭）被擋下，提示加引號或 git branch --list', () => {
  const result = bash('git merge-base issue/193-* pilot/integration 2>/dev/null || git branch --list "issue/193-*"');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /NOMATCH/);
  assert.match(result.stderr, /`issue\/193-\*`/);
  assert.match(result.stderr, /'issue\/193-\*'/);
  assert.match(result.stderr, /git branch --list/);
  assert.deepEqual(nomatchWords('git log pilot/stage-* retro/10?1h origin/issue/*'), ['pilot/stage-*', 'retro/10?1h', 'origin/issue/*']);
});

test('加引號的 ref pattern、不含萬用字元的 ref、路徑裡的 issue/ 放行', () => {
  for (const command of [
    "git branch --list 'issue/193-*'",
    'git for-each-ref "refs/heads/pilot/*"',
    'git merge-base issue/193-land-sync-main pilot/integration',
    'ls .scratch/issue-run-*/state.md',
  ]) {
    assert.deepEqual(nomatchWords(command), [], command);
  }
});

// session f236b357 jsonl 第 207 行的原指令：zsh 印 exit 1、連 `echo done` 都沒跑，agent 回報「沒找到 mec-wiki」，其實 `~/Documents/Workspace/mec-wiki` 存在（#284）。
const F236 = 'for d in ~/Documents/Workspace/mec-wiki ~/Documents/Workspace/*/mec-wiki ~/mec-wiki; do [ -d "$d" ] && { echo "$d"; git -C "$d" status --short | head; ls "$d/bin/check" 2>&1; }; done 2>/dev/null; echo done';

function forFixture(t) {
  const home = mkdtempSync(join(realTmpdir(), 'zsh-for-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'Documents/Workspace/mec-wiki'), { recursive: true });
  writeFileSync(join(home, 'a.test.mjs'), '');
  writeFileSync(join(home, '.hidden.test.mjs'), '');
  return home;
}

test('for 清單裡沒有相符檔案的 glob 被抓到（帶 (N) 也擋），真的有相符檔案的放行', t => {
  const home = forFixture(t);
  const opts = { cwd: home, home };
  assert.deepEqual(forGlobWords(F236), ['~/Documents/Workspace/*/mec-wiki']);
  assert.deepEqual(unmatchedForGlobs(F236, opts), ['~/Documents/Workspace/*/mec-wiki']);
  // Bash 工具的 zsh 設了 nobareglobqual，`(N)` 不是限定詞，沒有相符時一樣 NOMATCH 中止（#742）。
  assert.deepEqual(unmatchedForGlobs(F236.replace('*/mec-wiki', '*/mec-wiki(N)'), opts), ['~/Documents/Workspace/*/mec-wiki']);
  for (const command of [
    'for f in *.test.mjs; do echo "$f"; done',
    'for f in *.test.mjs(N); do echo "$f"; done',
    'for f in ~/Documents/*/mec-wiki; do echo "$f"; done',
    "for f in 'no*such'; do echo \"$f\"; done",
    'for f in $DIR/*.nope; do echo "$f"; done',
    'for f in {a,b}*.nope; do echo "$f"; done',
    'setopt null_glob; for f in *.nope; do echo "$f"; done',
    'cd /elsewhere && for f in *.nope; do echo "$f"; done',
    'echo for f in *.nope; do echo x; done',
    'ls *.nope; echo do',
    'for f in a b; do ls *.nope; done',
  ]) assert.deepEqual(unmatchedForGlobs(command, opts), [], command);
  // 換行分隔、cd 之後的絕對路徑一樣要擋；點開頭的檔案 zsh 預設不比對。
  assert.deepEqual(unmatchedForGlobs('for f in *.nope\ndo echo x\ndone', opts), ['*.nope']);
  assert.deepEqual(unmatchedForGlobs('cd /x; for f in /no/such/*; do echo x; done', opts), ['/no/such/*']);
  assert.deepEqual(unmatchedForGlobs('for f in *.hidden.test.mjs; do echo x; done', opts), ['*.hidden.test.mjs']);
});

test('原指令經 hook 被擋（exit 2），訊息提示 find、不提示 (N)', () => {
  const result = bash(F236.replaceAll('~/Documents/Workspace', '/no/such/dir'));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no\/such\/dir\/\*\/mec-wiki/);
  assert.match(result.stderr, /find/);
  assert.doesNotMatch(result.stderr, /\(N\)/);
});

// investing session 5fdc895b、8af24da8：照舊建議加 `(N)` 後仍印 `no matches found: …(N)`，Bash 工具的 zsh 設了 nobareglobqual（#742）。
test('帶 (N) 且沒有相符檔案的 glob 照擋（exit 2），建議 find、不建議 (N)', () => {
  for (const command of ['ls /nonexistent-dir/*.md(N)', 'for f in /nonexistent-dir/*.md(N); do echo "$f"; done']) {
    const result = bash(command);
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, /\/nonexistent-dir\/\*\.md/, command);
    assert.match(result.stderr, /find/, command);
    assert.doesNotMatch(result.stderr, /\(N\)/, command);
  }
});

// #1060：檔案由同一串指令前面的步驟寫出，此刻沒有、執行到 glob 時就有了；四個 session 整串被擋下重送。
test('glob 之前的指令會寫出相符的檔案時新版判定放行；沒寫、寫在之後、寫到別處的照擋（#1060）', t => {
  const home = forFixture(t);
  for (const dir of ['d', 'src']) mkdirSync(join(home, dir));
  writeFileSync(join(home, 'src/a.mjs'), '');
  const opts = { cwd: home, home };
  const missing = command => [...unmatchedArgGlobs(command, opts), ...unmatchedForGlobs(command, opts)];
  const d = join(home, 'd');
  for (const command of [
    `for s in a b; do echo x > ${d}/f-$s.log; done; grep -h x ${d}/f-*.log`,
    `echo x > ${d}/f-a.log; grep -h x ${d}/f-*.log`,
    `for s in a b; do (cmd > ${d}/f-$s.log 2>&1) & done; wait; cat ${d}/f-*.log`,
    'mkdir -p out; cp src/a.mjs out/; for f in out/*.mjs; do node --check $f; done',
    'cp src/*.mjs out/ && ls out/*.mjs',
    'cp -R src out; ls out/*',
    'mv src/a.mjs d/b.txt; cat d/*.txt',
    'cp src/a.mjs out/ 2>/dev/null; ls out/*.mjs',
    'mv src/a.mjs d/b.txt 2>&1; cat d/*.txt',
    "cat > d/tmp-a.mjs <<'EOF'\nx\nEOF\nnode d/tmp-a.mjs; rm d/tmp-*.mjs",
    'echo x >| "d/f-${s}.log"; cat d/f-?.log',
    'echo x &> d/f-$(date +%s).log; cat d/f-*.log',
    'echo x | tee -a d/f-1.log; cat ./d/f-[0-9]*.log',
    'touch d/{a,b}.log && ls ~/d/*.log',
    `D=${d}; echo x > "$D/f.log"; cat ${d}/*.log`,
    '{ echo x > d/f.log; }; cat d/*.log',
    'echo "$(echo x > d/f.log)"; cat d/*.log',
  ]) assert.deepEqual(missing(command), [], command);
  for (const [command, glob] of [
    [`cat ${d}/f-*.log`, `${d}/f-*.log`],
    [`cat ${d}/f-*.log; echo x > ${d}/f-a.log`, `${d}/f-*.log`],
    [`cat ${d}/f-*.log > ${d}/f-all.log`, `${d}/f-*.log`],
    ['echo x > src/f-a.log; cat d/f-*.log', 'd/f-*.log'],
    ['echo x > d/g-$s.log; cat d/f-*.log', 'd/f-*.log'],
    ['echo x > d/sub/f-a.log; cat d/f-*.log', 'd/f-*.log'],
    ["echo '> d/f-a.log'; cat d/f-*.log", 'd/f-*.log'],
    ['true # > d/f-a.log\ncat d/f-*.log', 'd/f-*.log'],
    ["cat <<'EOF'\necho x > d/f-a.log\nEOF\ncat d/f-*.log", 'd/f-*.log'],
    ['[[ b > d/f-a.log ]]; cat d/f-*.log', 'd/f-*.log'],
    ['cmd 2>&1; cat d/f-*.log', 'd/f-*.log'],
    ['LOG=src/x.log; cmd > $LOG; cat d/f-*.log', 'd/f-*.log'],
    ['cp src/a.mjs other/; for f in out/*.mjs; do node --check $f; done', 'out/*.mjs'],
    ['echo cp src/a.mjs out/; ls out/*.mjs', 'out/*.mjs'],
  ]) assert.deepEqual(missing(command), [glob], command);
  assert.equal(run({ tool_name: 'Bash', cwd: home, tool_input: { command: 'cp src/a.mjs out/; for f in out/*.mjs; do node --check $f; done' } }).status, 2, '#1060 之前的舊版會擋，底線照擋：接受的代價');
});

// session 8d8ec702 jsonl 第 183 行的原指令：zsh 裡 `${PIPESTATUS[0]}` 展開成空字串，印 `exit=`（#238）。
// session 3cf4e67c jsonl 第 196 行的原指令（路徑換成 fixture）：scripts/*health* 沒有相符，`(eval):1: no matches found`、exit 1，後面的指令都沒跑（#287）。
const S196 = dir => `cd ${dir} && grep -l -iE 'merged|is-ancestor' scripts/*health* 2>/dev/null; echo after`;

test('一般參數的 glob：cd 字面絕對路徑後沒有相符時，zsh 下經 hook 被擋；bash 下放行', t => {
  const home = forFixture(t);
  mkdirSync(join(home, 'repo/scripts'), { recursive: true });
  writeFileSync(join(home, 'repo/scripts/a.mjs'), '');
  const input = { tool_name: 'Bash', tool_input: { command: S196(join(home, 'repo')) } };
  const zsh = run(input, '/bin/zsh');
  assert.equal(zsh.status, 2);
  assert.match(zsh.stderr, /scripts\/\*health\*/);
  assert.match(zsh.stderr, /find/);
  assert.equal(run(input, '/bin/bash').status, 0);
  // 有相符時放行。
  writeFileSync(join(home, 'repo/scripts/x-health.mjs'), '');
  assert.equal(run(input, '/bin/zsh').status, 0);
});

test('一般參數的 glob：放行與擋下的邊界', t => {
  const home = forFixture(t);
  mkdirSync(join(home, 'repo/scripts'), { recursive: true });
  const opts = { cwd: join(home, 'repo'), home };
  assert.deepEqual(argGlobWords('ls scripts/*x* --include=*.md issue/1-*'), ['scripts/*x*'], '--opt= 與 ref 字走自己的訊息');
  assert.deepEqual(unmatchedArgGlobs('ls scripts/*x* | wc -l', opts), ['scripts/*x*']);
  assert.deepEqual(unmatchedArgGlobs("cd ~/repo; ls /no/such/*", opts), ['/no/such/*']);
  assert.deepEqual(unmatchedArgGlobs('cd ~/repo && ls scripts/*x*', opts), ['scripts/*x*'], '~/ 開頭的 cd 目標也解析');
  assert.deepEqual(unmatchedArgGlobs('ls scripts/*x*(N)', opts), ['scripts/*x*'], 'nobareglobqual 下 (N) 不是限定詞（#742）');
  writeFileSync(join(home, 'repo/scripts/has-x.mjs'), '');
  assert.deepEqual(unmatchedArgGlobs('ls scripts/*x*(N)', opts), [], '帶 (N) 但有相符檔案的放行');
  rmSync(join(home, 'repo/scripts/has-x.mjs'));
  for (const command of [
    "ls 'scripts/*x*'",
    'ls scripts/\\*x\\*',
    'A=scripts/*x* node a.mjs',
    'ls $DIR/*x*',
    'ls {a,b}*x*',
    'setopt null_glob; ls scripts/*x*',
    'case $a in x*) echo y;; esac',
    'noglob ls scripts/*x*',
    'cd /no/such/dir && ls scripts/*x*',
    'cd a && cd b && ls scripts/*x*',
    'cd "$D" && ls scripts/*x*',
    "cat <<'EOF'\nls scripts/*x*\nEOF",
    '[[ $a == scripts/*x* ]] && echo ok',
    'for f in a; do echo "$f"; done',
  ]) assert.deepEqual(unmatchedArgGlobs(command, opts), [], command);
});

test('雙引號或未加引號的 PIPESTATUS 被擋下，提示改用 zsh 的 pipestatus', () => {
  const result = bash('cd /Users/ron/Documents/Workspace/ron-skills; sysctl -n vm.loadavg; node scripts/pilot-land.mjs 227 </dev/null 2>&1 | tail -20; echo "exit=${PIPESTATUS[0]}"');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /PIPESTATUS/);
  assert.match(result.stderr, /\$\{pipestatus\[1\]\}/);
  assert.equal(usesPipestatus('make | tee log; echo $PIPESTATUS'), true);
  for (const command of [
    'make | tee log; echo "exit=${pipestatus[1]}"',
    "bash -c 'make | tee log; exit ${PIPESTATUS[0]}'",
    "cat > run.sh <<'EOF'\nmake | tee log\nexit ${PIPESTATUS[0]}\nEOF",
    'gh issue comment 238 --body "擋沒加引號的 \\$PIPESTATUS，改用 \\${pipestatus[1]}"',
  ]) assert.equal(usesPipestatus(command), false, command);
});

// #301：本機是 bash，`echo ====` 被擋三次；`echo "exit=${PIPESTATUS[0]}"` 被擋且建議改 `${pipestatus[1]}`，在 bash 只拿到空字串，正好是 #238 要避免的結果。
for (const [name, command] of [['EQUALS', 'echo ===='], ['NOMATCH', 'grep --include=*.md x .'], ['分支 pattern', 'git merge-base issue/193-* main'], ['PIPESTATUS', 'false | true; echo "exit=${PIPESTATUS[0]}"'], ['for 清單', 'for f in /no/such/dir-*/x; do echo $f; done']]) {
  test(`$SHELL 是 bash 時 ${name} 放行，是 zsh 時才擋`, () => {
    assert.equal(run({ tool_name: 'Bash', tool_input: { command } }, '/bin/bash').status, 0);
    assert.equal(run({ tool_name: 'Bash', tool_input: { command } }, '/bin/zsh').status, 2);
  });
}

// #360（#324 第 3 項）：雙引號裡的 `$( … )` 重設引號狀態，jq 程式字串裡的 `"` 不再被當成外層雙引號的結尾，`=\(.bucket)` 不算 EQUALS 字。
test('雙引號裡的 $( … ) 依 shell 規則重設引號狀態；命令替換裡沒加引號的 = 字照擋', () => {
  const jq = `echo "PR: $(jq -r '[.[]|"\\(.name)=\\(.bucket)"]|join(" ")' <<<"$s")"`;
  assert.deepEqual(equalsWords(jq), []);
  const allowed = bash(jq);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stderr, '');
  assert.deepEqual(equalsWords('echo "a $(echo "b $(printf "%s" "=x")") c"'), []);
  assert.deepEqual(equalsWords('echo "n=$((1 + 2))" ===='), ['====']);
  assert.deepEqual(equalsWords('echo "$(echo ===)"'), ['===']);
  assert.deepEqual(equalsWords('echo "`echo ==`"'), ['==']);
  assert.equal(bash('echo ====').status, 2);
});

// #408（investing#502 第 1 項，session 3b67e742 第 386、402 行）：zsh 把 `$c:e` 當成取副檔名修飾字，`git show $c:engine/…` 每圈印
// `fatal: ambiguous argument 'ngine/…'`，24 圈無效重放。沒加大括號的 `$name:` 後接修飾字字母時擋下，提示改寫 `${name}:`。
test('沒加大括號的 $name: 後接 zsh 修飾字字母時擋下，exit 2 並提示改寫 ${name}:', () => {
  const real = 'for c in $(git log --format=%h -12 -- engine/src/investing_engine/shared/proposal_safety.py); do git show $c:engine/src/investing_engine/shared/proposal_safety.py > /tmp/p-$c.py; done';
  const result = bash(real);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /修飾字/);
  assert.match(result.stderr, /`\$c:e`/);
  assert.match(result.stderr, /`\$\{c\}:engine\/src/);
  assert.deepEqual(modifierWords(real), ['$c:e']);
  assert.deepEqual(modifierWords('echo "$f:t" $1:h $dir:A'), ['$f:t', '$1:h', '$dir:A']);
});

test('加了大括號、單引號、跳脫、heredoc 內容、註解，或冒號後不是修飾字字母時放行', () => {
  for (const command of [
    'git show "${c}:engine/x.py"',
    'git show ${c}:engine/x.py',
    "git show '$c:engine/x.py'",
    'git show \\$c:engine/x.py',
    'echo $HOME:/usr/bin $host:8080 "$a:$b" $x:/y',
    'echo ${var:-default} ${var:e}',
    "cat <<'EOF'\ngit show $c:engine/x\nEOF\necho ok",
    'echo ok # git show $c:engine/x',
    'echo $c: done',
  ]) {
    assert.deepEqual(modifierWords(command), [], command);
    assert.equal(bash(command).status, 0, command);
  }
});

// #413 第 4 項：zsh 不把沒加引號的 `$VAR` 依空白切開（bash 會）。investing session 97ce22e7 jsonl 第 842 行
// `F="a.py b.py …"; uv run ruff check $F` 印 `E902 File name too long`；retro 03b2c41c 第 118 行 `node scripts/worktree-overlap.mjs --main develop $F`
// 把整串當一個檔名、什麼都沒印（靜默得到「無重疊」），for 迴圈也只跑一次。
test('含空白的 VAR="…" 之後沒加引號的 $VAR／${VAR}（含 for 清單）被擋下，exit 2 並提示陣列', () => {
  const real = 'F="scripts/data_impact.py docs/agents/issue-run.md"; node scripts/worktree-overlap.mjs --main develop $F; for f in $F; do echo "$f"; done';
  const result = bash(real);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /`\$F`/);
  assert.match(result.stderr, /\$\{F\[@\]\}/);
  assert.deepEqual(splitWords(real), ['$F']);
  assert.deepEqual(splitWords("F='a.py b.py'; uv run ruff check ${F}"), ['$F']);
  assert.deepEqual(splitWords('export FILES="a b"\nwc -l $FILES $(cat $FILES)'), ['$FILES']);
  assert.deepEqual(splitWords('A="x y"; B="1 2"; cmd $B $A'), ['$B', '$A']);
});

test('值沒有空白、雙引號裡、陣列、${=VAR}、[[ ]]、echo 的參數、單引號、heredoc 與先用後賦值時放行', () => {
  for (const command of [
    'F=a.py; ruff check $F',
    'F="a.py b.py"; ruff check "$F"',
    'F=(a.py b.py); ruff check "${F[@]}"',
    'F="a.py b.py"; ruff check ${=F}',
    'F="a b"; [[ -n $F ]] && echo ok',
    'MSG="hello world"; echo $MSG',
    "F=\"a b\"; echo 'cmd $F'",
    'F="a b"; cat <<EOF\n$F\nEOF',
    'ruff check $F; F="a b"',
    'F="a b"; F=c; ruff check $F',
    'F="a b"; ruff check \\$F',
    'F="a b"; x="$(ruff check "$F")"',
    // review 第 1 輪：賦值右邊、case 的對象、[ ]／test 的參數不切分也正確；前綴賦值 `F="a b" cmd $F` 的 $F 是舊值。
    'F="a b"; G=$F; ls $G',
    'F="a b"; export G=$F',
    'F="a b"; case $F in a*) :;; esac',
    'F="a b"; [ -n $F ] && test -n $F',
    'F="a b" ruff check $F',
  ]) {
    assert.deepEqual(splitWords(command), [], command);
    assert.equal(bash(command).status, 0, command);
  }
});

// #498 的 heredoc 反引號改由 claude-hook-git-bypass.mjs 的 heredocBacktickReason 攔（#939：兩支 hook 都攔，同一指令被拒兩次、改法不同）；
// 原本的案例搬到 claude-hook-git-bypass.test.mjs。這裡只確認 zsh-equals 不再報，heredoc 內容照舊放行。
// 新版判定把這類交給 git-bypass（#939）；底線是 #939 之前的版本，兩支都會擋，這是接受的代價。
test('未加引號的 heredoc 本文含反引號由底線擋下，其他 heredoc 內容照舊放行', () => {
  for (const command of [
    'cat > $S/axes-brief-r1.md <<EOF\n# 審查 brief\n\n- 沒有 session 時回 `_no_session`，不呼叫 `send`。\n- 判斷式是 `_taipei_day(asked_at) <= session`。\nEOF\necho ok',
    'cat <<-END\n\tsee `x`\n\tEND\necho ok',
  ]) {
    const result = bash(command);
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, /反引號[\s\S]*底線的舊版判定/);
  }
  const plain = bash('cat <<EOF\necho ===\nls *.nomatch\nEOF');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stderr, '');
});

test('底線是凍結的舊版原檔：不要改檔，也不要改這裡的雜湊', () => {
  for (const [file, blob] of [['zsh-equals.mjs', '28b857d2eb166e4f8f65a63ebdfcdad2ec8956d8'], ['lib/shell-quote.mjs', 'ea319a912fc6da653b7850a7303f98f52d20be2d']]) {
    const bytes = readFileSync(new URL(`./hook-floor/${file}`, import.meta.url));
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), blob, file);
  }
});

test('底線缺檔時拒絕，不放行', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'zsh-equals-floor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const missing of ['zsh-equals.mjs', 'lib/shell-quote.mjs', 'run.mjs']) {
    for (const file of ['claude-hook-zsh-equals.mjs', 'lib/shell-quote.mjs', 'hook-floor']) cpSync(join(dirname(HOOK), file), join(dir, file), { recursive: true });
    rmSync(join(dir, 'hook-floor', missing));
    const result = spawnHook('node', [join(dir, 'claude-hook-zsh-equals.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), encoding: 'utf8', env: { ...process.env, SHELL: '/bin/zsh' } });
    assert.equal(result.status, 2, missing);
    assert.match(result.stderr, /copy-templates/, missing);
  }
});

// investing retro 1206a（sessions 5d60f71c、c7bf20a3）：zsh 內建 `log` 蓋掉 /usr/bin/log，`log show … 2>/dev/null` 印空白，被當成「沒有相關紀錄」（#830）。
test('指令位置的裸 log 後接 show／stream 等子指令被擋下，exit 2 並說明改寫 /usr/bin/log', () => {
  const result = bash('log show --last 20m --style compact --predicate \'subsystem == "com.apple.TCC"\' 2>/dev/null | tail -14');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /`log show`/);
  assert.match(result.stderr, /\/usr\/bin\/log/);
  assert.match(result.stderr, /too many arguments/);
  assert.match(result.stderr, /2>\/dev\/null/);
  for (const [command, words] of [
    ['log show --last 20m --style compact --predicate \'subsystem == "com.apple.TCC"\' 2>/dev/null | tail -14', ['log show']],
    ['log show --start "2026-11-20 09:05:00" --end "2026-11-20 09:20:00" 2>&1 | head -60', ['log show']],
    ['x=$(log show --last 1m)', ['log show']],
    ['a && log stream', ['log stream']],
    ['echo hi; log show', ['log show']],
    ['echo "$(log show --last 1m)"', ['log show']],
    ['log collect; log stats; log config; log erase; log repack', ['log collect', 'log stats', 'log config', 'log erase', 'log repack']],
  ]) {
    assert.deepEqual(bareLogWords(command), words, command);
    assert.equal(bash(command).status, 2, command);
  }
});

test('引號、註解、heredoc 裡的 log show 與 git log、/usr/bin/log、sudo log、log 不接子指令放行', () => {
  for (const command of [
    "echo 'log show'",
    'git log --oneline',
    'git log show',
    '/usr/bin/log show --last 1m',
    'tail -f x.log',
    '# log show',
    "cat <<'EOF'\nlog show\nEOF",
    'cat <<EOF\nlog show\nEOF',
    'sudo log show',
    'log',
    'log --help',
    'log; show',
  ]) {
    assert.deepEqual(bareLogWords(command), [], command);
    assert.equal(bash(command).status, 0, command);
  }
});

// #687-1：切字迴圈不前進時 hook 會卡死（git-bypass aa37c4e）；每個解析指令的 export 與整支 hook 都以 shell 形狀語料跑過，必須在逾時內結束。
test('shell 形狀語料：每個解析指令的 export 與整支 hook 都在逾時內結束', async () => {
  const dir = mkdtempSync(join(realTmpdir(), 'zsh-equals-shapes-'));
  try {
    assert.deepEqual(unfinishedExports(new URL('./claude-hook-zsh-equals.mjs', import.meta.url), {
      equalsWords: [], nomatchWords: [], forGlobWords: [], argGlobWords: [], unmatchedForGlobs: [{ cwd: dir, home: dir }],
      unmatchedArgGlobs: [{ cwd: dir, home: dir }], modifierWords: [], splitWords: [], usesPipestatus: [], bareLogWords: [],
    }, { cwd: dir }), []);
    assert.deepEqual(await unfinishedHookRuns(HOOK, { cwd: dir, env: { ...process.env, SHELL: '/bin/zsh' } }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('極端輸入不當掉也不拖慢：自我加倍的變數、大量寫入 × 大量 glob（#1060）', t => {
  const home = forFixture(t);
  const opts = { cwd: home, home };
  const doubled = `a=xx; ${'a=$a$a; '.repeat(60)}echo x > $a; ls none-*`;
  assert.doesNotThrow(() => unmatchedArgGlobs(doubled, opts));
  const start = process.cpuUsage();
  unmatchedArgGlobs(`${Array.from({ length: 499 }, (_, i) => `echo > dir/f${i}.log; `).join('')}ls ${Array.from({ length: 3000 }, (_, i) => `none/x${i}-*`).join(' ')}`, opts);
  const { user, system } = process.cpuUsage(start);
  assert.ok(user + system < 10_000_000, `${user + system}`);
});
