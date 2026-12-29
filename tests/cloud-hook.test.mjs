// claude-hook-protected.mjs 的 Bash 判斷：只讀的放行、真正的寫入照擋，commit／push 只看分支自己改的檔案。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { blocked, linksOf } from '../scripts/cloud/claude-hook-protected.mjs';
import { hookConfig, isProtected, parseConfig } from '../scripts/cloud/lib/config.mjs';
import { git, write } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const temp = mkdtempSync(join(realTmpdir(), 'cloud-hook-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const origin = join(temp, 'origin');
const repo = join(temp, 'work');
const out = join(temp, 'out');
const rules = parseConfig(JSON.stringify({ protected_paths: ['docs/agents/**', 'hooks/**'] })).config;
const verdict = (command, cwd = repo) => blocked({ tool_name: 'Bash', tool_input: { command }, cwd }, rules);
const commitAll = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', message); };

before(() => {
  git(temp, 'init', '-q', '-b', 'main', origin);
  write(origin, { 'bin/check': 'x', 'bin/other': 'x', '.github/workflows/x.yml': 'x', '.github/cloud-flow.json': '{}', '.claude/settings.json': '{}', 'docs/agents/issue-tracker.md': 'x', 'docs/guide.md': 'x', 'hooks/a.sh': 'x', 'scripts/cloud/session.mjs': 'x', 'scripts/tool.mjs': 'x', 'src/a.mjs': 'x', 'src/b.mjs': 'x' });
  commitAll(origin, 'main');
  git(temp, 'clone', '-q', origin, repo);
  write(out, { 'read.py': 'print(open("bin/check").read())\n', 'write.py': 'import sys\nopen(sys.argv[1], "w").write("x")\n', 'fixed.py': 'from pathlib import Path\nPath("bin/check").write_text("x")\n', 'edit.sh': 'sed -i s/a/b/ "$1"\n', 'show.sh': '#!/bin/sh\ncat bin/check\n', 'direct.sh': '#!/bin/sh\necho x > bin/check\n' });
});

const READS = [
  'bin/check --changed 2>&1 | tail -20', 'bin/check --upstream > /tmp/check.log 2>&1', 'bin/check >/dev/null 2>&1 && echo ok', 'bin/check &> /tmp/check.log', 'bin/check 2>/tmp/err >&2',
  'cd .github && ls 2>&1', 'cd hooks; cat a.sh >&2', 'cat docs/agents/issue-tracker.md 2>/dev/null', 'cat docs/agents/issue-tracker.md 2> /dev/null || true', 'ls -la .github/workflows/ 2>&1', 'cat .github/workflows/x.yml > /tmp/copy.yml', 'cat bin/check | tee /tmp/copy',
  'grep -rn "a > b" .github/ docs/agents/', "grep -o 'bin/check' docs/guide.md", 'rg -n "tee|rm" hooks/a.sh', 'grep -n "x" bin/check >> /tmp/found.txt', 'sed -n 1,20p bin/check', "sed 's/a/b/' bin/check > /tmp/new", "awk 'NR > 3' bin/check", "awk '$1 > 3 { print }' .github/workflows/x.yml",
  'cp bin/check /tmp/check', 'cp -r .github /tmp/github', 'cp .github/workflows/x.yml src/', 'rsync -a .github/ /tmp/github/', 'tar czf /tmp/a.tgz .github', 'ln -s ../bin/check src/link', 'diff bin/check /tmp/check', 'wc -l bin/check', 'head -c 100 bin/check | xxd',
  'python3 -c "print(open(\'bin/check\').read())"', 'python3 -c "import json; print(json.load(open(\'.github/cloud-flow.json\')))"', "node -e \"console.log(require('fs').readFileSync('bin/check', 'utf8'))\"", "python3 - <<'PY'\nimport sys\nsys.stdout.write(open('bin/check').read())\nPY",
  `python3 ${out}/read.py bin/check`, `sh ${out}/show.sh`, `${out}/show.sh`, 'node scripts/tool.mjs bin/check 2>&1', 'node scripts/cloud/session.mjs result 7 d-20261228-00000001 done --body-file /tmp/b.md > /tmp/r.txt', 'node --test hooks/a.sh > /tmp/log 2>&1',
  'if [[ 3 > 2 ]]; then cat bin/check; fi', 'if (( 3 > 2 )); then cat bin/check; fi', '[ -x bin/check ] && bin/check --changed 2>&1', 'echo "改了 bin/check > 之後再說"', "echo 'rm bin/check'", 'echo x # > bin/check',
  'cat > /tmp/body.md <<EOF\n看 bin/check 與 .github/workflows/x.yml\nrm bin/check > x\nEOF', "git log --oneline -- bin/check > /tmp/log", 'git diff origin/main -- .github/ 2>&1 | head', 'git show origin/main:bin/check > /tmp/check', 'git checkout -b cloud/issue-7 origin/main', 'git add src/a.mjs', 'git status --short bin/check 2>/dev/null',
  'find .github -name "*.yml" -exec cat {} \\;', 'find .github -name "*.yml" -exec cp {} /tmp/ \\;', 'find . -name "*.log" -delete', 'ls .github/workflows/* | xargs cat', 'find src -name "*.mjs" | xargs sed -i s/a/b/', 'for f in .github/workflows/*.yml; do cat "$f" > /dev/null; done', 'for f in src/*.mjs; do sed -i s/a/b/ "$f"; done; cat bin/check',
  'OUT=$(mktemp); cat bin/check > "$OUT"', 'LOG=/tmp/x.log; bin/check > $LOG 2>&1; tail $LOG', 'cat bin/check > "$TMPDIR/copy"', 'cp bin/check "/tmp/$(basename bin/check)"', '(cd .github && ls) > /tmp/list', '(cd .github && cat cloud-flow.json); touch cloud-flow.json', 'cd src && echo x > check', 'sudo cat bin/check 2>/dev/null', 'timeout 60 bin/check --light 2>&1',
  "python3 - <<'PY'\np = 'src/a.mjs'\ns = open(p).read().replace('run bin/check first', 'x')\nopen(p, 'w').write(s)\nPY", 'npx eslint --fix .', 'git clean -fd .', `cd /tmp && rm -rf ${repo}`, 'cat bin/check > "$SOMEWHERE"', 'echo x > "$SOMEWHERE/out.txt"', 'cat .github/workflows/x.yml > $TMPDIR/copy', 'cd "$SOMEWHERE" && rm a.mjs', 'grep -rl x src | xargs sed -i s/a/b/',
  'gh api repos/{owner}/{repo}/issues/7/comments -f body="$(cat /tmp/b.md)" 2>&1', 'case "$1" in a) cat bin/check;; *) echo x > /tmp/y;; esac', 'git stash list 2>/dev/null; git show HEAD:bin/check | head', 'echo x > src/a.mjs', 'rm -rf src', 'mv src/a.mjs src/c.mjs', 'touch bin/new', 'rm bin/other', 'sed -i s/a/b/ docs/guide.md', 'npx prettier --write src/a.mjs', 'npx prettier --check bin/check', 'curl -s https://example.com -o /tmp/x', 'mkdir -p src/new', `rm -rf ${'/tmp/nothing-here'}`,
];
test('hook：只讀的指令放行，包含把訊息導到別處與把保護檔案複製出去', () => {
  assert.deepEqual(READS.filter(command => verdict(command) !== null).map(command => [command, verdict(command)]), []);
});

const WRITES = {
  重導向: ['echo x > bin/check', 'echo x >> bin/check', 'echo x >| bin/check', 'echo x &> bin/check', 'echo x &>> bin/check', 'echo x >& bin/check', 'echo x 2> bin/check', 'echo x>bin/check', '> bin/check', ': > ./bin/check', 'echo x > "bin/check"', "echo x > 'bin/check'", 'echo x > bin/"check"', 'echo x > bin/ch\\eck', 'cat /tmp/x 2>/dev/null > bin/check', 'cat a b > .github/workflows/new.yml 2>&1', 'exec > bin/check', '{ echo a; echo b; } > bin/check', '(echo a) > bin/check', 'while read l; do echo $l; done < a > bin/check', 'echo x > Bin/Check', 'echo x > src/../bin/check', 'cat <<EOF > bin/check\nx\nEOF', "cat > .github/workflows/x.yml <<'EOF'\nit's\nEOF", 'cat <<-EOF | tee hooks/a.sh\n\tx\n\tEOF', `echo x > ${repo}/bin/check`],
  指令: ['echo x | tee bin/check', 'echo x | tee -a /tmp/a bin/check > /dev/null', 'cp /tmp/x bin/check', 'cp /tmp/check bin/', 'cp /tmp/check bin', 'cp -t bin /tmp/check', 'cp --target-directory=bin /tmp/check', 'cp -r /tmp/new/.github .', 'mv /tmp/x bin/check', 'mv bin/check /tmp/x', 'mv .github /tmp/', 'rm bin/check', 'rm -f -- bin/check', 'rm -rf .github', 'rm -rf .github/workflows/', 'rm -rf bin', 'rm .github/workflows/*.yml', 'rm .github/workflows/{x,y}.yml', 'rm b*/check', 'touch .claude/settings.local.json', 'truncate -s 0 bin/check', 'chmod +x bin/check', 'chmod -R 755 .github', 'install -m 755 /tmp/x bin/check', 'rsync -a /tmp/x bin/check', 'rsync -a --delete /tmp/x/ .github/', 'ln -sf /tmp/x bin/check', 'dd if=/tmp/x of=bin/check', 'unlink bin/check', 'patch bin/check < /tmp/p', 'curl -s https://example.com -o bin/check', 'curl --output bin/check https://example.com', 'wget -O bin/check https://example.com', 'wget -qO bin/check https://example.com', 'sort -o bin/check /tmp/x', 'tar xzf /tmp/a.tgz -C .github', 'unzip /tmp/a.zip -d .github', 'npx prettier --write bin/check', 'ed bin/check < /tmp/cmds', 'gzip bin/check', '/bin/rm bin/check', '\\rm bin/check'],
  就地編輯: ["sed -i 's/a/b/' bin/check", "sed -i '' 's/a/b/' bin/check", 'sed -i.bak s/a/b/ bin/check', 'sed -n -i s/a/b/ bin/check', 'sed -Ei s/a/b/ bin/check', 'sed --in-place s/a/b/ bin/check', "sed -n 'w bin/check' /tmp/x", "perl -pi -e 's/a/b/' bin/check", 'perl -i -pe s/a/b/ bin/check', "ruby -i -pe 'x' bin/check", 'yq -i .a=1 .github/workflows/x.yml', "awk '{ print > \"bin/check\" }' /tmp/x", 'gawk -i inplace 1 bin/check'],
  git: ['git checkout HEAD~1 -- bin/check', 'git restore --source=HEAD~1 bin/check', 'git rm bin/check', 'git rm -r --cached .github', 'git mv bin/check bin/c', 'git show HEAD~1:bin/check > bin/check', `git -C ${repo} rm bin/check`, 'git diff --output=bin/check'],
  其他: ['cat <<EOF | xargs rm\nbin/check\nEOF', 'echo bin/check | xargs rm', 'cd "$SOMEWHERE" && echo x > .github/workflows/new.yml', 'rm "$SOMEWHERE/bin/check"', 'rm ./*/check', 'rm -rf ./*', 'cp /tmp/x "$(git rev-parse --show-toplevel)"/bin/check', 'echo x > .github/workflows/$NAME.yml', 'npx prettier --write .github', 'rsync -a --delete /tmp/x/ ./', 'mv /tmp/new/check /tmp/new/other bin', 'cp /tmp/{check,other} bin/', 'chown -R me .github', 'bin/check --changed 2>&1 | tail; rm bin/check', 'cat bin/check > /tmp/a && mv /tmp/a bin/check', "sed 's/a/b/' bin/check > /tmp/new && cp /tmp/new bin/check", 'jq .a=1 .github/cloud-flow.json > /tmp/a; cat /tmp/a > .github/cloud-flow.json', 'sed s/a/b/ bin/check | tee bin/check >/dev/null 2>&1'],
  包一層: ['for f in $(git ls-files .github); do sed -i s/a/b/ "$f"; done', 'git ls-files .github | while IFS= read -r f; do sed -i s/a/b/ "$f"; done', "find .github -name '*.yml' | xargs -I % sh -c 'echo x >> %'", "trap 'rm bin/check' EXIT", 'npx prettier -w bin/check', 'deno fmt .github', "uv run python -c \"open('bin/check', 'w')\"", 'pnpm exec prettier --write .github', "sh -c 'echo x > bin/check'", 'bash -lc "rm bin/check"', 'eval "rm bin/check"', 'sudo rm bin/check', 'sudo -u root tee bin/check < /tmp/x', 'env A=1 rm bin/check', 'nohup cp /tmp/x bin/check &', 'timeout 5 cp /tmp/x bin/check', 'command rm bin/check', 'echo "$(rm bin/check)"', 'echo `rm bin/check`', 'cat < <(rm bin/check)', 'echo x > >(tee bin/check)', 'bash <<EOF\nrm bin/check\nEOF', "bash <<< 'rm bin/check'", "echo 'rm bin/check' | sh", "printf 'rm bin/check\\n' | bash", 'if true; then rm bin/check; fi', 'true && rm bin/check', 'false || rm bin/check', 'true; rm bin/check', 'true\nrm bin/check', 'f() { rm bin/check; }; f', 'f() { rm "$1"; }; f bin/check', '! rm bin/check', 'time rm bin/check', "xargs rm <<< 'bin/check'", 'ls bin/check | xargs rm', 'ls bin/check | xargs -I{} cp /tmp/x {}', 'grep -rl x .github | xargs sed -i s/a/b/', 'find .github -type f -delete', 'find . -name check -delete', "find . -name 'x.yml' -exec rm {} \\;", 'find .github -type f -exec sed -i s/a/b/ {} +', "find .github -type f -exec sh -c 'echo > \"$1\"' _ {} \\;"],
  變數與目錄: ['F=bin/check; echo x > $F', 'F=bin/check; echo x > "${F}"', 'D=bin; echo x > $D/check', 'export F=bin/check && rm $F', 'echo x > ${F:-bin/check}', 'for f in bin/check src/a.mjs; do sed -i s/a/b/ $f; done', 'for f in .github/workflows/*.yml; do echo x >> "$f"; done', 'ls .github/workflows/x.yml | while read f; do rm "$f"; done', 'F=$(ls .github/workflows/x.yml); rm $F', 'FILES=(src/a.mjs bin/check); rm "${FILES[@]}"', 'cd bin && echo x > check', 'cd .github/workflows; rm x.yml', 'cd .github && cd workflows && rm x.yml', 'cd src && rm ../bin/check', 'pushd bin && rm check', '(cd bin && rm check)', 'cd "$(git rev-parse --show-toplevel)" && rm bin/check', 'rm "$(git rev-parse --show-toplevel)/bin/check"', 'cd "$SOMEWHERE" && rm bin/check', 'rm "$PWD/bin/check"'],
  直譯器: ["python3 -c \"open('bin/check', 'w').write('x')\"", "python3 -c \"import os; os.remove('bin/check')\"", "python3 -c \"import shutil; shutil.rmtree('.github')\"", "python3 - <<'PY'\nfrom pathlib import Path\nPath('bin/check').write_text('x')\nPY", "python3 <<'PY'\nimport os\np = os.path.join('.github', 'workflows', 'x.yml')\nopen(p, 'a').write('x')\nPY", "python3 -c \"import subprocess; subprocess.run('rm bin/check', shell=True)\"", "node -e \"require('fs').writeFileSync('bin/check', 'x')\"", "node --eval \"fs.rmSync('bin/check')\"", "node <<'JS'\nfs.appendFileSync('bin/check', 'x')\nJS", "node -e 'fs.writeFileSync(process.argv[1], \"x\")' bin/check", "perl -e 'open(F, \">bin/check\")'", "ruby -e 'File.write(\"bin/check\", \"x\")'", 'python3 -m black bin/check'],
};
for (const [name, commands] of Object.entries(WRITES)) test(`hook：真正的寫入照擋：${name}`, () => {
  assert.deepEqual(commands.filter(command => !verdict(command)?.startsWith('CLOUD_PROTECTED ')), []);
});
test('hook：repo 外的腳本看內容與參數，同一條指令裡剛寫好的也看', () => {
  for (const command of [`python3 ${out}/write.py bin/check`, `python3 ${out}/fixed.py`, `bash ${out}/edit.sh bin/check`, `${out}/direct.sh`, `. ${out}/direct.sh`, 'python3 /tmp/not-there-yet.py bin/check', "cat > /tmp/w.py <<'PY'\nopen('bin/check', 'w')\nPY\npython3 /tmp/w.py", 'echo x > /tmp/a; cat <<EOF > /tmp/w.sh\nrm bin/check\nEOF\nbash /tmp/w.sh']) assert.match(verdict(command) ?? '', /^CLOUD_PROTECTED bin\/check/, command);
});
test('hook：第二級的檔可以改、可以提交；同資料夾的第一級、沒列到的新檔與整個資料夾照擋', () => {
  const tiers = parseConfig(JSON.stringify({ protected_paths: ['hooks/**', 'docs/agents/issue-tracker.md'], review_paths: ['docs/agents/guide.md'] })).config;
  const say = command => blocked({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, tiers);
  const edit = path => blocked({ tool_name: 'Edit', tool_input: { file_path: join(repo, path) }, cwd: repo }, tiers);
  assert.equal(edit('docs/agents/guide.md'), null);
  for (const command of ['echo x > docs/agents/guide.md', 'sed -i s/a/b/ docs/agents/guide.md']) assert.equal(say(command), null, command);
  for (const path of ['docs/agents/issue-tracker.md', 'docs/agents/new.md', 'docs/agents/Guide.md', 'hooks/a.sh']) assert.match(edit(path) ?? '', /^CLOUD_PROTECTED /, path);
  for (const command of ['echo x > docs/agents/new.md', 'rm -rf docs/agents', 'sed -i s/a/b/ docs/agents/*.md', 'cp /tmp/x docs/agents/issue-tracker.md']) assert.match(say(command) ?? '', /^CLOUD_PROTECTED /, command);
  const dir = join(temp, 'tiers');
  git(temp, 'clone', '-q', origin, dir);
  git(dir, 'checkout', '-q', '-b', 'cloud/issue-7');
  const commit = () => blocked({ tool_name: 'Bash', tool_input: { command: 'git add -A && git commit -m x' }, cwd: dir }, tiers);
  write(dir, { 'docs/agents/guide.md': 'x' });
  assert.equal(commit(), null);
  write(dir, { 'docs/agents/new.md': 'x' });
  assert.match(commit() ?? '', /^CLOUD_PROTECTED docs\/agents\/new\.md/);
});
test('hook：引號不完整、解析不了時退回較粗的判斷，不放過', () => {
  assert.match(verdict("echo it's > bin/check"), /^CLOUD_PROTECTED bin\/check/);
  assert.equal(verdict("echo it's > src/a.mjs"), null);
});

// ── commit 與 push ──
const fresh = name => { const dir = join(temp, name); git(temp, 'clone', '-q', origin, dir); git(dir, 'checkout', '-q', '-b', 'cloud/issue-7'); return dir; };
/** 分支有自己的改動，主線之後改了保護檔案。 */
const diverged = name => {
  const dir = fresh(name);
  write(dir, { 'src/a.mjs': name });
  commitAll(dir, 'mine');
  write(origin, { 'bin/check': `main ${name}`, '.github/workflows/x.yml': `main ${name}`, 'src/b.mjs': `main ${name}` });
  commitAll(origin, 'main moves');
  git(dir, 'fetch', '-q', 'origin');
  return dir;
};
const HEREDOC = "git commit -q -m \"$(cat <<'EOF'\n合併主線；don't touch bin/check > x\n\nClaude-Session: x\nEOF\n)\"";
test('hook：合併主線帶進來的保護檔案不算分支改的，提交、推送與之後的提交都放行', () => {
  const dir = diverged('merge');
  git(dir, 'merge', '-q', '--no-commit', '--no-ff', 'origin/main');
  for (const command of ['git commit -m merge', 'git commit --no-edit', 'git add -A && git commit -m merge', HEREDOC]) assert.equal(verdict(command, dir), null, command);
  git(dir, 'commit', '-qm', 'merge');
  assert.equal(verdict('git push origin cloud/issue-7', dir), null);
  write(dir, { 'src/a.mjs': 'after merge' });
  assert.equal(verdict('git commit -am next', dir), null);
});
test('hook：合併有衝突，解完一般檔案後可以提交', () => {
  const dir = fresh('conflict');
  write(dir, { 'src/b.mjs': 'mine' });
  commitAll(dir, 'mine');
  write(origin, { 'src/b.mjs': 'theirs', 'bin/check': 'main conflict' });
  commitAll(origin, 'main moves');
  git(dir, 'fetch', '-q', 'origin');
  assert.throws(() => git(dir, 'merge', '-q', 'origin/main'));
  write(dir, { 'src/b.mjs': 'both' });
  assert.equal(verdict('git add src/b.mjs && git commit --no-edit', dir), null);
});
test('hook：合併主線時順手改保護檔案，或分支先前已改過，都擋', () => {
  const dir = diverged('sneaky');
  git(dir, 'merge', '-q', '--no-commit', '--no-ff', 'origin/main');
  write(dir, { 'bin/check': 'mine' });
  assert.match(verdict('git commit -am merge', dir), /bin\/check/);
  git(dir, 'commit', '-qam', 'merge');
  assert.match(verdict('git push', dir), /bin\/check/);
  const kept = diverged('ours');
  git(kept, 'merge', '-q', '-s', 'ours', '--no-commit', 'origin/main');
  assert.match(verdict('git commit -m merge', kept), /check|x\.yml/, '丟掉主線的改動也是改');
});
test('hook：合併別的分支時，那條分支改的保護檔案照樣擋', () => {
  const dir = diverged('other');
  git(dir, 'checkout', '-q', '-b', 'side', 'origin/main');
  write(dir, { 'hooks/a.sh': 'side' });
  commitAll(dir, 'side');
  git(dir, 'checkout', '-q', 'cloud/issue-7');
  git(dir, 'merge', '-q', '--no-commit', '--no-ff', 'side');
  assert.match(verdict('git commit -m merge', dir), /hooks\/a\.sh/);
});
test('hook：暫存、未暫存、還沒加進 git 的新檔都看；包在 sh -c 或前面有 cd 也看得到', () => {
  const dir = fresh('stage');
  write(dir, { 'hooks/new.sh': 'x' });
  assert.equal(verdict('git commit -m x', dir), null, '沒要提交它');
  assert.match(verdict('git add -A && git commit -m x', dir), /hooks\/new\.sh/);
  assert.match(verdict(`cd ${dir} && git add -A && git commit -m x`, temp), /hooks\/new\.sh/);
  git(dir, 'add', '-A');
  for (const command of ['git commit -m x', "sh -c 'git commit -m x'", 'git -c a.b=c commit -m x', HEREDOC]) assert.match(verdict(command, dir) ?? '', /hooks\/new\.sh/, command);
  rmSync(join(dir, 'hooks/new.sh'));
  git(dir, 'add', '-A');
  writeFileSync(join(dir, 'bin/check'), 'x');
  assert.match(verdict('git commit -am x', dir), /bin\/check/);
  assert.match(verdict('git commit -m x', join(dir, 'src')), /bin\/check/);
});
test('hook 整支執行：照主線上的 symlink 判斷，skill 本文放行、同資料夾的程式擋下', () => {
  const dir = join(temp, 'linked');
  cpSync(fileURLToPath(new URL('../scripts/cloud', import.meta.url)), join(dir, 'scripts/cloud'), { recursive: true });
  write(dir, { '.github/cloud-flow.json': JSON.stringify({ check_command: ['x'], check_timeout_minutes: 1, check_requires: [], allowed_skips: [], needs_mac_paths: [], control_issue: null, protected_paths: ['.claude/**'] }), 'skills/run/SKILL.md': 'x', 'skills/run/x.py': 'x', '.claude/skills/.keep': '' });
  symlinkSync('../../skills/run', join(dir, '.claude/skills/run'));
  git(dir, 'init', '-q', '-b', 'main');
  commitAll(dir, 'main');
  const run = command => spawnSync(process.execPath, [join(dir, 'scripts/cloud/claude-hook-protected.mjs')], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }), env: { ...process.env, HOME: temp, CLAUDE_CODE_REMOTE: 'true' } });
  const allowed = run('sed -i s/a/b/ skills/run/SKILL.md');
  assert.equal(allowed.status, 0, allowed.stderr);
  for (const command of ['sed -i s/a/b/ skills/run/x.py', 'rm -rf skills/run', 'echo x > .claude/skills/run/x.py']) assert.equal(run(command).status, 2, command);
  // 設定寫錯：連一般檔都擋，只讀的與 repo 外的照常。
  const valid = JSON.parse(readFileSync(join(dir, '.github/cloud-flow.json'), 'utf8'));
  for (const wrong of ['{', JSON.stringify({ ...valid, review_paths: 'docs/agents/a.md' }), JSON.stringify({ ...valid, review_path: [] }), JSON.stringify({ ...valid, protected_paths: undefined })]) {
    writeFileSync(join(dir, '.github/cloud-flow.json'), wrong);
    const stopped = run('echo x > skills/run/SKILL.md');
    assert.equal(stopped.status, 2, wrong);
    assert.match(stopped.stderr, /判斷不了哪些檔受保護/);
    assert.equal(run('cat skills/run/SKILL.md > /tmp/x').status, 0, wrong);
  }
  // 判斷中途出錯也擋：不是字串的 file_path。
  const crashed = spawnSync(process.execPath, [join(dir, 'scripts/cloud/claude-hook-protected.mjs')], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 1 }, cwd: dir }), env: { ...process.env, HOME: temp, CLAUDE_CODE_REMOTE: 'true' } });
  assert.equal(crashed.status, 2);
});
test('hook：檔案樹超過 1 MB 仍讀得到 symlink；讀不到檔案樹或 symlink 內容時全部擋下，不當成沒有', () => {
  const dir = join(temp, 'big');
  git(temp, 'init', '-q', '-b', 'main', dir);
  const blob = spawnSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], { input: 'target', encoding: 'utf8' }).stdout.trim();
  const long = 'x'.repeat(180);
  const index = Array.from({ length: 6000 }, (_, i) => `100644 ${blob}\t${long}/${i}\n`).join('') + `120000 ${blob}\tzz-link\n`;
  assert.ok(index.length > 1024 * 1024);
  assert.equal(spawnSync('git', ['-C', dir, 'update-index', '--index-info'], { input: index }).status, 0);
  git(dir, 'commit', '-qm', 'big');
  assert.deepEqual(linksOf(dir), [{ path: 'zz-link', target: 'target' }]);
  assert.match(blocked({ tool_name: 'Bash', tool_input: { command: 'rm -rf */5999' }, cwd: dir }, parseConfig(JSON.stringify({ protected_paths: ['**/5999'] })).config) ?? '', /^CLOUD_PROTECTED /);
  writeFileSync(join(dir, '.git/index'), '壞掉的索引');
  assert.throws(() => blocked({ tool_name: 'Bash', tool_input: { command: 'rm -rf */5999' }, cwd: dir }, parseConfig(JSON.stringify({ protected_paths: ['**/5999'] })).config), /讀不到 .* 的檔案清單/);
  const fail = name => (_, ...args) => (args[0] === name ? undefined : args[0] === 'ls-tree' ? `120000 blob ${blob}\tzz-link\0` : 'x');
  for (const name of ['ls-tree', 'cat-file', 'rev-parse']) assert.equal(linksOf(dir, fail(name)), null, name);
  const valid = readFileSync(fileURLToPath(new URL('../.github/cloud-flow.json', import.meta.url)), 'utf8');
  assert.equal(isProtected('src/a.mjs', hookConfig(valid, [])), false);
  assert.equal(isProtected('src/a.mjs', hookConfig(valid, null)), true);
});
