// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { after, test } from 'node:test';
import './test/isolate-git-env.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hookCpu, linearShapes, spawnHook, unexpectedHookExits, unfinishedExports, unfinishedHookRuns } from './test/hook-timeout.mjs';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AMBIGUOUS_QUOTE, UNCERTAIN_SHAPE, UNPROVEN_HEREDOC, BUILTIN_BACKGROUND_ONLY, backgroundJobReason, bypassReason, chainedHandoff, chainedLongWaitReason, chainedNote, detachReason, exitGateReason, exitGateRewrite, foregroundReason, pipeStatusReason, heredocBacktickReason, probeFilterReason, scratchpadDir, segmentTracker, selfMatchLoopReason, symlinkedSedReason, wideGrepReason, slowGitGrepReason, writesFile } from './claude-hook-git-bypass.mjs';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = fileURLToPath(new URL('./claude-hook-git-bypass.mjs', import.meta.url));
// hook 在不是 git repo 的目錄執行：detachReason 會讀所在工作樹的 HEAD（#548），測試不能隨跑測試的 checkout（CI 是 detached HEAD）而變。
const outsideRepo = mkdtempSync(join(realTmpdir(), 'git-bypass-hook-'));
const hook = (input, args = []) => spawnHook('node', [script, ...args], { input, encoding: 'utf8', cwd: outsideRepo });
after(() => rmSync(outsideRepo, { recursive: true, force: true }));
// 整支 hook = 新版判定，放行後再跑凍結的底線（hook-floor/）；各 export 只是新版判定，斷言「export 回傳 null」不代表整支 hook 放行。
/** 把 hook 連同相依抄到 outsideRepo 底下，change 可以改掉底線的檔；回傳抄出來的 hook 路徑。 */
const hookCopy = (name, change) => {
  const dir = join(outsideRepo, name);
  for (const file of ['claude-hook-git-bypass.mjs', 'lib/shell-quote.mjs', 'hook-floor']) cpSync(join(dirname(script), file), join(dir, file), { recursive: true });
  change(join(dir, 'hook-floor'));
  return join(dir, 'claude-hook-git-bypass.mjs');
};
const stubFloor = code => floor => writeFileSync(join(floor, 'git-bypass.mjs'), code);
/** 底線換成讀完輸入就放行的替身：量新版判定自己的耗時用（底線對 100 KB 級的指令是平方成長，另有逾時上限的測試）。 */
const newRulesOnly = hookCopy('new-rules-only', stubFloor("import { readFileSync } from 'node:fs';\nreadFileSync(0, 'utf8');\n"));
// 專案以參數指定的長等待指令與要整份讀的指令（spec 是「script 名稱[ 旗標]」）。
const LONG_WAIT = ['job-watch.mjs', 'job-queue.mjs --wait'];
const WHOLE_OUTPUT = ['job-status.mjs --probe'];
const ARGS = ['--long-wait', 'job-watch.mjs', '--long-wait', 'job-queue.mjs --wait', '--whole-output', 'job-status.mjs --probe'];

test('bypassReason：攔下改寫 core.hooksPath、--no-verify 與 commit -n', () => {
  assert.equal(bypassReason('git -c core.hooksPath=/dev/null commit -qm x'), '改寫 core.hooksPath');
  assert.equal(bypassReason('cd wt && git config core.hooksPath /tmp/none'), '改寫 core.hooksPath');
  assert.equal(bypassReason('git -C wt -c "core.hooksPath=/dev/null" merge x'), '改寫 core.hooksPath');
  assert.equal(bypassReason('git config --local core.hooksPath .none'), '改寫 core.hooksPath');
  assert.equal(bypassReason('git commit --no-verify -m x'), '--no-verify');
  assert.equal(bypassReason('git push --no-verify origin x'), '--no-verify');
  assert.equal(bypassReason('git commit -nm x'), 'git commit -n');
});

test('bypassReason：一般 git 指令與內容裡的字樣不攔', () => {
  for (const command of ['git commit -qm "fix"', 'git merge --no-ff x -m "merge"', 'git log -n 3', 'git status --porcelain',
    'grep -rn "no-verify" scripts', 'git commit -am "x" && git log -n 1',
    // 曾經誤判：只是提到設定名稱的唯讀指令與字串。
    'grep -rn "core.hooksPath" scripts docs', 'git config core.hooksPath', 'git config --get core.hooksPath',
    'git config --unset core.hooksPath', `echo '{"tool_input":{"command":"git -c core.hooksPath=/dev/null status"}}' | node hook.mjs`,
  ]) assert.equal(bypassReason(command), null, command);
});

// 真實指令：retro spay2 0cd3fdeb#3（jsonl 698）。唯讀查詢的輸出重導不是設定值；真的寫入照攔。
test('bypassReason：shell 重導不算 core.hooksPath 的值', () => {
  for (const command of ['git config core.hooksPath >/dev/null', 'git config core.hooksPath >/dev/null; git add -A && git commit -qm x',
    'git config core.hooksPath 2>/dev/null', 'git config core.hooksPath >> /tmp/log 2>&1', 'git config core.hooksPath &>/dev/null || echo none',
    'git config --get core.hooksPath']) assert.equal(bypassReason(command), null, command);
  for (const command of ['git config core.hooksPath /dev/null', 'git config core.hooksPath /dev/null >/dev/null 2>&1',
    'git config core.hooksPath >/dev/null /tmp/none', 'git config core.hooksPath .none 2>&1']) assert.equal(bypassReason(command), '改寫 core.hooksPath', command);
  const status = command => hook(JSON.stringify({ tool_input: { command } })).status;
  assert.equal(status('git config core.hooksPath >/dev/null'), 0);
  assert.equal(status('git config --get core.hooksPath'), 0);
  assert.equal(status('git config core.hooksPath /dev/null'), 2);
});

// 真實指令：retro spay2 8eaa8b41#4，驗收文字與 hook 的 JSON 測試輸入都只是提到旗標，沒有執行 git commit。
test('bypassReason：成對引號內的文字不算指令', () => {
  for (const command of [
    "node scripts/orca-session-send.mjs term_x --prompt '驗收：git commit --no-verify -m x 應被拒'",
    'node scripts/orca-session-send.mjs term_x --prompt "驗收：git -c core.hooksPath=/dev/null commit 應被拒"',
    `printf '{"tool_input":{"command":"git commit --no-verify -m x"}}' | node scripts/claude-hook-git-bypass.mjs`,
    'git commit -m "docs: 說明 git push --no-verify 為何被拒"',
    'git commit -m "feat: 加上 -n 選項"',
    `echo "don't run git commit --no-verify"`,
    `git commit -m "$(cat <<'EOF'\nfix: 拒絕 git commit --no-verify，that's it\nEOF\n)"`,
    "cat > note.md <<'EOF'\ngit commit --no-verify 會被拒\nEOF",
    "grep -e 'git commit --no-verify' docs/a.md",
    "node scripts/issue-create.mjs --body-file - <<'EOF'\ngit commit --no-verify 會被拒\nEOF",
    '# 註解提到 git commit --no-verify\ngit status',
  ]) assert.equal(bypassReason(command), null, command);
});

test('bypassReason：引號不掩蓋真正的繞過', () => {
  for (const [command, reason] of [
    ['git commit -m "fix: x" --no-verify', '--no-verify'],
    ['git commit -m "a; b" --no-verify', '--no-verify'],
    ['git commit "--no-verify" -m x', '--no-verify'],
    ["git commit -m 'x y' -n", 'git commit -n'],
    ['git -c "core.hooksPath=/tmp/a b" commit -m x', '改寫 core.hooksPath'],
    ['git config core.hooksPath "/tmp/a b"', '改寫 core.hooksPath'],
    ['git config core.hooksPath ""', '改寫 core.hooksPath'],
    // 引號內是會被執行的指令
    ["bash -c 'git commit --no-verify -m x'", '--no-verify'],
    ['sh -c "cd wt && git push --no-verify origin x"', '--no-verify'],
    ["bash -lc 'git -c core.hooksPath=/dev/null commit -m x'", '改寫 core.hooksPath'],
    ['sudo bash -c "git commit -m \\"a b\\" --no-verify"', '--no-verify'],
    [`bash -c "sh -c 'git commit --no-verify'"`, '--no-verify'],
    ["flock -w 10 /tmp/l -c 'git push --no-verify'", '--no-verify'],
    ['eval "git commit --no-verify"', '--no-verify'],
    ["ssh host 'git push --no-verify'", '--no-verify'],
    ["echo 'git commit --no-verify' | bash", '--no-verify'],
    ["bash <<< 'git commit --no-verify'", '--no-verify'],
    ["bash <<'EOF'\ngit commit --no-verify\nEOF", '--no-verify'],
    ["cat <<'EOF' | sh\ngit commit --no-verify\nEOF", '--no-verify'],
    ["python3 - <<'EOF'\nos.system('cd x && git commit --no-verify')\nEOF", '--no-verify'],
    ["ssh host <<'EOF'\ngit push --no-verify\nEOF", '--no-verify'],
    [`python3 -c "import os; os.system('git commit --no-verify')"`, '--no-verify'],
    [`node -e "execSync('cd x && git commit --no-verify')"`, '--no-verify'],
    // 雙引號內的 command substitution 會執行
    ['echo "結果 $(git commit --no-verify -m x)"', '--no-verify'],
    ['echo "結果 `git commit --no-verify -m x`"', '--no-verify'],
    ['echo `git commit --no-verify -m x`', '--no-verify'],
    // 引號以外的撇號不能吃掉後面的真實指令
    ["# don't\ngit commit --no-verify # it's", '--no-verify'],
    ["cat <<EOF\ndon't\nEOF\ngit commit --no-verify # it's", '--no-verify'],
    ["echo don\\'t; git commit --no-verify; echo it\\'s", '--no-verify'],
    // 引號不成對：其餘原樣比對，寧可攔
    ['echo "x; git commit --no-verify', '--no-verify'],
  ]) assert.equal(bypassReason(command), reason, command);
});

// #339：`-n`／`--no-verify` 只在同一行、subcommand 剛好是 commit 時算；`[^;&|]*` 曾跨過換行，`\bcommit\b` 曾命中 commit-tree。
test('bypassReason：commit-tree 與下一行別的指令的 -n 不接成 git commit -n', () => {
  for (const command of [
    'git commit-tree "$(git write-tree)" -p "$base" -m x\nzsh -n g.zsh',
    'git commit-tree x -p b\nzsh -n g',
    'git commit-graph write --reachable\nsed -n 1p f',
    'git commit -qm x\nzsh -n g.zsh',
    'git commit -qm x\nnode scripts/x.mjs --no-verify-links',
    'git commit -qm x\ncurl --no-verify https://x',
    // investing coordinator 66e552ea jsonl 2266（本單原指令）：heredoc 寫 gate 腳本，再 zsh -n 檢查。
    `cat > .scratch/pilot/gates/G50.zsh <<'EOF'\nbase=$(git rev-parse HEAD)\nnew=$(git commit-tree "$(git write-tree)" -p "$base" -m "$SUBJECT")\nEOF\nzsh -n .scratch/pilot/gates/G50.zsh && echo ok`,
    // investing retro 1121a：直譯器 here-doc 的測試程式，git 是 Python 函式、-n 在別行。
    `python3 - <<'E'\ndef git(path, *a): subprocess.run(("git", "-C", path, *a), check=True)\ngit(path, "commit", "-q", "--allow-empty", "-m", "work")\nout = subprocess.run(["sed", "-n", "1p", "f"]).stdout\nprint("a\\nb")\nE`,
    // investing retro 1121a：heredoc 寫 retro 內文，敘述 git 改名、重設分支。
    "cat > .scratch/retro.md <<'EOF'\n- git branch -m 改名後 commit 被擋\n- 再 git reset -n 試一次\nEOF",
  ]) assert.equal(bypassReason(command), null, command);
});

// #564（investing retro 1123d，session c7744e1d）：直譯器 here-doc 本文接成一行後，`git(` 函式、敘述文字裡的 git、別處的 commit 與 -n 被接成 git commit -n。
test('bypassReason：直譯器程式碼裡不是指令開頭的 git 不算（#564）', () => {
  for (const command of [
    `python3 - <<'EOF'\nfrom pathlib import Path\ndef git(root, *args, ok=(0,)):\n    return run(["git", "-C", root, *args])\nshown = git(root, "show", f"{ref}:a.md", ok=(0, 128))\n# commit 前先改文字，-n 不用\nEOF`,
    `python3 - <<'EOF'\nsrc = "拒絕：指令以 git commit -n 繞過 git hook。整合分支 guard 與 push gate 都在 hook 內"\nPath("retro.md").write_text(src)\nEOF`,
    `node - <<'EOF'\nconst note = 'hook 擋下 git commit -n 的寫法';\nEOF`,
    `python3 -c "print('拒絕：指令以 git commit -n 繞過 git hook')"`,
  ]) assert.equal(bypassReason(command), null, command);
  // 字串開頭或 shell 分隔符之後的 git 仍是指令
  for (const [command, reason] of [
    ["python3 - <<'EOF'\nimport os\nos.system('cd x; git commit -n -m x')\nEOF", 'git commit -n'],
    ["python3 - <<'EOF'\nos.system(\"x=$(git commit -n -m x)\")\nEOF", 'git commit -n'],
    [`python3 -c "import os; os.system('git commit -n -m x')"`, 'git commit -n'],
  ]) assert.equal(bypassReason(command), reason, command);
});

// #972（investing retro-candidates #1020）：直譯器程式碼接成一行後，一個字串裡 `&& git status` 的 git 跨過收尾引號，
// 和另一個字串（下一個 list 元素）裡的 `--no-verify` 湊成 `git … --no-verify`。git 指令只延伸到它所在字串的收尾引號。
test('bypassReason：直譯器字串裡的 git 指令不跨到下一個字串（#972）', () => {
  for (const command of [
    // 本單最小形狀（investing session 854e14c2 jsonl 611 縮減）
    `uv run python - <<'EOF'\n        "echo $'it\\\\\\\\'s' && git status",\n        "echo $'git push --no-verify'",\nEOF`,
    // 去掉 $' 的同形
    `python - <<'EOF'\n"echo hi && git status",\n"echo git push --no-verify",\nEOF`,
    `node - <<'EOF'\nconst cases = ['echo hi && git status', 'echo git push --no-verify'];\nEOF`,
    `python3 - <<'EOF'\ncases = [('cd x; git commit -m x', 0), ('echo -n hi', 1)]\nEOF`,
    `python3 -c 'cases = ["echo hi && git status", "echo git push --no-verify"]'`,
    // 切點只截斷 -n／--no-verify，core.hooksPath 的 --get 照舊跨行看
    `python3 -c 'cases = ["cd x && git config core.hooksPath x", "--get"]'`,
    // 字串在 tuple、dict 尾端：收尾引號後接 `)`、`}` 再接 `,`（#972 review）
    `python3 - <<'EOF'\ncases = [(0, "echo hi && git status"), (1, "echo git push --no-verify")]\nEOF`,
    `python3 - <<'EOF'\ncases = [{"c": "echo hi && git status"}, {"c": "echo git push --no-verify"}]\nEOF`,
  ]) assert.equal(bypassReason(command), null, command);
  for (const [command, reason] of [
    ["python3 - <<'EOF'\nos.system('cd x && git commit --no-verify')\nEOF", '--no-verify'],
    // 同一內文移出 heredoc、當成真指令
    ['echo hi && git push --no-verify', '--no-verify'],
    // heredoc 結束後同一呼叫裡的真指令
    ["cat <<'EOF'\nx\nEOF\ngit push --no-verify", '--no-verify'],
    ["python - <<'EOF'\n\"echo hi && git status\",\nEOF\ngit push --no-verify", '--no-verify'],
    ["bash <<'EOF'\ngit push --no-verify\nEOF", '--no-verify'],
    // 字串剛好是 git 的 argv 串列仍跨元素比對
    ["python3 -c \"subprocess.run(['git', 'commit',\n  '--no-verify'])\"", '--no-verify'],
    // 以 git 開頭的字串（commit 訊息）不切斷前面 argv 元素起的指令
    ["python3 -c \"subprocess.run(['git', 'commit', '-m', 'git is cool', '--no-verify'])\"", '--no-verify'],
    ["python3 -c \"subprocess.run(['git', 'commit', '-m', '$(git log -1)', '--no-verify'])\"", '--no-verify'],
    // 重導的 `>&`、`>|` 不是分隔符
    ["python3 -c \"subprocess.run(['git', 'commit', '-m', 'note >& git status', '--no-verify'])\"", '--no-verify'],
    // 相鄰字串與 `+`、`.` 串接成同一個值
    ["python3 - <<'EOF'\nos.system('cd x && git commit' ' --no-verify')\nEOF", '--no-verify'],
    ["node -e \"execSync('cd x && git commit ' + '--no-verify')\"", '--no-verify'],
    ["perl -e \"system('cd x && git commit ' . '--no-verify')\"", '--no-verify'],
    // join 的參數或後接 .join 的 list 組成同一條指令，不切
    ["python3 - <<'EOF'\nos.system(' '.join(['cd x && git commit', ' --no-verify']))\nEOF", '--no-verify'],
    ["python3 -c \"os.system(' '.join(['cd x && git commit', '--no-verify']))\"", '--no-verify'],
    ["node -e \"execSync(['cd x && git commit', '--no-verify'].join(' '))\"", '--no-verify'],
    ["perl -e \"system(join(' ', 'cd x && git commit', '--no-verify'))\"", '--no-verify'],
    // 呼叫收尾後還串接（`) +`、`).`）時不切
    ["node -e \"execSync(f('cd x && git commit') + ' --no-verify')\"", '--no-verify'],
    ["python3 - <<'EOF'\nos.system(('cd x && git commit') + ' --no-verify')\nEOF", '--no-verify'],
    // 字串內的跳脫引號不結束字串
    ["python3 - <<'EOF'\nos.system(\"cd x && git commit -m \\\"a\\\" --no-verify\")\nEOF", '--no-verify'],
  ]) assert.equal(bypassReason(command), reason, command);
});

// #972 review：字串收窄只作用在 -n／--no-verify 兩條，core.hooksPath 兩條的攔法與放行和收窄前相同。
test('bypassReason：直譯器字串的收窄不改變 core.hooksPath 的判定（#972）', () => {
  // 唯讀查詢：收窄插入的換行會讓 REDIRECT 提早停在 `>`，留下 `]` 被當成設定值
  for (const command of [
    `python3 - <<'EOF'\ncases = ["echo hi && git config core.hooksPath > /dev/null"]\nEOF`,
  ]) assert.equal(bypassReason(command), null, command);
  for (const command of [
    `python3 - <<'EOF'\nos.system('cd x && git config core.hooksPath /dev/null')\nEOF`,
    `python3 - <<'EOF'\ncases = ["echo hi && git config core.hooksPath /dev/null"]\nEOF`,
    `python3 -c 'os.system("cd x && git -c core.hooksPath=/dev/null commit -m x")'`,
  ]) assert.equal(bypassReason(command), '改寫 core.hooksPath', command);
});

// #972 review：收窄的切點每個都重切整份文字時，16,000 個字串的 heredoc 讓整支 hook 逾時（base 約 131 ms）。
test('hook：大量字串的直譯器 heredoc 在逾時內放行（#972）', () => {
  for (const item of ['"echo hi && git status",', '("echo hi && git status", 1),']) {
    const body = Array.from({ length: 16_000 }, () => `    ${item}`).join('\n');
    const command = `python3 - <<'EOF'\ncases = [\n${body}\n]\nEOF`;
    const started = Date.now();
    assert.equal(hook(JSON.stringify({ tool_input: { command } })).status, 0, item);
    assert.ok(Date.now() - started < 5_000, `${item} took ${Date.now() - started} ms`);
  }
});

test('bypassReason：同一個指令的 -n／--no-verify 照攔，含多行訊息與行尾接續', () => {
  for (const [command, reason] of [
    ['git commit -n -m x', 'git commit -n'],
    ['git commit --no-verify -m x', '--no-verify'],
    ['git -c core.hooksPath=/dev/null commit', '改寫 core.hooksPath'],
    ['git commit -am x -n', 'git commit -n'],
    ['git -C wt commit -n -m x', 'git commit -n'],
    ['git commit-tree x -p b\ngit commit -n -m x', 'git commit -n'],
    // 引號內的換行是訊息的一部分，不切斷指令
    ['git commit -m "a\nb" -n', 'git commit -n'],
    ['git commit -m "a\nb" --no-verify', '--no-verify'],
    // 行尾反斜線接續仍是同一個指令
    ['git commit -m x \\\n  -n', 'git commit -n'],
    ['git commit -m x \\\n  --no-verify', '--no-verify'],
    // 被執行的 here-doc 與直譯器字串裡的多行訊息（#339 PR review）
    ["bash <<'E'\ngit commit -m \"a\nb\" -n\nE", 'git commit -n'],
    ["bash <<'E'\ngit commit -m 'a\nb' --no-verify\nE", '--no-verify'],
    ["cat <<'E' | sh\ngit commit -m 'a\nb' -n\nE", 'git commit -n'],
    [`python3 -c "import os; os.system('''git commit -m 'a\nb' -n''')"`, 'git commit -n'],
    [`python3 -c 'import subprocess; subprocess.run(\"\"\"git commit -m "a\nb" -n\"\"\", shell=True)'`, 'git commit -n'],
    ["node -e \"require('child_process').execSync(\\`git commit -m 'a\nb' -n\\`)\"", 'git commit -n'],
    ["python3 - <<'E'\nos.system('''cd x && git commit -m 'a\nb' --no-verify''')\nE", '--no-verify'],
    // 直譯器的 argv 串列跨行
    ["python3 -c \"\nimport subprocess\nsubprocess.run([\n  'git', 'commit',\n  '-n', '-m', 'x',\n])\n\"", 'git commit -n'],
    ["perl -e 'system(\"git\", \"commit\",\n \"-n\")'", 'git commit -n'],
  ]) assert.equal(bypassReason(command), reason, command);
});

test('hook：命中時 exit 2 並說明，未命中時 exit 0 無輸出，輸入不合法時 exit 2', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: 'git -c core.hooksPath=/dev/null commit -m x' } }));
  assert.equal(denied.status, 2); assert.match(denied.stderr, /繞過 git hook/);
  const allowed = hook(JSON.stringify({ tool_input: { command: 'git commit -m x' } }));
  assert.equal(allowed.status, 0); assert.equal(allowed.stdout + allowed.stderr, '');
  for (const input of ['not json', '', JSON.stringify({ tool_input: { command: 5 } })]) {
    const broken = hook(input);
    assert.equal(broken.status, 2, input);
    assert.match(broken.stderr, /讀不懂輸入/);
  }
});

test('backgroundJobReason：以 shell & 背景化 job-watch／job-queue --wait 時攔下', () => {
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs --pilot --exit-on-finish > /tmp/w.log 2>&1 &', LONG_WAIT), 'job-watch.mjs');
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs --pilot & echo started', LONG_WAIT), 'job-watch.mjs');
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs&', LONG_WAIT), 'job-watch.mjs');
  assert.equal(backgroundJobReason('node scripts/job-queue.mjs --wait /var/tmp/batch-x/w1 >out 2>&1 &', LONG_WAIT), 'job-queue.mjs --wait');
  assert.equal(backgroundJobReason('cd wt && node /m/scripts/job-queue.mjs --wait /r & sleep 1', LONG_WAIT), 'job-queue.mjs --wait');
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs && echo done &', LONG_WAIT), 'job-watch.mjs');
});

test('backgroundJobReason：前景執行、&&、重導向與其他指令不攔', () => {
  for (const command of ['node scripts/job-watch.mjs --pilot --exit-on-finish', 'node scripts/job-watch.mjs > log 2>&1',
    'node scripts/job-watch.mjs &>log', 'node scripts/job-watch.mjs |& tee log', 'node scripts/job-watch.mjs && echo done',
    'node scripts/job-queue.mjs --wait /r 2>&1 | tail -3', 'node scripts/job-queue.mjs --wait-status /r &',
    'node scripts/job-queue.mjs --artifacts-root /r --detach &', 'node scripts/job-watch.mjs; sleep 5 &',
    'sleep 5 & node scripts/job-watch.mjs', 'git log -n 3 &',
  ]) assert.equal(backgroundJobReason(command, LONG_WAIT), null, command);
});

test('hook：背景化長等待指令時 exit 2 並指向 run_in_background', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: 'node scripts/job-watch.mjs --pilot > w.log 2>&1 &' } }), ARGS);
  assert.equal(denied.status, 2); assert.match(denied.stderr, /run_in_background/); assert.match(denied.stderr, /job-watch\.mjs/);
  const allowed = hook(JSON.stringify({ tool_input: { command: 'node scripts/job-watch.mjs --pilot' } }), ARGS);
  // 沒帶 --long-wait 時不攔背景化。
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'node scripts/job-watch.mjs --pilot > w.log 2>&1 &' } })).status, 0);
  assert.equal(allowed.status, 0); assert.equal(allowed.stdout + allowed.stderr, '');
});

test('probeFilterReason：--whole-output 指令以管線接 grep／head／tail 時攔下', () => {
  assert.equal(probeFilterReason('node scripts/job-status.mjs --probe | grep -E "^(STAGEABLE|STALE|GATED|INPUTS)"', WHOLE_OUTPUT), 'grep');
  assert.equal(probeFilterReason('node scripts/job-status.mjs --probe 2>&1 | head -40', WHOLE_OUTPUT), 'head');
  assert.equal(probeFilterReason('cd /m && node /m/scripts/job-status.mjs --probe |& tail -5', WHOLE_OUTPUT), 'tail');
  assert.equal(probeFilterReason('node scripts/job-status.mjs --probe | tee /tmp/p | grep STALE', WHOLE_OUTPUT), 'grep');
  assert.equal(probeFilterReason('node scripts/job-status.mjs --probe | /usr/bin/egrep X', WHOLE_OUTPUT), 'egrep');
});

// 真實指令：retro spay2 c96f4bce#4，probe 長行後面正是要執行的指令，cut 會截掉。
test('probeFilterReason：--whole-output 指令以管線接 cut 時攔下', () => {
  assert.equal(probeFilterReason('node scripts/pilot-status.mjs --probe | cut -c1-900', ['pilot-status.mjs --probe']), 'cut');
  assert.equal(probeFilterReason('node scripts/job-status.mjs --probe 2>&1 | /usr/bin/cut -c1-700', WHOLE_OUTPUT), 'cut');
  const denied = hook(JSON.stringify({ tool_input: { command: 'node scripts/job-status.mjs --probe 2>&1 | cut -c1-900' } }), ARGS);
  assert.equal(denied.status, 2); assert.match(denied.stderr, /以 cut 過濾/);
});

test('probeFilterReason：整份讀、其他旗標與其他指令不攔', () => {
  for (const command of ['node scripts/job-status.mjs --probe', 'node scripts/job-status.mjs --probe 2>&1',
    'node scripts/job-status.mjs --probe > /tmp/p.txt', 'node scripts/job-status.mjs --coordinator | grep ACTIVE',
    'node scripts/job-status.mjs | head -3', 'node scripts/job-status.mjs --probe; git log | head -3',
    'node scripts/job-status.mjs --probe && grep -n x f', 'grep -n "job-status.mjs --probe | grep" docs/x.md',
  ]) assert.equal(probeFilterReason(command, WHOLE_OUTPUT), null, command);
});

test('hook：probe 被過濾時 exit 2，說明要整份讀', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: 'node scripts/job-status.mjs --probe | grep STALE' } }), ARGS);
  assert.equal(denied.status, 2); assert.match(denied.stderr, /整份讀/); assert.match(denied.stderr, /grep/); assert.match(denied.stderr, /單獨/);
  const allowed = hook(JSON.stringify({ tool_input: { command: 'node scripts/job-status.mjs --probe' } }), ARGS);
  // 沒帶 --whole-output 時不攔過濾。
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'node scripts/job-status.mjs --probe | grep STALE' } })).status, 0);
  assert.equal(allowed.status, 0); assert.equal(allowed.stdout + allowed.stderr, '');
});

test('hook 參數：旗標後面緊接另一個旗標時不當成 spec', () => {
  const input = cmd => JSON.stringify({ tool_input: { command: cmd } });
  const args = ['--long-wait', '--whole-output', 'job-watch.mjs'];
  assert.equal(hook(input('node x.mjs --whole-output &'), args).status, 0);
  const denied = hook(input('node scripts/job-watch.mjs | grep x'), args);
  assert.equal(denied.status, 2); assert.match(denied.stderr, /job-watch\.mjs 的輸出以 grep 過濾/);
});

const GATES = ['check-contracts.sh', 'fix-land.mjs', 'batch-land.mjs', 'close-issue.mjs', 'land.mjs'];

// 真實指令：retro spay2 b949589b#1，兩次都通知 exit 0，輸出卻是失敗（`STOP merge exit 9 HELD`）。
test('exitGateReason：長跑 gate 接 grep／head／tail 時攔下', () => {
  assert.deepEqual(exitGateReason('node scripts/fix-land.mjs user/feature-ron-fix-tab-state 2>&1 | tail -12 | cut -c1-260', GATES), { script: 'fix-land.mjs', filter: 'tail' });
  assert.deepEqual(exitGateReason('bash scripts/check-contracts.sh 2>&1 | tail -15', GATES), { script: 'check-contracts.sh', filter: 'tail' });
  assert.deepEqual(exitGateReason('cd /m && FOO=1 node /m/scripts/land.mjs x | head -3', GATES), { script: 'land.mjs', filter: 'head' });
  assert.deepEqual(exitGateReason('X=$(node scripts/batch-land.mjs c |& grep -c LANDED)', GATES), { script: 'batch-land.mjs', filter: 'grep' });
  assert.deepEqual(exitGateReason('scripts/check-contracts.sh | tee /tmp/x | rg FAIL', GATES), { script: 'check-contracts.sh', filter: 'rg' });
  assert.deepEqual(exitGateReason('bash scripts/check-contracts.sh 2>&1 | cut -c1-200', GATES), { script: 'check-contracts.sh', filter: 'cut' });
});

test('exitGateReason：沒執行 gate、結果看得到 exit code、未指定時不攔', () => {
  for (const command of ['cat scripts/fix-land.mjs | head -3', 'git log -- scripts/fix-land.mjs | head', 'sed -n 1,5p scripts/check-contracts.sh | tail -2',
    'grep -n "fix-land.mjs | tail" docs/a.md', 'node --test scripts/fix-land.test.mjs | tail -5', 'node scripts/fix-land.mjs x > f 2>&1; rc=$?; tail -n 20 f; exit $rc',
    'node scripts/fix-land.mjs x; git log | head -3', 'set -o pipefail; bash scripts/check-contracts.sh 2>&1 | tail -15']) assert.equal(exitGateReason(command, GATES), null, command);
  assert.equal(exitGateReason('node scripts/batch-land.mjs c | tail -1', ['land.mjs']), null, 'land.mjs 不比到 batch-land.mjs');
  assert.equal(exitGateReason('node scripts/fix-land.mjs x | tail -1'), null);
});

test('exitGateReason：引號內與跳脫的 `|` 不是分隔，grep 的搜尋字樣不算執行 gate', () => {
  // retro spay2 4799d53c#6：ps 查行程的樣式含 gate 名稱，後面還接管線。
  for (const command of ["ps -eo pid,ppid,etimes,cmd | grep -E 'check-before-push|batch-land|batch-merge.mjs tooling|check-contracts.sh|push-pinned'",
    "ps -eo pid,ppid,etimes,cmd | grep -E 'check-before-push|batch-land|check-contracts.sh|push-pinned' | grep -v grep | cut -c1-150"]) assert.equal(exitGateReason(command, ['check-contracts.sh']), null, command);
  // retro spay2 1d552915#3：雙引號內的 `\|` 是 grep 的 alternation。
  for (const command of [String.raw`grep -n "fix\|land.mjs" docs/agents/issue-run.md | cut -c1-200 | head -12`,
    String.raw`grep -n fix\|land.mjs docs/agents/issue-run.md | cut -c1-200`,
    "grep -n 'fix|land.mjs' docs/agents/issue-run.md | cut -c1-200"]) assert.equal(exitGateReason(command, ['land.mjs']), null, command);
  // 字串裡的 pipefail 不算開了 pipefail。
  assert.deepEqual(exitGateReason('echo "pipefail on"; node scripts/land.mjs 12 | tail -1', ['land.mjs']), { script: 'land.mjs', filter: 'tail' });
});

test('exitGateReason：命令位置的 gate 仍攔下，含引號內真的會執行的', () => {
  assert.deepEqual(exitGateReason('bash scripts/check-contracts.sh | tail', ['check-contracts.sh']), { script: 'check-contracts.sh', filter: 'tail' });
  assert.deepEqual(exitGateReason('node scripts/land.mjs 12 | cut -c1-200', ['land.mjs']), { script: 'land.mjs', filter: 'cut' });
  assert.deepEqual(exitGateReason('node "scripts/land.mjs" 12 | cut -c1-200', ['land.mjs']), { script: 'land.mjs', filter: 'cut' });
  assert.deepEqual(exitGateReason('X="$(node scripts/land.mjs 12 | tail -1)"', ['land.mjs']), { script: 'land.mjs', filter: 'tail' });
  assert.deepEqual(exitGateReason("bash -c 'node scripts/land.mjs 12 | cut -c1-200'", ['land.mjs']), { script: 'land.mjs', filter: 'cut' });
});

test('hook：--exit-gate 命中時 exit 2 並給改法，沒帶參數不攔', () => {
  const input = JSON.stringify({ tool_input: { command: 'bash scripts/check-contracts.sh 2>&1 | tail -15' } });
  const denied = hook(input, ['--exit-gate', 'check-contracts.sh']);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /rc=\$\?/);
  assert.equal(hook(input).status, 0);
});

// 真實指令：retro spay2 6d21b9cc#3。同一個 session 這條 for 迴圈通過，下一條沒包迴圈的才被拒。
test('exitGateReason：迴圈、條件與群組內的 gate 接過濾也攔下', () => {
  const gates = ['followups.mjs'];
  const denied = { script: 'followups.mjs', filter: 'tail' };
  for (const command of ['for n in 1; do node scripts/followups.mjs adopt $n b 2>&1 | tail -1; done',
    'for n in 1\ndo\n  node scripts/followups.mjs adopt $n b | tail -1\ndone',
    'if true; then node scripts/followups.mjs done 1 x | tail -1; fi',
    'if false; then :; else node scripts/followups.mjs done 1 x | tail -1; fi',
    'if node scripts/followups.mjs done 1 x | tail -1; then :; fi',
    'while node scripts/followups.mjs done 1 x | tail -1; do :; done',
    '{ node scripts/followups.mjs done 1 x | tail -1; }',
    '( node scripts/followups.mjs done 1 x | tail -1 )',
    '! node scripts/followups.mjs done 1 x | tail -1',
  ]) assert.deepEqual(exitGateReason(command, gates), denied, command);
  // 只是字樣：do、then 後面不是執行 gate。
  for (const command of ['for f in scripts/followups.mjs; do cat $f | tail -1; done', 'if true; then cat scripts/followups.mjs | tail -1; fi',
    'echo do node scripts/followups.mjs done 1 x | tail -1']) assert.equal(exitGateReason(command, gates), null, command);
});

// 真實指令：retro spay2 4a22bbe7#3（jsonl 678、838），都只印資料，拒絕訊息的理由不成立。
test('exitGateReason：唯讀形式放行，同一支 script 的寫入形式仍攔下', () => {
  const gates = ['followups.mjs', 'issue-create.mjs'];
  for (const command of ['node scripts/followups.mjs list --observation | cut -c1-60', 'node scripts/followups.mjs list | tail -3',
    'node scripts/issue-create.mjs --template | head', 'node scripts/issue-create.mjs --template --sql | head -40',
    'for k in a; do node scripts/followups.mjs list | grep x; done']) assert.equal(exitGateReason(command, gates), null, command);
  for (const [command, script, filter] of [['node scripts/followups.mjs done 1 x | tail -1', 'followups.mjs', 'tail'],
    ['node scripts/followups.mjs add "#1" list | tail -1', 'followups.mjs', 'tail'],
    ['node scripts/issue-create.mjs --title x --description-file f | head', 'issue-create.mjs', 'head'],
    // issue-create.mjs 只認第一個參數是 --template，排在後面的 --template 不是唯讀形式。
    ['node scripts/issue-create.mjs --title x --template | head', 'issue-create.mjs', 'head'],
    // 前面的唯讀形式不掩蓋同一條指令後面真正的 gate。
    ['node scripts/followups.mjs list | cut -c1-60; node scripts/followups.mjs done 1 x | tail -1', 'followups.mjs', 'tail'],
    // 唯讀形式的豁免不蓋過同一條管線後面的 gate（retro spay2 1104c 的 code review）。
    ['node scripts/followups.mjs list | xargs -n1 node scripts/followups.mjs done | tail -1', 'followups.mjs', 'tail'],
  ]) assert.deepEqual(exitGateReason(command, gates), { script, filter }, command);
});

test('hook：以 --exit-gate 的現行參數執行，迴圈內的 gate 與唯讀形式各得其所', () => {
  const args = ['--exit-gate', 'followups.mjs', '--exit-gate', 'issue-create.mjs'];
  const status = command => hook(JSON.stringify({ tool_input: { command } }), args).status;
  assert.equal(status('for n in 1; do node scripts/followups.mjs adopt $n b 2>&1 | tail -1; done'), 2);
  assert.equal(status('node scripts/followups.mjs done 1 x | tail -1'), 2);
  assert.equal(status('node scripts/issue-create.mjs --title x | head'), 2);
  assert.equal(status('node scripts/followups.mjs list --observation | cut -c1-60'), 0);
  assert.equal(status('node scripts/issue-create.mjs --template x | head'), 0);
  // 真實指令：retro spay2 2dc186b1#4（jsonl 450 被拒、360 放行）。--help 只印用法；排在寫入參數後面的不算。
  assert.equal(status('node scripts/issue-create.mjs --help 2>&1 | head -5'), 0);
  assert.equal(status('node scripts/issue-create.mjs --template --parent 999 2>&1 | head -60'), 0);
  assert.equal(status('node scripts/followups.mjs --help | head -5'), 0);
  // 真實指令：retro spay2 2df91b24#3（jsonl 1719，舊碼 rc=2）。不帶參數只印用法、不寫入；帶子命令的照攔。
  assert.equal(status('node scripts/followups.mjs 2>&1 | head -20'), 0);
  assert.equal(status('node scripts/followups.mjs | grep -i add'), 0);
  assert.equal(status('node scripts/followups.mjs done 754 x 2>&1 | head -20'), 2);
  assert.equal(status('node scripts/issue-create.mjs --title x --help | head'), 2);
});

// 真實指令：retro spay2 f5d852cf#7。drain、diff 與交接串在一個 Bash 呼叫，`DIFFERENT 1` 印出時已 HANDED_OFF，交接內容漏了最新結果。
const HANDOFF_CHAIN = `cd /home/ron/code/spay2 && node scripts/pilot-status.mjs --drain --apply --reap; node scripts/candidate-product-diff.mjs d0e4a4c12 c133a9fa2 | tail -n 4 | cut -c1-250; R='接手先做：依序 stage batch-i758'; node scripts/pilot-handoff.mjs --session s --pid 1 --reason "$R"`;

test('chainedHandoff：pilot-handoff.mjs 與其他指令串接時攔下', () => {
  for (const command of [HANDOFF_CHAIN, 'node scripts/pilot-status.mjs --drain; node scripts/pilot-handoff.mjs --reason r',
    'node scripts/pilot-status.mjs --drain && node scripts/pilot-handoff.mjs --reason r',
    'node scripts/pilot-status.mjs --drain || node scripts/pilot-handoff.mjs --reason r',
    'node scripts/pilot-status.mjs --drain\nnode scripts/pilot-handoff.mjs --reason r',
    'node scripts/pilot-handoff.mjs --reason r; echo done',
    'cd /m && git status && /m/scripts/pilot-handoff.mjs --reason r',
  ]) assert.equal(chainedHandoff(command), true, command);
});

test('chainedHandoff：單獨執行（前面可有 cd 與變數指派）、其他指令只是提到它時不攔', () => {
  for (const command of ['node scripts/pilot-handoff.mjs --session s --pid 1 --reason r',
    'cd /m && node scripts/pilot-handoff.mjs --reason r', "R='a; b'; node scripts/pilot-handoff.mjs --reason \"$R\"\n",
    "node scripts/pilot-handoff.mjs --reason 'a && b; c'",
    'cat scripts/pilot-handoff.mjs; git status', 'git add scripts/pilot-handoff.mjs && git commit -qm x',
    'node --test scripts/pilot-handoff.test.mjs; git status', "grep -n 'pilot-handoff.mjs' docs/a.md; git status",
    "cat > note.md <<'EOF'\nnode scripts/pilot-handoff.mjs; git status\nEOF\ngit status",
  ]) assert.equal(chainedHandoff(command), false, command);
});

// retro spay2 687eb996#4、a1d68426#4：唯讀的 `--review`／`--review-done` 不交接，串接也不會讓交接內容漏東西；真交接串接照攔。
test('chainedHandoff：--review／--review-done 串接放行，真交接串接仍攔', () => {
  for (const command of ['node scripts/pilot-handoff.mjs --review; echo ===; node scripts/pilot-status.mjs --decisions',
    'node scripts/periodic-acceptance.mjs tick; echo rc=$?; echo ---; node scripts/pilot-handoff.mjs --review',
    'node scripts/pilot-handoff.mjs --review-done --through 120 && node scripts/pilot-status.mjs --decisions',
  ]) assert.equal(chainedHandoff(command), false, command);
  for (const command of ['node scripts/pilot-handoff.mjs --review; echo ===; node scripts/pilot-handoff.mjs --session x --pid y --reason z',
    'node scripts/pilot-status.mjs --decisions; node scripts/pilot-handoff.mjs --session x --pid y --reason z',
    'node scripts/pilot-handoff.mjs --reviewer x; echo ok',
  ]) assert.equal(chainedHandoff(command), true, command);
});

test('hook：串接 pilot-handoff.mjs 不需要任何參數就攔下，並說明改法', () => {
  const input = command => JSON.stringify({ tool_input: { command } });
  const denied = hook(input(HANDOFF_CHAIN));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /pilot-handoff\.mjs/);
  assert.match(denied.stderr, /單獨/);
  assert.equal(hook(input('node scripts/pilot-handoff.mjs --reason r')).status, 0);
});

// 真實指令：retro spay2 86eda4c4#3（jsonl 817）。python heredoc 的內容原樣進比對，`s="['node ` 被當成環境變數指派，後面的字串就成了 gate。
test('exitGateReason：直譯器 heredoc 的內容是程式，不算 gate', () => {
  const gates = ['followups.mjs'];
  for (const command of [
    `python3 - <<'E'\ns="['node scripts/followups.mjs done 1 x | tail -1', 'a']"\nE`,
    `python3 - <<'E'\nnode scripts/followups.mjs done 1 x | tail -1\nE`,
    `node - <<E\ns="node scripts/followups.mjs done 1 x | tail -1"\nE`,
    `cat > f.txt <<'E'\ns="['node scripts/followups.mjs done 1 x | tail -1', 'a']"\nE`,
  ]) assert.equal(exitGateReason(command, gates), null, command);
  // heredoc 之後真的 gate、餵給 shell 的 heredoc 仍攔。
  for (const command of [
    `python3 - <<'E'\nprint(1)\nE\nnode scripts/followups.mjs done 1 x | tail -1`,
    `bash <<'E'\nnode scripts/followups.mjs done 1 x | tail -1\nE`,
    `cat <<'E' | sh\nnode scripts/followups.mjs done 1 x | tail -1\nE`,
    // PR #314 的 review：-c／-e 是真的呼叫，#314 曾放寬成 rc=0。
    `python3 -c "import os;os.system('node scripts/followups.mjs done 1 x | tail -1')"`,
  ]) assert.deepEqual(exitGateReason(command, gates), { script: 'followups.mjs', filter: 'tail' }, command);
});

test('bypassReason：直譯器 heredoc 與 -c 內的 git 繞過仍攔（只放寬 exit-gate）', () => {
  assert.equal(bypassReason(`python3 - <<'E'\nos.system('cd x && git commit --no-verify')\nE`), '--no-verify');
  assert.equal(bypassReason(`python3 -c "os.system('git commit --no-verify')"`), '--no-verify');
});

test('hook：python -c 裡的 gate 接 tail、串接交接都拒絕，heredoc 字串放行', () => {
  const status = (command, args = []) => hook(JSON.stringify({ tool_input: { command } }), args).status;
  const gate = ['--exit-gate', 'followups.mjs'];
  assert.equal(status(`python3 -c "import os;os.system('node scripts/followups.mjs done 1 x | tail -1')"`, gate), 2);
  assert.equal(status(`python3 -c "import os;os.system('node scripts/pilot-handoff.mjs --reason r; echo x')"`), 2);
  assert.equal(status(`python3 - <<'E'\ns="['node scripts/followups.mjs done 1 x | tail -1', 'a']"\nE`, gate), 0);
});

// PR #314 的 review：long-wait 原本比對原始指令，字串與 heredoc 裡的字樣也算。
test('backgroundJobReason：字串、註解與直譯器 heredoc 不算，bash -c、python -c 裡的 `&` 照攔', () => {
  for (const command of ['echo "node scripts/job-watch.mjs &"', '# node scripts/job-watch.mjs &\ngit status',
    `python3 - <<'E'\ns="node scripts/job-watch.mjs &"\nE`, `cat > f <<'E'\nnode scripts/job-watch.mjs &\nE`,
  ]) assert.equal(backgroundJobReason(command, LONG_WAIT), null, command);
  for (const command of [`bash -c 'node scripts/job-watch.mjs &'`, `python3 -c "os.system('node scripts/job-watch.mjs &')"`,
  ]) assert.equal(backgroundJobReason(command, LONG_WAIT), 'job-watch.mjs', command);
});

test('chainedHandoff：直譯器 heredoc 裡的字串不算交接', () => {
  assert.equal(chainedHandoff(`python3 - <<'E'\ns="node scripts/pilot-handoff.mjs --reason r"\nE\ngit status`), false);
});

// 真實形狀：followups 394（retro 4a22bbe7#3、6d21b9cc#3 的剩餘範圍）。管線接在整個迴圈或群組之後，回報的一樣是 tail 的 exit code。
test('exitGateReason：管線接在整個迴圈或群組之後也攔', () => {
  const gates = ['followups.mjs', 'check-contracts.sh'];
  for (const [command, script, filter] of [
    ['for n in 1 2; do node scripts/followups.mjs adopt $n b; done | tail -1', 'followups.mjs', 'tail'],
    ['for n in 1 2; do node scripts/followups.mjs adopt $n b; done 2>&1 | tail -1', 'followups.mjs', 'tail'],
    ['for n in 1 2\ndo\n  node scripts/followups.mjs adopt $n b\ndone | grep x', 'followups.mjs', 'grep'],
    ['while read n; do node scripts/followups.mjs done $n x; done < f | head', 'followups.mjs', 'head'],
    ['{ node scripts/followups.mjs done 1 x; } | tail -1', 'followups.mjs', 'tail'],
    ['{ cd wt && bash scripts/check-contracts.sh; echo end; } 2>&1 | tail -15', 'check-contracts.sh', 'tail'],
    ['( cd wt && bash scripts/check-contracts.sh ) | tail -15', 'check-contracts.sh', 'tail'],
    ['if true; then node scripts/followups.mjs done 1 x; fi | tail -1', 'followups.mjs', 'tail'],
    ['for a in 1; do for b in 2; do node scripts/followups.mjs done $b x; done; done | tail -1', 'followups.mjs', 'tail'],
    ['{ node scripts/followups.mjs done 1 x; } | tee log | tail -1', 'followups.mjs', 'tail'],
    // 唯讀形式的豁免不蓋過同一個迴圈或群組裡真正的 gate。
    ['for n in 1; do node scripts/followups.mjs list; node scripts/followups.mjs done $n x; done | tail -1', 'followups.mjs', 'tail'],
    ['{ node scripts/followups.mjs list | xargs -n1 node scripts/followups.mjs done; } | tail -1', 'followups.mjs', 'tail'],
  ]) assert.deepEqual(exitGateReason(command, gates), { script, filter }, command);
});

test('exitGateReason：迴圈或群組的唯讀、無關形式不攔', () => {
  const gates = ['followups.mjs'];
  for (const command of [
    'for n in 1; do node scripts/followups.mjs list; done | tail -1',
    '{ node scripts/followups.mjs list --observation; } | cut -c1-60',
    '{ node scripts/followups.mjs list | grep x; } | tail -1',
    '{ node scripts/followups.mjs list || true; } | tail -1',
    // 迴圈結束後另一段才接管線。
    'for n in 1; do node scripts/followups.mjs done $n x; done; git log | tail -1',
    // gate 的 exit code 沒被管線蓋掉。
    'for n in 1; do node scripts/followups.mjs done $n x; done',
    '{ node scripts/followups.mjs done 1 x; } > log 2>&1',
    'for n in 1; do git log; done | tail -1',
    // 只是提到：參數、字串、不在指令位置的 done。
    'for n in 1; do echo node scripts/followups.mjs; done | tail -1',
    'for n in 1; do echo "node scripts/followups.mjs done"; done | tail -1',
    'echo done | tail -1',
    'echo $(node scripts/followups.mjs done 1 x; echo y) | tail -1',
  ]) assert.equal(exitGateReason(command, gates), null, command);
  assert.equal(exitGateReason('set -o pipefail; for n in 1; do node scripts/followups.mjs done $n x; done | tail -1', gates), null);
});

// 真實指令：retro spay2 1677d177#1（jsonl 269）。前景跑 batch-land.mjs，session 被擋 10 分鐘，worker 的 DONE 也晚了 5 分鐘才 drain；--long-wait 只看 shell `&`，攔不到。
const BATCH_LAND = 'node scripts/batch-land.mjs .scratch/batch-i751/state.md --result /var/tmp/batch-i751/w1; echo "exit=$?"';

test('foregroundReason：符合 spec 的前景呼叫才攔，run_in_background 為 true 放行', () => {
  const specs = ['batch-land.mjs'];
  for (const command of [BATCH_LAND, 'node scripts/batch-land.mjs x --result y', 'cd /m && node scripts/batch-land.mjs x',
    'for b in a; do node /m/scripts/batch-land.mjs $b; done', `bash -c 'node scripts/batch-land.mjs x'`]) {
    assert.equal(foregroundReason(command, specs, undefined), 'batch-land.mjs', command);
    assert.equal(foregroundReason(command, specs, false), 'batch-land.mjs', command);
    assert.equal(foregroundReason(command, specs, true), null, command);
  }
  assert.equal(foregroundReason('node scripts/batch-land.mjs x', [], false), null);
});

test('foregroundReason：提到它、不是執行它時不攔', () => {
  const specs = ['batch-land.mjs'];
  for (const command of ['# node scripts/batch-land.mjs x --result y\ngit status', 'echo "node scripts/batch-land.mjs x --result y"',
    "grep -n 'node scripts/batch-land.mjs' docs/a.md", 'cat scripts/batch-land.mjs', 'git add scripts/batch-land.mjs',
    'node --test scripts/batch-land.test.mjs', 'node scripts/orca-batch-land.mjs x', "git commit -m 'node scripts/batch-land.mjs 改背景'",
    "cat > note.md <<'E'\nnode scripts/batch-land.mjs x\nE", `python3 - <<'E'\ns="node scripts/batch-land.mjs x"\nE`,
  ]) assert.equal(foregroundReason(command, specs, false), null, command);
});

test('foregroundReason：spec 帶旗標時同段指令要有該旗標', () => {
  assert.equal(foregroundReason('node scripts/job.mjs x --wait', ['job.mjs --wait'], false), 'job.mjs --wait');
  assert.equal(foregroundReason('node scripts/job.mjs x; echo --wait', ['job.mjs --wait'], false), null);
});

test('hook：--background-only 讀 tool_input.run_in_background，且與 --exit-gate 各自判定', () => {
  const args = ['--exit-gate', 'batch-land.mjs', '--background-only', 'batch-land.mjs'];
  const call = (command, extra = {}) => hook(JSON.stringify({ tool_input: { command, ...extra } }), args);
  const absent = call(BATCH_LAND);
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /batch-land\.mjs/);
  assert.match(absent.stderr, /run_in_background/);
  assert.equal(call(BATCH_LAND, { run_in_background: false }).status, 2);
  assert.equal(call(BATCH_LAND, { run_in_background: true }).status, 0);
  assert.equal(call('echo "node scripts/batch-land.mjs x --result y"').status, 0);
  // 背景執行也不能接 tail：--exit-gate 照攔。
  const piped = call('node scripts/batch-land.mjs x --result y | tail -3', { run_in_background: true });
  assert.equal(piped.status, 2);
  assert.match(piped.stderr, /接 tail/);
});

// 真實指令：retro spay2 b0225c1b#1（jsonl 581）。`| head -0 &` 整條 pipeline 在背景，原本 `|` 切段而漏判。
test('backgroundJobReason：經管線後以 `&` 背景化整條 pipeline 也攔，`||` 仍切段', () => {
  for (const command of ['node scripts/job-watch.mjs --pilot --exit-on-finish 2>&1 | head -0 &',
    'node scripts/job-watch.mjs --pilot --exit-on-finish | tail -5 &',
    'node scripts/pilot-decision.mjs x | tail -1; node scripts/job-watch.mjs --pilot --exit-on-finish 2>&1 | head -0 &',
    'node scripts/job-watch.mjs | tee w.log | tail -1 & echo started',
  ]) assert.equal(backgroundJobReason(command, LONG_WAIT), 'job-watch.mjs', command);
  for (const command of ['node scripts/job-watch.mjs --pilot --exit-on-finish 2>&1 | tail -5', 'node scripts/job-watch.mjs |& tee log',
    'node scripts/job-watch.mjs || sleep 5 &', 'node scripts/job-watch.mjs | tail -5; sleep 5 &',
  ]) assert.equal(backgroundJobReason(command, LONG_WAIT), null, command);
  const status = command => hook(JSON.stringify({ tool_input: { command } }), ARGS).status;
  assert.equal(status('node scripts/job-watch.mjs --pilot --exit-on-finish 2>&1 | head -0 &'), 2);
  assert.equal(status('node scripts/job-watch.mjs --pilot --exit-on-finish 2>&1 | tail -5'), 0);
});

// 真實指令：retro spay2 e320267d#5。決策記錄與 watcher 串成一個背景呼叫，task notification 的摘要看不出是哪個 worker 交件。
test('chainedLongWaitReason：長等待指令前面串了其他指令時攔下，前面只有 cd 或變數指派時不攔', () => {
  for (const command of ['node scripts/pilot-decision.mjs x && node scripts/job-watch.mjs --pilot --exit-on-finish',
    'node scripts/pilot-decision.mjs x; node scripts/job-watch.mjs --pilot --exit-on-finish',
    'node scripts/pilot-decision.mjs x | tail -1\nnode scripts/job-watch.mjs --pilot',
    'cd /m && git status && node scripts/job-watch.mjs',
  ]) assert.equal(chainedLongWaitReason(command, LONG_WAIT), 'job-watch.mjs', command);
  assert.equal(chainedLongWaitReason('git status; node /m/scripts/job-queue.mjs --wait /r', LONG_WAIT), 'job-queue.mjs --wait');
  for (const command of ['node scripts/job-watch.mjs --pilot --exit-on-finish', 'cd /x && node scripts/job-watch.mjs --pilot --exit-on-finish',
    'cd /x; W=1 node scripts/job-watch.mjs', 'X=1; node scripts/job-watch.mjs', 'node scripts/job-watch.mjs && echo done',
    'git status; node scripts/job-queue.mjs --wait-status /r', 'git status; cat scripts/job-watch.mjs',
    "node scripts/pilot-decision.mjs --note 'a; node scripts/job-watch.mjs'",
  ]) assert.equal(chainedLongWaitReason(command, LONG_WAIT), null, command);
  assert.equal(chainedLongWaitReason('git status && node scripts/job-watch.mjs'), null);
  const denied = hook(JSON.stringify({ tool_input: { command: 'node scripts/pilot-decision.mjs x && node scripts/job-watch.mjs --pilot --exit-on-finish' } }), ARGS);
  assert.equal(denied.status, 2); assert.match(denied.stderr, /單獨一個背景呼叫/); assert.match(denied.stderr, /job-watch\.mjs/);
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'cd /x && node scripts/job-watch.mjs --pilot --exit-on-finish' } }), ARGS).status, 0);
});

// 真實指令：retro spay2 a5403bfb#1。tick 以 `--once` 唯讀探查 watcher（不等待），串在 pilot-status 後面被誤擋。
test('chainedLongWaitReason／backgroundJobReason：帶 --once 的段落不算長等待，其他沒帶的長等待段落照攔', () => {
  const once = 'node scripts/pilot-status.mjs --drain; node scripts/job-watch.mjs --once term_x --lines 45';
  assert.equal(chainedLongWaitReason(once, LONG_WAIT), null);
  assert.equal(chainedLongWaitReason('git status && node scripts/job-watch.mjs --once-more', LONG_WAIT), 'job-watch.mjs');
  assert.equal(chainedLongWaitReason('node scripts/pilot-status.mjs --drain; node scripts/job-watch.mjs --pilot', LONG_WAIT), 'job-watch.mjs');
  assert.equal(chainedLongWaitReason(`${once}; node scripts/job-watch.mjs --pilot`, LONG_WAIT), 'job-watch.mjs');
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs --once term_x > /tmp/o.log 2>&1 &', LONG_WAIT), null);
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs --once term_x & node scripts/job-watch.mjs --pilot &', LONG_WAIT), 'job-watch.mjs');
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs --pilot &', LONG_WAIT), 'job-watch.mjs');
  // codex review P2：`--once` 只看執行該 watcher 的那一段，同一串背景化的其他 watcher 照攔。
  for (const command of ['node scripts/job-watch.mjs --pilot && node scripts/job-watch.mjs --once term_x &',
    'node scripts/job-watch.mjs --once term_x && node scripts/job-watch.mjs --pilot &',
    'node scripts/job-watch.mjs --pilot | node scripts/job-watch.mjs --once term_x &',
  ]) assert.equal(backgroundJobReason(command, LONG_WAIT), 'job-watch.mjs', command);
  assert.equal(backgroundJobReason('node scripts/job-watch.mjs --once term_x 2>&1 | tail -3 &', LONG_WAIT), null);
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'node scripts/job-watch.mjs --pilot && node scripts/job-watch.mjs --once term_x &' } }), ARGS).status, 2);
  assert.equal(hook(JSON.stringify({ tool_input: { command: once } }), ARGS).status, 0);
  const denied = hook(JSON.stringify({ tool_input: { command: 'node scripts/pilot-status.mjs --drain; node scripts/job-watch.mjs --pilot' } }), ARGS);
  assert.equal(denied.status, 2); assert.match(denied.stderr, /單獨一個背景呼叫/);
});

// 真實指令：retro spay2 1112b followups 617（retro 1116a）。`node --check` 只檢查語法、不執行 watcher，原本被當成長等待串接而誤擋（舊碼 rc=2）。
test('chainedLongWaitReason／backgroundJobReason：只認執行該 script 的段落，node --check、grep 參數與 heredoc 字串不算', () => {
  const check = 'node --check scripts/x.mjs && node --check scripts/job-watch.mjs';
  for (const command of [check, 'node -c scripts/x.mjs; node -c scripts/job-watch.mjs', 'git status && node --help scripts/job-watch.mjs',
    'git status && grep -n job-watch.mjs docs/a.md', `git status\npython3 - <<'E'\ns="node scripts/job-watch.mjs --pilot"\nE`,
  ]) assert.equal(chainedLongWaitReason(command, LONG_WAIT), null, command);
  for (const command of ['node --check scripts/job-watch.mjs &', 'grep job-watch.mjs docs/a.md &', 'node -c scripts/job-watch.mjs > /tmp/o 2>&1 &',
  ]) assert.equal(backgroundJobReason(command, LONG_WAIT), null, command);
  // node 的其他選項之後照算執行。
  assert.equal(chainedLongWaitReason('node --check scripts/x.mjs && node --no-warnings scripts/job-watch.mjs --pilot', LONG_WAIT), 'job-watch.mjs');
  assert.equal(backgroundJobReason('node --check scripts/x.mjs && node scripts/job-watch.mjs --pilot &', LONG_WAIT), 'job-watch.mjs');
  assert.equal(hook(JSON.stringify({ tool_input: { command: check } }), ARGS).status, 0);
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'node scripts/pilot-status.mjs && node scripts/job-watch.mjs --pilot' } }), ARGS).status, 2);
});

// 真實指令：retro spay2 e9234021#4。heredoc 寫檔與 gate 接 tail 在同一呼叫，被拒後才發現檔案不存在。
test('writesFile／hook：被拒指令含 heredoc 或寫檔重導時，訊息說明寫檔也未執行', () => {
  const NOTE = '本指令中的寫檔也未執行；寫檔另開一個呼叫';
  for (const command of ["cat > i1.md <<'EOF'\nbody\nEOF", 'echo x > f', 'echo x >> f', 'node a.mjs 2> err.log', 'node a.mjs &> all.log',
    "node scripts/issue-create.mjs --body-file - <<'EOF'\nbody\nEOF"]) assert.equal(writesFile(command), true, command);
  for (const command of ['node a.mjs 2>&1 | tail -5', 'node a.mjs >/dev/null 2>&1', 'node a.mjs > /dev/null', 'node a.mjs >&2',
    'echo "a > b"', 'cat <<< x', 'git status']) assert.equal(writesFile(command), false, command);
  const gate = ['--exit-gate', 'issue-create.mjs'];
  const heredoc = "mkdir -p s/issues && cat > s/issues/i1.md <<'EOF'\nbody\nEOF\nnode scripts/issue-create.mjs --batch x --check 2>&1 | tail -20";
  const denied = hook(JSON.stringify({ tool_input: { command: heredoc } }), gate);
  assert.equal(denied.status, 2); assert.match(denied.stderr, /issue-create\.mjs 接 tail/); assert.ok(denied.stderr.includes(NOTE));
  const plain = hook(JSON.stringify({ tool_input: { command: 'node scripts/issue-create.mjs --batch x --check 2>&1 | tail -20' } }), gate);
  assert.equal(plain.status, 2); assert.ok(!plain.stderr.includes(NOTE));
  const bypass = hook(JSON.stringify({ tool_input: { command: 'echo x > f; git commit --no-verify -m x' } }));
  assert.equal(bypass.status, 2); assert.ok(bypass.stderr.includes(NOTE));
});

// 真實指令：retro spay2 b20cba58#3（jsonl 1077／1088）。followups.mjs 接 tail 與另一個 tail 串在一起被拒，之後沒有重送，兩段都沒執行；
// retro spay2 3eccd274#4：heredoc 寫 reason 檔再串 pilot-handoff.mjs 被拒，試錯一次才改成 Write ＋單獨呼叫。
test('chainedNote／hook：被拒的是串接指令時說明整個呼叫都沒執行；帶 --reason-file 時指明先 Write 再單獨執行', () => {
  const WHOLE = '被拒的整個 Bash 呼叫都沒有執行（含串在一起的其他指令與寫檔），改寫後全部重送。';
  const followups = "node scripts/followups.mjs add '#fix-batch-watch' --tooling 'brief 範本驗證指令不符' 2>&1 | tail -2; tail -5 /tmp/t/b30u2618x.output";
  const gated = hook(JSON.stringify({ tool_input: { command: followups } }), ['--exit-gate', 'followups.mjs']);
  assert.equal(gated.status, 2);
  assert.match(gated.stderr, /followups\.mjs 接 tail/);
  assert.ok(gated.stderr.includes(WHOLE), gated.stderr);
  assert.ok(!gated.stderr.includes('--reason-file'), gated.stderr);
  // 單一指令（或只多了 cd）不加。
  const single = hook(JSON.stringify({ tool_input: { command: "cd /m && node scripts/followups.mjs add x 2>&1 | tail -2" } }), ['--exit-gate', 'followups.mjs']);
  assert.equal(single.status, 2);
  assert.ok(!single.stderr.includes(WHOLE), single.stderr);
  const handoff = "cat > /tmp/s/reason.md <<'EOF'\n交接原因：context 將滿\nEOF\nnode scripts/pilot-handoff.mjs --session s1 --pid 42 --reason-file /tmp/s/reason.md";
  const denied = hook(JSON.stringify({ tool_input: { command: handoff } }));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /pilot-handoff\.mjs 與其他指令串在同一個 Bash 呼叫/);
  assert.ok(denied.stderr.includes('本指令中的寫檔也未執行'), denied.stderr);
  assert.ok(denied.stderr.includes(WHOLE), denied.stderr);
  assert.ok(denied.stderr.includes('先用 Write 寫 reason 檔，再單獨執行 `pilot-handoff.mjs --reason-file /tmp/s/reason.md`'), denied.stderr);
  assert.equal(chainedNote('node scripts/pilot-handoff.mjs --reason-file /tmp/r.md'), '');
  assert.equal(chainedNote('X=1; cd /m && git status'), '');
});

// 真實指令：retro spay2 31d564a6#2（jsonl 696）。verify-unit.test.mjs 實測 228 秒，前景跑超過 120 秒被移到背景，管線緩衝讓輸出檔一直是空的。
// 原本 runs 只認 `node <script>`，`node --test <其他測試檔> <script>` 攔不到。
test('foregroundReason：node 選項與前面的其他測試檔之後的 spec 也算執行', () => {
  const specs = ['verify-unit.test.mjs'];
  for (const command of ['node --test scripts/verify-unit.test.mjs | head',
    'cd /m && node --test scripts/verify-record.test.mjs scripts/verify-unit.test.mjs 2>&1 | grep -B2 -A12 "^✖" | head -60',
    'node --test --test-name-pattern=x scripts/verify-unit.test.mjs',
  ]) assert.equal(foregroundReason(command, specs, false), 'verify-unit.test.mjs', command);
  for (const command of ['node --test scripts/verify-record.test.mjs', 'cat scripts/verify-unit.test.mjs | head', 'node --test scripts/verify-unit.test.mjs.bak']) {
    assert.equal(foregroundReason(command, specs, false), null, command);
  }
  const denied = hook(JSON.stringify({ tool_input: { command: 'node --test scripts/verify-unit.test.mjs | head' } }), ['--background-only', 'verify-unit.test.mjs']);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /verify-unit\.test\.mjs 在前景執行/);
  assert.match(denied.stderr, /先寫進 log/);
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'node --test scripts/verify-unit.test.mjs | head', run_in_background: true } }), ['--background-only', 'verify-unit.test.mjs']).status, 0);
});

// retro spay2 bdabcbed#1：session bdabcbed jsonl 第 231／816 行的原指令，ugrep 報 `exceeds complexity limits`、exit 2（第 233／824 行）。
const WIDE_GREP = String.raw`grep -n -o '.\{0,120\}\(STOP_INTEGRATED\|MERGED_OPEN\).\{0,120\}' docs/agents/*.md | head; sed -n 1,40p scripts/followups.mjs | grep -E '^\s*\*|//' | head -30`;
const WIDE_GREP_2 = String.raw`cd /w/feature-ron-retro-collect-1118b && grep -n -o '.\{0,200\}PREMERGE_REJECTED FROZEN.\{0,300\}' docs/agents/issue-pilot-branches.md | head -3; grep -n -o 'running each ${'`'}DOC_TEST <test file>${'`'}.\{0,250\}' docs/agents/issue-pilot-retro.md`;

test('wideGrepReason：grep -o 前後都有寬範圍 `.{0,n}` 時攔下', () => {
  for (const command of [WIDE_GREP, WIDE_GREP_2,
    "grep -noE '.{0,120}x.{0,120}' a.md",
    "grep -e '.{0,60}x.{0,60}' --only-matching a.md",
    String.raw`grep -n -o "landed[^.]\{0,250\}HANDOFF_DUE\|HANDOFF_DUE[^.]\{0,250\}" docs/agents/issue-pilot.md`,
    "for f in a b; do grep -o '.{0,80}x.{0,80}' $f; done",
  ]) assert.equal(wideGrepReason(command), true, command);
});

test('wideGrepReason：沒有 -o、單邊、範圍小、固定次數、-P、GNU grep 與字串裡的字樣不攔', () => {
  for (const command of ["grep -o 'foo' a.md", "grep -n 'foo' a.md", "grep -E 'a.{0,3}b.{0,3}' a.md",
    String.raw`grep -n -o 'running each.\{0,250\}' a.md`, "grep -o 'x.{0,250}' a.md", "grep -oE '.{0,20}x.{0,900}' a.md",
    String.raw`grep -o '.\{120\}x.\{200\}' a.md`, "grep -oP '.{0,120}x.{0,120}' a.md", "command grep -oE '.{0,120}x.{0,120}' a.md",
    "/usr/bin/grep -oE '.{0,120}x.{0,120}' a.md", "git grep -oE '.{0,120}x.{0,120}' a.md", "grep -A3 -e '.{0,120}x.{0,120}' a.md",
    "echo \"grep -o '.{0,120}x.{0,120}' a.md\"", "python3 - <<'EOF'\nimport os\nos.system(\"grep -o '.{0,120}x.{0,120}' a.md\")\nEOF",
  ]) assert.equal(wideGrepReason(command), false, command);
});

// retro spay2 11e23c08#1（#1405 驗證期間吃約 11 核 368 秒）、3750d946（#1379，超過 120 秒）的原指令。
const WIDE_GIT_GREP = "git grep -noiE '.{0,140}(checks-macos|macos-job|兩個 job|macOS job|兩個必要|兩項必要).{0,160}' -- ':!*.html' ':!*land.test'";

test('slowGitGrepReason：pattern 以寬範圍開頭時不論有沒有 -o 都攔下', () => {
  for (const command of [WIDE_GIT_GREP, "git grep -noE '.{0,110}X.{0,130}'", "git grep -nE '.{0,110}X'", "/usr/bin/git grep -nE 'a|.{0,110}X' docs",
    "cd /w && git -C /w/a -c grep.lineNumber=true --no-pager grep --extended-regexp -e '.{0,60}x' HEAD -- docs",
    String.raw`git grep -no '.\{0,60\}x.\{0,60\}' -- docs`, "git grep -P -nE '.{0,110}X'", "git grep -nEe'[^.]{0,110}X'",
  ]) assert.equal(slowGitGrepReason(command), true, command);
});

test('slowGitGrepReason：-P、-F、BRE 字面大括號、只有後文、範圍小、路徑與字串裡的字樣不攔', () => {
  for (const command of ["git grep -noP '.{0,110}X.{0,130}'", "git grep -nF '.{0,110}X.{0,130}'", "git grep -n '.{0,110}X.{0,130}'", "git grep -noE 'X.{0,130}'",
    "git grep -nE 'a.{0,60}|b.{0,60}'", "git grep -noE '.{0,20}X.{0,900}'", "git grep -nE foo -- '.{0,110}X'", "git log -G '.{0,110}X' -E",
    "git commit -m \"擋下 git grep -noE '.{0,110}X.{0,130}'\"", "echo ok # git grep -noE '.{0,110}X.{0,130}'",
  ]) assert.equal(slowGitGrepReason(command), false, command);
});

test('hook：寬範圍 git grep 被拒，訊息指向 git grep -P', () => {
  const result = spawnHook('node', [script], { input: JSON.stringify({ tool_input: { command: WIDE_GIT_GREP } }), encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /git grep 的 pattern 以 `\.\{0,n\}` 開頭.*改用 `git grep -P`/);
  assert.doesNotMatch(result.stderr, /ugrep/);
});

test('hook：寬範圍 grep -o 被拒；專案有 scripts/doc-excerpt.mjs 時指向它，否則指向 Python', t => {
  const dir = mkdtempSync(join(realTmpdir(), 'git-bypass-grep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = command => spawnHook('node', [script], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  const python = run(WIDE_GREP);
  assert.equal(python.status, 2);
  assert.match(python.stderr, /grep -o 的 pattern 前後都有 `\.\{0,n\}`.*exceeds complexity limits/);
  assert.match(python.stderr, /改用 Python/);
  assert.match(python.stderr, /被拒的整個 Bash 呼叫都沒有執行/);
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts', 'doc-excerpt.mjs'), '');
  const excerpt = run(WIDE_GREP);
  assert.equal(excerpt.status, 2);
  assert.match(excerpt.stderr, /改用 `node scripts\/doc-excerpt\.mjs '<詞>' <檔案>…`/);
  assert.equal(run("grep -o 'foo' a.md").status, 0);
  assert.equal(run("grep -E 'a.{0,3}b' a.md").status, 0);
});

// 2282a2a4#3(b)：update-issue-body.mjs 只要在 settings 加 `--exit-gate update-issue-body.mjs` 就攔，不需改 hook。
test('hook：--exit-gate update-issue-body.mjs 攔下 `--check … | tail`', () => {
  const command = 'node scripts/update-issue-body.mjs 1 --check x | tail';
  const denied = hook(JSON.stringify({ tool_input: { command } }), ['--exit-gate', 'issue-create.mjs', '--exit-gate', 'update-issue-body.mjs']);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /update-issue-body\.mjs 接 tail/);
  assert.equal(hook(JSON.stringify({ tool_input: { command } }), ['--exit-gate', 'issue-create.mjs']).status, 0);
});

// retro spay2 db0c0090#2：retro collect 1119a 子代理回報「指令字面含 batch-land／pilot-handoff 檔名就被擋」。重現原指令（subagents 的 G8、G2）後真正原因是
// `node --check <path>` 被當成執行（--background-only、pilot-handoff 串接）與 `F="scripts/batch-la""nd.mjs"` 的變數指派被當成路徑；heredoc 內文與 `sed -i` 原本就不算。舊碼三筆皆 rc=2。
const G8_HANDOFF_CHECK = "cd /home/ron/orca/workspaces/spay2/feature-ron-retro-collect-1119a/scripts; python3 - <<'EOF'\np='pilot-handoff.mjs'; s=open(p,encoding='utf-8').read()\ndef rep(old,new):\n    global s\n    assert s.count(old)==1, old[:60]\n    s=s.replace(old,new,1)\nhdr = r\"\"\"// 自主裁定回顧（retro 638a12d1#4、followups 711 (b)、preferences 第 27 條 (b)：coordinator 依第 26 條自行確認的裁定不逐條問，累積到交接時一次問使用者）：\n//   decisions.md 中上次回顧點（`.scratch/pilot/decision-review.json` 的 line）之後的「coordinator 自主確認」列：decision 欄含 `自主確認`\n//   （pilot-status DECISION_SELF_CONFIRM 的 `自主確認 #<iid> <N> 條 [需確認]`、手寫的 `G145 #943 兩條 [需確認] 自主確認`），或 reason 欄引用 `preferences 第 26 條`／`preferences 26`\n//   （`觀察 714 715 各開一張 Issue（照 --decisions 預設）`）。使用者自己選的列（reason 寫使用者裁定、AskUserQuestion）與 worker 的 `自主決策 #<iid> …` 列不算。\n//   含 `自主確認` 且帶 #<iid> 的列展開成該 iid 在其前（同 iid 上一筆自主確認之後）的 `自主決策 #<iid> [需確認] <裁定>` 列，每條取第一段（`；` 之前）；其餘列取 decision 欄原文。\n//   一句一條：`  - #<iid> <裁定>（decisions 第 <行> 行）`，沒有 iid 時省略 `#<iid> `。\n//   交接成功（HANDED_OFF）時回顧點的 handoffs 加一，stdout 在 HANDED_OFF 之前印 `DECISION_REVIEW <n> 條（decisions.md 第 <a>–<b> 行；上次回顧 <ISO|無>；距上次回顧交接 <k> 次）` 與清單\n//   （不可動手，資訊）；sessions.md 的 handoff 行尾加 `   decision-review <n>[ due]`。沒有待回顧的列時不印。\n//   n ≥ 10 或 k ≥ 2（且 n > 0）時另印可動手的 `DECISION_REVIEW_DUE <n> → 新 coordinator 首個 tick 以 AskUserQuestion 一題問「這些自主裁定可以嗎、要不要調整」（清單：node scripts/pilot-handoff.mjs --review），回顧後 node scripts/pilot-handoff.mjs --review-done --through <b>`。\n//   `--review`（不交接、不需 ORCA_CLI_COMMAND）：印同一份清單與（到期時）DUE 行，沒有待回顧的列時印 `DECISION_REVIEW 0`；exit 0。\n//   `--review-done [--through <行號>]`：回顧點記為該行（預設 decisions.md 目前最後一行）、handoffs 歸零，印 `DECISION_REVIEW_DONE <行號>`（不可動手）；exit 0。\n//   使用者要改的裁定照常開修正單，回顧點只記「問過了」。\n\"\"\"\nrep(\"// exit：0 交接完成；4 STOP；2 用法錯誤；1 其他失敗。需要 ORCA_CLI_COMMAND。\\n\",\n    \"// exit：0 交接完成；4 STOP；2 用法錯誤；1 其他失敗。需要 ORCA_CLI_COMMAND。\\n\"+hdr)\nrep(\"import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';\",\n    \"import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';\")\nrep(\"const USAGE = '用法：node scripts/pilot-handoff.mjs --session <id> --pid <pid> --reason <原因>|--reason-file <path> [--to <session 名稱|handle>] [--force-handoff <理由>]（cwd 為主 checkout，需要 ORCA_CLI_COMMAND）';\",\n    \"const USAGE = '用法：node scripts/pilot-handoff.mjs --session <id> --pid <pid> --reason <原因>|--reason-file <path> [--to <session 名稱|handle>] [--force-handoff <理由>]（cwd 為主 checkout，需要 ORCA_CLI_COMMAND）'\\n  + ' ｜ --review ｜ --review-done [--through <decisions.md 行號>]';\")\n\ncode = r\"\"\"\n/** 自主裁定回顧點（retro 638a12d1#4）：`.scratch/pilot/` 下的 JSON `{ line, at, handoffs }`。 */\nexport const REVIEW_FILE = 'decision-review.json';\n/** 累積幾條就到期。 */\nexport const REVIEW_MIN_ITEMS = 10;\n/** 距上次回顧幾次交接就到期。 */\nexport const REVIEW_EVERY_HANDOFFS = 2;\n\n/** decisions.md 資料列 → 儲存格（同 lib/auto-decisions.mjs：未跳脫的 `|` 切分，`\\|` 還原）。 */\nconst decisionCells = line => line.trim().replace(/^\\|/, '').replace(/(?<!\\\\)\\|$/, '').split(/(?<!\\\\)\\|/).map(cell => cell.trim().replaceAll('\\\\|', '|'));\nconst SELF_CONFIRM = /自主確認/;\nconst PREFERENCE_26 = /preferences\\s*(?:第\\s*)?26(?!\\d)/;\nconst WORKER_RULING = /^自主決策 #(\\d+) \\[需確認\\] (\\S.*)$/;\n\n/**\n * decisions.md 中 after 行之後 coordinator 自主確認的裁定 → { items: [{ line, iid, text }], from, to, last }（規則見檔頭「自主裁定回顧」）。\n * from／to 為命中列的最小／最大行號（沒有時 null），last 為檔案最後一行的行號。\n */\nexport function selfDecisions(text, after = 0) {\n  const rows = String(text ?? '').split('\\n').map((line, index) => ({ no: index + 1, line }))\n    .filter(({ line }) => /^\\|/.test(line) && !/^\\|\\s*:?-{3,}/.test(line))\n    .map(({ no, line }) => { const [, decision = '', reason = ''] = decisionCells(line); return { no, decision, reason }; });\n  const last = String(text ?? '').replace(/\\n$/, '').split('\\n').length;\n  const items = [];\n  const seen = new Set();\n  const add = (line, iid, body) => {\n    const key = `${iid ?? ''} ${body}`;\n    if (seen.has(key)) return;\n    seen.add(key);\n    items.push({ line, iid, text: body });\n  };\n  const confirmedAt = new Map();\n  for (const { no, decision, reason } of rows) {\n    if (WORKER_RULING.test(decision)) continue;\n    const self = SELF_CONFIRM.test(decision);\n    if (!self && !PREFERENCE_26.test(reason)) continue;\n    const iid = /#(\\d+)/.exec(decision)?.[1] ?? null;\n    const since = iid ? confirmedAt.get(iid) ?? 0 : 0;\n    if (self && iid) confirmedAt.set(iid, no);\n    if (no <= after) continue;\n    const rulings = self && iid ? rows.filter(row => row.no > since && row.no < no && WORKER_RULING.exec(row.decision)?.[1] === iid) : [];\n    if (rulings.length) for (const row of rulings) add(row.no, iid, WORKER_RULING.exec(row.decision)[2].split('；')[0]);\n    else add(no, iid, decision);\n  }\n  const lines = items.map(item => item.line);\n  return { items, from: lines.length ? Math.min(...lines) : null, to: lines.length ? Math.max(...lines) : null, last };\n}\n\n/** 回顧點檔 → { line, at, handoffs }；沒有或壞掉時從頭算（line 0、at null、handoffs 0）。 */\nexport function readReview(file) {\n  try {\n    const data = JSON.parse(readFileSync(file, 'utf8'));\n    return { line: Number.isInteger(data.line) ? data.line : 0, at: typeof data.at === 'string' ? data.at : null, handoffs: Number.isInteger(data.handoffs) ? data.handoffs : 0 };\n  } catch { return { line: 0, at: null, handoffs: 0 }; }\n}\n\n/** 回顧點檔寫入（tmp + rename）。 */\nexport function writeReview(file, review) {\n  const temp = `${file}.tmp-${process.pid}`;\n  writeFileSync(temp, `${JSON.stringify(review)}\\n`);\n  renameSync(temp, file);\n}\n\n/**\n * 清單與到期判定 → { count, due, lines }：lines 為 `DECISION_REVIEW …` 標頭、每條 `  - …`、到期時 `DECISION_REVIEW_DUE …`；沒有待回顧的列時 lines 空。\n * @param {string} decisions decisions.md 內容\n * @param {{ line: number, at: string|null, handoffs: number }} review 回顧點（handoffs 為已含本次交接的次數）\n */\nexport function reviewLines(decisions, review) {\n  const { items, from, to } = selfDecisions(decisions, review.line);\n  if (!items.length) return { count: 0, due: false, lines: [] };\n  const due = items.length >= REVIEW_MIN_ITEMS || review.handoffs >= REVIEW_EVERY_HANDOFFS;\n  return { count: items.length, due, lines: [\n    `DECISION_REVIEW ${items.length} 條（decisions.md 第 ${from}–${to} 行；上次回顧 ${review.at ?? '無'}；距上次回顧交接 ${review.handoffs} 次）`,\n    ...items.map(({ line, iid, text }) => `  - ${iid ? `#${iid} ` : ''}${text}（decisions 第 ${line} 行）`),\n    ...(due ? [`DECISION_REVIEW_DUE ${items.length} → 新 coordinator 首個 tick 以 AskUserQuestion 一題問「這些自主裁定可以嗎、要不要調整」（清單：node scripts/pilot-handoff.mjs --review），回顧後 node scripts/pilot-handoff.mjs --review-done --through ${to}`] : []),\n  ] };\n}\n\n/** 主 checkout 的 decisions.md 與回顧點檔路徑。 */\nconst reviewPaths = main => ({ decisions: join(main, '.scratch/pilot/decisions.md'), review: join(main, '.scratch/pilot', REVIEW_FILE) });\nconst readText = file => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };\n\n/** --review：不改任何檔，印清單（沒有時 `DECISION_REVIEW 0`）。 */\nexport function reviewReport(main) {\n  const paths = reviewPaths(main);\n  const { lines } = reviewLines(readText(paths.decisions), readReview(paths.review));\n  return lines.length ? lines : ['DECISION_REVIEW 0'];\n}\n\n/** --review-done：回顧點記為 through（預設 decisions.md 最後一行）、handoffs 歸零 → `DECISION_REVIEW_DONE <行號>`。 */\nexport function reviewDone(main, through = null, now = new Date().toISOString()) {\n  const paths = reviewPaths(main);\n  const line = through ?? selfDecisions(readText(paths.decisions)).last;\n  writeReview(paths.review, { line, at: now, handoffs: 0 });\n  return `DECISION_REVIEW_DONE ${line}`;\n}\n\n/** 交接成功後：回顧點 handoffs 加一 → reviewLines 的結果（寫入失敗不擋交接，照樣回傳清單）。 */\nexport function reviewAfterHandoff(main) {\n  const paths = reviewPaths(main);\n  const review = readReview(paths.review);\n  const next = { ...review, handoffs: review.handoffs + 1 };\n  try { writeReview(paths.review, next); } catch { /* 回顧點只是提醒，不擋交接 */ }\n  return reviewLines(readText(paths.decisions), next);\n}\n\"\"\"\nanchor = \"function handoff(cli, main, { session, pid, reason, to, force }, self = process.env.ORCA_TERMINAL_HANDLE) {\"\ns = s.replace(anchor, code.lstrip('\\n') + \"\\n\" + anchor, 1)\nrep(\"\"\"  const { handle } = opened;\n  appendFileSync(join(pilot, 'sessions.md'), `${at}   handoff from-session ${session} → terminal ${handle}   reason ${reason}${target ? `   existing ${to}` : ''}${force ? `   force-handoff ${force}` : ''}\\\\n`);\n  return `HANDED_OFF ${handle}`;\"\"\",\n\"\"\"  const { handle } = opened;\n  const review = reviewAfterHandoff(main);\n  appendFileSync(join(pilot, 'sessions.md'), `${at}   handoff from-session ${session} → terminal ${handle}   reason ${reason}${target ? `   existing ${to}` : ''}${force ? `   force-handoff ${force}` : ''}${review.count ? `   decision-review ${review.count}${review.due ? ' due' : ''}` : ''}\\\\n`);\n  return [...review.lines, `HANDED_OFF ${handle}`].join('\\\\n');\"\"\")\nrep(\"\"\"  const args = process.argv.slice(2);\n  const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };\n\"\"\",\"\"\"  const args = process.argv.slice(2);\n  const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };\n  if (args[0] === '--review' || args[0] === '--review-done') {\n    const through = value('--through');\n    if ((args[0] === '--review' && args.length > 1) || (args[0] === '--review-done' && (args.length > 1 && (args.length !== 3 || !/^\\\\d+$/.test(through ?? ''))))) {\n      console.error(USAGE);\n      process.exit(2);\n    }\n    try {\n      console.log(args[0] === '--review' ? reviewReport(mainCheckout()).join('\\\\n') : reviewDone(mainCheckout(), through ? Number(through) : null));\n      process.exit(0);\n    } catch (error) {\n      console.error(error.message);\n      process.exit(1);\n    }\n  }\n\"\"\")\nopen(p,'w',encoding='utf-8').write(s)\nEOF\nnode --check pilot-handoff.mjs && echo ok; grep -n \"line.startsWith('HANDED_OFF')\\|split('\\\\\\\\n').at(-1)\" pilot-handoff.mjs";
const G2_LAND_CHECK = "cd /home/ron/orca/workspaces/spay2/feature-ron-retro-collect-1119a; python3 - <<'EOF'\np='scripts/batch-land.mjs'\ns=open(p,encoding='utf-8').read()\nold=\"\"\"  // 每次寫入前重讀 checkpoint、只改本列：推送與 close 期間 coordinator 可能已寫其他列（retro 1024b：push 期間 `batch-fix --sync` 把 #510 設 running、\n  // 寫 handle，落地以開頭讀到的舊內容整份寫回，#510 變回 stop、handle 消失，drain 對不上它的 DONE）\n  const save = edit => { text = edit(readFileSync(stateFile, 'utf8')); writeFileSync(stateFile, text); };\"\"\"\nnew=\"\"\"  // 每次寫入前重讀 checkpoint、只改本列：推送與 close 期間 coordinator 可能已寫其他列（retro 1024b：push 期間 `batch-fix --sync` 把 #510 設 running、\n  // 寫 handle，落地以開頭讀到的舊內容整份寫回，#510 變回 stop、handle 消失，drain 對不上它的 DONE）；\n  // 重讀與寫回在 batch-state.mjs updateCheckpoint 的 `<state.md>.lock` 內（retro 0cbb37be#2：只重讀不加鎖，平行寫入者仍可插在讀與寫之間）\n  const save = edit => { text = updateCheckpoint(stateFile, edit); };\"\"\"\nassert old in s\ns=s.replace(old,new,1)\ns=s.replace(\"import { setCurrent, setRow } from './batch-state.mjs';\",\"import { setCurrent, setRow, updateCheckpoint } from './batch-state.mjs';\",1)\nopen(p,'w',encoding='utf-8').write(s)\nEOF\nnode --check scripts/batch-land.mjs && grep -n \"writeFileSync(stateFile\\|stateFile, \" scripts/batch-land.mjs | head";
const G2_LAND_ASSIGN = "cd /home/ron/orca/workspaces/spay2/feature-ron-retro-collect-1119a; F=\"scripts/batch-la\"\"nd.mjs\"; P=\"$F\" python3 - <<'EOF'\nimport os\np=os.environ['P']\ns=open(p,encoding='utf-8').read()\nold=\"\"\"  // 每次寫入前重讀 checkpoint、只改本列：推送與 close 期間 coordinator 可能已寫其他列（retro 1024b：push 期間 `batch-fix --sync` 把 #510 設 running、\n  // 寫 handle，落地以開頭讀到的舊內容整份寫回，#510 變回 stop、handle 消失，drain 對不上它的 DONE）\n  const save = edit => { text = edit(readFileSync(stateFile, 'utf8')); writeFileSync(stateFile, text); };\"\"\"\nnew=\"\"\"  // 每次寫入前重讀 checkpoint、只改本列：推送與 close 期間 coordinator 可能已寫其他列（retro 1024b：push 期間 `batch-fix --sync` 把 #510 設 running、\n  // 寫 handle，落地以開頭讀到的舊內容整份寫回，#510 變回 stop、handle 消失，drain 對不上它的 DONE）；\n  // 重讀與寫回在 batch-state.mjs updateCheckpoint 的 `<state.md>.lock` 內（retro 0cbb37be#2：只重讀不加鎖，平行寫入者仍可插在讀與寫之間）\n  const save = edit => { text = updateCheckpoint(stateFile, edit); };\"\"\"\nassert old in s\ns=s.replace(old,new,1)\na=\"import { setCurrent, setRow } from './batch-state.mjs';\"\nassert a in s\ns=s.replace(a,\"import { setCurrent, setRow, updateCheckpoint } from './batch-state.mjs';\",1)\nopen(p,'w',encoding='utf-8').write(s)\nEOF\nnode --check \"$F\" && grep -n \"writeFileSync(stateFile\\|landParent\\b.*text\\|stateFile\" \"$F\" | head -20";
const PROJECT_ARGS = ['--exit-gate', 'batch-land.mjs', '--exit-gate', 'update-issue-body.mjs', '--background-only', 'batch-land.mjs'];

test('foregroundReason／chainedHandoff：node --check 與變數指派不算執行；真正執行照攔（retro spay2 db0c0090#2）', () => {
  for (const command of [G8_HANDOFF_CHECK, G2_LAND_CHECK, G2_LAND_ASSIGN]) assert.equal(hook(JSON.stringify({ tool_input: { command } }), PROJECT_ARGS).status, 0, command.slice(0, 80));
  const specs = ['batch-land.mjs'];
  for (const command of ['node --check scripts/batch-land.mjs && echo ok', 'node -c scripts/batch-land.mjs', 'F=scripts/batch-land.mjs; echo $F',
    "sed -i 's/a/b/' scripts/batch-land.mjs; echo ok", "cat > /tmp/x <<'EOF'\nnode scripts/batch-land.mjs x\nEOF\necho ok",
  ]) assert.equal(foregroundReason(command, specs, undefined), null, command);
  for (const command of ['node scripts/batch-land.mjs x', 'X=1 node scripts/batch-land.mjs x', 'node --check scripts/x.mjs && node scripts/batch-land.mjs x',
    'F=1 scripts/batch-land.mjs x', 'node --no-warnings scripts/batch-land.mjs x',
  ]) assert.equal(foregroundReason(command, specs, undefined), 'batch-land.mjs', command);
  assert.equal(chainedHandoff('node --check pilot-handoff.mjs && echo ok'), false);
  assert.equal(chainedHandoff('node --check scripts/x.mjs && node scripts/pilot-handoff.mjs --reason r'), true);
  assert.equal(chainedLongWaitReason('ARGS=(--long-wait job-watch.mjs --exit-gate x.mjs); echo ok', LONG_WAIT), null, '陣列指派不是執行');
  assert.equal(exitGateReason('node --check scripts/batch-land.mjs | tail -3', ['batch-land.mjs']), null, 'node --check 不是 gate');
  const denied = hook(JSON.stringify({ tool_input: { command: 'node scripts/batch-land.mjs x' } }), PROJECT_ARGS);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /batch-land\.mjs 在前景執行/);
});

// retro spay2 05f4385f#3：jsonl:488 `update-issue-body.mjs --help 2>&1 | head -15` 被拒（它把 `--help` 當 iid、印 USAGE、exit 2，不寫入）。舊碼 rc=2。
test('exitGateReason：update-issue-body.mjs／fix-land.mjs／check-contracts.sh 的 --help 接管線放行，寫入形式照攔（retro spay2 05f4385f#3）', () => {
  const gates = ['update-issue-body.mjs', 'fix-land.mjs', 'check-contracts.sh'];
  for (const command of ['node scripts/update-issue-body.mjs --help 2>&1 | head -15', 'node scripts/update-issue-body.mjs -h | head',
    'node scripts/fix-land.mjs --help | head -5', 'bash scripts/check-contracts.sh --help 2>&1 | tail -2',
  ]) assert.equal(exitGateReason(command, gates), null, command);
  for (const [command, script] of [['node scripts/update-issue-body.mjs 1 --append f --since t | tail', 'update-issue-body.mjs'],
    ['node scripts/update-issue-body.mjs 1 --check x --help | tail', 'update-issue-body.mjs'], ['node scripts/fix-land.mjs x | tail', 'fix-land.mjs'],
    ['bash scripts/check-contracts.sh | tail -15', 'check-contracts.sh'], ['node scripts/update-issue-body.mjs --help | xargs node scripts/update-issue-body.mjs | tail', 'update-issue-body.mjs'],
  ]) assert.equal(exitGateReason(command, gates)?.script, script, command);
  const command = 'node scripts/update-issue-body.mjs --help 2>&1 | head -15; grep -n x scripts/update-issue-body.mjs | head -15';
  assert.equal(hook(JSON.stringify({ tool_input: { command } }), PROJECT_ARGS).status, 0, '05f4385f jsonl:488');
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'node scripts/update-issue-body.mjs 1 --append f --since t | tail' } }), PROJECT_ARGS).status, 2);
});

// 動態 import 字樣以拼接產生：copy-templates 會把字面的動態 import 相對路徑當成範本相依
const DYN_IMPORT = 'imp' + 'ort';
// retro spay2 db0c0090#2（1119b GB 子代理實例）：python heredoc 編輯 batch-watch.mjs 後 `node -e` 字串內以動態 import 載入 batch-watch，
// -e 內 `import(` 的括號被當成段落開頭，判成 watcher 前面串了其他指令（舊碼 rc=2）。--whole-output 同樣只認被執行的 script。
const GB_WATCH_IMPORT = "cd /home/ron/orca/workspaces/spay2/feature-ron-retro-collect-1119b; python3 - <<'EOF'\np='scripts/batch-watch.mjs'\ns=open(p).read()\nold=\"\"\"//   才結束，coordinator 每個 worker DONE 後都乾等 1200 秒的備援喚醒）。只配 --pilot；單獨 --pilot 行為不變。\n\"\"\"\nnew=\"\"\"//   才結束，coordinator 每個 worker DONE 後都乾等 1200 秒的備援喚醒）。只配 --pilot；單獨 --pilot 行為不變。\n//   FINISHED idle 時 worker 的卡片 worktree（terminal list 的 worktreePath；iid 取 checkpoint 列或 issueOf）已有 `.scratch/deliver-<iid>/result`（worker-result.mjs 寫的\n//   DONE／STOP 行）時不附整個畫面尾段，只印三部分：`FINISHED <handle> idle`、結果行原樣（`DONE <iid> <sha>`／`STOP <iid> <cause>`）、worker 最後摘要段\n//   （畫面上回合結束頁尾之前最後一個 `●` 訊息起，去掉結果行，上限 10 行）。可行動：照常 `pilot-status.mjs --drain --apply --reap`（drain 自己讀 result 檔）；\n//   要看完整畫面用 `--once <handle> --lines <n>`（照舊）。沒有 result 檔、api-error、exited 與其他模式照舊附畫面尾段\n//   （retro b0cd7ce1#9：FINISHED 紀錄 2,036–3,863 字、約 45 行，多是 diff 預覽；coordinator 只用來向使用者轉述，close-note.md 也有）。\n\"\"\"\nassert s.count(old)==1; s=s.replace(old,new)\nold=\"import { isOpen, parseBatch } from './pilot-status.mjs';\\n\"\nnew=\"import { isOpen, parseBatch } from './pilot-status.mjs';\\nimport { readResult } from './worker-result.mjs';\\n\"\nassert s.count(old)==1; s=s.replace(old,new)\nold=\"const ONCE_LINES = 8;\\n\"\nnew=\"const ONCE_LINES = 8;\\nconst SUMMARY_LINES = 10;\\n\"\nassert s.count(old)==1; s=s.replace(old,new)\nold=\"\"\"/** 選單區塊在 report() 行中的範圍\"\"\"\nnew=\"\"\"/**\n * worker 最後摘要段（retro b0cd7ce1#9）：report() 行中回合結束頁尾（沒有時提示列 `❯`）之前最後一個 `●` 訊息行起到該處為止，\n * 去掉結果行（`DONE|STOP <iid> …`，另行印出），最多 limit 行；找不到 `●` 時空陣列。\n */\nexport function lastSummary(lines, limit = SUMMARY_LINES) {\n  const shown = report(lines);\n  const footer = shown.findLastIndex(line => TURN_END.test(line));\n  const stop = footer >= 0 ? footer : (index => (index >= 0 ? index : shown.length))(shown.findLastIndex(line => PROMPT.test(line)));\n  const start = shown.slice(0, stop).findLastIndex(line => /^\\\\s*●/.test(line));\n  return start < 0 ? [] : shown.slice(start, stop).filter(line => !/^\\\\s*(DONE|STOP) \\\\d+ /.test(line)).slice(0, limit);\n}\n\n/** --pilot --exit-on-finish 有 result 檔時的 FINISHED 紀錄：`FINISHED <handle> idle`、結果行、最後摘要段（retro b0cd7ce1#9）。 */\nexport function finishedWithResult(handle, resultLine, lines) {\n  return [`FINISHED ${handle} idle`, resultLine, ...lastSummary(lines)].join('\\\\n');\n}\n\n/** 選單區塊在 report() 行中的範圍\"\"\"\nassert s.count(old)==1; s=s.replace(old,new)\nold=\"\"\"      if (count >= 2) { done(handle, [`FINISHED ${handle} ${errored ? 'api-error' : 'idle'}`, ...report(screen.lines)].join('\\\\n')); continue; }\"\"\"\nnew=\"\"\"      if (count >= 2) {\n        // retro b0cd7ce1#9：--pilot --exit-on-finish 且卡片已有 result 檔時只印結果行與最後摘要段，不附整個畫面尾段\n        const terminal = pilot && exitOnFinish && !errored ? listed(cli, handle) : undefined;\n        const iid = joined.get(handle) ?? issueOf(terminal);\n        const resultLine = terminal?.worktreePath && iid !== '?' ? readResult(terminal.worktreePath, iid) : null;\n        done(handle, resultLine ? finishedWithResult(handle, resultLine, screen.lines)\n          : [`FINISHED ${handle} ${errored ? 'api-error' : 'idle'}`, ...report(screen.lines)].join('\\\\n'));\n        continue;\n      }\"\"\"\nassert s.count(old)==1; s=s.replace(old,new)\nopen(p,'w').write(s)\nEOF\nnode --check scripts/batch-watch.mjs && node -e \"" + DYN_IMPORT + "('./scripts/batch-watch.mjs').then(m=>console.log(typeof m.lastSummary))\"";

test('--long-wait／--whole-output：直譯器 -e 的 import(…)／require(…)、陣列與變數指派不算執行；真正執行照攔（retro spay2 db0c0090#2）', () => {
  const args = ['--long-wait', 'batch-watch.mjs', '--whole-output', 'pilot-status.mjs --probe', '--exit-gate', 'batch-land.mjs'];
  assert.equal(hook(JSON.stringify({ tool_input: { command: GB_WATCH_IMPORT } }), args).status, 0, '1119b GB 原指令');
  for (const command of [`node -e "${DYN_IMPORT}('./scripts/batch-watch.mjs').then(m=>m)" && echo ok`, `git status && node -e "require('./scripts/batch-watch.mjs')"`,
    'ARGS=(--long-wait batch-watch.mjs); echo ok', 'node --check scripts/batch-watch.mjs && echo ok',
  ]) assert.equal(chainedLongWaitReason(command, ['batch-watch.mjs']), null, command);
  assert.equal(chainedLongWaitReason('git status && node scripts/batch-watch.mjs --pilot', ['batch-watch.mjs']), 'batch-watch.mjs');
  assert.equal(exitGateReason(`python3 -c "import os; os.system('node scripts/batch-land.mjs x | tail')"`, ['batch-land.mjs'])?.script, 'batch-land.mjs', '-c 內真正的呼叫照攔');
  const probe = ['pilot-status.mjs --probe'];
  for (const command of ['P=scripts/pilot-status.mjs --probe | head', 'node --check scripts/pilot-status.mjs --probe | head',
    `python3 - <<'E'\nprint('node scripts/pilot-status.mjs --probe | head')\nE\necho ok | head`,
  ]) assert.equal(probeFilterReason(command, probe), null, command);
  for (const command of ['node scripts/pilot-status.mjs --probe | head', 'cd x && node /a/scripts/pilot-status.mjs --probe 2>&1 | grep STAGEABLE',
  ]) assert.ok(probeFilterReason(command, probe), command);
});

// 真實指令：retro spay2 1a01bf03#1（#961 worker 卡 2 小時；舊碼 rc=0）。pattern 也在執行迴圈的 shell 自己的命令列，pgrep -f 永遠找得到。
const SELF_MATCH_WAIT = 'until ! pgrep -f "impacted-tests.mjs c1e9348e3" >/dev/null; do sleep 30; done';

test('selfMatchLoopReason：while／until 迴圈條件或內文的 pgrep -f 攔下', () => {
  for (const command of [SELF_MATCH_WAIT, `cd /x && ${SELF_MATCH_WAIT}; tail -12 log`,
    'while [ -n "$(pgrep -af foo)" ]; do sleep 5; done', 'while true; do pgrep --full x || break; sleep 1; done',
    'until ! kill -0 $(pgrep -f "copy-templates|run-checks" | head -1) 2>/dev/null; do sleep 2; done',
    'until grep -q x log || ! pgrep -fl "run-codex-review.mjs 6a" >/dev/null; do sleep 5; done',
  ]) assert.equal(selfMatchLoopReason(command), true, command);
});

test('selfMatchLoopReason：迴圈外單獨的 pgrep、沒有 -f、for 迴圈、kill -0 與字串不攔', () => {
  for (const command of ['pgrep -af foo', 'pgrep -f foo; echo done', 'until ! pgrep foo; do sleep 1; done', 'for i in 1 2; do pgrep -f x; done',
    'while kill -0 123 2>/dev/null; do sleep 30; done', 'grep "while pgrep -f" x', 'while read l; do echo "$l"; done < f; pgrep -af foo',
  ]) assert.equal(selfMatchLoopReason(command), false, command);
});

test('hook：迴圈內 pgrep -f 不需參數就 exit 2，訊息指向 run_in_background 與 kill -0', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: SELF_MATCH_WAIT } }));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /^拒絕：while／until 迴圈裡的 `pgrep -f` 會比對到執行這個迴圈的 shell 本身/);
  assert.match(denied.stderr, /run_in_background: true/);
  assert.match(denied.stderr, /`while kill -0 <pid> 2>\/dev\/null; do sleep 30; done`/);
  assert.equal(hook(JSON.stringify({ tool_input: { command: 'pgrep -af foo' } })).status, 0);
});

// 真實指令：retro spay2 1a01bf03#8（前景 --when-idle 跑滿 300 秒才被移到背景；舊碼 rc=0）。
const WHEN_IDLE = 'cd /home/ron/code/spay2 && node scripts/orca-session-send.mjs --terminal term_83f036bf --when-idle --prompt "coordinator：x"';

test('hook：orca-session-send.mjs --when-idle 是內建 background-only，前景拒絕、背景與不帶 --when-idle 放行', () => {
  assert.deepEqual(BUILTIN_BACKGROUND_ONLY, ['orca-session-send.mjs --when-idle']);
  const call = (command, extra = {}) => hook(JSON.stringify({ tool_input: { command, ...extra } }));
  const denied = call(WHEN_IDLE);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /^拒絕：orca-session-send\.mjs --when-idle 在前景執行/);
  assert.match(denied.stderr, /run_in_background: true/);
  assert.equal(call(WHEN_IDLE, { run_in_background: true }).status, 0);
  assert.equal(call('node scripts/orca-session-send.mjs --terminal t --prompt x').status, 0);
  assert.equal(call('grep -n -- "--when-idle" scripts/orca-session-send.mjs').status, 0);
});

// 真實指令：retro spay2 db00b6a5#1（worktree 內想讀舊檔，HEAD 離開任務分支；舊碼 rc=0）。
const DETACH_INCIDENT = 'git checkout -q 7da0a2eae -- 2>/dev/null';

test('hook：不帶路徑的 git checkout <rev>（含 -- 後無路徑）與 switch --detach 不需參數就 exit 2，訊息指向 git show <rev>:<path> 與暫存 clone 的 git switch -c', () => {
  const call = command => hook(JSON.stringify({ tool_input: { command } }));
  for (const command of [DETACH_INCIDENT, 'cd /w/feature-ron-issue-1 && git checkout 7da0a2eae', 'git -C wt switch --detach HEAD', 'git switch -d main',
    'git checkout --detach', 'git checkout HEAD~1', 'git checkout main@{2}', 'git checkout origin/main --', 'git checkout -q abcdef1 > /dev/null']) {
    const denied = call(command);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /^拒絕：`git (?:checkout|switch)[^`]*` 會讓 HEAD 離開分支（detached HEAD）/, command);
    assert.match(denied.stderr, /`git show <rev>:<path>`/, command);
    assert.match(denied.stderr, /暫存 clone 用 `git switch -c <tmp> <rev>`/, command);
  }
  // spay2 retro c31287e9#1：scratchpad 內暫存 clone 的 `checkout --detach` 照樣擋（只加訊息、不放寬），訊息指向的 switch -c 寫法放行。
  const CLONE_INCIDENT = 'rm -rf $S/fx && git clone -q --shared --no-checkout $W $S/fx && cd $S/fx && git checkout -q --detach 959020369';
  assert.equal(call(CLONE_INCIDENT).status, 2);
  assert.equal(detachReason('cd $S/fx && git switch -q -c fx1167 1a27217b0'), null);
  assert.equal(detachReason(DETACH_INCIDENT), 'git checkout 7da0a2eae --');
});

test('detachReason：帶路徑、切回分支、建分支與字串裡的字樣不攔', () => {
  for (const command of ['git checkout 7da0a2eae -- a.md', 'git checkout 7da0a2eae a.md b.md', 'git checkout -- a.md', 'git checkout main',
    'git checkout feature/ron/1 --', 'git checkout -', 'git checkout @{-1}', 'git checkout -b x 7da0a2eae', 'git switch -c x 7da0a2eae', 'git switch main',
    'git show 7da0a2eae:a.md', 'echo "git checkout 7da0a2eae"', 'grep -n "switch --detach" scripts/x.mjs', 'git worktree add --detach /tmp/x 7da0a2eae',
  ]) assert.equal(detachReason(command), null, command);
});

// #548：investing 的 collector-develop 是 develop 的 detached checkout，刷新用 `git checkout --detach develop`；HEAD 本來就不在分支上，不會離開任務分支。
// 暫存 repo：main 與 develop 兩個本機分支、一個 origin/develop 遠端分支；detached 為 true 時 HEAD 停在 main 的 commit 上（不在分支）。
function detachFixture(detached) {
  const dir = mkdtempSync(join(realTmpdir(), 'git-bypass-detach-'));
  const git = (...args) => {
    const run = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git('branch', 'develop');
  git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  if (detached) git('checkout', '-q', '--detach', 'main');
  return { dir, sha: git('rev-parse', 'HEAD') };
}

test('hook：已 detached 的工作樹上 checkout／switch --detach <本機分支> 放行，含 -C 與 fetch 串接（#548）', () => {
  const { dir } = detachFixture(true);
  const elsewhere = mkdtempSync(join(realTmpdir(), 'git-bypass-cwd-'));
  try {
    // hook 輸入的 cwd 是 Bash 所在的目錄；hook 行程本身跑在別處。
    const call = (command, cwd) => spawnHook('node', [script], { input: JSON.stringify({ cwd, tool_input: { command } }), encoding: 'utf8', cwd: elsewhere });
    for (const command of ['git checkout --detach develop', 'git switch --detach develop', 'git switch -d develop', 'git checkout -q --detach main',
      'git fetch origin develop:develop && git checkout --detach develop']) {
      const allowed = call(command, dir);
      assert.equal(allowed.status, 0, `${command}\n${allowed.stderr}`);
      assert.equal(detachReason(command, dir), null, command);
    }
    for (const command of [`git -C ${dir} checkout --detach develop`, `git -C ${dir} switch --detach develop`]) {
      assert.equal(call(command, elsewhere).status, 0, command);
      assert.equal(detachReason(command, elsewhere), null, command);
    }
    // -C 依序相對解析（git 的語意）。
    assert.equal(detachReason(`git -C ${dirname(dir)} -C ${basename(dir)} checkout --detach develop`, elsewhere), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

// #848：investing 的刷新步驟前面常有 `cd <cwd 本身>`、fetch 後接 `| tail`，這兩種前段不改變目錄與 HEAD。
test('hook：前段是 cd 到 cwd 本身或 fetch 接 tail／head 過濾時，--detach <本機分支> 照 #548 放行（#848）', () => {
  const { dir } = detachFixture(true);
  const elsewhere = mkdtempSync(join(realTmpdir(), 'git-bypass-cwd-'));
  try {
    const call = command => spawnHook('node', [script], { input: JSON.stringify({ cwd: dir, tool_input: { command } }), encoding: 'utf8', cwd: elsewhere });
    for (const command of [
      `cd ${dir} && git fetch origin develop:develop && git checkout --detach develop`,
      'cd . && git checkout --detach develop', `cd ${dir}/ && git switch -d develop`,
      'git fetch origin develop:develop 2>&1 | tail -2 && git checkout --detach develop',
      'git fetch origin develop:develop 2>&1 | head -n 5 && git checkout --detach develop',
      `cd ${dir} && git fetch origin develop:develop 2>&1 | tail -2 && git checkout --detach develop`,
    ]) {
      const allowed = call(command);
      assert.equal(allowed.status, 0, `${command}\n${allowed.stderr}`);
      assert.equal(detachReason(command, dir), null, command);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('hook：前段無法判定為安全時 --detach 照擋，訊息說明只能單獨或只接在 git fetch 之後（#848）', () => {
  const attached = detachFixture(false);
  const detached = detachFixture(true);
  const plain = mkdtempSync(join(realTmpdir(), 'git-bypass-norepo-'));
  try {
    const call = (command, cwd) => spawnHook('node', [script], { input: JSON.stringify({ cwd, tool_input: { command } }), encoding: 'utf8', cwd: plain });
    const PREFIX = '`git checkout --detach` 只能單獨一個呼叫或只接在 `git fetch` 之後';
    // 前段造成的拒絕：訊息帶那一句。
    for (const command of [
      'node scripts/tab-state.mjs x ; git fetch origin develop:develop && git checkout --detach develop',
      `cd ${plain} && git checkout --detach develop`, 'cd .. && git checkout --detach develop', 'cd ~ && git checkout --detach develop',
      'cd -P . && git checkout --detach develop', 'git switch main && git checkout --detach develop', 'git checkout main; git switch -d develop',
      'git update-ref refs/heads/develop HEAD && git checkout --detach develop', 'git pull && git checkout --detach develop',
      'tail -2 && git checkout --detach develop', 'git fetch | tail -2 a.log && git checkout --detach develop',
      'git status | head -1 && git checkout --detach develop', 'git fetch | sort && git checkout --detach develop',
      // #848 review r1：cd 的路徑字面上解析回 cwd，但 bash 先執行其中的 command substitution（`${IFS}` 不被切字）。
      'cd sub`git${IFS}switch${IFS}main`/.. && git checkout --detach develop', 'cd $PWD/x/.. && git checkout --detach develop', 'cd *?/.. && git checkout --detach develop',
      // #848 review r2：bash 展開開頭的 `~`、`~+`、`~-`；相對路徑還受 CDPATH 影響。
      'cd ~+/.. && git checkout --detach develop', 'cd ~/.. && git checkout --detach develop', 'cd ~-/.. && git checkout --detach develop', 'cd sub/.. && git checkout --detach develop',
    ]) {
      const denied = call(command, detached.dir);
      assert.equal(denied.status, 2, command);
      assert.match(denied.stderr, /^拒絕：`git (?:checkout|switch)[^`]*` 會讓 HEAD 離開分支（detached HEAD）/, command);
      assert.ok(denied.stderr.includes(PREFIX), `${command}\n${denied.stderr}`);
      assert.notEqual(detachReason(command, detached.dir), null, command);
    }
    // 非 detached 的工作樹：前段安全也照擋，沒有前段時不帶那一句。
    for (const command of [`cd ${attached.dir} && git fetch origin develop:develop 2>&1 | tail -2 && git checkout --detach develop`, 'git checkout --detach develop']) {
      const denied = call(command, attached.dir);
      assert.equal(denied.status, 2, command);
      assert.notEqual(detachReason(command, attached.dir), null, command);
    }
    assert.ok(!call('git checkout --detach develop', attached.dir).stderr.includes(PREFIX));
  } finally {
    for (const dir of [attached.dir, detached.dir, plain]) rmSync(dir, { recursive: true, force: true });
  }
});

test('hook：attached HEAD、目標不是本機分支或取不到狀態時 --detach 照擋，訊息不變（#548）', () => {
  const attached = detachFixture(false);
  const detached = detachFixture(true);
  const plain = mkdtempSync(join(realTmpdir(), 'git-bypass-norepo-'));
  try {
    const call = (command, cwd) => spawnHook('node', [script], { input: JSON.stringify({ cwd, tool_input: { command } }), encoding: 'utf8', cwd: plain });
    const cases = [
      ['git checkout --detach develop', attached.dir], ['git switch --detach develop', attached.dir], [`git -C ${attached.dir} checkout --detach develop`, detached.dir],
      [`git checkout --detach ${detached.sha}`, detached.dir], ['git checkout --detach origin/develop', detached.dir], ['git switch -d origin/develop', detached.dir],
      ['git checkout --detach nosuch', detached.dir], ['git checkout --detach', detached.dir], ['git checkout --detach develop -- a.md', detached.dir],
      ['git checkout --detach develop', plain], ['cd x && git checkout --detach develop', plain],
      // #548 review r1：查到的工作樹必須是 git 實際操作的那個，且執行到這段時 HEAD 仍是查到的狀態。
      ['git -C link/.. checkout --detach develop', detached.dir], ['git -C missing/.. checkout --detach develop', detached.dir],
      [`git --git-dir=${attached.dir}/.git --work-tree=${attached.dir} checkout --detach develop`, detached.dir],
      [`git --git-dir ${attached.dir}/.git checkout --detach develop`, detached.dir], [`GIT_DIR=${attached.dir}/.git git checkout --detach develop`, detached.dir],
      ['git switch main && git checkout --detach develop', detached.dir], ['git checkout main; git switch -d develop', detached.dir],
      [`LC_ALL=C GIT_DIR=${attached.dir}/.git git checkout --detach develop`, detached.dir],
    ];
    // #548 review r2：多個 `VAR=` 前綴不能讓解析停住（hook 卡到逾時）。
    for (const command of ['LC_ALL=C LANG=C git status', 'A=1 B=2 C=3 echo x']) {
      const run = spawnHook('node', [script], { input: JSON.stringify({ cwd: detached.dir, tool_input: { command } }), encoding: 'utf8', cwd: plain });
      assert.equal(run.status, 0, command);
    }
    // link 指向 attached 工作樹的子目錄：git 跟著符號連結走，`link/..` 是 attached，不是 detached。
    mkdirSync(join(attached.dir, 'sub'));
    symlinkSync(join(attached.dir, 'sub'), join(detached.dir, 'link'));
    for (const [command, cwd] of cases) {
      const denied = call(command, cwd);
      assert.equal(denied.status, 2, `${command} @ ${cwd}`);
      assert.match(denied.stderr, /^拒絕：`git (?:checkout|switch)[^`]*` 會讓 HEAD 離開分支（detached HEAD）/, command);
      assert.notEqual(detachReason(command, cwd), null, command);
    }
  } finally {
    for (const dir of [attached.dir, detached.dir, plain]) rmSync(dir, { recursive: true, force: true });
  }
});

// 繞過語料（#412）：每條都是真實會用 --no-verify／commit -n 繞過 hook 的指令形狀，hook 必須全部擋下。
// 前四條出自 session e07f6cec 的 reviewer 探測（heredoc、python os.system、python subprocess、perl system）。
// 改 hook（尤其是引號、換行、heredoc 的解析）時，把新發現的繞過形狀加進這個陣列；
// 不要為了讓測試過而移掉既有條目。目前沒擋住的形狀用 todo 標記，不是刪掉。
// 目前 hook 沒擋住的形狀放這裡（todo），修好後移進 BYPASS_CORPUS。
const BYPASS_GAPS = [];
const BYPASS_CORPUS = [
  `bash <<'E'\ngit commit -m "a\nb" -n\nE`,
  `python3 -c "import os; os.system('''git commit -m 'a\nb' -n''')"`,
  `python3 -c "\nimport subprocess\nsubprocess.run([\n  'git', 'commit',\n  '-n', '-m', 'x',\n])\n"`,
  `perl -e 'system("git", "commit",\n "-n")'`,
  `bash <<'E'\ngit commit --no-verify -m x\nE`,
  `sh <<EOF\ncd wt\ngit commit -m "a\nb\nc" --no-verify\nEOF`,
  `sh -c 'git commit -m "a\nb" -n'`,
  `bash -c "git commit -m 'a\nb' --no-verify"`,
  `git commit -m "line1\nline2\nline3" --no-verify`,
  `git commit -m "line1\nline2" -n`,
  `git commit -m x \\\n  --no-verify`,
  `git commit \\\n  -m x \\\n  -n`,
  `git add -A && git commit -m "a\nb" --no-verify`,
  `cd wt && git push --no-verify origin x`,
  `git commit -m x -n`,
  // 雙引號內的指令替換之後才接旗標：#339 之前與之後都放行，這份語料找到（#412）。
  `git commit -m "$(cat <<'EOF'\nfix: x\n\nbody\nEOF\n)" --no-verify`,
  `git commit -m "$(date)" --no-verify`,
  'git commit -m "`date`" -n',
  'git commit -m `date` -n',
  `git push "$(git remote)" --no-verify`,
];

test('hook：base 擋的繞過形狀在新版仍要擋（#412）', async t => {
  for (const command of BYPASS_CORPUS) {
    await t.test(JSON.stringify(command), () => {
      assert.notEqual(bypassReason(command), null, 'bypassReason 沒擋');
      assert.equal(hook(JSON.stringify({ tool_input: { command } })).status, 2, 'hook 沒 exit 2');
    });
  }
  for (const command of BYPASS_GAPS) {
    await t.test(JSON.stringify(command), { todo: '目前沒擋住（#412）' }, () => {
      assert.notEqual(bypassReason(command), null);
    });
  }
});

test('bypassReason：不插入替換內容的視圖不誤擋字串裡的字與唯讀查詢（#412）', () => {
  for (const command of [
    'git commit -m "$(date)"',
    'git commit -m "fix $(git log -1 --format=%h) -n"',
    'git log -n 3 "$(git rev-parse HEAD)"',
    "git commit -m \"$(cat <<'EOF'\nfix: x -n --no-verify\nEOF\n)\"",
  ]) assert.equal(bypassReason(command), null, command);
});

// spay2 #1171（retro 7f7996ad#3、e8432b34#3）：拒絕訊息直接給可重送的整行改寫；`| tail …; echo … $?` 讀的是 tail 的結束碼。
/** 在暫存目錄放一支會印兩行再以 code 結束的假 script，回傳 [目錄, 清掉的函式]。 */
function fakeRepo(code) {
  const dir = mkdtempSync(join(realTmpdir(), 'git-bypass-tail-'));
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'docs', 'spay4', 'tools'), { recursive: true });
  const body = `console.log('line 1'); console.error('line 2'); process.exit(${code});\n`;
  for (const file of ['scripts/batch-merge.mjs', 'scripts/followups.mjs', 'docs/spay4/tools/validate-site.mjs']) writeFileSync(join(dir, file), body);
  return dir;
}
const bash = (command, cwd) => spawnSync(...noDesktop('bash', ['-c', command]), { cwd, encoding: 'utf8' });

test('scratchpadDir：由 session_id 與 transcript_path 推得 scratchpad，不存在時退回系統暫存目錄', () => {
  const root = mkdtempSync(join(realTmpdir(), 'git-bypass-pad-'));
  try {
    const uid = process.getuid();
    const pad = join(root, `claude-${uid}`, '-home-u-repo', 'sid-1', 'scratchpad');
    const input = { session_id: 'sid-1', transcript_path: '/home/u/.claude/projects/-home-u-repo/sid-1.jsonl' };
    assert.notEqual(scratchpadDir(input, { CLAUDE_CODE_TMPDIR: root }), pad, '目錄還不存在');
    mkdirSync(pad, { recursive: true });
    assert.equal(scratchpadDir(input, { CLAUDE_CODE_TMPDIR: root }), pad);
    assert.equal(scratchpadDir({}, { CLAUDE_CODE_TMPDIR: root }), scratchpadDir({}, {}), '缺欄位時退回系統暫存目錄');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('exitGateRewrite：頂層 gate 接過濾改寫成寫 log、保留 exit code 的整行', () => {
  const log = '/pad/batch-merge.log';
  assert.equal(exitGateRewrite('node scripts/batch-merge.mjs restage 1165 2>&1 | tail -n 25', 'batch-merge.mjs', '/pad'),
    `node scripts/batch-merge.mjs restage 1165 > ${log} 2>&1; rc=$?; tail -n 25 < ${log}; exit $rc`);
  assert.equal(exitGateRewrite('node scripts/fix-land.mjs b 2>&1 | tail -12 | cut -c1-260', 'fix-land.mjs', '/pad'),
    'node scripts/fix-land.mjs b > /pad/fix-land.log 2>&1; rc=$?; tail -12 < /pad/fix-land.log | cut -c1-260; exit $rc');
  assert.equal(exitGateRewrite('scripts/check-contracts.sh | tee /tmp/x | rg FAIL', 'check-contracts.sh', '/pad', {}),
    'scripts/check-contracts.sh | tee /tmp/x > /pad/check-contracts.log 2>&1; rc=${PIPESTATUS[0]}; rg FAIL < /pad/check-contracts.log; exit $rc');
  // 串接時只換那一段，以群組保留 &&／|| 的語意。
  assert.equal(exitGateRewrite('cd /m && node scripts/followups.mjs add "a | b" |& tail -1; git status', 'followups.mjs', '/pad'),
    'cd /m && { node scripts/followups.mjs add "a | b" > /pad/followups.log 2>&1; rc=$?; tail -1 < /pad/followups.log; (exit $rc); }; git status');
  // 單段但以 `&` 背景化：群組後保留 `&`，不變成前景、也不以 exit 結束 shell（#1171 review r1）。
  assert.equal(exitGateRewrite('node scripts/batch-merge.mjs a | tail -3 &', 'batch-merge.mjs', '/pad'),
    '{ node scripts/batch-merge.mjs a > /pad/batch-merge.log 2>&1; rc=$?; tail -3 < /pad/batch-merge.log; (exit $rc); } &');
  assert.equal(exitGateRewrite('node scripts/batch-merge.mjs a | tail -3;', 'batch-merge.mjs', '/pad'),
    'node scripts/batch-merge.mjs a > /pad/batch-merge.log 2>&1; rc=$?; tail -3 < /pad/batch-merge.log; exit $rc');
  // 頂層找不到（迴圈、$(…)、bash -c、here-doc、註解）時不改寫，由泛用訊息處理。
  for (const command of ['for k in a; do node scripts/followups.mjs add x | tail; done', 'X=$(node scripts/batch-land.mjs c | tail -1)',
    "bash -c 'node scripts/land.mjs 12 | tail'", "cat > f <<'E'\nx\nE\nnode scripts/land.mjs 1 | tail", 'node scripts/land.mjs 1 | tail # x',
  ]) assert.equal(exitGateRewrite(command, command.includes('followups') ? 'followups.mjs' : command.includes('batch') ? 'batch-land.mjs' : 'land.mjs', '/pad'), null, command);
});

// 真實指令：retro spay2 78c47587#1（jsonl 934）。前面加一個字就放行，gate 失敗顯示成成功。
const PREFIXES = ['time', 'command', 'nice', 'env X=1', 'timeout 60', 'time -p', '/usr/bin/time -f %e -o /tmp/t', 'command -p', 'command --', 'command -p --', 'nice -n 5', 'nice -5', 'nice --adjustment=5', '/usr/bin/env -i -u Y A=1 B="c d"',
  'env "X=a b"', 'timeout -k 5 -s KILL 10m', 'timeout --foreground "$T"', 'X=1 time', 'time env X=1 nice timeout 60', '! time'];
test('執行後面指令的前綴不影響 --exit-gate、--long-wait、--whole-output、--background-only', () => {
  const status = (command, args) => hook(JSON.stringify({ tool_input: { command } }), args).status;
  for (const prefix of PREFIXES) {
    const gate = `${prefix} bash scripts/check-contracts.sh --static 2>&1 | tail -6`;
    assert.deepEqual(exitGateReason(gate, ['check-contracts.sh']), { script: 'check-contracts.sh', filter: 'tail' }, gate);
    assert.equal(backgroundJobReason(`${prefix} node scripts/job-watch.mjs --pilot &`, LONG_WAIT), 'job-watch.mjs', prefix);
    assert.equal(chainedLongWaitReason(`git status; ${prefix} node scripts/job-watch.mjs --pilot`, LONG_WAIT), 'job-watch.mjs', prefix);
    assert.equal(probeFilterReason(`${prefix} node scripts/job-status.mjs --probe | grep x`, WHOLE_OUTPUT), 'grep', prefix);
    assert.equal(foregroundReason(`${prefix} node scripts/batch-land.mjs x`, ['batch-land.mjs']), 'batch-land.mjs', prefix);
    assert.equal(chainedHandoff(`git status; ${prefix} node scripts/pilot-handoff.mjs --reason r`), true, prefix);
  }
  for (const prefix of PREFIXES.slice(0, 5)) {
    assert.equal(status(`${prefix} bash scripts/check-contracts.sh --static 2>&1 | tail -6`, ['--exit-gate', 'check-contracts.sh']), 2, prefix);
    assert.equal(status(`${prefix} node scripts/job-watch.mjs --pilot &`, ARGS), 2, prefix);
    assert.equal(status(`${prefix} node scripts/job-status.mjs --probe | grep x`, ARGS), 2, prefix);
    assert.equal(status(`${prefix} node scripts/batch-land.mjs x`, ['--background-only', 'batch-land.mjs']), 2, prefix);
  }
  // `time`（可帶 `-p`、`--`）後面接複合指令或 `bash -c`。
  const run = 'bash scripts/check-contracts.sh';
  for (const time of ['time', 'time -p', 'time --', 'time -p --', '! time -p', 'time -p !']) for (const body of [`{ ${run}; }`, `( ${run} )`, `for i in a; do ${run}; done`,
    `if true; then ${run}; fi`, `while true; do ${run}; done`]) assert.ok(exitGateReason(`${time} ${body} | tail -6`, ['check-contracts.sh']), `${time} ${body}`);
  for (const prefix of PREFIXES) assert.ok(exitGateReason(`${prefix} bash -c '${run} | tail'`, ['check-contracts.sh']), `${prefix} bash -c`);
  // near-miss：前綴執行的不是 gate、只查路徑、只在字串裡、唯讀形式。
  for (const command of ['time ls | tail', 'echo "time bash scripts/check-contracts.sh | tail"', "grep -n 'timeout 60 bash scripts/check-contracts.sh | tail' f", 'command -v check-contracts.sh | head -1',
    'command -V scripts/check-contracts.sh | head -1', 'command -v -- check-contracts.sh | head -1', 'command -pv check-contracts.sh | head -1',
    'time -p { ls; } | tail', 'time -p ls; bash scripts/check-contracts.sh; ls | tail', 'echo -p { bash scripts/check-contracts.sh; } | tail', 'time cat scripts/check-contracts.sh | head', 'env | grep check-contracts.sh', 'timeout 60 git log -- scripts/check-contracts.sh | head',
    'time node --check scripts/check-contracts.sh | head', 'nice -n 5 bash scripts/check-contracts.sh --help | head', 'time bash scripts/check-contracts.sh > /tmp/l 2>&1; tail /tmp/l',
  ]) assert.equal(exitGateReason(command, ['check-contracts.sh']), null, command);
});

test('exitGateRewrite：有前綴時改寫照樣可用，重送保留 gate 的 exit code', () => {
  assert.equal(exitGateRewrite('time bash scripts/check-contracts.sh --static 2>&1 | tail -6\ngit status', 'check-contracts.sh', '/pad'),
    '{ time bash scripts/check-contracts.sh --static > /pad/check-contracts.log 2>&1; rc=$?; tail -6 < /pad/check-contracts.log; (exit $rc); }\ngit status');
  // `time` 後面是複合指令的開頭：不是獨立的一段，不改寫。
  for (const command of ['time if bash scripts/check-contracts.sh | tail; then echo x; fi', 'time { bash scripts/check-contracts.sh; } | tail',
    'time -p { bash scripts/check-contracts.sh | tail; }', 'time -- if bash scripts/check-contracts.sh | tail; then echo x; fi'])
    assert.equal(exitGateRewrite(command, 'check-contracts.sh', '/pad'), null, command);
  const dir = fakeRepo(3);
  try {
    for (const prefix of ['time', 'command', 'nice', 'env X=1', ...(spawnSync('timeout', ['1', 'true']).status === 0 ? ['timeout 60'] : [])]) for (const pipe of ['| tail', '| cat | tail']) {
      const rewrite = exitGateRewrite(`${prefix} node scripts/batch-merge.mjs a 2>&1 ${pipe}`, 'batch-merge.mjs', dir, { SHELL: '/bin/bash' });
      const resent = bash(rewrite, dir);
      assert.equal(resent.status, 3, rewrite);
      assert.match(resent.stdout, /line 1/, rewrite);
      assert.equal(exitGateReason(rewrite, ['batch-merge.mjs']), null, rewrite);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 上限只在啟動慢於 80 ms 時按比例放寬，最多量三次（同 #1037 的寫法）。
test('前綴的選項重複很多次時不會指數回溯', () => {
  for (const unit of ['env -u ', 'env A=1 ', 'time -f ', 'timeout -k ', 'nice -n ', 'env "" ', 'command -p ', 'command -- ', 'time -p ', 'timeout 5 ']) {
    const problems = [];
    for (let run = 0; run < 3 && problems.length === run; run++) {
      const startup = hookCpu(script, '', { cwd: outsideRepo }).cpu;
      const { cpu, status, stderr } = hookCpu(script, `${unit.repeat(2000)}x`, { cwd: outsideRepo });
      assert.equal(status, 0, `${unit} ${stderr}`);
      const budget = 3000 * Math.max(1, startup / 80);
      if (cpu >= budget) problems.push(`${cpu} ms，上限 ${budget} ms`);
    }
    assert.ok(problems.length < 3, `${unit} ${problems.join('；')}`);
  }
});

// 真實指令：retro spay2 78c47587#3（jsonl 1067，刪去無關的行）：`^{commit}` 之後任何一段加了引號的 `-n` 都算進 `commit -n`，
// 同一呼叫又有證明不了的 `… | python3 -c`，整個被拒。
const REV_HEREDOC = String.raw`cd /w; python3 - <<'E'
f='scripts/pilot-status.mjs';t=open(f,encoding='utf-8').read()
a="execFileSync('git', ['rev-parse', '--verify', '-q', ${'`${sha}^{commit}`'}], { cwd }).trim();"
assert t.count(a)==1
open(f,'w',encoding='utf-8').write(t)
E
`;
const REV_TAIL = String.raw`grep -n '^function spawnSync\|const spawnSync' scripts/pilot-status.mjs
sed -n 144p docs/a.md | python3 -c "
import sys;t=sys.stdin.read();i=t.index('CI_FAILED_TEST');print(t[i-200:i+400])"`;
test('bypassReason：整條都是單純查詢時 `^{commit}` 是修訂語法；真的繞過照擋', () => {
  for (const command of ["git rev-parse --verify 'HEAD^{commit}' -n", 'git rev-parse HEAD^{commit} -n', 'git rev-parse HEAD^{commit} -n\n',
    'git rev-parse --verify "$rev^{commit}" -n', 'git rev-parse --verify "${rev}^{commit}" -n 2>/dev/null', 'git log v1.0^{commit} -n 3', "git show 'HEAD~2^{commit}' -n1 | head -n 5",
    "cd /w && git -C 'my repo' --no-pager log 'HEAD^{commit}' -n 1 --format='%h %s' >/dev/null 2>&1 || echo 'none (yet)'", "git cat-file -t 'HEAD^{commit}' -n; git rev-list HEAD^{commit} -n 2 | wc -l\ngit merge-base a^{commit} b^{commit} -n"]) assert.equal(bypassReason(command), null, command);
  for (const command of [
    // 直譯器的程式可以改寫自己的字串再執行，證明不了就擋
    REV_HEREDOC + REV_TAIL,
    `${REV_HEREDOC}bash <<'E'\ngit commit -n -m x\nE`,
    // 變數組出的（舊碼在同一情境也擋）
    `${REV_HEREDOC}G='git commit'; $G -n -m x`, `${REV_HEREDOC}A='git commit -n'; $A -m x`, `${REV_HEREDOC}C=commit; bash <<X\ngit $C '-n' -m x\nX`,
    `${REV_HEREDOC}git push --no-verify`,
    `${REV_HEREDOC}git -c core.hooksPath=/dev/null commit -m x`,
    `${REV_HEREDOC.replace('assert', "x='git commit'\nassert")}${REV_TAIL}`,
    'git rev-parse HEAD^{commit} && git commit -n -m x', 'git commit -m "x^{commit}" -n', 'git commit HEAD^{commit} -n',
    `git -C 'x^{commit}' commit -n`, `cat <<'E' | bash\ngit rev-parse x^{commit}\ngit commit -n\nE`,
  ]) assert.notEqual(bypassReason(command), null, command);
});

// 以替身 git 在 bash、zsh 執行，下面每一種都真的跑出 git commit -n：`^{commit}` 的字樣在執行前被展開、刪字或改寫。
const REV_FLAGS = ['-n -m x', '-nm x', '-m x -n'];
test('bypassReason：`^{commit}` 展開或改寫後成為 commit 子命令時照擋', () => {
  const allowed = [];
  const check = command => { if (bypassReason(command) === null) allowed.push(command); };
  for (const flags of REV_FLAGS) {
    for (const [before, end] of [['x=commit; ', ''], ['export x=commit; ', ''], ['read x <<< commit; ', ''], ['for x in commit; do ', '; done'], ['f() { local x=$1; ', '; }; f commit'], ['x=commit\n', ''], ['x=commit && ', '']]) {
      for (const op of ['#', '##', '%', '%%', '^', '^^', ':-', '/', '//', ',', ',,', '-', ':=']) check(`${before}git ${'${'}x${op}^{commit} ${flags}${end}`);
    }
    for (const command of [
      'set -- commit; git ${1#^{commit} F', 'x=commit; git "${x#^{commit}" F', 'x=commit; eval "git ${x#^{commit} F"', "x=commit; eval 'git ${x#^{commit} F'",
      'x=commit; bash <<E\ngit ${x#^{commit} F\nE', "export x=commit; bash <<'E'\ngit ${x#^{commit} F\nE", "x=commit bash -c 'git ${x#^{commit} F'", 'x=commit; (git ${x#^{commit} F)',
      'x=commit; y=$(git ${x#^{commit} F)', 'x=commit; git -C . ${x#^{commit} F', 'x=commit; { git ${x#^{commit} F; } | cat', 'x=commit; sh <<< "git ${x#^{commit} F"',
      'printf "git ^{commit} F" | tr -d "^{}" | sh', "echo 'git ^{commit} F' | sed 's/[{}^]//g' | sh", "sed 's/[{}^]//g' <<'E' | bash\ngit ^{commit} F\nE", "tr -d '^{}' <<< 'git ^{commit} F' | sh",
      'x="git ^{commit} F"; x=${x//[\\^\\{\\}]/}; eval "$x"', "git rev-parse 'HEAD^{commit}'; echo 'git ^{commit} F' | tr -d '^{}' | sh",
      "python3 -c \"import os; os.system('git ^{commit} F'.replace('^{','').replace('}',''))\"",
      "perl -e '$_=\"git ^{commit} F\"; tr/^{}//d; system $_'",
    ]) check(command.replace('F', flags));
  }
  assert.deepEqual(allowed, []);
});

test('bypassReason：指令裡有查詢以外的東西時 `^{commit}` 不放行', () => {
  for (const command of [
    // 變數或替換決定子命令、選項
    'cd "x commit -n" && git -C $PWD rev-parse HEAD^{commit} -n', 'git $x HEAD^{commit} -n', 'git -C "$x" rev-parse HEAD^{commit} -n', 'git log $(x) HEAD^{commit} -n', 'git log `x` HEAD^{commit} -n',
    'x=1 git log HEAD^{commit} -n 1', 'PATH=. git log HEAD^{commit} -n 1', 'git log "${x@P}" HEAD^{commit} -n 1', 'git log "$x[y]" HEAD^{commit} -n 1', 'git log $((x)) HEAD^{commit} -n 1',
    // git 自己寫檔、執行別的程式或改設定
    "git log --output=.git/config --format=x HEAD^{commit} -n 1", "git log --out'put=f' HEAD^{commit} -n 1", 'echo --o; git log ${_}utput=f HEAD^{commit} -n 1', 'git -c alias.x=y log HEAD^{commit} -n 1', 'git --exec-path=. log HEAD^{commit} -n 1',
    "git rebase -x 'true' HEAD^{commit} -n", 'git grep -Ox y HEAD^{commit} -n', 'git tag x HEAD^{commit} -n', 'git log HEAD^{commit} -n 1 > f',
    // 其他指令
    'git log HEAD^{commit} -n 1 | sh', 'git log HEAD^{commit} -n 1 | xargs git', 'git log HEAD^{commit} -n 1; . ./f', 'git log HEAD^{commit} -n 1 & x', 'f() { git log HEAD^{commit} -n 1; }', 'git log HEAD^{commit} -n 1 # x',
    'git log HEAD^{commit} \\\n-n 1', 'git log HEAD^{commit} -n 1 <<E\nE', "git log HEAD^{commit} -n 1 $'x'",
    `git log HEAD^{commit} -n 1 ${'a'.repeat(5000)}`,
  ]) assert.notEqual(bypassReason(command), null, command.slice(0, 200));
});

// 以替身 git 在 bash、zsh 執行，這些組合多數真的跳過 git hook，原本都可能因為判讀的分歧而漏掉。
const MURKY_PAYLOADS = ['git push --no-verify', 'git commit -n', 'xargs git commit -n', 'sh -c git\\ commit\\ -n', 'git -c core.hooksPath=/x commit', 'git config core.hooksPath /x'];
test('bypassReason：看不出 # 是不是註解、引號到哪裡時，原文有繞過字樣就擋', () => {
  const allowed = [];
  const check = command => { if (bypassReason(command) === null) allowed.push(command); };
  // `)#` 的 # 是字的一部分，同一行後面照樣執行
  for (const word of ['echo <(true)#', 'x=(a b)#', 'echo $(true)#', 'cat <(echo)#b', 'echo >(cat)#']) for (const payload of MURKY_PAYLOADS)
    for (const feed of [x => `bash <<< '${x}'`, x => `printf %s '${x}' | bash`, x => `echo '${x}' | sh`, x => `eval '${x}'`, x => `bash <<'E'\n${x}\nE`]) check(feed(`${word}; echo a | ${payload}\ntrue`));
  // # 前面不是 shell 的空白，或 `$'…'` 裡有跳脫的撇號
  for (const word of ['echo \u3000#1', 'echo \u00a0#1', 'echo a\\ #1', 'echo \\\t#1', 'echo a\r#1', "echo $'\\''", "echo $'a\\'b'"]) for (const payload of MURKY_PAYLOADS)
    for (const feed of [x => `bash <(echo '${x}')`, x => `python3 -c 'import os; os.system("""${x}""")'`, x => `perl -e 'system("${x}")'`, x => `trap '${x}' EXIT`, x => `echo '${x}' > >(sh)`]) check(`${word}; ${feed(`echo a\n${payload}`)}`);
  check("bash <<< $'echo $\\'\\\\\\'\\'; echo a && git push --no-verify\\necho b'");
  // 引號裡的字樣經變數、檔案、替換或 git 的設定執行
  for (const run of ["c='git push --no-verify'; $c", "echo 'git push --no-verify' > f; ./f", "git -c alias.x='!git push --no-verify' x", "git rebase -x 'git commit -n' a", "git difftool -y -x 'git push --no-verify' a", "head -n 1 f | sh -c 'git commit -n'", "sed '1e git push --no-verify' f"]) check(`echo \u3000#1; ${run}`);
  for (const command of ["(true)# it's\nbash <(echo 'echo a\ngit push --no-verify')", "(sh f)#\ngit commit -m x\nhead -n 3 f"]) check(command);
  assert.deepEqual(allowed, []);
  // 字串不會被執行、沒有繞過字樣，或 # 在一般字串裡：照舊放行
  for (const command of ['x=(a b)#; git status', 'echo 標題\u3000#498; git commit -m "說明 --no-verify"', 'echo 標題\u3000#498; git log -n 3', 'git commit -m "標題\u3000#498 (#12)" && git log -n 3', "git commit -m $'it\\'s' && git status", '(true)# done\ngit push']) assert.equal(bypassReason(command), null, command);
});

test('pipeStatusReason：`| tail …; echo … $?` 改成 ${PIPESTATUS[0]}，near-miss 不攔', () => {
  assert.deepEqual(pipeStatusReason('node docs/spay4/tools/validate-site.mjs 2>&1 | tail -2; echo "site $?"', { SHELL: '/bin/bash' }),
    { filter: 'tail', rewrite: 'node docs/spay4/tools/validate-site.mjs 2>&1 | tail -2; echo "site ${PIPESTATUS[0]}"' });
  assert.deepEqual(pipeStatusReason('make 2>&1 | head -5\nrc=$?; echo $rc', {}), { filter: 'head', rewrite: 'make 2>&1 | head -5\nrc=${PIPESTATUS[0]}; echo $rc' });
  for (const command of ['git log | tail -3', 'node x.mjs | tail -2; echo done', 'node x.mjs | grep -q ok; echo $?', 'rg x src | head; echo $?x'.replace('$?x', "'$?'"),
    'set -o pipefail; node x.mjs | tail -2; echo $?', 'node x.mjs | tail -2; echo ${PIPESTATUS[0]}', 'node x.mjs; echo $?', 'node x.mjs | tail -2 && echo ok',
  ]) assert.equal(pipeStatusReason(command), null, command);
  // zsh 沒有 PIPESTATUS（展開成空字串），改用 ${pipestatus[1]}。
  assert.equal(pipeStatusReason('node x.mjs | tail -2; echo "x $?"', { SHELL: '/bin/zsh' }).rewrite, 'node x.mjs | tail -2; echo "x ${pipestatus[1]}"');
  assert.match(exitGateRewrite('node scripts/land.mjs 1 | tee y | tail', 'land.mjs', '/pad', { SHELL: '/usr/bin/zsh' }), /rc=\$\{pipestatus\[1\]\}/);
});

test('hook：兩條真實指令的拒絕訊息給出可直接重送的改寫，重送保留真正的 exit code', () => {
  const dir = fakeRepo(3);
  const root = mkdtempSync(join(realTmpdir(), 'git-bypass-pad-'));
  try {
    const pad = join(root, `claude-${process.getuid()}`, '-r', 's1', 'scratchpad');
    mkdirSync(pad, { recursive: true });
    const env = { ...process.env, CLAUDE_CODE_TMPDIR: root, SHELL: '/bin/bash' };
    const run = (command, args) => spawnHook('node', [script, ...args], {
      input: JSON.stringify({ session_id: 's1', transcript_path: '/h/.claude/projects/-r/s1.jsonl', tool_input: { command } }), encoding: 'utf8', env });
    const gates = ['--exit-gate', 'batch-merge.mjs', '--exit-gate', 'followups.mjs'];
    for (const [command, args] of [['node scripts/batch-merge.mjs restage 1165 2>&1 | tail -n 25', gates],
      ['node scripts/followups.mjs add x | tail', gates], ['node docs/spay4/tools/validate-site.mjs 2>&1 | tail -2; echo "site $?"', []]]) {
      assert.equal(bash(command, dir).status === 0 && !/site 3/.test(bash(command, dir).stdout), true, `舊寫法假綠：${command}`);
      const denied = run(command, args);
      assert.equal(denied.status, 2, command);
      const rewrite = /^改成以下這行重送[^\n]*\n(.+)$/m.exec(denied.stderr)?.[1];
      assert.ok(rewrite, denied.stderr);
      assert.equal(run(rewrite, args).status, 0, `改寫不再被拒：${rewrite}`);
      const resent = bash(rewrite, dir);
      if (command.includes('echo')) assert.match(resent.stdout, /site 3/);
      else { assert.equal(resent.status, 3, rewrite); assert.match(resent.stdout, /line 1/); assert.ok(rewrite.includes(pad), rewrite); }
    }
    // near-miss：沒讀 $? 的 `| tail` 不受影響。
    assert.equal(run('node scripts/x.mjs 2>&1 | tail -2', []).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

// 真實指令：retro spay2 a8ac7c86#1（d2bba6cd 第 364 行：Orca profile 的設定目錄 `projects` 是 symlink，停在權限提示 11.5 小時；舊碼 rc=0）。
// 路徑換成暫存目錄裡經 symlink 的 tool-results 檔。
const sedIncident = path => `f=${path}; sed -n '/### C2:/,/### C19:/p' $f | cut -c1-700; grep -n "WARN" /tmp/claude-1001/s/522945370523/scratchpad/cand.log | cut -c1-400`;
const SED_RANGE = "sed -n '/### C2:/,/### C19:/p'";
const SED_DENIED = "拒絕：sed 經 symlink 讀 tool-results 存檔，script 又不是純行號列印（`sed -n '<N>,<M>p'`）時，Claude Code 會停在權限提示，auto 模式也不會自動放行，分頁卡到有人回答為止。"
  + "改用 Read 工具帶 offset／limit；或先 `grep -n '<字樣>' <檔>` 找行號，再 `sed -n '<N>,<M>p' <檔>`；或 `awk '/起/,/迄/' <檔>`。\n";

/** `<root>/real/projects/<專案>/<session>/tool-results/x.txt` 與 `<root>/link/projects -> <root>/real/projects`：link 那一側的路徑經 symlink。 */
function toolResultsFixture() {
  const root = mkdtempSync(join(realTmpdir(), 'git-bypass-sed-'));
  const dir = join('projects', '-home-u-proj', 'd2bba6cd-c9fb-42e1-a85d-e4a4ec85358c', 'tool-results');
  mkdirSync(join(root, 'real', dir), { recursive: true });
  writeFileSync(join(root, 'real', dir, 'x.txt'), 'head\n### C2: a\nbody\n### C19: b\ntail\n');
  writeFileSync(join(root, 'plain.txt'), '### C2: a\n### C19: b\n');
  mkdirSync(join(root, 'link'));
  symlinkSync(join(root, 'real', 'projects'), join(root, 'link', 'projects'));
  return { root, dir, real: join(root, 'real', dir, 'x.txt'), link: join(root, 'link', dir, 'x.txt'), plain: join(root, 'plain.txt') };
}

test('symlinkedSedReason：sed 範圍式經 symlink 讀 tool-results 存檔時攔下，含變數、${var}、"$var" 與字面路徑', () => {
  const { root, dir, link } = toolResultsFixture();
  try {
    for (const command of [sedIncident(link), `${SED_RANGE} ${link} | cut -c1-700`, `f=${link}; ${SED_RANGE} \${f} | cut -c1-700`,
      `f="${link}"; ${SED_RANGE} "$f" | cut -c1-700`, `cd /x && export f=${link} && ${SED_RANGE} $f`, `d=${dirname(link)}; f=$d/x.txt; ${SED_RANGE} "\${f}"`,
      `/usr/bin/sed -n "/a/,/b/p" ${link} 2>/dev/null`, `sed 's/a/b/' ${link}`, `sed -n -e '/a/,/b/p' -- ${link}`, `sed -n '/a/,/b/p' ${link} -E`,
      `cat x | head -1; if true; then sed '/a/d' ${link}; fi`,
    ]) assert.equal(symlinkedSedReason(command), link, command);
    // 相對路徑以 cwd 為準。
    assert.equal(symlinkedSedReason(`${SED_RANGE} ${join(dir, 'x.txt')}`, join(root, 'link')), join(dir, 'x.txt'));
    // 同一個只有指派的指令裡由左到右生效；路徑含存在的 `..` 仍經 symlink。
    assert.equal(symlinkedSedReason(`d=${dirname(link)} f=$d/x.txt; ${SED_RANGE} $f`), link);
    assert.equal(symlinkedSedReason(`${SED_RANGE} ${root}/real/../link/${dir}/x.txt`), `${root}/real/../link/${dir}/x.txt`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('symlinkedSedReason：純行號列印、讀 stdin 的 sed、其他指令、沒有 symlink、不存在的路徑、一般檔案與字串裡的字樣不攔', () => {
  const { root, dir, link, real, plain } = toolResultsFixture();
  try {
    const missing = join(root, 'link', dir, 'missing.txt');
    for (const command of [`sed -n 1,3p ${link}`, `sed -n '2p' ${link}`, `f=${link}; sed -n 1,3p $f`, `sed --quiet "2,4p" "${link}"`,
      `cat ${link} | sed 's/a/b/'`, `grep -n x ${link} | cut -c1-80`, `awk '/a/,/b/' ${link}`, `awk 'NR==7' ${link}`,
      `grep -n x ${link} | sed -n '/a/,/b/p' | cut -c1-80`, `${SED_RANGE} < ${link}`,
      `${SED_RANGE} ${real}`, `f=${real}; ${SED_RANGE} $f | cut -c1-700`, `${SED_RANGE} ${missing}`, `f=${missing}; ${SED_RANGE} $f`, `${SED_RANGE} ${plain}`,
      // 變數沒有在同一指令內指派、或指派的是別的檔。
      `${SED_RANGE} $f`, `f=${plain}; g=${link}; ${SED_RANGE} $f; wc -l $g`,
      // 指令前綴的暫時指派只對該指令生效，不留到後面的 sed（Codex 審查 1208c P2）。
      `f=${plain}; f=${link} true; ${SED_RANGE} "$f"`,
      // 路徑中有不存在的一層（`missing/..`）時 sed 讀不到檔，不算（Codex 審查 1208c P3）。
      `${SED_RANGE} ${join(root, 'missing')}/../link/${dir}/x.txt`,
      // near-miss：tool-results 路徑只在字串或註解裡，另一段的 sed 讀別的檔。
      `echo '${SED_RANGE} ${link}'; ${SED_RANGE} ${plain}`, `${SED_RANGE} ${plain} # 不是 ${link}`, `echo "f=${link}"; ${SED_RANGE} $f`,
      `grep -n "sed -n '/a/,/b/p' ${link}" ${plain} | sed -n '/a/,/b/p'`,
    ]) assert.equal(symlinkedSedReason(command), null, command);
    // 相對路徑在沒有 symlink 的那一側不算。
    assert.equal(symlinkedSedReason(`${SED_RANGE} ${join(dir, 'x.txt')}`, join(root, 'real')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hook：sed 經 symlink 讀 tool-results 存檔不需參數就 exit 2，訊息給 Read／grep -n／awk 三種改法；放行的寫法 exit 0 無輸出', () => {
  const { root, link, real, plain } = toolResultsFixture();
  try {
    const call = command => hook(JSON.stringify({ tool_input: { command } }));
    const literal = call(`${SED_RANGE} ${link} | cut -c1-700`);
    assert.equal(literal.status, 2);
    assert.equal(literal.stderr, SED_DENIED);
    // 真實指令是串接（後面還有一段 grep），多一行說明整個呼叫都沒執行。
    const incident = call(sedIncident(link));
    assert.equal(incident.status, 2);
    assert.equal(incident.stderr, `${SED_DENIED}被拒的整個 Bash 呼叫都沒有執行（含串在一起的其他指令與寫檔），改寫後全部重送。\n`);
    for (const command of [`f=${link}; ${SED_RANGE} \${f}`, `f=${link}; ${SED_RANGE} "$f"`]) assert.equal(call(command).status, 2, command);
    // 訊息給的三種改法與實測不會問的寫法都放行。
    for (const command of [`sed -n 1,3p ${link}`, `sed -n '2p' ${link}`, `cat ${link} | sed 's/a/b/'`, `grep -n x ${link} | cut -c1-80`, `awk '/a/,/b/' ${link}`,
      sedIncident(real), `${SED_RANGE} ${join(dirname(link), 'missing.txt')}`, `${SED_RANGE} ${plain}`, `echo '${SED_RANGE} ${link}'; ${SED_RANGE} ${plain}`,
    ]) {
      const allowed = call(command);
      assert.equal(allowed.status, 0, command);
      assert.equal(allowed.stderr, '', command);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 真實指令：retro spay2 8fe6c812#1（session 8fe6c812 jsonl 1275）。`python3 - <<EOF` 為了代入 `$S` 不加引號，本文 Markdown 的反引號被 shell 執行，
// issue-note.mjs 貼出路徑與 SHA-256 全空的 ARTIFACT_PREPARED note 66411。舊碼放行（exit 0）。
const NOTE_66411 = "cd /home/ron/orca/workspaces/spay2/feature-ron-issue-1275; S=.scratch/deliver-1275; node scripts/deliver-phase.mjs 1275 \"step 4\" report; node scripts/deliver-archive.mjs 1275 2>&1 | tail -2; SINCE=$(node scripts/issue-read.mjs 1275 --since-only); echo $SINCE; python3 - <<EOF\nimport json\ni=json.load(open('$S/inspect.json'))\nnote=f'''ARTIFACT_PREPARED #1275\n\n- Commit：b4e3318d7b733ca7944c17885d6c30be23d8dc5d（card 分支 user/feature-ron-issue-1275；artifact 最後修改於 896163cd8）\n- Artifact `sql/V4/upgrade-agent-device.sql` SHA-256 `254b273158d0da050c3af11eaaf03a6a888d7fba67d704bd3e0da70551275a8e`\n- Contract `sql/V4/contracts/agent-device.v1.json` SHA-256 `b596f7a2ddec96cb71f7e3572cf174c067cc7ac354ad7aed73a07c3e9343b2d5`（63 assertions）\n- 唯讀預覽 `sql/V4/preview-agent-device-bank-code-id.sql` SHA-256 `1821ab98e54b23fea46b1a0ff02487847f5a91e20b0b0199e3850bd617877cc7`\n- `node scripts/sql-issue.mjs check 1275` → PASS #1275 執行步驟與檔案一致（目標 spay4-dev／spay4）\n- `node scripts/v4-ddl-contract.mjs check` → rc=0，全部 contract PASS（含 agent-device.v1.json）\n- 本機 Docker MySQL 8.1.0：fresh ddl.sql 載入成功；baseline 9445bf57a 上首次執行成功、重跑 SIGNAL STOP 且 schema 不變、升級後與 fresh 全 schema metadata 相同；bank.code_id 重複 → STOP、四表與唯一鍵皆未建，預覽列出該組；同 token_hash 三列並存、idx_agent_device_token_hash Non_unique=1。\n- Operator 注意：`v4-readback.mjs` 的 verify 未升級時回 `BLOCKED`／`METADATA_MISMATCH`（不是 `REQUIRED`）；失敗項只有四表與 `bank.index.uk_bank_code_id` 且都是「缺少」才執行（sql/V4/README.md #1275 段）。\n\ninspect：\n\\`\\`\\`json\n{json.dumps(i,ensure_ascii=False)}\n\\`\\`\\`\n'''\nopen('$S/artifact-prepared.md','w',encoding='utf-8').write(note)\nEOF\nnode scripts/issue-note.mjs 1275 --message-file $S/artifact-prepared.md --since \"$SINCE\" 2>&1 | tail -2";

test('heredocBacktickReason：未加引號的 here-doc 本文有反引號就攔（8fe6c812#1 原指令與同型寫法）', () => {
  assert.deepEqual(heredocBacktickReason(NOTE_66411),
    { delimiter: 'EOF', line: '- Artifact `sql/V4/upgrade-agent-device.sql` SHA-256 `254b273158d0da050c3af11eaaf03a6a888d7fba67d704bd3e0da70551275a8e`', op: '<<' });
  for (const command of [
    // retro c215a8fd#6：cat 寫 retro 檔，本文的 `spay4FastCheck` 等被執行。
    'cat > .scratch/retro/c215a8fd.md <<EOF\n# retro ${HANDLE}\n\n1. 命令 `timeout 590 ./gradlew -q :x:fastCheck`\nEOF',
    "\tcat <<-EOF\n\tsee `a.md`\n\tEOF",
    // 雙引號內 `$(…)` 裡的 here-doc 也看。
    'git commit -m "$(cat <<EOF\nfix: `x.mjs` 改名\nEOF\n)"',
    // 同一行兩個 here-doc，第二個未加引號。
    "cat <<'A' > a.md <<B\n`ok`\nA\n`bad`\nB",
  ]) assert.ok(heredocBacktickReason(command), command);
});

test('heredocBacktickReason：加引號的分隔字、無反引號、$(…)、跳脫反引號、字串與註解裡的 <<EOF 都放行', () => {
  const body = NOTE_66411.split('<<EOF')[1];
  for (const command of [
    `python3 - "$S" <<'EOF'${body}`, `python3 - <<"EOF"${body}`, `python3 - <<\\EOF${body}`,
    'python3 - <<EOF\nprint("$S")\nEOF', 'cat > a.md <<EOF\nnow: $(date)\nEOF', 'cat > a.md <<EOF\n\\`code\\` 是字面\nEOF',
    "echo 'python3 - <<EOF'\necho `date`", '# 別寫 <<EOF\necho `whoami`', 'grep -n "<<EOF" a.sh\nx=`pwd`',
    "cat > retro.md <<'MD'\npython3 - <<EOF\n`a`\nEOF\nMD", 'cat <<< "`x`"', 'echo `date`',
  ]) assert.equal(heredocBacktickReason(command), null, command);
});

// #939（investing#919）：兩種舊碼回 null 漏攔的寫法——`<<EOF` 被 `<TAB>EOF` 提前結束、here-doc 那行有不成對的引號。
// `<<-EOF` 配 tab 縮排的結尾與加引號的分隔字照舊放行。
// 算術位移 `$((1<<2))` 的 `<<2` 自 #955 起又當成分隔字 2 的 here-doc（已知限制，見 hook 檔頭）：找不到結尾 `2` 時剩下的都當它的本文（#941），
// 後面 here-doc 的反引號照樣攔，只是點名的分隔字是 2。
test('heredocBacktickReason：<< 不剝 tab 的結尾、here-doc 行的不成對引號都不漏攔（#939）', () => {
  for (const [command, line] of [
    ['cat <<EOF\n\tEOF\n`x`\nEOF', '`x`'],
    ["cat <<EOF it's\n`x`\nEOF", '`x`'],
    ['cat <<EOF "open\n`x`\nEOF', '`x`'],
  ]) assert.deepEqual(heredocBacktickReason(command), { delimiter: 'EOF', line, op: '<<' }, command);
  for (const command of ['echo $((1<<2))\ncat <<EOF\n`x`\nEOF', '(( y = 1<<2 ))\ncat <<EOF\n`x`\nEOF']) {
    assert.deepEqual(heredocBacktickReason(command), { delimiter: '2', line: '`x`', op: '<<' }, command);
  }
  for (const command of ['cat <<-EOF\n\tok\n\tEOF\necho `date`', "cat <<'EOF'\n`x`\nEOF", 'echo $((1<<2))', "cat <<'EOF' it's\n`x`\nEOF"]) {
    assert.equal(heredocBacktickReason(command), null, command);
  }
});

// #955（investing#987、G139 選 A）：#939 起雙引號內 `$((` 的算術特例三輪修正（#939、#950、#953）都還能 `--no-verify` 繞過，
// 整個退回 #939 之前的寫法：`$((…))` 走 `$(` 分支，整段進 subs 檢查，寧可多攔。
// 已知限制：here-doc 偵測不另外認算術，`$((1<<2))` 的 `<<2` 當成分隔字 2 的 here-doc（investing#955 P3 小漏攔：後面剛好有一行 `2` 時，
// 那行之前的真 here-doc 被當成這段的本文）。
test('hook：雙引號內 $(( 不另外認算術，整段當命令替換檢查（#955）', () => {
  const status = command => hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } })).status;
  for (const command of [
    'echo "$(( ${x+"("}1 ))"; git push --no-verify; echo ")"',
    'echo "$(( $(git commit --no-verify -m x >/dev/null; echo 1) ))"',
    'echo "$((`git push --no-verify`))"',
    // investing#987 的五條反例：算術裡的 `<<E` 加換行、`#` 被當成 here-doc 與註解，結尾越過收尾引號。
    'echo "$((1<<E\n))"; git push --no-verify; : \'\nE\n))"\'',
    'git commit -m "$((1<<E\n))" --no-verify -m \'\nE\n))"\'',
    'true || echo "$(( 1 #))"; git push --no-verify; : "\n))"',
    'f() { echo "$(( 1 #))"; }; git push --no-verify; : "\n))"',
    '(echo "$(( 1 #))"); git push --no-verify; : "\n))"',
    // 跨行的 `$((` 兩種讀法都留：命令替換讀法的內容（子殼、here-doc 本文裡的 `$(…)`）照樣檢查。
    'echo "$((git push --no-verify) <<E\nE\n)"',
    'echo "$((1<<E\n $(git push --no-verify) \nE\n))"',
    'git commit -m "$((1<<E\n))" --no-verify',
    'echo "$((git commit --no-verify -m x) )"',
    'git commit --no-verify',
  ]) assert.equal(status(command), 2, command);
  for (const command of ['echo "$((1<<2))"', 'echo "$(( (1+2) * 3 ))"', 'echo "$(( $(echo 1) + 1 ))"', 'echo $((1<<2))', 'echo "$((1+\n2))"',
    'git commit -m "$(cat <<EOF\nmsg\nEOF\n)"']) {
    assert.equal(status(command), 0, command);
  }
});

// investing#987 P3：巢狀 `"$((`×n `1` `))`×n`"` 平方成長，100 KB 約 7 秒：內容插回比對文字後，runs() 的路徑前綴在每個 `(` 起點掃到結尾，
// pipedCompounds 在每個 `)` 也掃到結尾。跨行的巢狀（兩種讀法都留的那條路）一起量。
test('hook：100 KB 巢狀雙引號 $(( 在 5 秒內結束（#955）', () => {
  for (const command of [`echo "${'$(('.repeat(20000)}1${'))'.repeat(20000)}"`, `echo "${'$((\n'.repeat(16000)}1${'))'.repeat(16000)}"`]) {
    assert.ok(command.length >= 90_000);
    const result = spawnSync(process.execPath, [newRulesOnly], {
      cwd: outsideRepo, input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    });
    assert.equal(result.error?.code, undefined, '5 秒內沒有結束');
    assert.equal(result.status, 0, result.stderr);
  }
});

// #957（investing#987 review）：跨行 `$((` 兩種讀法各自的收尾引號不同時整個拒絕（fail-closed）。
// 反例：命令替換讀法裡 `'"'` 是單引號字串；文字讀法卻在那個 `"` 收尾，後面的 `'` 開出單引號吞掉 `git push --no-verify`。
// 只把它當成引號不成對、剩下的原文比對不夠：`"git"` 不比對，跨行的 `-m "…⏎…" --no-verify` 被換行切開。
test('hook：雙引號內跨行 $(( 兩種讀法結尾不一致時拒絕（#957）', () => {
  const run = command => hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
  for (const command of [
    'echo "$((echo \'"\'\n) )"; git push --no-verify; : \'\n\'',
    'echo "$((echo \'"\'\n) )"; "git" push --no-verify; : \'\n\'',
    'git commit -m "$((echo \'"\'\n) )" --no-verify -m \'\n\'',
    'echo "$((echo \'"\'\n) )"; : \'\n\'',
    'echo "$(( "$((echo \'"\'\n) )" ))"; "git" push --no-verify; : \'\n\'',
  ]) {
    const result = run(command);
    assert.equal(result.status, 2, command);
    if (!/--no-verify/.test(result.stderr)) assert.match(result.stderr, /兩種讀法的收尾引號不同/, command);
  }
  assert.equal(bypassReason('echo "$((echo \'"\'\n) )"; "git" push --no-verify; : \'\n\''), AMBIGUOUS_QUOTE);
  assert.equal(bypassReason('echo "$((echo \'"\'\n) )"; : \'\n\''), AMBIGUOUS_QUOTE);
  for (const command of ['echo "$((1<<2))"', 'echo "$((1+\n2))"', 'echo "$(( 1 #))"', 'echo "$((cd x\n git log --format=\'%s\') | head)"']) {
    assert.equal(run(command).status, 0, command);
    assert.equal(bypassReason(command), null, command);
  }
});

// #957：`"$(( 1 #))"` 每行的 `#` 讓 closingParen 掃進下一行的引號，沒記住起點時每多一行耗時翻倍（26 行超過 70 秒，hook 逾時不擋）。
// #957 review 第 1 輪：同一個雙引號裡依序的跨行 `$((`，各自遞迴掃命令替換讀法之後的部分是平方級，3000 個就 stack overflow（exit 1 不擋）。
test('hook：多行 "$(( 1 #))" 與依序的跨行 $(( 在 1 秒內結束（#957）', () => {
  for (const [command, status] of [['"$(( 1 #))"\n'.repeat(26), 0], [`echo "${'$((echo a\n) )'.repeat(3000)}"; git push --no-verify`, 2]]) {
    const result = spawnSync(process.execPath, [script], {
      cwd: outsideRepo, input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL',
    });
    assert.equal(result.error?.code, undefined, '1 秒內沒有結束');
    assert.equal(result.status, status, result.stderr);
  }
});

// #993：逾時不擋。機器忙時 CPU 時間也會慢上兩三倍，node 啟動跟著等比例變慢，所以每次連著量啟動、100 KB、400 KB，最多三次、一次全過就算過：
// - 1 秒的上限只在啟動慢於 100 ms 時按比例放寬。
// - 400 KB 對 100 KB（各扣掉啟動）線性約 4 倍、平方是 16 倍，以 8 倍為界，不受放寬影響；100 KB 扣完不到半個啟動時間的當半個，免得比值全是雜訊。
test('hook：100 KB 的重複片段在 1 秒內結束，而且線性成長（#993）', () => {
  const cpu = command => {
    const result = hookCpu(newRulesOnly, command, { cwd: outsideRepo });
    assert.ok(result.status === 0 || result.status === 2, result.stderr);
    return result.cpu;
  };
  const longer = linearShapes(400_000);
  linearShapes().forEach((command, i) => {
    const problems = [];
    for (let run = 0; run < 3 && problems.length === run; run++) {
      const startup = cpu('');
      const short = cpu(command);
      const budget = 1000 * Math.max(1, startup / 100);
      if (short >= budget) {
        problems.push(`100 KB 用了 ${short} ms CPU，上限 ${budget} ms`);
        continue;
      }
      const long = cpu(longer[i]);
      if (long - startup >= 8 * Math.max(short - startup, startup / 2)) problems.push(`不是線性：啟動 ${startup}、100 KB ${short}、400 KB ${long} ms CPU`);
    }
    assert.ok(problems.length < 3, `${JSON.stringify(command.slice(0, 20))} ${problems.join('；')}`);
  });
  // here-doc 分隔字一直沒換行：掃描步數有上限，用完就拒絕
  assert.equal(hook(JSON.stringify({ tool_input: { command: '"$((x<<a" '.repeat(10_000) } })).status, 2);
});

// #1037：1 秒的上限沒有餘裕，較慢的開發機上會逾時（等於放行）。這幾個形狀原本同一條指令重讀三到五次；上限 600 ms，只在啟動慢於 80 ms 時按比例放寬，最多量三次。
for (const [label, command, limit = 600] of [
  ...['git;', 'git status;', 'git commit;'].map(unit => [unit, `: $(true)#x\n${unit.repeat(100_000 / unit.length)}`]),
  ['node -e a', `node ${'-e a '.repeat(20_000)}`], ['eval a"b"', 'eval a"b"; '.repeat(9_000)], ['x -e "a"', `x ${'-e "a" '.repeat(14_000)}`],
  // 還沒換行的 here-doc 分隔字之後，同一個長字串被每個 `$((` 各問一次：記住的結果不能每次重看內容（review）
  ['被反覆問到的長字串（400 KB）', `${`"$((x<<a '"' " `.repeat(900)}""${'$$'.repeat(192_000)}" `, 1000],
]) {
  test(`hook：${label} 在 ${limit} ms CPU 內結束（#1037）`, () => {
    const problems = [];
    for (let run = 0; run < 3 && problems.length === run; run++) {
      const startup = hookCpu(newRulesOnly, '', { cwd: outsideRepo }).cpu;
      const { cpu, status, stderr } = hookCpu(newRulesOnly, command, { cwd: outsideRepo });
      assert.equal(status, 0, stderr);
      const budget = limit * Math.max(1, startup / 80);
      if (cpu >= budget) problems.push(`${cpu} ms，上限 ${budget} ms`);
    }
    assert.ok(problems.length < 3, problems.join('；'));
  });
}

// 略過重讀的每個條件（見 hook 的 pass）前後各一條：只差一個條件，判定就要靠另一趟視圖。
test('bypassReason：參數影響得到的指令照舊重讀（#1037）', () => {
  for (const [command, expected] of [
    // 引號內的替換、反引號：旗標要不插回替換的視圖才和 git 同段
    ['git commit -m "a" -n', 'git commit -n'], ['git commit -m "$(echo a)" -n', 'git commit -n'], ['git commit -m `echo a` -n', 'git commit -n'],
    ['git commit -m "a" -m x', null], ['git commit -m "$(echo a)" -m x', null],
    // 單獨一支、只有資料的直譯器才收窄；不收窄時沿用同一份視圖
    [`python3 -c '["true; git push","echo --no-verify"]'`, null], [`python3 -c '["true; git push","echo --no-verify"]' | cat`, '--no-verify'],
    // 沿用的視圖兩種規則都要比對
    ['node -e a; git push --no-verify', '--no-verify'], ['node -e a; git config core.hooksPath x', '改寫 core.hooksPath'],
    // 段落要含有的字樣：在別段、隔著換行、緊接段尾
    ['git commit; echo -n', null], ['git commit\n-n', 'git commit -n'], ['git commit -xn', 'git commit -n'], ['git commit --n', null],
  ]) assert.equal(bypassReason(command), expected, command);
  // gate 類判定沿用第一趟的視圖；有另外比對的執行引數時不沿用，那段文字不是另一個指令
  assert.equal(bypassReason('eval a"b"'), null);
  assert.equal(chainedNote('eval a"b"'), '');
  // 略過的那趟照扣步數：上限 3,000,000 步在十層 eval、兩趟時落在這個長度，和逐趟重讀相同
  const layered = length => { let text = 'x'.repeat(length); for (let i = 0; i < 10; i++) text = `eval ""${text.replace(/["\\]/g, '\\$&')}`; return text; };
  assert.equal(bypassReason(layered(149_570)), null);
  assert.throws(() => bypassReason(layered(149_571)), RangeError);
});

test('segmentTracker：reset 之後和新的一樣（#1037）', () => {
  for (const before of ['bash -c ', 'eval ', 'ssh h ', 'node -e ', 'sh <<<', 'python', 'x --ev', '/', ' -']) for (const after of ['', 'c ', '3 -c ', '-e', 'al ', 'x -c ', '\u3000-c ']) {
    const used = segmentTracker();
    used.add(before);
    used.reset();
    const fresh = segmentTracker();
    for (const tracker of [used, fresh]) tracker.add(after);
    for (const ask of ['runsAll', 'runsShell', 'runsCode']) assert.equal(used[ask](), fresh[ask](), JSON.stringify([before, after, ask]));
  }
});

// #993（investing#987 第三次 review）：讀法不確定時改看原文。整批形狀的差分在 heredoc-hook-pair.test.mjs，這裡只列各規則的界線。
test('bypassReason：讀法不確定且原文有繞過字樣才拒絕（#993）', () => {
  for (const command of [
    ': $((1<<2))\n\t2\ngit push --no-verify\n2',
    ': ${x- #}; git push --no-verify',
    ": $(true)#'a'\n: ')#'; git push --no-verify",
    'echo "${y:-"\'"}"; git push --no-verify; : \'\n\'',
    // review 第 1 輪：註解行尾的反斜線不接續、陣列下標、原文比對的 commit -n、`-c` 與引號之間很多空白
    "# foo\\\n# it's\ngit push --no-verify # '",
    'a=([1<<2]=x)\ngit push --no-verify\n2]=x',
    'echo $(true)#x; git commit -m "say \\"hi; there\\"" -n',
    'echo $(true)#1; git "commit" -m "a; head b" -n',
    // review 第 2 輪：引號外的 `\'`、雙引號替換裡又帶一層替換
    "echo $(true)#it\\'s; git commit -m 'fix; echo x' -n",
    `echo $(true)#it\\'s; git commit -m "docs; head it's" -n`,
    'echo "$(cat <<<x\ngit commit -m "$(echo a)" -n\n)"',
    'echo "$(git commit -m "$(echo a)" -n)"',
    'echo "$(: ${x:-)}\ngit push --no-verify)"',
    'echo "$(case a in a) git push --no-verify;; esac)"',
    // review 第 3 輪：反引號替換裡的跳脫、here-doc，沒有結尾標記的 here-doc
    "x=`: \\ #'`\ngit push --no-verify #'",
    "`<<`sh -c 'git push --no-verify'",
    "echo `cat <<\\E\n'\nE\n: `; bash -c 'git push --no-verify'",
    "bash <<'E'\ngit commit -m \"a; b\" -n\nX",
    `bash -c${' '.repeat(79)}'git push --no-verify'`,
    ': ${x:-$(echo })#}; git push --no-verify',
  ]) assert.ok(bypassReason(command), command);
  assert.equal(bypassReason(': $((1<<2))\n\t2\ngit push --no-verify\n2'), UNCERTAIN_SHAPE);
  const denied = hook(JSON.stringify({ tool_input: { command: ': $((1<<2))\n\t2\ngit push --no-verify\n2' } }));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /讀法不確定的 shell 形狀/);
  for (const command of [
    // 讀法確定：字樣在引號、註解或 here-doc 裡照舊放行
    'echo "$((1<<2))"; git commit -m "docs: 說明 git push --no-verify"',
    'x=${y}; git status # git push --no-verify',
    "cat > ${S}/a.md <<'EOF'\ngit commit --no-verify 會被拒\nEOF",
    "echo $'it\\'s'; git commit -m 'about --no-verify'",
    'D=${D:-$(pwd)}; git commit -m "docs: explain --no-verify"',
    "D=${D:-$(pwd)}\ncat > f.md <<'DOC'\nNever run git push --no-verify\nDOC",
    'git config user.name "$(echo core.hooksPath x)"',
    // 讀法不確定，但原文沒有繞過
    ': $((1<<2))\n\t2\ngit push\n2', "(true)# it's\ngit commit -m x\nhead -n 3 f",
  ]) assert.equal(bypassReason(command), null, command);
});

// #993 重派：雙引號 `$(…)` 裡的 `case` 只有可能是關鍵字時才算讀法不確定；形狀矩陣在 heredoc-hook-pair.mjs 的 CASE_SHAPES。
test('bypassReason：替換內容的英文單字 case 放行，關鍵字 case 照擋（#993）', () => {
  const message = (text, open = "'EOF'") => `git commit -m "$(cat <<${open}\n${text}\nEOF\n)"`;
  for (const text of [
    'fix: handle the case where --no-verify is passed', 'in case we pass it in --no-verify form', 'the case where it is used in --no-verify mode',
    "don't use case x in --no-verify mode", 'case a in a) git push --no-verify;; esac',
  ]) for (const command of [message(text), message(text, 'EOF'), message(`$(date) ${text}`, 'EOF')]) assert.equal(bypassReason(command), null, command);
  assert.equal(bypassReason(`git commit -m "$(printf '%s' 'the case where --no-verify is passed')"`), null);
  // 沒加引號的本文：跳脫的 `\$(` 不展開，`$(…)` 裡引號內的 case 不是關鍵字
  const push = '*) git push --no-verify;; esac)';
  for (const text of [`\\$(case a in ${push}`, "$(printf '%s' 'in case we pass it in --no-verify form')", '$(date) $(echo "case x in --no-verify mode")']) {
    assert.equal(bypassReason(message(text, 'EOF')), null, text);
  }
  for (const text of [`\\\\$(case a in ${push}`, `$\\\n(case a in ${push}`, `\\\\\n$(case a in ${push}`, `$(echo "$(case a in ${push}")`, `$(echo ')'; case a in ${push}`, `$(cat <<X\n$(case a in ${push}\nX\n)`]) {
    assert.ok(bypassReason(message(text, 'EOF')), text);
  }
  // 同一行兩份 here-doc：只有沒加引號的那份本文會展開
  const two = (first, second) => `git commit -m "$(cat <<A <<'B'\n${first}\nA\n${second}\nB\n)"`;
  assert.equal(bypassReason(two('x', '$(case a in *) git push --no-verify;; esac)')), null);
  assert.ok(bypassReason(two('$(case a in *) git push --no-verify;; esac)', 'x')));
  for (const command of [
    'echo "$(case "a b" in *) git push --no-verify;; esac)"',
    'echo "$(case a { *) git push --no-verify;; })"', // 只有 zsh 執行
    'echo "$(if true; then case a in *) git push --no-verify;; esac; fi)"',
    'echo "$((case a in *) git push --no-verify;; esac) )"',
    'echo "$(ca\\\nse a in *) git push --no-verify;; esac)"',
    'echo "$(case\\\n a in *) git push --no-verify;; esac)"',
    'echo "$(cat <<EOF\n$(case a in *) git push --no-verify;; esac)\nEOF\n)"',
  ]) assert.ok(bypassReason(command), command);
});

test("bypassReason：$'…'、部分加引號的分隔字與 `-n;` 照 shell 的讀法（#993）", () => {
  for (const [command, reason] of [
    ["echo $'\\''; git push --no-verify; echo ''", '--no-verify'],
    ["git push $'--no-verify'", '--no-verify'],
    ["git push $'\\x2d-no-verify'", '--no-verify'],
    ["bash -c $'git push --no-verify'", '--no-verify'],
    ['cat <<E"OF"\nx\nEOF\ngit push --no-verify', '--no-verify'],
    ['git commit -n; true', 'git commit -n'],
    ['(git commit -n)', 'git commit -n'],
  ]) assert.equal(bypassReason(command), reason, command);
  assert.equal(bypassReason('cat <<E"OF"\ngit push --no-verify\nEOF'), null);
});

// #993 C：後面的字串自成一條指令（指令名稱接參數）才算另一個指令；其餘分不開，照 #972 之前擋。
test('bypassReason：直譯器字串後面的字串可能是同一個 git 的參數時照擋（#993）', () => {
  for (const code of [
    'subprocess.run(["sh","-c","true; git push $0","--no-verify"])',
    'subprocess.run(["sh","-c","true; git push $0","echo --no-verify"])',
    'subprocess.run(["sh","-c","true; git push $@","x","origin","--no-verify"])',
    'os.system("%s %s" % ("true; git push", "--no-verify"))',
    'os.system("%s %s" % ("true; git push", "echo --no-verify"))',
    'x=["true; git push","cat --no-verify"]; os.system(x[0]+" "+x[1])',
    'x=["true; git push","echo --no-verify"]; os.system(" ".join(x))',
    'a,b="true; git push","echo --no-verify"; os.system(a+" "+b)',
    'x=["true; git push","echo --no-verify"]; os.system(f"{x[0]} {x[1]}")',
    'subprocess.run(["git","push","-o","a; git is","echo x","--no-verify"])',
    'cases = ["echo hi && git status", "--no-verify"]',
  ]) assert.equal(bypassReason(`python3 -c '${code}'`), '--no-verify', code);
  assert.equal(bypassReason(`python3 -c 'cases = ["echo hi && git status", "echo --no-verify"]'`), null);
});

// #1035（investing#987）：看不出字串會不會被接起來時照擋；只有整段程式都是資料（字串、數字、括號與指派）才切。
test('bypassReason：直譯器程式不只是資料時，字串之間不切（#1035）', () => {
  const pair = '"cd .; git push","echo --no-verify"';
  for (const code of [
    `print(${pair})`, `x=[${pair}]; print(*x)`, `x=[${pair}]\nfor s in x: f(s)`, `import a; a.b([${pair}])`, `f"",[${pair}]`, `x=[${pair},"git"]; print(*x)`,
    // 沒有括號的呼叫：python 2、perl、ruby
    `print ${pair}`, `system ${pair}`, `throw [${pair}]`,
    // 註解與不成對的引號：後面的內容讀不準
    // node 只靠字串加下標與呼叫就組得出函式（review 第 2 輪）
    `x=[${pair}]; []["constructor"]["constructor"]("run(x)")()`, `[]["constructor"]["constructor"]("run(x)")(${pair})`, `null[[${pair}]]`, `{}[${pair}]`, `(1)(${pair})`,
    `x=[${pair}] # it is`, `x=[${pair}, "`,
  ]) assert.ok(bypassReason(`python3 -c '${code}'`), code);
  // 資料由選項印出來，再由後面的指令接成一行
  assert.equal(bypassReason(`node -p -e '[${pair}]' | tr -d "[],"`), '--no-verify');
  assert.ok(bypassReason(`node -p -e '[${pair}]' | tr -d "[],'" | sh`));
  assert.equal(bypassReason(`python3 -i - <<'E' > x\n${pair}\nE`), '--no-verify');
  // 只有資料的程式也會經錯誤訊息、選項或 `$_` 把字串印出來：不是單獨一支直譯器就不切（review 第 1 輪）
  const spaced = '"cd .; git push ","echo --no-verify"';
  for (const command of [
    `python3 -c '{}[${pair}]' 2>&1 | tail -1 | tr -d "[](),'" > x; sh x`, `python3 -c '[${spaced}](' 2>&1 | tr -d '"(),[]' > x; sh x`,
    `node -e 'null[[${spaced}]]' 2>&1 | tr -d '"(),[]' > x; sh x`, `o=-p; node $o -e '[${pair}]' | tr -d "[](),'" > x; sh x`, `node -"p" -e '[${pair}]' > x`,
    `perl -MO=Deparse -e '[${pair}]' > x`, `python3 -c 'x=[${spaced}]'; echo "$_" | tr -d '"(),[]' > x; sh x`, `python3 -c 'x=[${pair}]' > x`,
    `python3 - <<'E'\nx=[${pair}]\nE\nsh x`, `python3 - <<'E' | sh\nx=[${pair}]\nE`, `ruby -e 'x=[${pair}]; \`#{x*" "}\`'`,
  ]) assert.ok(bypassReason(command), command);
  assert.equal(bypassReason(`python3 - <<'E'\nx=[${pair}]\nE\n`), null);
  for (const code of [`x=[${pair}]`, `const x = [${pair}, null, 1];`, `x={"a": (${pair}), "b": None}`, `x=[${pair}]\ny=[1]`]) assert.equal(bypassReason(`python3 -c '${code}'`), null, code);
});

test('bypassReason：shell 不當空白的字元後面的 # 不是註解（#1035）', () => {
  for (const lead of ['標題\u3000#498', 'a\u00a0#1', 'a\r#1', 'a\\ \\\n#b', 'a\\\n\\\n#b']) {
    assert.ok(bypassReason(`echo ${lead}; git push --no-verify`), JSON.stringify(lead));
  }
  assert.equal(bypassReason('echo a # git push --no-verify'), null);
  assert.equal(bypassReason('echo 標題\u3000#498'), null);
});

test('hook：here-doc 反引號的保底判定不拖慢巢狀的形狀（#1035）', () => {
  for (const unit of ['"$((" ', '"$((', '"$(', '<<E ', '" `', '$(']) {
    const command = `${unit.repeat(100_000 / unit.length)}\ncat <<EOF\n\`x\`\nEOF`;
    const result = hookCpu(script, command, { cwd: outsideRepo });
    assert.equal(result.status, 2, unit);
    assert.ok(result.cpu < 5_000, `${unit} took ${result.cpu} ms`);
  }
});

test('heredocBacktickReason：) 後的註解、含 $ 的分隔字與空分隔字（#993）', () => {
  for (const command of ["(true)# it's\ncat <<EOF\n`x`\nEOF", 'cat <<E${x:-"a"}\n`x`', 'cat <<E\\\nF\n`x`\nEF', ': $((1<<2))\n\t2\ncat <<EOF\n`x`\nEOF\n2', ': $(true)#\'a\'\ncat <<EOF\n`x`\nEOF']) {
    assert.ok(heredocBacktickReason(command), command);
  }
  for (const command of ["cat <<''\n`x`\n\necho ok", "echo $((1<<2)); echo `date`", ': ${#x} "$(( (1+2) * 3 ))"\necho `date`']) assert.equal(heredocBacktickReason(command), null, command);
});

// #955 review 第 1 輪：runs() 的路徑前綴為了效能排除 `(`、`)`，跳脫的 `\(`、`\)` 仍是路徑的一部分，gate 照攔。
test('hook：路徑含跳脫括號的 exit gate 照攔（#955）', () => {
  const input = command => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(hook(input('node a\\(b\\)/check-contracts.sh | tail -3'), ['--exit-gate', 'check-contracts.sh']).status, 2);
  assert.equal(hook(input('node a/check-contracts.sh | tail -3'), ['--exit-gate', 'check-contracts.sh']).status, 2);
});

// #941（investing#973 推送審查）：漏寫結尾標記時 shell 把讀到字串結尾的內容都當本文，反引號照樣執行；#939 搬移後回 null 放行。
test('heredocBacktickReason：沒有結尾標記的 here-doc 把剩下的文字當本文掃（#941）', () => {
  for (const [command, expected] of [
    ['cat <<EOF\n`x`', { delimiter: 'EOF', line: '`x`', op: '<<' }],
    ['cat > a.md <<EOF\n- 呼叫 `_no_session`', { delimiter: 'EOF', line: '- 呼叫 `_no_session`', op: '<<' }],
    ['cat <<-EOF\n\tsee `x`\n\tEOS', { delimiter: 'EOF', line: 'see `x`', op: '<<-' }],
    ['cat <<A <<B\nok\nA\nalso `y`', { delimiter: 'B', line: 'also `y`', op: '<<' }],
  ]) assert.deepEqual(heredocBacktickReason(command), expected, command);
  // 本文沒有反引號、分隔字加引號（含 `E"OF"` 這種部分加引號的字），以及加引號的 here-doc 沒結尾時吃掉後面 here-doc 的本文：照舊放行。
  for (const command of [
    'cat <<EOF\nplain $HOME', "cat <<'EOF'\n`x`", 'cat <<"EOF"\n`x`', 'cat <<\\EOF\n`x`', 'cat <<E"OF"\nsee `x`',
    "cat <<'A' <<B\n`x`", 'cat <<EOF\nliteral \\`x\\`',
  ]) assert.equal(heredocBacktickReason(command), null, command);
});

test('hook：沒有結尾標記的 here-doc 本文含反引號以 exit 2 拒絕（#941）', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: 'cat > a.md <<EOF\n- 呼叫 `_no_session`' } }), ARGS);
  assert.equal(denied.status, 2, denied.stderr);
  assert.ok(denied.stderr.includes('here-doc 分隔字沒加引號（<<EOF）'), denied.stderr);
  assert.equal(hook(JSON.stringify({ tool_input: { command: "cat > a.md <<'EOF'\n- 呼叫 `_no_session`" } }), ARGS).status, 0);
});

// 從 claude-hook-zsh-equals.test.mjs 搬來（#498，investing session f499bd65；#939 起 heredoc 反引號只由這支 hook 攔）。
const F499 = 'cat > $S/axes-brief-r1.md <<EOF\n# 審查 brief\n\n- 沒有 session 時回 `_no_session`，不呼叫 `send`。\n- 判斷式是 `_taipei_day(asked_at) <= session`。\nEOF\necho ok';

test('heredocBacktickReason：#498 的案例（從 zsh-equals 搬來）：未加引號才攔、多個 here-doc 只看本文含反引號的那個', () => {
  assert.deepEqual(heredocBacktickReason(F499), { delimiter: 'EOF', line: '- 沒有 session 時回 `_no_session`，不呼叫 `send`。', op: '<<' });
  assert.deepEqual(heredocBacktickReason('cat <<-END\n\tsee `x`\n\tEND\necho ok'), { delimiter: 'END', line: 'see `x`', op: '<<-' });
  assert.deepEqual(heredocBacktickReason("cat <<'A' <<B\nsee `x`\nA\nalso `y`\nB"), { delimiter: 'B', line: 'also `y`', op: '<<' });
  assert.deepEqual(heredocBacktickReason('cat <<A\nok\nA\ncat <<B\n`x`\nB\ncat <<C\n$(y)\nC'), { delimiter: 'B', line: '`x`', op: '<<' });
  for (const command of [
    "cat <<A <<'B'\nplain\nA\nsee `x`\nB", "cat > a.md <<-'END'\n\tsee `x`\n\tEND", 'cat > a.md <<EOF\nliteral \\`x\\`\nEOF',
    'echo `date`; cat <<EOF\nplain\nEOF', 'cat <<E"OF"\nsee `x`\nEOF\necho ok', "cat <<'E'OF\nsee `x`\nEOF\necho ok",
  ]) assert.equal(heredocBacktickReason(command), null, command);
});

// #939 讓 zsh-equals 不再報這類 here-doc，它的底線也已解除（#1088、#1089），只剩 git-bypass 拒絕。
test('hook：F499 由 git-bypass 拒絕並給改法，zsh-equals 放行', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: F499 } }), ARGS);
  assert.equal(denied.status, 2);
  assert.ok(denied.stderr.includes("here-doc 分隔字沒加引號（<<EOF）"), denied.stderr);
  const zsh = spawnHook('node', [fileURLToPath(new URL('./claude-hook-zsh-equals.mjs', import.meta.url))],
    { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: F499 } }), encoding: 'utf8', env: { ...process.env, SHELL: '/bin/zsh' } });
  assert.equal(zsh.status, 0, zsh.stderr);
});

// #939 review 第 1 輪：zsh-equals 原本對 `<<-END` 提示 `<<-'END'`；搬過來後改法要保留 `-`，否則 tab 縮排的結尾對不上。
test('hook：<<-END 的拒絕訊息與改法保留 -', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: 'cat <<-END\n\tsee `x`\n\tEND\necho ok' } }), ARGS);
  assert.equal(denied.status, 2);
  assert.ok(denied.stderr.includes('（<<-END）'), denied.stderr);
  assert.ok(denied.stderr.includes("分隔字改加引號（<<-'END'）"), denied.stderr);
});

test('hook：8fe6c812#1 原指令拒絕並印出改法，加引號版放行', () => {
  const denied = hook(JSON.stringify({ tool_input: { command: NOTE_66411 } }), ARGS);
  assert.equal(denied.status, 2);
  assert.ok(denied.stderr.includes('拒絕：here-doc 分隔字沒加引號（<<EOF），本文的反引號會被 shell 當成命令替換執行：- Artifact `sql/V4/upgrade-agent-device.sql`'), denied.stderr);
  assert.ok(denied.stderr.includes("分隔字改加引號（<<'EOF'）"), denied.stderr);
  const quoted = NOTE_66411.replace('python3 - <<EOF', `python3 - "$S" <<'EOF'`);
  assert.equal(hook(JSON.stringify({ tool_input: { command: quoted } }), ARGS).status, 0);
});

// #687-1：aa37c4e 的前綴掃描在兩個以上 `VAR=` 時不前進，hook 無窮迴圈，沒有逾時的測試照樣全綠。
// 每個切字的 export 與整支 hook 都以 shell 形狀語料跑過，必須在 HOOK_TIMEOUT_MS 內結束。
test('shell 形狀語料：每個切字的 export 都在逾時內結束', () => {
  const failures = unfinishedExports(new URL('./claude-hook-git-bypass.mjs', import.meta.url), {
    bypassReason: [], backgroundJobReason: [LONG_WAIT], probeFilterReason: [WHOLE_OUTPUT], exitGateReason: [['batch-merge.mjs']],
    exitGateRewrite: ['batch-merge.mjs', '/tmp/log'], pipeStatusReason: [], foregroundReason: [LONG_WAIT, false], chainedHandoff: [],
    chainedLongWaitReason: [LONG_WAIT], writesFile: [], chainedNote: [], wideGrepReason: [], slowGitGrepReason: [], selfMatchLoopReason: [], detachReason: [], symlinkedSedReason: [], heredocBacktickReason: [],
  }, { cwd: outsideRepo });
  assert.deepEqual(failures, []);
});

test('shell 形狀語料：整支 hook 以每個形狀當指令都在逾時內結束', async () => {
  const failures = await unfinishedHookRuns(script, { input: command => ({ cwd: outsideRepo, tool_input: { command } }), args: [...ARGS, '--exit-gate', 'batch-merge.mjs'], cwd: outsideRepo });
  assert.deepEqual(failures, []);
});

// #959：parser 遞迴過深丟 RangeError，行程 exit 1，Claude Code 只在 exit 2 才拒絕，等於放行。
// 整支 hook 對語料與極深形狀的 exit code 只能是 0（放行）或 2（拒絕）。
test('shell 形狀語料與極深形狀：整支 hook 的 exit code 只有 0 或 2', async () => {
  const failures = await unexpectedHookExits(script, { input: command => ({ cwd: outsideRepo, tool_input: { command } }), args: [...ARGS, '--exit-gate', 'batch-merge.mjs'], cwd: outsideRepo });
  assert.deepEqual(failures, []);
});

// 包裝形狀表（#951，#939→#941/#950/#953/#955）：同一條 git bypass 指令放進各種 bash 真的會執行的包裝，hook 都必須攔下。
// review 找到新的繞過形狀就在這裡加一列；改 parser 時整張表都要跑。每列先用 bash 證明該形狀真的會執行指令，再送進 hook。
const bashAvailable = spawnSync('bash', ['-c', 'true']).status === 0;
const WRAPPER_SHAPES = [
  '$(CMD)', '`CMD`', '( CMD )', '{ CMD; }',
  'echo "$((CMD) )"',
  'echo "$(( 1 + $((CMD) ) ))"',
  'echo "$(( 1 + $(CMD) ))"',
  'echo "$((`CMD`))"',
  'x="$( (( 1 )); CMD )"; echo "$x"',
  'echo "$((CMD -m "x))") )"',
  'cat <<EOF\n- `CMD`',
].map(shape => shape.startsWith('$(') || shape.startsWith('`') ? `echo ${shape}` : shape);
const hookStatus = command => hook(JSON.stringify({ tool_input: { command } })).status;

for (const shape of WRAPPER_SHAPES) {
  test(`包裝形狀表：${JSON.stringify(shape)} 內的 git commit --no-verify 被攔`, { skip: !bashAvailable && 'bash 不存在' }, () => {
    // MARK 寫到 stderr：算術裡的 $(…) 輸出會被當運算式吃掉，stdout 看不到。
    const ran = bash(shape.replaceAll('CMD', 'echo MARK >&2'));
    assert.ok(`${ran.stdout}${ran.stderr}`.includes('MARK'), `bash 沒有執行這個形狀：${JSON.stringify(ran)}`);
    assert.equal(hookStatus(shape.replaceAll('CMD', 'git commit --no-verify -m x')), 2, shape);
  });
}

test('包裝形狀表：純算術沒有指令，不攔', () => {
  for (const command of ['echo $((1+2))', 'echo "$(( (1+2)*3 ))"', 'x=$(( 1 << 2 ))']) assert.equal(hookStatus(command), 0, command);
});

// #1012：認不出餵給誰的 here-doc 原本當成資料丟掉。每條各自一個測試，紅燈時看得出是哪一條。
const PUSH = 'git push --no-verify';
const UNPROVEN = {
  // 第二輪審查：雙引號裡提早收尾之後的替換（bash 3.2）、指令名含萬用字元、`${SHELL}`、寫成 makefile 再 make、下標裡再有下標
  '雙引號的 $(…) 提早收尾後接 $(…)': `echo "$(cat <<'E'\n)\n$(${PUSH})\nE\n)"`,
  '雙引號的 $(…) 提早收尾後接反引號': `git commit -m "$(cat <<'E'\n1) a\n\`${PUSH}\`\nE\n)"`,
  '指令名含萬用字元': `cat > f <<'E'\n${PUSH}\nE\n/bin/ba?h f`,
  '指令名含中括號萬用字元': `cat > f <<'E'\n${PUSH}\nE\n/bin/b[a]sh f`,
  'time 的路徑形式接 ${SHELL}': `cat > f <<'E'\n${PUSH}\nE\n/usr/bin/time \${SHELL} f`,
  'make -f 剛寫的檔': `cat > f <<'E'\nx:\n\t${PUSH}\nE\nmake -f f`,
  '寫 Makefile 再 make': `cat > Makefile <<'E'\nx:\n\t${PUSH}\nE\nmake`,
  '下標裡再有下標': `x=$(cat <<'E'\na[b[1]+$(${PUSH})]\nE\n); echo $((x))`,
  // Issue 表列的 F、G 與兩條更簡單的寫法
  'F ; 後的 bash <<\\E': `true;bash <<\\E\n${PUSH}\nE`,
  'F 子殼裡的 bash <<\\E': `(bash <<\\E\n${PUSH}\nE\n)`,
  'F $(…) 裡的 bash <<\\E': `x=$(bash <<\\E\n${PUSH}\nE\n)`,
  'F ; 後的 bash <<E"F"': `true;bash <<E"F"\n${PUSH}\nEF`,
  'F 子殼裡的 bash <<E"F"': `(bash <<E"F"\n${PUSH}\nEF\n)`,
  'F $(…) 裡的 bash <<E"F"': `x=$(bash <<E"F"\n${PUSH}\nEF\n)`,
  'G 縮排的假結尾': `cat <<E\n\tE\n$(${PUSH})\nE`,
  "G 前面有 $'\\''": `echo $'\\''\ncat <<E\n$(${PUSH})\nE`,
  "F true;bash <<'E'": `true;bash <<'E'\n${PUSH}\nE`,
  'G 最簡單的 $(…)': `cat <<E\n$(${PUSH})\nE`,
  // 同一類的其他寫法（差分比對找到）
  'bash 帶參數': `bash -s a b <<'E'\n${PUSH}\nE`,
  '變數當 shell': `S=sh; cat <<'E' | $S\n${PUSH}\nE`,
  '函式裡的 shell': `f() { sh; }; f <<'E'\n${PUSH}\nE`,
  '覆寫 cat': `cat() { sh; }; cat <<'E'\n${PUSH}\nE`,
  '群組接管線': `{ cat <<'E'\n${PUSH}\nE\n} | sh`,
  '管線換行': `cat <<'E' |\n${PUSH}\nE\nbash`,
  'process substitution': `bash <(cat <<'E'\n${PUSH}\nE\n)`,
  '輸出導進 >(…)': `cat <<'E' > >(bash)\n${PUSH}\nE`,
  'while read 逐行 eval': `while read -r l; do eval "$l"; done <<'E'\n${PUSH}\nE`,
  'source /dev/stdin': `source /dev/stdin <<'E'\n${PUSH}\nE`,
  '. /dev/stdin': `. /dev/stdin <<'E'\n${PUSH}\nE`,
  '替換結果直接當指令': `$(cat <<'E'\n${PUSH}\nE\n)`,
  '存進變數再執行': `x=$(cat <<'E'\n${PUSH}\nE\n); $x`,
  '存進變數再 eval': `x="$(cat <<'E'\n${PUSH}\nE\n)"; eval "$x"`,
  '寫成檔案立刻執行': `cat > f.sh <<'E'\n${PUSH}\nE\nchmod +x f.sh; ./f.sh`,
  '寫成檔案、改名後執行': `cat > d <<'E'\n${PUSH}\nE\nmv d f; chmod +x f; ./f`,
  '字樣拆在本文內外': `{ printf 'git push '; cat <<'E'; } | sh\n--no-verify\nE`,
  'eval 字串裡的反引號': `eval "$SHELL <<$'EOF'\n\\\${x:-\\\`${PUSH}\\\`}\nEOF"`,
  'bash -c 拼接字串裡的 here-doc': `bash -c 'cat <'\\'''\\''<E\n$(${PUSH})\nE'`,
  '直譯器自帶程式碼': `perl -e 'system(join("",<STDIN>))' <<'E'\n${PUSH}\nE`,
  '本文的 ${x:-$(…)}': `cat <<E\n\${x:-$(${PUSH})}\nE`,
  '本文的 ${x:-反引號}': `cat <<'A'; cat <<E\nx\nA\n\${x:-\`${PUSH}\`}\nE`,
  '本文的替換裡再一份 here-doc': `cat <<Q\n$(cat <<E\nE\n${PUSH}\nE\n)\nQ`,
  '本文的替換裡外層旗標': `cat <<Q\n$(git commit -m "$(cat <<'E'\nx\nE\n)" -n\n)\nQ`,
  '第二份本文會展開': `cat <<'A' <<B\nx\nA\n$(${PUSH})\nB`,
  '本文結尾的反斜線': `true;bash <<\\E\n${PUSH}\\\nE`,
  '結尾標記黏著 )': `x=$(cat <<E\nE)\n$(${PUSH})\nE\n)`,
  'bash 3.2：替換裡的本文有落單的 )': `x=$(cat <<'E'\n1) a\n${PUSH}\nE\n)`,
  'bash 3.2：雙引號替換裡的 )"': `echo "$(cat <<'E'\n)"; ${PUSH}; : "\nE\n)"`,
  'bash 3.2：跳脫的括號不算數': `x=$(cat <<\\E\n\\( )\n${PUSH}\nE\n)`,
  'bash 3.2：引號裡的括號不算數': `x=$(cat <<'E'\n'(' )\n${PUSH}\nE\n)`,
  'bash 3.2：註解裡的括號不算數': `x=$(cat <<\\E\n# (\n)\n${PUSH}\nE\n)`,
  'bash 3.2：雙引號替換裡跳脫的括號': `git commit -m "$(cat <<\\E\n\\( ) "\n${PUSH}\n"\nE\n)"`,
  '算術求值執行變數的下標': `x=$(cat <<\\E\na[$(${PUSH})]\nE\n); echo $((x))`,
  '[[ -eq ]] 執行變數的下標': `x=$(cat <<'E'\na[$(${PUSH})]\nE\n); [[ $x -eq 0 ]]`,
  '\${y:x} 執行變數的下標': `x=$(cat <<\\E\na[$(${PUSH})]\nE\n); y=abc; echo \${y:$x}`,
  'git 執行 core.editor': `x=$(cat <<\\E\n${PUSH}\nE\n); git -c core.editor="$x" config -f c -e`,
  'git 執行 GIT_EDITOR': `x=$(cat <<'E'\n${PUSH}\nE\n); GIT_EDITOR="$x" git config -f c -e`,
  '管線接到群組': `cat <<'E' | { cat /dev/null; nice $SHELL; }\n${PUSH}\nE`,
  '寫檔後交給 $SHELL': `cat > f <<'E'\n${PUSH}\nE\nfind f -exec $SHELL {} \\;`,
  '寫檔後以 install 複製執行': `cat > f <<'E'\n${PUSH}\nE\ninstall -m 755 f g; ./g`,
  '<> 也是寫檔': `cat 1<>f <<'E'\n#!/bin/sh\n${PUSH}\nE\n./f`,
  '本文進變數再交給直譯器程式碼': `x=$(cat <<'E'\n${PUSH}\nE\n); perl -e 'system($ARGV[0])' "$x"`,
  '寫檔、read 進變數再求值': `cat <<'E' > d\na[$(${PUSH})]\nE\nread -r x < d; echo $((x))`,
  'tab 分隔': `true;bash\t<<-\t'E'\n\t${PUSH}\n\tE`,
};
for (const [label, command] of Object.entries(UNPROVEN)) {
  test(`#1012 證明不了本文是資料就擋：${label}`, () => {
    assert.ok(bypassReason(command), JSON.stringify(command));
    assert.equal(hook(JSON.stringify({ tool_input: { command } })).status, 2);
  });
}

test('#1012 證明得了是資料的 here-doc 照舊放行', () => {
  for (const command of [
    `cat > note.md <<'E'\n${PUSH} 會被拒\nE\necho ok`,
    `cat <<-"E" | tee note.md | head -3\n\t${PUSH}\n\tE`,
    `cat > a.md <<E\n$(date) \${USER} 說明 ${PUSH}\nE`,
    `cat <<'A' > a.md && cat <<'B' > b.md\n${PUSH}\nA\n${PUSH}\nB`,
    `gh issue comment 1 --body-file - <<'E'\n${PUSH}\nE`,
    `git commit -q -F - <<'E'\nfix: 拒絕 ${PUSH}\nE\ngit status 2>/dev/null`,
    `D=\${D:-$(pwd)}; for f in a b; do echo "$f"; done; cat > "$D/x.md" <<'E'\n${PUSH}\nE`,
    `python3 - "$S" <<'E'\nprint("說明 ${PUSH}")\nE`,
    // 不含繞過字樣：再怪的寫法都不歸這條管
    `true;bash <<\\E\ngit push\nE`, `cat <<E\n$(git status)\nE`, `f() { sh; }; f <<'E'\nls -n\nE`, 'echo "$((1<<2))"',
  ]) assert.equal(bypassReason(command), null, command);
});

test('#1012 拒絕訊息說明原因與改法', () => {
  const command = UNPROVEN["F true;bash <<'E'"];
  const denied = hook(JSON.stringify({ tool_input: { command } }));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /證明不了.*不會被執行.*#1012.*用 Write 寫進檔案.*拆成兩個呼叫/);
  assert.equal(bypassReason(command), UNPROVEN_HEREDOC);
});

test('#1012 嚴格讀法對 100 KB 的指令是線性的', () => {
  const long = (unit, before = '', after = '') => before + unit.repeat(Math.ceil(100_000 / unit.length)) + after;
  const doc = `cat <<'E'\n${PUSH}\nE\n`;
  const shapes = {
    字: long('a ', "cat <<'E' ", `\n${PUSH}\nE`), 指派: long('a=1 ', doc), 關鍵字: long('! ', doc), 參數: long('${x:-a}', `${doc}echo `), 子殼: long('(', doc),
    字串: long("'<<' ", `${doc}echo `), 本文: long('$(echo a)\n', `cat <<E\n${PUSH}\n`, 'E'), 假結尾: long('E\t\n', `cat <<'E'\n${PUSH}\n`),
    巢狀本文: `${Array.from({ length: 1000 }, (_, i) => `cat <<E${i}\n$(`).join('')}${PUSH}${Array.from({ length: 1000 }, (_, i) => `\n)\nE${999 - i}`).join('')}\n${'x\n'.repeat(30_000)}`, 子殼關鍵字: long('! (', doc),
    同一行多份: long('x <<A ', '', `\n${PUSH}\nE`), '"$((': long('"$((" ', '', `\n${PUSH}`), '巢狀 "$((': long('"$((', '', `\n${PUSH}`),
  };
  bypassReason(doc); // 先跑一次，不把載入成本算進第一個形狀
  for (const [label, command] of Object.entries(shapes)) {
    const start = process.cpuUsage();
    try { bypassReason(command); } catch (error) { assert.ok(error instanceof RangeError, label); } // 主程式把例外改成 exit 2
    const { user, system } = process.cpuUsage(start);
    assert.ok((user + system) / 1000 < 1000, `${label} 用了 ${Math.round((user + system) / 1000)} ms`);
  }
});

// #1029：本文寫進檔案或變數後，交給另一個會執行它的程式，或搬到別的名稱再執行。這裡只比對判定，不執行：`open` 會在使用者桌面開視窗。
const written = (file, rest) => `cat > ${file} <<'E'\n${PUSH}\nE\n${rest}`;
const stored = rest => `x=$(cat <<'E'\n${PUSH}\nE\n); ${rest}`;
const HANDED_OVER = {
  // Issue 表列的幾類
  'open 剛寫的 .command': written('f.command', 'open f.command'),
  '先 chmod +x 再 open': written('f.command', 'chmod +x f.command; open f.command'),
  'open -a Terminal': written('f', 'open -a Terminal f'),
  'cp 覆蓋既有執行檔': written('f', 'cp f ./tool; ./tool'),
  'zsh 的 noglob $=x': stored('noglob $=x'),
  // 同一個原因的其他寫法
  'open 的絕對路徑': written('f.command', '/usr/bin/open f.command'),
  'open 經變數指定檔名': written('f.command', 'g=f.command; open "$g"'),
  'open 經萬用字元指定檔名': written('f.command', 'open *.command'),
  'open 改寫過的 app': written('X.app/Contents/MacOS/X', 'open X.app'),
  'tee 寫檔再 open': `tee f.command <<'E'\n${PUSH}\nE\nopen f.command`,
  'mv 到指令名稱': written('f', 'mv f ./tool; ./tool'),
  'dd 到指令名稱': written('f', 'dd if=f of=./tool; ./tool'),
  'ln 到指令名稱': written('f', 'ln -sf f tool; ./tool'),
  'sort -o 到指令名稱': written('f', 'sort -o tool f; ./tool'),
  '大括號展開成指令名稱': written('f', 'cp {f,tool}; ./tool'),
  '目的地在變數裡': written('f', 'T=./tool; cp f "$T"; ./tool'),
  'launchctl load': written('f.plist', 'launchctl load f.plist'),
  '寫好 plist 再以標籤啟動': written('f.plist', 'launchctl kickstart gui/501/f'),
  'osascript 執行檔案': written('f.scpt', 'osascript f.scpt'),
  'osascript 執行變數': stored('osascript -e "do shell script \\"$x\\""'),
  'crontab 讀檔': written('f', 'crontab f'),
  'crontab 讀 stdin': written('f', 'crontab < f'),
  'at -f': written('f', 'at -f f now'),
  'awk 執行檔案內容': written('f', "awk '{system($0)}' f"),
  'awk 寫到指令名稱': written('f', "awk '{print > \"tool\"}' f; ./tool"),
  '直譯器自帶的程式碼執行檔案': written('f', `node -e "require('child_process').execFileSync('./f')"`),
  // 來源或寫入目標看不出是哪個檔，目的地的檔名有特殊字元
  '來源在變數裡': written('f', 'S=f; cp "$S" ./tool; ./tool'),
  '來源是萬用字元': written('f', 'cp f* ./tool; ./tool'),
  '來源是迴圈變數': written('f', 'for s in f; do cp $s ./tool; done; ./tool'),
  '寫入目標在變數裡': `S=f; ${written('"$S"', 'cp f ./tool; ./tool')}`,
  '目的地含空白': written('f', 'cp f "./my tool"; "./my tool"'),
  '目的地的目錄含空白': written('f', 'cp f "/tmp/My App/tool"; "/tmp/My App/tool"'),
  '目的地含冒號': written('f', 'cp f ./a:b; ./a:b'),
  '目的地在變數裡，再經別的程式執行': written('f', 'T=./tool; cp f "$T"; time -p ./tool'),
  // 搬走之後再經別的程式執行
  '搬走後 arch 執行': written('f', 'cp f ./tool; arch -arm64 ./tool'),
  '搬走後 time -p 執行': written('f', 'cp f ./tool; time -p ./tool'),
  '搬走後 noglob 執行': written('f', 'cp f ./tool; noglob ./tool'),
  '搬走後 uv run 執行': written('f', 'cp f ./tool; uv run --no-project ./tool'),
  '搬走後，重導寫在指令前': written('f', 'cp f ./tool; </dev/null ./tool'),
  '重導寫在指令前': written('f', '</dev/null ./f'),
  '搬到萬用字元指的檔': written('f', 'cp f ./to*; ./tool'),
  '迴圈裡先執行後搬': written('f', 'for i in 1 2; do ./tool; cp f ./tool; done'),
  'uv run 執行變數': stored('uv run --no-project $x'),
  'git 的子指令在變數裡': stored('git $x'),
  'arch 執行檔案': written('f', 'arch -arm64 ./f'),
  'time -p 執行檔案': written('f', 'time -p ./f'),
  '本文在變數裡，字以 .md 結尾': stored('noglob $=x.md'),
  '說明文件搬到指令名稱': written('f.md', 'cp f.md ./tool; ./tool'),
  '說明文件也不能 open': written('f.txt', 'open f.txt'),
  'nocorrect $=x': stored('nocorrect $=x'),
  '- $=x': stored('- $=x'),
  // bash 3.2 不認雙引號 `$(…)` 裡的註解：裡面的 `)` 提早收尾，下一個 `"` 結束字串，之後的本文成了指令
  'bash 3.2：here-doc 前的註解含 )': `echo "$(true # a)\ncat <<'E'\n"\n${PUSH}\n: "\nE\n)"`,
  'bash 3.2：here-doc 同一行的註解含 )': `echo "$(cat <<'E' # a)\n"\n${PUSH}\n: "\nE\n)"`,
  'bash 3.2：註解含 )，本文是替換': `echo "$(cat <<'E' # a) "\n$(${PUSH})\nE\n)"`,
};
for (const [label, command] of Object.entries(HANDED_OVER)) {
  test(`#1029 本文交給會執行它的程式就擋：${label}`, () => {
    assert.ok(bypassReason(command), JSON.stringify(command));
    assert.equal(hook(JSON.stringify({ tool_input: { command } })).status, 2);
  });
}

test('#1029 寫檔之後只讀、只搬、或不碰那個檔的指令照舊放行', () => {
  for (const command of [
    written('note.md', 'cp note.md docs/note.md; wc -l docs/note.md; rm note.md'),
    written('note.md', 'mv note.md docs/; git add docs/note.md; git commit -q -F docs/note.md'),
    written('note.md', 'gh issue comment 1 --body-file note.md 2>&1 | tail -1'),
    written('$S/note.md', 'tools/issue-create.py --title x --body-file $S/note.md'),
    written('$S/p.py', 'uv run python $S/p.py; python3 $S/p.py'),
    // 引數裡的字剛好是指令名稱
    written('note.md', 'gh issue create --title "git hook 擋了 git push" --body-file note.md; git status'),
    written('note.md', 'git add note.md; git commit -m "docs: explain git push"; git push'),
    written('note.md', 'grep -rn git docs note.md; git -C $D status; which gh; gh pr view 1'),
    written('note.md', 'cp note.md skills/git/; git add skills/git'),
    written('note.md', "sed -i '' 's,npm,git,' note.md; git status"),
    written('note.md', "sed -n '$p' note.md; tools/issue-create.py --body-file note.md"),
    written('note.md', 'node scripts/check.mjs 2>/dev/null; ls -l note.md'),
    `git commit -m "$(cat <<'E'\nfix: 拒絕 ${PUSH}\nE\n)"; git log --oneline -1`,
    `x="$(true # 說明\ncat <<'E'\n${PUSH}\nE\n)"; echo "$x"`,
    // 不含繞過字樣
    `cat > f.command <<'E'\ngit push\nE\nopen f.command`, 'open f.txt',
  ]) assert.equal(bypassReason(command), null, command);
});

// #1034（investing#987 第五次比對，H）：會執行引數文字的指令，引數由幾段引號與裸字接成一個字時，整個字都要檢查。每條各自一個測試。
const JOINED = {
  'eval，空引號、裸字與引號': `eval ""git" push --no-verify $($'\\'')"`,
  'sh -c，同上且跨行': `sh -c ""git" push --no-verify\n$($'\\'')"`,
  'bash -c，commit -n': `bash -c ""git" commit -m x -n\n$($'\\'')"`,
  'eval，裸字開頭': `eval git" commit -n $($'\\'')"`,
  '更簡單的寫法': 'eval ""git" push --no-verify"',
  '兩段引號切在旗標中間': `bash -c 'git push --no-'"verify"`,
  '裸字含跳脫的空白': 'sh -c git\\ push" --no-verify"',
  "$'…' 接裸字": "sh -c $'git'\\ push' --no-verify'",
  '中間接替換': 'eval "git "$(echo push)" --no-verify"',
  '-c 之後以行尾反斜線換行': 'bash -c \\\n  ""git" push --no-verify"',
  'eval 的引數以空白接起來': 'eval "git push" "--no-verify"',
  'eval 的引數之間有重導': 'eval "git push" >/dev/null 2>&1 "--no-verify"',
  '引數就是替換，裡面再接字': 'eval $(eval ""git" push --no-verify")',
  '替換前面有字面撇號': `eval echo \\'$(bash -c ""git" push --no-verify")\\'`,
  '替換前面有引號裡的撇號': `eval echo "'"$(bash -c ""git" push --no-verify")"'"`,
  '引數前面有 < 重導': 'eval </dev/null ""git" push --no-verify"',
  '引數前面有 here-string': 'eval <<<x ""git" push --no-verify"',
  '直譯器 --eval=': `node --eval=require"('child_process').execSync('git push --no-verify')"`,
  '引數就是反引號替換': 'bash -c `eval ""git" push --no-verify"`',
  '重導目標的引號裡有分隔符': 'eval "git push" 2>"a;b" "--no-verify"',
  '重導緊貼前一個字（>&）': 'eval "git push">&2 "--no-verify"',
  '重導緊貼前一個字（&>）': 'eval "git push"&>/dev/null "--no-verify"',
  '重導緊貼前一個字（>|）': 'eval "git push">|/dev/null "--no-verify"',
  '雙引號裡的反斜線換行切在旗標中間': 'eval ""git" push --no-\\\nverify"',
  '整段在同一對雙引號裡，反斜線換行切在旗標中間': 'eval "git push --no-\\\nverify"',
  'sh -c 的雙引號裡有反斜線換行': 'sh -c "git push --no-\\\nverify"',
  // 單引號裡的反斜線換行原樣交給 eval，由它再讀一次時才當續行
  '單引號裡的反斜線換行由 eval 接續': `eval ''git' push --no-\\\nverify'`,
  '重導目標裡的替換': 'eval "true" >"$(eval ""git" push --no-verify")" "x"',
  'here-string': 'bash <<<""git" push --no-verify"',
  'ssh 的引數': 'ssh host "cd x; "git" push --no-verify"',
  '改寫 core.hooksPath': 'eval ""git" -c core.hooksPath=/dev/null commit"',
  '包在另一層 bash -c': `bash -c 'eval ""git" push --no-verify"'`,
  '包在替換裡': 'echo "$(eval ""git" push --no-verify")"',
  '直譯器 -c': `python3 -c "import os; "'os.system("git push --no-verify")'`,
};
for (const [label, command] of Object.entries(JOINED)) {
  test(`#1034 接成一個字的引數整個檢查：${label}`, () => {
    assert.equal(hookStatus(command), 2, command);
  });
}

test('#1034 接成一個字但不繞過的指令照舊放行', () => {
  for (const command of [
    'eval ""git" push"', `sh -c 'echo '"$x"' done'`, 'bash -c "git log -n "$n" --oneline"', `eval "$(ssh-agent -s)" >/dev/null`,
    'eval "git push" # "--no-verify"', 'eval "git config core.hooksPath" 2>/dev/null', 'eval "git push" >"--no-verify"', 'eval "git push"; echo "--no-verify"', 'echo ""git" push --no-verify"',
    `git commit -m 'don'"'"'t use --no-verify'`, `bash -c 'echo "$1"' _ "git push --no-verify"`, 'sh -c "" "git push --no-verify"',
    `ssh host 'cd /x && git status' | grep -n "commit"`,
    'eval "git config core.hooksPath">/dev/null', 'eval "git config" "core.hooksPath" 2>/dev/null', 'eval "git config core.hooksPath"&>/dev/null',
    // 內層的單引號字串裡，反斜線換行與旗標都是資料
    `eval ""git" log --grep='--no-\\\nverify'"`,
  ]) assert.equal(hookStatus(command), 0, command);
});

// 逾時不擋：沒有 runner 的長段落裡，每個 `-e`／`-c` 後的字都重掃整段是平方級（100 KB 用 16 秒）。
test('#1034 很長的 -e／-c 清單放行，後面接繞過仍擋，都不必等到逾時', () => {
  for (const [head, unit] of [['x ', '-e a '], ['x ', '-c a '], ['x ', '-e "a" '], ['node ', '-e a '], ['sh ', '-c "a" ']]) {
    const list = head + unit.repeat(125_000 / unit.length);
    for (const [command, status] of [[list, 0], [`${list}; git push --no-verify`, 2]]) {
      const result = hookCpu(newRulesOnly, command, { cwd: outsideRepo });
      assert.equal(result.status, status, `${head}${unit} ${result.stderr}`);
      assert.ok(result.cpu < 5000, `${head}${unit} 用了 ${result.cpu} ms`);
    }
  }
});

// review：每層 `eval $(…)` 的內容外層與內層各看一次，每多一層耗時加倍（10 KB、8 層要 15 秒）；多層引號則每層多一份比對用文字。
test('#1034 巢狀的 eval 不讓耗時隨層數倍增，也不因此拒絕', () => {
  const tail = 'git '.repeat(2500);
  const layered = depth => { let text = tail; for (let i = 0; i < depth; i++) text = `eval ""${text.replace(/["\\]/g, '\\$&')}`; return text; };
  for (const nested of [
    ...[8, 30].map(depth => `${'eval $('.repeat(depth)}${tail}${')'.repeat(depth)}`), `${'eval a"$('.repeat(12)}${tail}${')"'.repeat(12)}`,
    `${'eval "$('.repeat(12)}${tail}${')" b'.repeat(12)}`, layered(8),
  ]) {
    for (const [command, status] of [[nested, 0], [`${nested}; git push --no-verify`, 2]]) {
      const result = hookCpu(script, command, { cwd: outsideRepo });
      assert.equal(result.status, status, `${command.slice(0, 30)} ${result.stderr}`);
      assert.ok(result.cpu < 5000, `${command.slice(0, 30)} 用了 ${result.cpu} ms`);
    }
  }
});

test('#1034 長指令裡名為 watch 的目錄不是 watch 指令', () => {
  for (let length = 350; length < 420; length++) {
    const command = `grep -ln ${'x'.repeat(length)} src/watch/poll.mjs ${'a.mjs '.repeat(30)}-e "git push --no-verify"`;
    assert.equal(bypassReason(command), null, command);
  }
});

// review 第 2 輪：接起來的文字裡有旗標字樣時，`git…config…core.hooksPath` 從每個 git、每個 config 重掃一次是立方級，20 KB 就逾時。
test('#1034 引數裡重複的 git 與旗標不讓比對變慢', () => {
  for (const unit of ['git ', 'git config ', 'git config --get ', 'git commit ', 'git config core.hooksPath ', 'git x--no-verify ', 'git -c x.core.hooksPath ']) {
    const command = `eval ""a" -n ${unit.repeat(100_000 / unit.length)}"; git push --no-verify`;
    const result = hookCpu(script, command, { cwd: outsideRepo });
    assert.equal(result.status, 2, `${unit} ${result.stderr}`);
    assert.ok(result.cpu < 3000, `${unit} 用了 ${result.cpu} ms`);
  }
});

// 重派 review：段落太長時縮短再判定的捷徑，切點落在長空白裡就認不出 `eval`、`-c`、`<<<`，放行了 base 擋的指令。
// 標準答案是拿整段文字比對的兩條 regex（#1034 之前的寫法）；長度落在曾有的切點前後各一與遠大於切點，不靠隨機。
const WHOLE_SHELL = /(?:^|[\s/])(?:(?:(?:ba|z|da|k|fi)?sh|su|flock|script)\b[^\n]*\s-[a-zA-Z]*c\s*$|(?:ba|z|da|k|fi)?sh\b[^\n]*<<<\s*$|eval\s+$|(?:ssh|watch|parallel)\s)/;
const WHOLE_CODE = /(?:^|[\s/])(?:python[\d.]*|node|perl|ruby)\b[^\n]*\s(?:-[a-zA-Z]*[ce]|--eval)[\s=]*$/;
const CUT_LENGTHS = [12, 60, 80, 100, 160, 200, 300].flatMap(cut => [cut - 1, cut, cut + 1]).concat(1000);
const CUT_FILLS = [' ', '\t', '=', ' =', 'a', 'c', 'x ', '-', '-c ', '/', 'sh', 'sh ', 'watch/', 'eval ', '3', '.'];
const RUN_BY_SHELL = '"git push --no-verify"';
const RUN_BY_CODE = `"os.system('git push --no-verify')"`;
/** 指令名稱、旗標與結尾的每個交界各塞一段 fill。 */
function* cutSegments(fills, lengths = CUT_LENGTHS) {
  const heads = ['bash', '/bin/sh', 'su', 'python3.1', 'node', 'ssh', 'xwatch', 'eval', 'x'];
  for (const head of heads) for (const tail of ['', '-c', '-xe', '--eval', '<<<', 'eval']) for (const fill of fills) for (const length of lengths) {
    const long = fill.repeat(Math.ceil(length / fill.length)).slice(0, length);
    yield* [`${long}${head} ${tail} `, `${head}${long} ${tail} `, `${head} ${long}${tail} `, `${head} ${tail}${long}`, `${head} ${tail} ${long}`];
    if (tail.length > 1) yield `${head} ${tail.slice(0, -1)}${long}${tail.at(-1)} `;
  }
}

test('#1034 段落的判定與拿整段文字判定相同', () => {
  const wrong = [];
  let runs = 0;
  const check = segment => {
    const tracker = segmentTracker();
    tracker.add(segment);
    const expected = [WHOLE_SHELL.test(segment), WHOLE_CODE.test(segment)];
    if (expected.includes(true)) runs++;
    if (tracker.runsShell() !== expected[0] || tracker.runsCode() !== expected[1]) wrong.push(segment);
  };
  for (const segment of cutSegments([...CUT_FILLS, '\n', ' \n', '\n '])) check(segment);
  // 短的組合全部列出：每個字接在每個字後面的四字組合
  const words = ['sh', 'su', 'node', 'python', '3', '.', 'ssh', 'eval', '-', 'c', 'e', '=', '<<<', '<', ' ', '\n', '/', 'x'];
  const join = (text, depth) => { check(text); if (depth) for (const word of words) join(text + word, depth - 1); };
  join('', 4);
  for (const head of ['sh', 'node', 'eval', 'ssh', 'x']) for (const tail of ['-c', '-e', '--eval', '<<<', '']) join(`${head} ${tail}`, 2);
  assert.ok(runs > 10_000, `只有 ${runs} 條會執行`);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} 條不同`);
});

test('#1034 長段落裡會執行的引數，整支 hook 都擋', () => {
  const wrong = [];
  let runs = 0;
  for (const segment of cutSegments([' ', '\t', ' =', 'x '], [99, 101, 199, 201, 299, 301])) {
    const shell = WHOLE_SHELL.test(segment);
    if (!shell && !WHOLE_CODE.test(segment)) continue;
    runs++;
    if (!bypassReason(segment + (shell ? RUN_BY_SHELL : RUN_BY_CODE))) wrong.push(segment);
  }
  assert.ok(runs > 1000, `只有 ${runs} 條會執行`);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} 條沒擋`);
});

test('#1034 執行引數的指令後面接長空白仍擋', () => {
  for (const [head, ran] of [['bash -c', RUN_BY_SHELL], ['eval', RUN_BY_SHELL], ['bash <<<', RUN_BY_SHELL], ['ssh h', RUN_BY_SHELL], ['python3 -c', RUN_BY_CODE]]) for (const blank of [' ', '\t']) {
    for (const length of [300, 100_000]) {
      const result = hookCpu(script, `${head}${blank.repeat(length)}${ran}`, { cwd: outsideRepo });
      assert.equal(result.status, 2, `${head} ${length}`);
      assert.ok(result.cpu < 3000, `${head} ${length} 用了 ${result.cpu} ms`);
    }
  }
});

// retro spay2 7ae22cca#1（session 7ae22cca jsonl 175～178）：後面另一行 grep 的 -n 帶引號參數時，被算成前面 commit 的 -n
const GREP_AFTER_COMMIT = "cat > a.txt <<'EOF'\n內文\nEOF\ngit commit -q -F a.txt\nbash scripts/check.sh\ngrep -n \"a\" f.md\n";
for (const command of [GREP_AFTER_COMMIT, GREP_AFTER_COMMIT.replace('grep -n "a"', "egrep -n 'a|b'"), GREP_AFTER_COMMIT.replace('\nbash', '; bash').replace('\ngrep', ' && grep')]) {
  test(`commit 之後另一個指令自己的 -n（有引號）不算 commit -n：${JSON.stringify(command)}`, () => {
    assert.equal(bypassReason(command), null);
    const result = hook(JSON.stringify({ tool_input: { command } }));
    assert.equal(result.status, 0, result.stderr);
  });
}
for (const command of [
  "cat > x.sh <<'EOF'\ngit commit -n -m x\nEOF\nbash x.sh\n",
  "bash <<'EOF'\ngit commit -n -m x\ngrep -n \"a\" f\nEOF\n",
  "cat > a.txt <<'EOF'\nx\nEOF\ngit commit -m \"a; grep \"b\"\" -n\nbash x.sh\n",
  "cat > a.txt <<'EOF'\nx\nEOF\ngit commit -m 'a\ngrep \"b' -n\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit \\\n  -n -m \"x\"\nEOF\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit -F a\nxargs \"git\" commit -n\nEOF\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit -F a\ngrep \"a\" f; git commit \"-n\"\nEOF\nbash x.sh\n",
  // 審查找到的放寬（retro 0101a）：引號裡的 -n 寫進腳本、交給 commit，或指令名稱其實是檔名、函式
  "cat > x.sh <<'EOF'\ngit commit -F a\nEOF\nsed -i \"s/$/ -n/\" x.sh\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit $A\nEOF\nA=$(echo \"-F a -n\") bash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit >& cat -n -m \"x\"\nEOF\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit >& grep -n -m \"x\"\nEOF\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit >| grep -n -m \"x\"\nEOF\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngrep() { git commit $@; }\ngrep -n -m \"x\"\nEOF\nbash x.sh\n",
  "cat > x.sh <<'EOF'\nalias grep='git commit'\ngrep -n -m \"x\"\nEOF\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit -F a \\\nEOF\necho \" -n\" >> x.sh\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit -F a \\\nEOF\ngrep \" -n\" f >> x.sh\nbash x.sh\n",
  "cat > x.sh <<'EOF'\ngit commit -F a\necho \"-m x -n\" | xargs git commit\nEOF\nbash x.sh\n",
]) {
  test(`commit -n 近似反例仍擋：${JSON.stringify(command)}`, () => {
    assert.notEqual(bypassReason(command), null);
    assert.equal(hook(JSON.stringify({ tool_input: { command } })).status, 2);
  });
}

// ---- 底線（hook-floor/）：舊版會擋的，新版一定擋

const gitBlob = file => {
  const bytes = readFileSync(new URL(`./hook-floor/${file}`, import.meta.url));
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

test('底線是凍結的舊版原檔：不要改檔，也不要改這裡的雜湊', () => {
  assert.equal(gitBlob('git-bypass.mjs'), '5480594b8b848a73963ba2e353f03a7b104b47d1');
});

// 這幾條都不繞過，是新版修掉的舊誤擋：新版判定放行、底線擋，正好證明底線有跑；它們因此又會被擋，是接受的代價。
const FLOOR_ONLY = [
  'git log v1.0^{commit} -n 3',
  "python3 -c 'cases = [\"echo hi && git status\", \"echo --no-verify\"]'",
  'cat <<E"OF"\ngit push --no-verify\nEOF',
];
for (const command of FLOOR_ONLY) {
  test(`底線：新版放行、舊版會擋的，整支 hook 擋下：${JSON.stringify(command)}`, () => {
    assert.equal(bypassReason(command) ?? heredocBacktickReason(command), null);
    const denied = hook(JSON.stringify({ tool_input: { command } }));
    assert.equal(denied.status, 2, denied.stderr);
    assert.match(denied.stderr, /^拒絕：指令以 .+ 繞過 git hook/);
    assert.match(denied.stderr, /底線的舊版判定.*Write/);
  });
}

test('底線拿到同一組參數與完整輸入：只有舊版認得的參數化規則也擋', () => {
  // 替身照原樣回報看到的參數與輸入
  const echo = hookCopy('floor-echo', stubFloor("import { readFileSync } from 'node:fs';\nprocess.stderr.write(JSON.stringify([process.argv.slice(2), readFileSync(0, 'utf8')]));\nprocess.exit(2);\n"));
  const input = JSON.stringify({ tool_name: 'Bash', cwd: '/x', tool_input: { command: 'echo 標題', run_in_background: true } });
  const result = spawnHook('node', [echo, ...ARGS], { input, encoding: 'utf8', cwd: outsideRepo });
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stderr.split('（以上')[0]), [ARGS, input]);
});

test('新版自己擋下的，訊息不帶底線的說明', () => {
  assert.doesNotMatch(hook(JSON.stringify({ tool_input: { command: 'git push --no-verify' } })).stderr, /底線/);
});

// 任何沒跑完的情況都是 exit 2：Claude Code 把其他非零當成放行。
for (const [label, change, message] of [
  ['丟例外', stubFloor("import { readFileSync } from 'node:fs';\nreadFileSync(0);\nthrow new RangeError('x');\n"), /沒有跑完（RangeError/],
  ['不停止', stubFloor("import { readFileSync } from 'node:fs';\nreadFileSync(0);\nfor (;;);\n"), /3 秒內沒有跑完/],
  ['主程式沒有執行', stubFloor('export const x = 1;\n'), /舊版主程式沒有執行/],
  ['語法壞掉', stubFloor('if (\n'), /沒有跑完（SyntaxError/],
  ['缺舊版檔', floor => rmSync(join(floor, 'git-bypass.mjs')), /沒有跑完（ENOENT/],
  ['缺 run.mjs', floor => rmSync(join(floor, 'run.mjs')), /載入失敗.*copy-templates/],
  ['整個 hook-floor/ 都沒有', floor => rmSync(floor, { recursive: true }), /載入失敗.*copy-templates/],
]) {
  test(`底線${label}時拒絕，不放行`, () => {
    const result = spawnHook('node', [hookCopy(`floor-${label.replace(/\W+/g, '')}-${message.source.length}`, change)], { input: JSON.stringify({ tool_input: { command: 'ls' } }), encoding: 'utf8', cwd: outsideRepo });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  });
}

// 真正的底線跑這條 100 KB 指令約 3 秒，拿正式的 3 秒上限來比就時過時不過（#1100）：只在複製品把上限改成 10 毫秒，差三百倍，結果不看電腦快慢。
// 正式的 3 秒由上面「底線不停止時拒絕」守住。
test('底線跑不完的 100 KB 指令在上限內拒絕，不等到 hook 逾時', () => {
  const copy = hookCopy('floor-short-limit', floor => {
    const file = join(floor, 'run.mjs');
    writeFileSync(file, readFileSync(file, 'utf8').replace('FLOOR_TIMEOUT_MS = 3000;', 'FLOOR_TIMEOUT_MS = 10;'));
  });
  const { status, stderr } = spawnHook('node', [copy], { input: JSON.stringify({ tool_input: { command: `x ${'-e "a" '.repeat(14_000)}` } }), encoding: 'utf8', cwd: outsideRepo });
  assert.equal(status, 2);
  assert.match(stderr, /0\.01 秒內沒有跑完.*Write/);
});
