// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { spawnHook, unfinishedExports, unfinishedHookRuns } from './test/hook-timeout.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirtiesMainCheckout } from './claude-hook-main-checkout.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = fileURLToPath(new URL('./claude-hook-main-checkout.mjs', import.meta.url));
// 預設不帶 CLAUDE_PROJECT_DIR：測試本身可能跑在 Claude Code 底下，繼承到的值指向真正的 repo，不是 fixture。
const hook = (input, projectDir, extraEnv = {}) => {
  const env = { ...process.env, ...extraEnv };
  delete env.CLAUDE_PROJECT_DIR;
  delete env._; // 和 Claude Code 跑 hook 時一樣沒有 `_`；測試行程的 `_` 是 node 路徑，會讓 `cd $_` 碰巧離開主 checkout
  if (projectDir) env.CLAUDE_PROJECT_DIR = projectDir;
  return spawnHook('node', [script], { input, encoding: 'utf8', env });
};
const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
};

/** 暫存 repo：主 checkout 有追蹤檔 docs/a.md 與 gitignored .scratch/，另建一個 worktree。 */
function fixture() {
  const root = mkdtempSync(join(realTmpdir(), 'claude-hook-main-checkout-'));
  const main = join(root, 'main');
  mkdirSync(join(main, 'docs'), { recursive: true });
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'docs', 'a.md'), 'a\n');
  writeFileSync(join(main, '.gitignore'), '.scratch/\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  mkdirSync(join(main, '.scratch'));
  writeFileSync(join(main, '.scratch', 'note.md'), 'n\n');
  const worktree = join(root, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'fix', worktree);
  return { root, main, worktree };
}

// 新檔也要擋：曾有互動 session 在 pilot 執行時把未追蹤的 GLOSSARY.md 寫進主 checkout，Probe 看到 git status 有改動就停止合併。
test('dirtiesMainCheckout：會出現在主 checkout git status 的路徑為 true（追蹤檔與未 gitignore 的新檔）', () => {
  const { root, main, worktree } = fixture();
  assert.equal(dirtiesMainCheckout(join(main, 'docs', 'a.md')), true, '追蹤檔');
  assert.equal(dirtiesMainCheckout(join(main, 'GLOSSARY.md')), true, '新檔');
  assert.equal(dirtiesMainCheckout(join(main, 'new-dir', 'deep', 'x.md')), true, '目錄尚未建立的新檔');
  assert.equal(dirtiesMainCheckout(join(main, '.scratch', 'note.md')), false, 'gitignored');
  assert.equal(dirtiesMainCheckout(join(main, '.scratch', 'new', 'plan.md')), false, 'gitignored 目錄下尚未建立的新檔');
  assert.equal(dirtiesMainCheckout(join(worktree, 'docs', 'a.md')), false, 'worktree 內追蹤檔');
  assert.equal(dirtiesMainCheckout(join(worktree, 'GLOSSARY.md')), false, 'worktree 內新檔');
  assert.equal(dirtiesMainCheckout(join(root, 'outside.md')), false, 'repo 外');
});

test('hook：主 checkout 追蹤檔與新檔 exit 2；其他情況與輸入不合法時 exit 0 無輸出', () => {
  const { main, worktree } = fixture();
  for (const input of [
    JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(main, 'docs', 'a.md') } }),
    JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(main, 'GLOSSARY.md') } }),
  ]) {
    const denied = hook(input);
    assert.equal(denied.status, 2, input);
    assert.match(denied.stderr, /worktree/);
  }
  for (const input of [
    JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(main, '.scratch', 'plan.md') } }),
    JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(worktree, 'docs', 'a.md') } }),
    JSON.stringify({ tool_name: 'Edit', tool_input: {} }),
    'not json',
  ]) {
    const allowed = hook(input);
    assert.equal(allowed.status, 0, input);
    assert.equal(allowed.stdout + allowed.stderr, '', input);
  }
});

// Bash 也擋：曾有 session 在主 checkout 用 sed -i 改了三支追蹤檔，Edit|Write hook 擋不到。
test('Bash：sed -i／perl -i／重導向／tee 寫主 checkout 追蹤檔或新檔 exit 2；worktree、gitignored、唯讀指令、heredoc 內文放行', () => {
  const { main, worktree } = fixture();
  for (const name of ['seed', 'teardown', 'check']) writeFileSync(join(main, 'docs', `${name}-flow.sql`), 'x\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'sql');
  const bash = (command, cwd = main) => hook(JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }));
  // 當時的指令形狀：cd 進主 checkout、sed -i 搭 brace expansion 改三支追蹤檔
  const real = `cd ${main} && sed -i "s|^  -- host；待補|  UNION ALL SELECT 'a', 'b'|" docs/{seed,teardown,check}-flow.sql && git diff --stat`;
  for (const command of [
    real,
    'sed -i "183s|.*|- x|" docs/a.md',
    `perl -pi -e 's/a/b/' ${join(main, 'docs', 'a.md')}`,
    'echo hi > docs/a.md',
    'printf x >>docs/a.md',
    'echo hi | tee -a docs/a.md',
    `cd /tmp && cd ${main} && sed -i.bak 's/a/b/' docs/a.md`,
    'echo hi > docs/new.md 2>/dev/null',
    'echo hi > GLOSSARY.md',
  ]) {
    const denied = bash(command, command === real ? '/tmp' : main);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /主 checkout 防護/, command);
  }
  for (const [command, cwd] of [
    ['sed -i "s/a/b/" docs/a.md', worktree],
    ['echo hi > GLOSSARY.md', worktree],
    ['sed -n "1,5p" docs/a.md && grep -n x docs/*.sql', main],
    ['echo plan > .scratch/plan.md && tee .scratch/{a,b}.md < /dev/null', main],
    ["cat > /tmp/x.md <<'EOF'\nsed -i 's/a/b/' docs/a.md\necho y > docs/a.md\nEOF", main],
    ['git diff > /tmp/d.patch', main],
    ["echo 'a > docs/a.md'", main],
    ["echo don't > docs/a.md", main], // 引號沒閉合：解析失敗一律放行（fail-open）
  ]) {
    const allowed = bash(command, cwd);
    assert.equal(allowed.status, 0, command);
    assert.equal(allowed.stdout + allowed.stderr, '', command);
  }
});

// macOS 的 BSD sed 把備份後綴寫成獨立的空字串參數 `-i ''`；曾被當成 sed script，script 又被當成主 checkout 內的新檔擋下（#100）。
// #1058：`[[ "$N" == <-> ]]`（zsh 判斷整數）被當成寫入 `]]`，連同無關的指令整個呼叫被擋。
test('Bash：[[ … ]]、(( … ))、$(( … )) 裡的 < 與 > 不是重導向；它們之後與裡面命令替換的重導向照擋（#1058）', () => {
  const { main } = fixture();
  const bash = command => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }));
  for (const command of [
    '[[ "$N" == <-> ]] && echo ok',
    '[[ a > b ]] && echo ok',
    '(( a > b )) && echo ok',
    'if (( $# > 1 )); then echo x; fi',
    'if [[ a > b && c > d ]]; then echo x; elif ! [[ e > f ]]; then :; fi',
    'for ((i = 9; i > 0; i--)); do echo $i; done',
    'echo $((a > b)) $(( (a >> 1) > b ))',
    '([[ a > b ]] && echo ok)',
    'x=1; while (( x > 0 )); do x=0; done',
  ]) {
    const allowed = bash(command);
    assert.equal(allowed.status, 0, `${command}\n${allowed.stderr}`);
  }
  for (const command of [
    '[[ -n x ]] > new.md',
    '(( 1 )) && echo hi > new.md',
    '[[ a == b ]]; echo hi > new.md',
    '( (echo hi > new.md) )',
    '((echo a); (echo hi > new.md) )',
    '[[ -n $(echo hi > new.md ) ]]',
    '[[ -n `echo hi > new.md ` ]]',
    'echo [[ > new.md ]]',
    'echo if [[ a > new.md ]]',
    '[[ a > b ]] || echo hi > new.md',
    'echo $((1 + 1)) > new.md',
    '[[ a; echo hi > new.md',
  ]) assert.equal(bash(command).status, 2, command);
});

// #1112：括號藏在引號、跳脫、註解裡時 zsh（部分 bash 也是）把 `((` 當子 shell 執行，真的會寫檔；以前整段當算式略過。
test('Bash：(( … )) 與 $(( … )) 不確定是算式時照子 shell 解析，裡面的重導向照擋；算式照常放行（#1112）', () => {
  const { main } = fixture();
  const bash = command => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }));
  for (const command of [
    "((echo '(' > new.md))",
    "((echo ')(' > new.md))",
    "((echo ')' ; echo hi > new.md))",
    '((echo "(" > new.md))',
    '((echo \\( > new.md))',
    "((echo `echo '('` > new.md))",
    '((echo ${x:-(} > new.md))',
    '((echo hi > new.md # (\n))',
    '((cat <<X > new.md\n(\nX\n))',
    "echo $((echo '(' > new.md))",
    'echo $((echo hi > new.md # )\n))',
  ]) assert.equal(bash(command).status, 2, command);
  for (const command of [
    '(( "$x" > 3 ))',
    "(( $(echo ')' | wc -l) > 3 ))",
    '(( "$(wc -l < f)" > 3 ))',
    '(( `echo 3` > 2 ))',
    '(( ${#a} > 3 && 16#ff > $# ))',
    'echo $(( ((a >> 1) + (b << 2)) > b ))',
    '(( a > 1 ||\n b > 2 ))',
  ]) {
    const allowed = bash(command);
    assert.equal(allowed.status, 0, `${command}\n${allowed.stderr}`);
  }
});

test("Bash：sed -i '' 的空字串是備份後綴，sed script 不算寫入目標；目標檔照常判斷", () => {
  const { main } = fixture();
  const bash = (command, cwd = main) => hook(JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }));
  for (const command of [
    "sed -i '' 's/pending/building/' .scratch/note.md",
    'sed -i "" "s/pending/building/" .scratch/note.md',
    "sed -i '' -e 's/a/b/' .scratch/note.md",
  ]) {
    const allowed = bash(command);
    assert.equal(allowed.status, 0, command);
    assert.equal(allowed.stdout + allowed.stderr, '', command);
  }
  for (const command of [
    "sed -i '' 's/a/b/' docs/a.md",
    'sed -i "" "s/a/b/" docs/a.md',
  ]) {
    const denied = bash(command);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /docs\/a\.md 在主 checkout 內/, command);
    assert.doesNotMatch(denied.stderr, /s\/a\/b/, command);
  }
});

// 行尾 `\` 是續行，不是一個字：曾把 `\` 加換行解析成字 "\n"，每個續行都變成 repo 根目錄這個寫入目標，整條指令被擋（#185，retro 1031c 的計畫檔 sed）。
test('Bash：行尾反斜線續行不產生寫入目標；續行後的目標檔照常判斷', () => {
  const { main } = fixture();
  const bash = (command, cwd = main) => hook(JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }));
  const allowed = bash([
    'node scripts/gh-tracker.mjs blocked-by add 173 139; node scripts/gh-tracker.mjs blocked-by add 174 165',
    'P=.scratch/note.md',
    "sed -i '' -e 's/^- #170.1 .*/- #170.1 blocked → #173/' \\",
    " -e 's/^- #172.4 .*/- #172.4 done docs\\/agents\\/pilot.md（Fresh redispatch）/' \\",
    " -e 's/^- #172.5 .*/- #172.5 done scripts\\/pilot-close.mjs/' $P; cat $P",
  ].join('\n'));
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout + allowed.stderr, '');
  for (const command of ["sed -i '' -e 's/a/b/' \\\n docs/a.md", 'echo "x \\\ny" > \\\n docs/a.md']) {
    const denied = bash(command);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /docs\/a\.md 在主 checkout 內/, command);
  }
});

// 主 checkout 停在整合分支的 repo（spay2 #692）：origin/HEAD 是 develop，以預設分支判斷時切回整合分支被擋、切離反而放行。
test('Bash：adapter ## Detect 宣告整合分支時，主 checkout 只能切回它，預設分支不再放行', () => {
  const { main } = fixture();
  mkdirSync(join(main, 'docs', 'agents'), { recursive: true });
  writeFileSync(join(main, 'docs', 'agents', 'issue-run.md'), '# adapter\n\n## Detect\n\nIntegration branch: feature/x/#1\n\n## Other\n\nIntegration branch: wrong\n');
  git(main, 'branch', 'feature/x/#1');
  const bash = command => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }));
  assert.equal(bash('git switch feature/x/#1').status, 0);
  assert.equal(bash('git checkout feature/x/#1').status, 0);
  const denied = bash('git switch main');
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /一直停在 feature\/x\/#1/);
  assert.equal(bash('git switch wrong').status, 2);
});

// 真實發生過的錯（retro 2026-10-30）：在主 checkout `git switch -c` 開分支後，另一個 session 也在主 checkout 開分支，commit 落到對方分支。
test('Bash：主 checkout 切換或新開分支 exit 2；切回預設分支、還原檔案、worktree 內切分支放行', () => {
  const { main, worktree } = fixture();
  git(main, 'branch', 'other');
  const bash = (command, cwd = main) => hook(JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }));
  const real = 'git switch -c daily-summary/day-sessions && git add README.md && git commit -q -m x';
  for (const command of [
    real,
    'git checkout -b retro/x',
    'git switch other',
    'git checkout other',
    `git -C ${main} switch --detach HEAD`,
    `cd /tmp && cd ${main} && git switch -C x`,
    'R=$(git rev-parse --show-toplevel); git -C "$R" switch -c x', // -C 解析不了時照原本的目錄判斷
  ]) {
    const denied = bash(command, command.startsWith('cd /tmp') ? '/tmp' : main);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /主 checkout 防護/, command);
  }
  for (const [command, cwd] of [
    ['git switch main', main],
    ['git checkout main', main],
    ['git checkout -- docs/a.md', main],
    ['git switch -c y', worktree],
    [`git -C ${worktree} checkout -b z`, main],
    ['git status && git log -1', main],
  ]) {
    const allowed = bash(command, cwd);
    assert.equal(allowed.status, 0, command);
    assert.equal(allowed.stdout + allowed.stderr, '', command);
  }
});

// 真實發生過的錯（retro 2026-10-31，ron-skills-16）：coordinator 在主 checkout 用迴圈變數 `git -C $w` 對 worktree 開分支，
// hook 解析不了 $w、照主 checkout 擋下，訊息卻只叫人開 worktree，沒說是 -C 的變數造成的。
test('Bash：git -C 解析不了而擋下時，訊息點出改寫成字面路徑；-C 是字面路徑時不加這句', () => {
  const { main, worktree } = fixture();
  const bash = command => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }));
  const real = `for pair in 75:pilot-land; do n=\${pair%%:*}; w=${worktree}-$n; git -C $w branch -m a a-prior && git -C $w switch -c a main; done`;
  const denied = bash(real);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /`git -C \$w` 的路徑 hook 解析不了/);
  const literal = bash(`git -C ${main} switch -c x`);
  assert.equal(literal.status, 2);
  assert.doesNotMatch(literal.stderr, /解析不了/);
});

// 真實發生過的錯（#71）：沒展開的 `$變數` 被接在 cwd 底下，當成主 checkout 內未 gitignore 的路徑擋下。
test('Bash：無法解析的 $變數 不當成主 checkout 路徑；同一條指令裡賦值的變數先代換再判斷', () => {
  const { root, main } = fixture();
  const bash = command => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }), undefined, { HOME: root });
  for (const command of [
    'f=docs/a.md; sed -i "s/a/b/" $f',
    `D=${main}/docs; echo hi > "$D/new.md"`,
    `D=${main}; mkdir -p $D && cd $D\ncat > GLOSSARY.md <<'X'\nx\nX`,
    'export F=docs/a.md && echo hi >> ${F}',
    "echo hi > '$f'.md", // 單引號裡的 $ 是字面
    'declare F=docs/a.md; sed -i "s/a/b/" $F',
    'cd docs && echo hi > $PWD/new.md', // $PWD 是指令當下的目錄，不是 hook 行程的
    'D=$PWD; echo hi > $D/new.md',
    'echo hi > "$(pwd)/new.md"',
    // cd 到解析不了的目錄時，後面的相對路徑仍依原本的目錄判斷：在主 checkout 常見這種寫法
    'cd "$(git rev-parse --show-toplevel)" && sed -i "s/a/b/" docs/a.md',
    'cd $D && echo hi > GLOSSARY.md',
  ]) {
    const denied = bash(command);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /主 checkout 防護/, command);
  }
  for (const command of [
    'sed -i "s/a/b/" $f',
    `cat > "$SP/79.md" <<'EOF'\nbody\nEOF`,
    'echo hi > ${OUT:-docs/a.md}',
    'echo hi > "$(mktemp)"',
    'D=~/scratch; echo hi > $D/x.md && echo hi > ~/y.md', // ~ 是 HOME（測試裡指到 repo 外）
    // retro 2026-10-31 的指令形狀：變數賦值成 repo 外的絕對路徑後 cd 進去寫檔
    `D=${join(root, 'scratchpad', 'issues')}; mkdir -p $D && cd $D\ncat > parent.md <<'X'\nx\nX`,
    'f=.scratch/x.md; echo hi > $f',
  ]) {
    const allowed = bash(command);
    assert.equal(allowed.status, 0, command);
    assert.equal(allowed.stdout + allowed.stderr, '', command);
  }
});

// 真實發生過的錯（retro 2026-10-30）：在 ron-skills session 用 Edit 改 ~/.claude/settings.json 被擋；~/.claude 本身是 git repo，settings.json 是追蹤檔。
test('hook：目標檔所在 repo 不是 CLAUDE_PROJECT_DIR 的 repo 時放行；本專案主 checkout 照擋（從 worktree 開的 session 也擋）', () => {
  const { root, main, worktree } = fixture();
  const other = join(root, 'dot-claude');
  mkdirSync(other);
  git(other, 'init', '-q', '-b', 'main');
  writeFileSync(join(other, 'settings.json'), '{}\n');
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'init');
  const edit = (filePath, projectDir) => hook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: filePath } }), projectDir);
  const bash = (command, projectDir) => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }), projectDir);
  for (const [result, label] of [
    [edit(join(other, 'settings.json'), main), 'Edit 另一個 repo 的追蹤檔'],
    [edit(join(other, 'new.md'), main), 'Write 另一個 repo 的新檔'],
    [bash(`sed -i "s/a/b/" ${join(other, 'settings.json')}`, main), 'Bash 改另一個 repo 的追蹤檔'],
  ]) {
    assert.equal(result.status, 0, label);
    assert.equal(result.stdout + result.stderr, '', label);
  }
  for (const [result, label] of [
    [edit(join(main, 'docs', 'a.md'), main), 'Edit 本專案主 checkout'],
    [edit(join(main, 'docs', 'a.md'), worktree), 'session 開在 worktree 時 Edit 主 checkout'],
    [bash('echo hi > GLOSSARY.md', main), 'Bash 寫本專案主 checkout 新檔'],
    [edit(join(other, 'settings.json')), '沒有 CLAUDE_PROJECT_DIR 時照舊：任何主 checkout 都擋'],
    [edit(join(main, 'docs', 'a.md'), join(root, 'missing')), 'CLAUDE_PROJECT_DIR 無法判定時照舊'],
  ]) {
    assert.equal(result.status, 2, label);
    assert.match(result.stderr, /主 checkout 防護/, label);
  }
});

// 真實發生過的錯（retro 0095107d#3）：`mkdir -p <scratchpad>/issues && cd $_ && cat > periodic.md <<'EOF'` 的 `$_` 解析不了，
// 目錄留在主 checkout，periodic.md 被當成主 checkout 新檔擋下。
test('Bash：`$_` 是同一條指令前一個指令的最後一個引數；沒有前一個指令時照原本的目錄判斷', () => {
  const { root, main } = fixture();
  const bash = command => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }));
  const scratch = join(root, 'claude-1001', '-home-ron-code-spay2', '0095107d', 'scratchpad', 'issues');
  for (const command of [
    `mkdir -p ${scratch} && cd $_ && cat > periodic.md <<'EOF'\nbody\nEOF`,
    `mkdir -p ${scratch} && cd "$_" && echo hi > a.md && echo hi > b.md`,
    `mkdir -p ${join(root, 'x')}/{a,b} && cd $_ && echo hi > c.md`, // 大括號展開後的最後一個
  ]) {
    const allowed = bash(command);
    assert.equal(allowed.status, 0, `${command}\n${allowed.stderr}`);
    assert.equal(allowed.stdout + allowed.stderr, '', command);
  }
  for (const command of [
    'mkdir -p docs/sub && cd $_ && echo hi > new.md',
    `touch ${join(main, 'docs', 'a.md')} && sed -i "s/a/b/" $_`, // $_ 是主 checkout 追蹤檔
    'cd $_ && echo hi > GLOSSARY.md', // 沒有前一個指令：解析不了，照原本的目錄（主 checkout）判斷
  ]) {
    const denied = bash(command);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, /主 checkout 防護/, command);
  }
});

// #360（#330 第 5 項）：雙引號裡的 `$( … )` 重設引號狀態，內層 `"/x?created=>=…"` 的 `>` 不再被當成重導向（2026-11-20 在 main 重現）。
test('Bash：雙引號裡的 $( … ) 依 shell 規則重設引號狀態；命令替換之後的重導向照常判斷', () => {
  const { main } = fixture();
  const bash = command => hook(JSON.stringify({ tool_name: 'Bash', cwd: main, tool_input: { command } }));
  for (const command of [
    'echo "x $(gh api "/x?created=>=2026-10-01" -q .n)"',
    'echo "a $(printf "%s" "$(echo "b > c")") d"',
    'echo "`echo "> e"`"',
  ]) {
    const allowed = bash(command);
    assert.equal(allowed.status, 0, `${command}\n${allowed.stderr}`);
    assert.equal(allowed.stdout + allowed.stderr, '', command);
  }
  for (const [command, file] of [['echo "$(echo hi)" > foo.txt', 'foo\\.txt'], ['echo "$(gh api "/x?a=>=1")" >> docs/a.md', 'docs\\/a\\.md']]) {
    const denied = bash(command);
    assert.equal(denied.status, 2, command);
    assert.match(denied.stderr, new RegExp(`${file} 在主 checkout 內`), command);
  }
});

// 真實發生過的錯（tooling-828，retro 1121c Group R；session 8fb55a3a、bdabcbed）：子代理在 `git clone --shared` 出的 scratch clone 裡
// `git checkout -q --detach <sha>` 被當成主 checkout 切分支擋下。clone 是獨立 repo，git-dir 等於 git-common-dir，
// 分支切換的判斷沒有像寫入判斷一樣比對 CLAUDE_PROJECT_DIR 的 git-common-dir。
test('Bash：CLAUDE_PROJECT_DIR 之外的 repo（clone --shared 的 scratch clone）切分支放行；本專案主 checkout 照擋', () => {
  const { root, main, worktree } = fixture();
  const clone = join(root, 'grpS-clone');
  git(root, 'clone', '-q', '--shared', main, clone);
  const bash = (command, cwd, projectDir) => hook(JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }), projectDir);
  for (const command of [
    `cd ${clone}; git checkout -q --detach HEAD && git checkout HEAD -- docs/a.md && git status --short`,
    `cd ${clone} && git branch side HEAD && git checkout -q --detach HEAD`,
    `git -C ${clone} switch -c tmp`,
  ]) {
    for (const projectDir of [main, worktree]) {
      const allowed = bash(command, main, projectDir);
      assert.equal(allowed.status, 0, `${command}（CLAUDE_PROJECT_DIR=${projectDir}）`);
      assert.equal(allowed.stdout + allowed.stderr, '', command);
    }
  }
  assert.equal(bash('git checkout -q --detach HEAD', main, main).status, 2, '本專案主 checkout 照擋');
  assert.equal(bash('git checkout -q --detach HEAD', main, worktree).status, 2, 'session 開在 worktree 時切主 checkout 照擋');
  assert.equal(bash(`cd ${clone} && git checkout -q --detach HEAD`, main).status, 2, '沒有 CLAUDE_PROJECT_DIR 時照舊：任何主 checkout 都擋');
});

// #687-1：切字迴圈不前進時 hook 會卡死（git-bypass aa37c4e）；每個解析指令的 export 與整支 hook 都以 shell 形狀語料跑過，必須在逾時內結束。
test('shell 形狀語料：bashWriteTargets、bashBranchSwitches 與整支 hook 都在逾時內結束', async () => {
  const { root, main } = fixture();
  try {
    const common = join(main, '.git');
    assert.deepEqual(unfinishedExports(new URL('./claude-hook-main-checkout.mjs', import.meta.url), {
      bashWriteTargets: [main], bashBranchSwitches: [main, common],
    }, { cwd: main }), []);
    const env = { ...process.env, CLAUDE_PROJECT_DIR: main };
    delete env._;
    assert.deepEqual(await unfinishedHookRuns(script, { input: command => ({ tool_name: 'Bash', cwd: main, tool_input: { command } }), cwd: main, env }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
