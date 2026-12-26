import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { env, git, write } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { copyCopier } from './helpers/fake-setup-workflow.mjs';

const script = new URL('../skills/engineering/setup-workflow/scripts/copy-templates.mjs', import.meta.url).pathname;
const MANIFEST = 'docs/agents/workflow-templates.json';
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

/** 假的 ron-skills（帶 copy-templates.mjs 與幾支正本）與一個空的目標 repo。 */
function fixture(t) {
  const temp = mkdtempSync(join(realTmpdir(), 'setup-workflow-copy-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const source = join(temp, 'ron-skills');
  const skill = join(source, 'skills/engineering/setup-workflow');
  mkdirSync(join(skill, 'scripts'), { recursive: true });
  copyCopier(skill);
  write(join(skill, 'templates'), {
    'a.mjs': "import { b } from './b.mjs';\nconst PRELOAD = new URL('./lib/pre.mjs', import.meta.url);\n",
    'b.mjs': 'export const b = 1;\n',
    'lib/pre.mjs': '// preload\n',
    'a.test.mjs': "import './test/helper.mjs';\nimport { b } from './a.mjs';\n",
    'test/helper.mjs': "const dir = join(import.meta.dirname, 'fixtures/orca');\n",
    'test/fixtures/orca/send.json': '{}\n',
    'test/fixtures/other/x.json': '{}\n',
    'other.mjs': '// unrelated\n',
  });
  git(source, 'init', '-q', '-b', 'main');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'templates');
  const target = join(temp, 'target');
  mkdirSync(target);
  git(target, 'init', '-q', '-b', 'main');
  return { source, target, copier: join(skill, 'scripts/copy-templates.mjs'), commit: git(source, 'rev-parse', 'HEAD') };
}

const run = (copier, ...args) => spawnSync('node', [copier, ...args], { encoding: 'utf8', env });

test('--dry-run 列出正本、執行期相依、測試與測試用 fixtures，不寫任何檔', t => {
  const { target, copier } = fixture(t);
  const result = run(copier, target, '--dry-run', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'COPY scripts/a.mjs',
    'COPY scripts/a.test.mjs',
    'COPY scripts/b.mjs',
    'COPY scripts/lib/pre.mjs',
    'COPY scripts/test/fixtures/orca/send.json',
    'COPY scripts/test/helper.mjs',
    'PLANNED 6',
  ]);
  assert.equal(existsSync(join(target, 'scripts')), false);
});

test('複製後 workflow-templates.json 記錄每個副本的正本路徑、ron-skills commit 與 sha256', t => {
  const { source, target, copier, commit } = fixture(t);
  const result = run(copier, target, 'a.mjs');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'COPIED 6');
  const { copies } = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  assert.deepEqual(Object.keys(copies).sort(), ['scripts/a.mjs', 'scripts/a.test.mjs', 'scripts/b.mjs', 'scripts/lib/pre.mjs', 'scripts/test/fixtures/orca/send.json', 'scripts/test/helper.mjs']);
  assert.deepEqual(copies['scripts/b.mjs'], { template: 'skills/engineering/setup-workflow/templates/b.mjs', commit, sha256: sha256(join(source, 'skills/engineering/setup-workflow/templates/b.mjs')) });
  for (const [path, entry] of Object.entries(copies)) assert.equal(sha256(join(target, path)), entry.sha256, path);
});

test('--no-tests 只複製正本與執行期相依；再次複製保留清單中既有的項目', t => {
  const { target, copier } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'a').status, 0);
  assert.equal(run(copier, target, '--no-tests', 'other').status, 0);
  const { copies } = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  assert.deepEqual(Object.keys(copies).sort(), ['scripts/a.mjs', 'scripts/b.mjs', 'scripts/lib/pre.mjs', 'scripts/other.mjs']);
});

test('既有檔案內容不同時列出差異並以 exit 3 停下、不覆蓋；--yes 才覆蓋', t => {
  const { target, copier } = fixture(t);
  write(target, { 'scripts/b.mjs': 'export const b = 2;\n' });
  const refused = run(copier, target, '--no-tests', 'a');
  assert.equal(refused.status, 3);
  assert.match(refused.stdout, /^DIFF scripts\/b\.mjs$/m);
  assert.match(refused.stdout, /-export const b = 2;/);
  assert.match(refused.stdout, /\+export const b = 1;/);
  assert.equal(refused.stdout.trim().split('\n').pop(), 'CONFIRM_OVERWRITE scripts/b.mjs（a 的相依）');
  assert.equal(readFileSync(join(target, 'scripts/b.mjs'), 'utf8'), 'export const b = 2;\n');
  assert.equal(existsSync(join(target, MANIFEST)), false);
  assert.equal(run(copier, target, '--no-tests', '--yes', 'a').status, 0);
  assert.equal(readFileSync(join(target, 'scripts/b.mjs'), 'utf8'), 'export const b = 1;\n');
});

// 副本的 sha256 與清單記錄一致就是沒手改過的上一版：正本更新後重新複製不必再要人確認（#156：tab-state 正本 commit 後還要 --yes）。
test('既有副本與清單記錄的 sha256 一致時直接覆寫，印 UPDATE 不要求確認', t => {
  const { source, target, copier } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'a').status, 0);
  write(join(source, 'skills/engineering/setup-workflow/templates'), { 'b.mjs': 'export const b = 3;\n' });
  git(source, 'commit', '-qam', 'b 3');
  const result = run(copier, target, '--no-tests', 'a');
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^UPDATE scripts\/b\.mjs$/m);
  assert.equal(result.stdout.trim().split('\n').pop(), 'COPIED 3');
  assert.equal(readFileSync(join(target, 'scripts/b.mjs'), 'utf8'), 'export const b = 3;\n');
  const { copies } = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  assert.equal(copies['scripts/b.mjs'].sha256, sha256(join(target, 'scripts/b.mjs')));
});

test('既有副本與清單記錄不一致（手改過）時仍 CONFIRM_OVERWRITE', t => {
  const { source, target, copier } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'a').status, 0);
  write(target, { 'scripts/b.mjs': 'export const b = 2;\n' });
  write(join(source, 'skills/engineering/setup-workflow/templates'), { 'b.mjs': 'export const b = 3;\n' });
  git(source, 'commit', '-qam', 'b 3');
  const result = run(copier, target, '--no-tests', 'a');
  assert.equal(result.status, 3, result.stdout);
  assert.equal(result.stdout.trim().split('\n').pop(), 'CONFIRM_OVERWRITE scripts/b.mjs（a 的相依）');
});

// retro spay2 48871a9c#5：傳了 consumer 清單外的 land，它的相依 orca-session-send.mjs 差點蓋掉 consumer 自己的版本，CONFIRM_OVERWRITE 卻只列路徑，要多查一輪才知道是誰帶進來的。
test('清單外的範本帶入的相依會覆蓋本地檔時，CONFIRM_OVERWRITE 註明來源範本、exit 3、不寫入', t => {
  const { target, copier } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'other').status, 0);
  const listed = readFileSync(join(target, MANIFEST), 'utf8');
  write(target, { 'scripts/b.mjs': '// consumer 自己的版本\n' });
  const result = run(copier, target, '--no-tests', 'a');
  assert.equal(result.status, 3, result.stdout);
  assert.equal(result.stdout.trim().split('\n').pop(), 'CONFIRM_OVERWRITE scripts/b.mjs（a 的相依）');
  assert.equal(readFileSync(join(target, 'scripts/b.mjs'), 'utf8'), '// consumer 自己的版本\n');
  assert.equal(existsSync(join(target, 'scripts/a.mjs')), false);
  assert.equal(readFileSync(join(target, MANIFEST), 'utf8'), listed);
});

test('CONFIRM_OVERWRITE：明列的範本不註明，同一相依被多個範本帶入時全部列出', t => {
  const { source, target, copier } = fixture(t);
  write(join(source, 'skills/engineering/setup-workflow/templates'), { 'c.mjs': "import { b } from './b.mjs';\n" });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'c');
  write(target, { 'scripts/b.mjs': '// 本地\n', 'scripts/other.mjs': '// 本地\n' });
  const named = run(copier, target, '--no-tests', 'a', 'b');
  assert.equal(named.status, 3, named.stdout);
  assert.equal(named.stdout.trim().split('\n').pop(), 'CONFIRM_OVERWRITE scripts/b.mjs');
  const both = run(copier, target, '--no-tests', 'a', 'c', 'other');
  assert.equal(both.status, 3, both.stdout);
  assert.equal(both.stdout.trim().split('\n').pop(), 'CONFIRM_OVERWRITE scripts/b.mjs（a、c 的相依） scripts/other.mjs');
});

test('內容相同的既有檔案不算覆蓋，直接記錄', t => {
  const { target, copier } = fixture(t);
  write(target, { 'scripts/b.mjs': 'export const b = 1;\n' });
  const result = run(copier, target, '--no-tests', 'a');
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^SAME scripts\/b\.mjs$/m);
});

test('正本有未提交改動時 exit 2：記錄的 commit 會對不上內容', t => {
  const { source, target, copier } = fixture(t);
  write(source, { 'skills/engineering/setup-workflow/templates/b.mjs': 'export const b = 9;\n' });
  const result = run(copier, target, 'a');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /templates\/b\.mjs/);
  assert.equal(run(copier, target, 'missing').status, 2, '不存在的正本');
});

test('不認得的旗標 exit 2，不寫任何檔（打錯 --dry-run 不能變成真的複製）', t => {
  const { target, copier } = fixture(t);
  const result = run(copier, target, '--dryrun', 'a');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--dryrun/);
  assert.equal(existsSync(join(target, 'scripts')), false);
});

test('--verify 沒有清單時 exit 1，不算驗證通過', t => {
  const { target, copier } = fixture(t);
  const result = run(copier, target, '--verify');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^MISSING docs\/agents\/workflow-templates\.json$/m);
});

/** 每支 .mjs 正本的檔頭加上來源行（真的正本都有，`--verify` 檢查副本有沒有它），commit 後才能複製。 */
const ORIGIN = '// 由 setup-workflow 範本同步，勿在此改';
function withOrigin(source) {
  const templates = join(source, 'skills/engineering/setup-workflow/templates');
  for (const name of ['a.mjs', 'b.mjs', 'lib/pre.mjs', 'a.test.mjs', 'test/helper.mjs', 'other.mjs']) {
    writeFileSync(join(templates, name), `${ORIGIN}\n${readFileSync(join(templates, name), 'utf8')}`);
  }
  git(source, 'commit', '-qam', 'origin');
}

test('--verify：每一筆 hash 與實際檔案一致時 VERIFIED，有一筆不同就 exit 1 並列出', t => {
  const { source, target, copier } = fixture(t);
  withOrigin(source);
  assert.equal(run(copier, target, 'a').status, 0);
  const ok = run(copier, target, '--verify');
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(ok.stdout.trim(), 'VERIFIED 6');
  write(target, { 'scripts/b.mjs': 'export const b = 3;\n' });
  rmSync(join(target, 'scripts/lib/pre.mjs'));
  const bad = run(copier, target, '--verify');
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^MISMATCH scripts\/b\.mjs$/m);
  assert.match(bad.stdout, /^MISSING scripts\/lib\/pre\.mjs$/m);
});

// investing#529：worker 要多查一次清單才知道檔案是範本副本；每個登記的 .mjs／.sh 副本前三行要有來源行，fixtures 的資料檔不算。
test('--verify：登記的程式副本前三行沒有來源行就 NO_ORIGIN、exit 1', t => {
  const { source, target, copier } = fixture(t);
  withOrigin(source);
  write(join(source, 'skills/engineering/setup-workflow/templates'), { 'b.mjs': 'export const b = 1;\n' });
  git(source, 'commit', '-qam', 'strip origin');
  assert.equal(run(copier, target, 'a').status, 0);
  const bad = run(copier, target, '--verify');
  assert.equal(bad.status, 1, bad.stdout);
  assert.deepEqual(bad.stdout.trim().split('\n'), ['NO_ORIGIN scripts/b.mjs']);
});

// #246：Bare guard 的正本是 shell（pilot-unbare.sh、claude-hook-unbare.sh），hook 以 "$(dirname "$0")/pilot-unbare.sh" 呼叫旁邊那支。
test('shell 正本保留副檔名與執行權限，帶上 $(dirname "$0") 呼叫的同目錄腳本與 <名稱>.test.mjs', t => {
  const { source, target, copier } = fixture(t);
  const templates = join(source, 'skills/engineering/setup-workflow/templates');
  write(templates, {
    'hook.sh': '#!/usr/bin/env bash\nexec "$(dirname "$0")/guard.sh" "$PWD" hook\n',
    'guard.sh': '#!/usr/bin/env bash\necho guard\n',
    'hook.test.mjs': "const hook = new URL('./hook.sh', import.meta.url);\n",
  });
  chmodSync(join(templates, 'hook.sh'), 0o755);
  chmodSync(join(templates, 'guard.sh'), 0o755);
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'shell templates');

  const result = run(copier, target, 'hook.sh');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['COPY scripts/guard.sh', 'COPY scripts/hook.sh', 'COPY scripts/hook.test.mjs', 'COPIED 3']);
  for (const file of ['scripts/guard.sh', 'scripts/hook.sh']) assert.equal(statSync(join(target, file)).mode & 0o111, 0o111, file);
  const copies = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies;
  assert.deepEqual(Object.keys(copies).sort(), ['scripts/guard.sh', 'scripts/hook.sh', 'scripts/hook.test.mjs']);
});

test('#277：字串或註解裡的 import 不算相依；template literal 讀的 test/fixtures/<目錄> 整個帶上；多行與動態 import 也算', t => {
  const { source, target, copier } = fixture(t);
  const templates = join(source, 'skills/engineering/setup-workflow/templates');
  write(templates, {
    'c.mjs': "import {\n  b,\n} from './b.mjs';\n// import { x } from './gone-comment.mjs';\n",
    'c.test.mjs': [
      "const bad = \"import { realTmpdir } from './helpers/real-tmpdir.mjs';\";",
      "const fx = name => new URL(`./test/fixtures/github/${name}.json`, import.meta.url);",
      "const mod = await import('./lib/pre.mjs');",
      '',
    ].join('\n'),
    'test/fixtures/github/issues.json': '[]\n',
    'test/fixtures/github/nested/deep.json': '{}\n',
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'more templates');
  const result = run(copier, target, '--dry-run', 'c');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'COPY scripts/b.mjs',
    'COPY scripts/c.mjs',
    'COPY scripts/c.test.mjs',
    'COPY scripts/lib/pre.mjs',
    'COPY scripts/test/fixtures/github/issues.json',
    'COPY scripts/test/fixtures/github/nested/deep.json',
    'PLANNED 6',
  ]);
});

test('#277：真正的範本 check-portability 與 issue-pool 可以 dry-run，issue-pool 帶上 github 與 gitlab 樣本', () => {
  const temp = mkdtempSync(join(realTmpdir(), 'setup-workflow-copy-real-'));
  try {
    git(temp, 'init', '-q', '-b', 'main');
    const result = run(script, temp, '--dry-run', 'check-portability.mjs', 'issue-pool.mjs');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^COPY scripts\/test\/fixtures\/github\/issues\.json$/m);
    assert.match(result.stdout, /^COPY scripts\/test\/fixtures\/gitlab\//m);
    assert.doesNotMatch(result.stdout, /helpers\/real-tmpdir/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('#281：開頭的 `// copy-templates: requires <檔名>...` 宣告一定要帶上的同目錄檔；沒宣告的 join(here, …) 選用檔不帶', t => {
  const { source, target, copier } = fixture(t);
  const templates = join(source, 'skills/engineering/setup-workflow/templates');
  write(templates, {
    'd.mjs': "#!/usr/bin/env node\n// copy-templates: requires e.mjs guard.sh\nconst opt = join(here, 'optional.mjs');\n",
    'e.mjs': '// e\n',
    'guard.sh': '#!/usr/bin/env bash\n',
    'optional.mjs': '// 旁邊有才用\n',
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'requires');
  const result = run(copier, target, '--dry-run', 'd');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['COPY scripts/d.mjs', 'COPY scripts/e.mjs', 'COPY scripts/guard.sh', 'PLANNED 3']);
  write(templates, { 'f.mjs': '// copy-templates: requires missing.mjs\n' });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'missing');
  const missing = run(copier, target, '--dry-run', 'f');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /正本不存在：templates\/missing\.mjs/);
});

// retro spay2 ff00a288#1：c38e493^ 的 claude-hook-git-bypass.test.mjs 第 665（註解）、667、672（fixture 字串）行含字面動態 import，recopy exit 2 印 batch-watch。
test('動態 import 只認程式碼：註解行與字串裡的 import(\'./…\') 不算相依；正本不存在時附引用檔:行', t => {
  const { source, target, copier } = fixture(t);
  const templates = join(source, 'skills/engineering/setup-workflow/templates');
  write(templates, {
    'g.mjs': [
      "// 原本 `node -e \"import('./scripts/batch-watch.mjs')…\"`，",
      ' * JSDoc：await import(\'./scripts/gone-doc.mjs\')',
      "const GB = \"cd /m; python3 - <<'EOF'\\np='scripts/batch-watch.mjs'\\nEOF\\nnode --check scripts/batch-watch.mjs && node -e \\\"import('./scripts/batch-watch.mjs').then(m=>console.log(typeof m.lastSummary))\\\"\";",
      "  for (const command of [`node -e \"import('./scripts/batch-watch.mjs').then(m=>m)\" && echo ok`]) run(command);",
      "const mod = await import('./b.mjs');",
      '',
    ].join('\n'),
    'h.mjs': "export const h = 1;\nconst later = () => import('./gone.mjs');\n",
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'dynamic import');
  const result = run(copier, target, '--dry-run', 'g');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['COPY scripts/b.mjs', 'COPY scripts/g.mjs', 'PLANNED 2']);
  const missing = run(copier, target, '--dry-run', 'h');
  assert.equal(missing.status, 2);
  assert.equal(missing.stderr.trim(), 'copy-templates: 正本不存在：templates/gone.mjs（templates/h.mjs:2）');
});

// #746（investing retro 1201b）：templates/test/isolate-git-env.mjs 的 `import "./isolate-claude-env.mjs";` 沒被帶入，consumer 測試 ERR_MODULE_NOT_FOUND。
test('#746：雙引號的靜態、副作用、動態 import 與 new URL 都算相依；註解與字串裡的仍不算', t => {
  const { source, target, copier } = fixture(t);
  const templates = join(source, 'skills/engineering/setup-workflow/templates');
  write(templates, {
    'q.mjs': [
      'import "./side.mjs";',
      'import { s } from "./static.mjs";',
      'const DYN = await import("./dyn.mjs");',
      'const URL_REF = new URL("./url.mjs", import.meta.url);',
      '// import "./gone-comment.mjs";',
      "const bad = 'import \"./gone-string.mjs\";';",
      "const alsoBad = `x ${'y'} import(\"./gone-template.mjs\")`;",
      "const single = 'await import(\"./gone-single.mjs\")';",
      "const apos = \"it's\"; const AD = await import('./apos-dq.mjs');",
      "const tick = `don't`; const AT = await import(\"./apos-bt.mjs\");",
      '',
    ].join('\n'),
    'side.mjs': '// side effect\n',
    'static.mjs': 'export const s = 1;\n',
    'dyn.mjs': '// dynamic\n',
    'url.mjs': '// url\n',
    'apos-dq.mjs': '// after an apostrophe in a double-quoted string\n',
    'apos-bt.mjs': '// after an apostrophe in a template literal\n',
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'double quotes');
  const result = run(copier, target, '--dry-run', 'q');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'COPY scripts/apos-bt.mjs',
    'COPY scripts/apos-dq.mjs',
    'COPY scripts/dyn.mjs',
    'COPY scripts/q.mjs',
    'COPY scripts/side.mjs',
    'COPY scripts/static.mjs',
    'COPY scripts/url.mjs',
    'PLANNED 7',
  ]);
});

test('真正的範本：複製 git-bypass 帶上它凍結的底線檔與執行器；zsh-equals 沒有底線（#1088、#1089）', () => {
  const temp = mkdtempSync(join(realTmpdir(), 'setup-workflow-copy-floor-'));
  try {
    git(temp, 'init', '-q', '-b', 'main');
    for (const [name, files] of [['claude-hook-git-bypass', ['git-bypass']], ['claude-hook-zsh-equals', []], ['heredoc-hook-pair', ['git-bypass']]]) {
      const { status, stdout, stderr } = run(script, temp, '--dry-run', '--no-tests', name);
      assert.equal(status, 0, stderr);
      assert.deepEqual((stdout.match(/(?<=^COPY scripts\/hook-floor\/).*(?=\.mjs$)/gm) ?? []).sort(), files.length ? [...files, 'run'].sort() : [], name);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('#746：真正的範本 isolate-git-env 帶上它雙引號 import 的 isolate-*；pilot-probe.test 帶上 pilot-retro-due，--no-tests 不帶', () => {
  const temp = mkdtempSync(join(realTmpdir(), 'setup-workflow-copy-real-'));
  try {
    git(temp, 'init', '-q', '-b', 'main');
    const isolate = run(script, temp, '--dry-run', 'test/isolate-git-env.mjs');
    assert.equal(isolate.status, 0, isolate.stderr);
    for (const name of ['isolate-orca-env', 'isolate-heavy-slot-env', 'isolate-claude-env', 'yield-between-tests']) assert.match(isolate.stdout, new RegExp(`^COPY scripts/test/${name}\\.mjs$`, 'm'));
    const probe = run(script, temp, '--dry-run', 'pilot-probe.mjs');
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(probe.stdout, /^COPY scripts\/pilot-retro-due\.mjs$/m);
    const bare = run(script, temp, '--dry-run', '--no-tests', 'pilot-probe.mjs');
    assert.equal(bare.status, 0, bare.stderr);
    assert.doesNotMatch(bare.stdout, /pilot-retro-due/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// retro spay2 ff00a288#4：對 ron-skills 本身 recopy 時建了它沒追蹤的 scripts/claude-hook-git-bypass.mjs 與清單項。
test('目標是 ron-skills 本身時只處理清單已列的副本，其餘印 SKIP_UNLISTED、不複製也不記清單', t => {
  const { source, copier } = fixture(t);
  write(source, { [MANIFEST]: `${JSON.stringify({ source: 'ron03wlb/ron-skills', copies: { 'scripts/b.mjs': { template: 'x', commit: 'y', sha256: 'z' } } }, null, 2)}\n` });
  const result = run(copier, source, '--no-tests', '--yes', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').filter(line => !/^[-+@ ]|^diff |^index /.test(line)), [
    'SKIP_UNLISTED a.mjs（新範本：明列它並加 --register 登記）',
    'SKIP_UNLISTED_DEPS 1（帶入的未登記相依；要登記就明列它們並加 --register）',
    'COPY scripts/b.mjs',
    'COPY tests/helpers/fixtures/orca/send.json',
    'COPIED 2',
  ]);
  assert.equal(existsSync(join(source, 'scripts/a.mjs')), false);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(source, MANIFEST), 'utf8')).copies), ['scripts/b.mjs']);
});

// #420：在 ron-skills 新增範本時只能手寫清單佔位項目（commit／sha256 填 0）再重跑。
test('--register：ron-skills 本身把明列但未登記的範本登記進清單再複製；帶入的未登記相依合計印一行 SKIP_UNLISTED_DEPS；其他目標 exit 2', t => {
  const { source, target, copier, commit } = fixture(t);
  write(source, { [MANIFEST]: `${JSON.stringify({ source: 'ron03wlb/ron-skills', copies: {} }, null, 2)}\n` });
  const dry = run(copier, source, '--no-tests', '--register', '--dry-run', 'a');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(readFileSync(join(source, MANIFEST), 'utf8')).copies['scripts/a.mjs'], undefined);
  const result = run(copier, source, '--no-tests', '--register', 'a', 'b');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'SKIP_UNLISTED_DEPS 1（帶入的未登記相依；要登記就明列它們並加 --register）',
    'REGISTER scripts/a.mjs',
    'REGISTER scripts/b.mjs',
    'COPY scripts/a.mjs',
    'COPY scripts/b.mjs',
    'COPY tests/helpers/fixtures/orca/send.json',
    'COPIED 3',
  ]);
  const { copies } = JSON.parse(readFileSync(join(source, MANIFEST), 'utf8'));
  assert.deepEqual(copies['scripts/a.mjs'], { template: 'skills/engineering/setup-workflow/templates/a.mjs', commit, sha256: sha256(join(source, 'scripts/a.mjs')) });
  assert.deepEqual(Object.keys(copies), ['scripts/a.mjs', 'scripts/b.mjs']);
  const other = run(copier, target, '--no-tests', '--register', 'a');
  assert.equal(other.status, 2);
  assert.match(other.stderr, /--register 只在目標是 ron-skills 本身/);
  assert.equal(existsSync(join(target, MANIFEST)), false);
});

// #429：tests/helpers 的 fake-orca、real-tmpdir 與 Orca 樣本是正本的手動鏡像，copy-templates 不同步，real-tmpdir 已靜默分歧。
test('ron-skills 本身另同步 tests/helpers 的正本鏡像：不同的印 COPY／UPDATE 並覆寫、SAME 不印、不記清單', t => {
  const { source, copier } = fixture(t);
  write(join(source, 'skills/engineering/setup-workflow/templates'), {
    'test/fake-orca.mjs': '// fake orca\n',
    'test/real-tmpdir.mjs': '// origin\n// real tmpdir\n',
    'test/fixtures/orca/macos/send.json': '{"mac":1}\n',
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'mirrors');
  write(source, {
    [MANIFEST]: `${JSON.stringify({ source: 'ron03wlb/ron-skills', copies: { 'scripts/b.mjs': { template: 'x', commit: 'y', sha256: 'z' } } }, null, 2)}\n`,
    'tests/helpers/real-tmpdir.mjs': '// real tmpdir\n',
    'tests/helpers/fixtures/orca/send.json': '{}\n',
  });
  const result = run(copier, source, '--no-tests', '--staged', 'b');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'COPY scripts/b.mjs',
    'COPY tests/helpers/fake-orca.mjs',
    'UPDATE tests/helpers/real-tmpdir.mjs',
    'COPY tests/helpers/fixtures/orca/macos/send.json',
    'COPIED 4',
  ]);
  for (const name of ['fake-orca.mjs', 'real-tmpdir.mjs', 'fixtures/orca/send.json', 'fixtures/orca/macos/send.json']) {
    assert.equal(readFileSync(join(source, 'tests/helpers', name), 'utf8'), readFileSync(join(source, 'skills/engineering/setup-workflow/templates/test', name), 'utf8'), name);
  }
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(source, MANIFEST), 'utf8')).copies), ['scripts/b.mjs']);
  assert.deepEqual(run(copier, source, '--no-tests', 'b').stdout.trim().split('\n'), ['SAME scripts/b.mjs', 'COPIED 1']);
});

test('#281：真正的 pilot-close 帶上 pilot-counterpart 與 pilot-unbare.sh，不帶只支援 GitHub 的 gh-tracker', () => {
  const temp = mkdtempSync(join(realTmpdir(), 'setup-workflow-copy-close-'));
  try {
    git(temp, 'init', '-q', '-b', 'main');
    const result = run(script, temp, '--dry-run', '--no-tests', 'pilot-close.mjs', 'pilot-land.mjs');
    assert.equal(result.status, 0, result.stderr);
    for (const file of ['pilot-counterpart.mjs', 'pilot-unbare.sh', 'orca-worktree-create.mjs']) assert.match(result.stdout, new RegExp(`^COPY scripts/${file}$`, 'm'), file);
    assert.doesNotMatch(result.stdout, /gh-tracker/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// retro spay2 b949589b#3：bin/check 要副本和正本相同、copy-templates 又要正本先 commit，兩者無法同時滿足，只能手動 cp。
test('--staged：正本已暫存可複製、記 HEAD；未暫存與沒帶旗標照舊擋', t => {
  const { source, target, copier, commit } = fixture(t);
  const template = join(source, 'skills/engineering/setup-workflow/templates/b.mjs');
  writeFileSync(template, 'export const b = 2;\n');
  assert.match(run(copier, target, '--no-tests', '--staged', 'b').stderr, /未暫存/);
  git(source, 'add', '.');
  assert.match(run(copier, target, '--no-tests', 'b').stderr, /未提交.*--staged/);
  const copied = run(copier, target, '--no-tests', '--staged', 'b');
  assert.equal(copied.status, 0, copied.stderr);
  assert.equal(readFileSync(join(target, 'scripts/b.mjs'), 'utf8'), 'export const b = 2;\n');
  assert.equal(JSON.parse(readFileSync(join(target, 'docs/agents/workflow-templates.json'), 'utf8')).copies['scripts/b.mjs'].commit, commit);
});

// #436：--staged 把每個處理到的副本（連 SAME 的相依）的 commit 都改成 HEAD，只改一支範本清單就多出一串無關 diff、和同批 worker 衝突。
test('--staged：只有 COPY／UPDATE 的副本記 HEAD，SAME 且 sha256 一致的相依副本清單項目整筆不動', t => {
  const { source, target, copier, commit } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'a').status, 0);
  const before = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies;
  writeFileSync(join(source, 'skills/engineering/setup-workflow/templates/other.mjs'), '// moved HEAD\n');
  git(source, 'commit', '-qam', 'unrelated');
  writeFileSync(join(source, 'skills/engineering/setup-workflow/templates/a.mjs'), "import { b } from './b.mjs';\nconst PRELOAD = new URL('./lib/pre.mjs', import.meta.url);\n// a 2\n");
  git(source, 'add', '.');
  const head = git(source, 'rev-parse', 'HEAD');
  assert.notEqual(head, commit);
  const result = run(copier, target, '--no-tests', '--staged', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['UPDATE scripts/a.mjs', 'SAME scripts/b.mjs', 'SAME scripts/lib/pre.mjs', 'COPIED 3']);
  const after = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies;
  assert.deepEqual(after['scripts/b.mjs'], before['scripts/b.mjs']);
  assert.deepEqual(after['scripts/lib/pre.mjs'], before['scripts/lib/pre.mjs']);
  assert.equal(after['scripts/a.mjs'].commit, head);
  assert.equal(after['scripts/a.mjs'].sha256, sha256(join(target, 'scripts/a.mjs')));
});

// #998：wip commit 上複製、壓成單一 commit 後重跑，SAME 的項目整筆不動就留著不是 HEAD 祖先的 stamp，commit 被擋。
const stamps = target => Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies).map(([path, entry]) => [path, entry.commit]));
const all = commit => ({ 'scripts/a.mjs': commit, 'scripts/b.mjs': commit, 'scripts/lib/pre.mjs': commit });

test('--staged：SAME 的副本（含帶入的相依）記的 commit 不再是 HEAD 的祖先（wip 被 squash，物件在或已不在）時改記 HEAD', t => {
  const { source, target, copier, commit } = fixture(t);
  write(join(source, TPL), { 'b.mjs': 'export const b = 2;\n' });
  git(source, 'commit', '-qam', 'wip');
  const wip = git(source, 'rev-parse', 'HEAD');
  assert.equal(run(copier, target, '--no-tests', '--staged', 'a').status, 0);
  assert.deepEqual(stamps(target), all(wip));
  git(source, 'reset', '-q', '--soft', commit);
  const result = run(copier, target, '--no-tests', '--staged', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^SAME scripts\/b\.mjs$/m);
  assert.deepEqual(stamps(target), all(commit));
  // 壓掉的 commit 被 gc 之後 merge-base 是 exit 128，不是 1。
  const manifest = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  for (const entry of Object.values(manifest.copies)) entry.commit = 'f'.repeat(40);
  write(target, { [MANIFEST]: `${JSON.stringify(manifest, null, 2)}\n` });
  assert.equal(run(copier, target, '--no-tests', '--staged', 'a').status, 0);
  assert.deepEqual(stamps(target), all(commit));
});

test('--staged：合併進行中 MERGE_HEAD 的祖先 stamp、淺 clone 查不到祖先關係時，SAME 的項目不動', t => {
  const { source, target, copier, commit } = fixture(t);
  git(source, 'switch', '-qc', 'other');
  git(source, 'commit', '-qm', 'other', '--allow-empty');
  const theirs = git(source, 'rev-parse', 'HEAD');
  assert.equal(run(copier, target, '--no-tests', '--staged', 'a').status, 0);
  git(source, 'switch', '-q', 'main');
  git(source, 'commit', '-qm', 'mine', '--allow-empty');
  git(source, 'merge', '-q', '--no-ff', '--no-commit', 'other');
  assert.equal(run(copier, target, '--no-tests', '--staged', 'a').status, 0);
  assert.deepEqual(stamps(target), all(theirs));
  git(source, 'commit', '-qm', 'merged');
  const shallow = join(source, '../shallow');
  git(source, 'clone', '-q', '--depth', '1', `file://${source}`, shallow);
  assert.notEqual(spawnSync('git', ['-C', shallow, 'cat-file', '-e', theirs], { env }).status, 0);
  const result = run(join(shallow, 'skills/engineering/setup-workflow/scripts/copy-templates.mjs'), target, '--no-tests', '--staged', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(stamps(target), all(theirs));
});

// #454 第 2 項：--staged 對每個 UPDATE 印整份 diff（就是剛暫存的改動，git diff --cached 已有），agent 得接 grep 才看得到結果行。
test('--staged 的 UPDATE 只印結果行、不接 diff；沒帶 --staged 照舊接 diff', t => {
  const { source, target, copier } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'b').status, 0);
  const template = join(source, 'skills/engineering/setup-workflow/templates/b.mjs');
  writeFileSync(template, 'export const b = 2;\n');
  git(source, 'add', '.');
  const staged = run(copier, target, '--no-tests', '--staged', 'b');
  assert.equal(staged.status, 0, staged.stderr);
  assert.deepEqual(staged.stdout.trim().split('\n'), ['UPDATE scripts/b.mjs', 'COPIED 1']);
  git(source, 'commit', '-qm', 'b 2');
  writeFileSync(template, 'export const b = 3;\n');
  git(source, 'commit', '-qam', 'b 3');
  assert.match(run(copier, target, '--no-tests', 'b').stdout, /^UPDATE scripts\/b\.mjs\n[^]*\+export const b = 3;/m);
});

// #526：scripts/check-node-version.mjs 手建時是 755、正本 644；template-copies 只比內容，重拷才在 diff 冒出 mode change。
test('既有副本權限和正本不同時印 MODE <副本> <舊>→<新>（SAME 也印），複製後與正本一致；相同時不印', t => {
  const { source, target, copier } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'b').status, 0);
  const template = join(source, 'skills/engineering/setup-workflow/templates/b.mjs');
  const want = (statSync(template).mode & 0o777).toString(8);
  chmodSync(join(target, 'scripts/b.mjs'), 0o755);
  const result = run(copier, target, '--no-tests', 'b');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['SAME scripts/b.mjs', `MODE scripts/b.mjs 755→${want}`, 'COPIED 1']);
  assert.equal((statSync(join(target, 'scripts/b.mjs')).mode & 0o777).toString(8), want);
  assert.deepEqual(run(copier, target, '--no-tests', 'b').stdout.trim().split('\n'), ['SAME scripts/b.mjs', 'COPIED 1']);
});

// #454 第 1 項：範本的測試分兩處，tests/<名稱>.test.mjs 跑的是 scripts/ 副本；只跑正本旁的那份，bin/check 才紅。
test('目標 repo 有 tests/<名稱>.test.mjs 時，複製（不是 SAME）的副本下一行印 ALSO_TESTED', t => {
  const { target, copier } = fixture(t);
  write(target, { 'tests/b.test.mjs': '// 測 scripts/b.mjs\n', 'tests/lib/pre.test.mjs': '// 測 scripts/lib/pre.mjs\n' });
  const result = run(copier, target, '--no-tests', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'COPY scripts/a.mjs',
    'COPY scripts/b.mjs',
    'ALSO_TESTED tests/b.test.mjs',
    'COPY scripts/lib/pre.mjs',
    'ALSO_TESTED tests/lib/pre.test.mjs',
    'COPIED 3',
  ]);
  assert.doesNotMatch(run(copier, target, '--no-tests', 'a').stdout, /ALSO_TESTED/);
});

const TEMPLATES_DIR = 'skills/engineering/setup-workflow/templates';
/** 結果行（去掉 UPDATE／DIFF 後接的 unified diff）。 */
const resultLines = stdout => stdout.trim().split('\n').filter(line => !/^[-+@ ]|^diff |^index /.test(line));

// #870：investing 明列三支範本，UPDATE 了四支相依，它們的測試沒跟上，node 測試紅了兩輪（每輪約 10 分鐘）才補齊。
test('#870：相依的副本不是 SAME 時連它正本旁的測試一起帶入；相依是 SAME 時不帶', t => {
  const { source, target, copier } = fixture(t);
  const templates = join(source, TEMPLATES_DIR);
  write(templates, { 'b.test.mjs': "import { b } from './b.mjs';\n// v1\n" });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'b.test v1');
  assert.equal(run(copier, target, 'a', 'b').status, 0);
  // 只有 b 的測試變新、b 本身沒變：b 是 SAME，不帶它的測試。
  write(templates, { 'b.test.mjs': "import { b } from './b.mjs';\n// v2\n" });
  git(source, 'commit', '-qam', 'b.test v2');
  const same = run(copier, target, 'a');
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /^SAME scripts\/b\.mjs$/m);
  assert.doesNotMatch(same.stdout, /b\.test\.mjs/);
  assert.equal(readFileSync(join(target, 'scripts/b.test.mjs'), 'utf8'), "import { b } from './b.mjs';\n// v1\n");
  // b 的正本與測試都比 consumer 新：帶入 b 的測試。
  write(templates, { 'b.mjs': 'export const b = 3;\n' });
  git(source, 'commit', '-qam', 'b 3');
  const result = run(copier, target, 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(resultLines(result.stdout), [
    'SAME scripts/a.mjs',
    'SAME scripts/a.test.mjs',
    'UPDATE scripts/b.mjs',
    'UPDATE scripts/b.test.mjs',
    'SAME scripts/lib/pre.mjs',
    'SAME scripts/test/fixtures/orca/send.json',
    'SAME scripts/test/helper.mjs',
    'COPIED 7',
  ]);
  assert.equal(readFileSync(join(target, 'scripts/b.test.mjs'), 'utf8'), "import { b } from './b.mjs';\n// v2\n");
  const { copies } = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  assert.equal(copies['scripts/b.test.mjs'].sha256, sha256(join(target, 'scripts/b.test.mjs')));
});

// #870 review：相依的測試被帶入後，它要的選用檔沒宣告就會在 consumer 紅（pilot-batch.mjs、pilot-retro-due.mjs 都只把旁邊那支當選用檔）。
test('#870：真正的範本 pilot-probe 帶入的相依測試各自帶上它要的選用檔：pilot-batch.test 帶 pilot-stop-retro、pilot-retro-due.test 帶 pilot-decision；--no-tests 不帶', () => {
  const temp = mkdtempSync(join(realTmpdir(), 'setup-workflow-copy-real-'));
  try {
    git(temp, 'init', '-q', '-b', 'main');
    const probe = run(script, temp, '--dry-run', 'pilot-probe.mjs');
    assert.equal(probe.status, 0, probe.stderr);
    for (const name of ['pilot-batch.test', 'pilot-stop-retro', 'pilot-retro-due.test', 'pilot-decision']) assert.match(probe.stdout, new RegExp(`^COPY scripts/${name}\\.mjs$`, 'm'));
    const bare = run(script, temp, '--dry-run', '--no-tests', 'pilot-probe.mjs');
    assert.equal(bare.status, 0, bare.stderr);
    assert.doesNotMatch(bare.stdout, /pilot-stop-retro|pilot-decision|\.test\.mjs/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// #870 review 第二輪：pilot-idle-wait 宣告的相依 pilot-probe 帶入 pilot-probe.test.mjs，它有一條測試要旁邊的 gh-tracker.mjs；
// 那支只支援 GitHub、刻意不帶（#281），所以測試在沒有它時跳過，不在 consumer 紅。
test('#870：只明列 pilot-idle-wait 時帶入 pilot-probe.test、不帶 gh-tracker；照帶入的檔組成的 scripts/ 跑那條 gh-tracker 測試不會失敗', () => {
  const temp = mkdtempSync(join(realTmpdir(), 'setup-workflow-copy-real-'));
  try {
    git(temp, 'init', '-q', '-b', 'main');
    const dry = run(script, temp, '--dry-run', 'pilot-idle-wait.mjs');
    assert.equal(dry.status, 0, dry.stderr);
    const brought = dry.stdout.trim().split('\n').filter(line => line.startsWith('COPY scripts/')).map(line => line.slice('COPY scripts/'.length));
    assert.ok(brought.includes('pilot-probe.test.mjs'), dry.stdout);
    assert.equal(brought.includes('gh-tracker.mjs'), false);
    // --dry-run 不寫檔（正本有未提交改動時也能跑）：照它列的檔自己組 scripts/。
    for (const file of brought) cpSync(new URL(`../skills/engineering/setup-workflow/templates/${file}`, import.meta.url).pathname, join(temp, 'scripts', file));
    const { NODE_TEST_CONTEXT, ...childEnv } = env;
    const tested = spawnSync('node', ['--test', '--test-name-pattern', '經同目錄的 gh-tracker', 'scripts/pilot-probe.test.mjs'], { cwd: temp, encoding: 'utf8', env: childEnv });
    assert.equal(tested.status, 0, tested.stdout + tested.stderr);
    assert.match(tested.stdout, /^ℹ fail 0$/m);
    assert.match(tested.stdout, /^ℹ skipped 1$/m);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('#870：--no-tests 不帶相依的測試；被排除的相依不帶測試，相依的測試本身也能排除', t => {
  const { source, target, copier } = fixture(t);
  const templates = join(source, TEMPLATES_DIR);
  write(templates, { 'b.test.mjs': "import { b } from './b.mjs';\n// v1\n" });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'b.test v1');
  assert.equal(run(copier, target, 'a', 'b').status, 0);
  write(templates, { 'b.mjs': 'export const b = 3;\n', 'b.test.mjs': "import { b } from './b.mjs';\n// v2\n" });
  git(source, 'commit', '-qam', 'b 3');
  const bare = run(copier, target, '--dry-run', '--no-tests', 'a');
  assert.equal(bare.status, 0, bare.stderr);
  assert.deepEqual(resultLines(bare.stdout), ['SAME scripts/a.mjs', 'UPDATE scripts/b.mjs', `ALSO_CHANGED scripts/b.test.mjs (${git(source, 'rev-parse', 'HEAD').slice(0, 8)})`, 'SAME scripts/lib/pre.mjs', 'PLANNED 3']);
  const noDep = run(copier, target, '--dry-run', '--exclude', 'b.mjs', 'a');
  assert.equal(noDep.status, 0, noDep.stderr);
  assert.deepEqual(resultLines(noDep.stdout).filter(line => /b\./.test(line)), ['EXCLUDE scripts/b.mjs']);
  const noTest = run(copier, target, '--dry-run', '--exclude', 'scripts/b.test.mjs', 'a');
  assert.equal(noTest.status, 0, noTest.stderr);
  assert.deepEqual(resultLines(noTest.stdout).filter(line => /b\./.test(line)), ['EXCLUDE scripts/b.test.mjs', 'UPDATE scripts/b.mjs']);
});

test('#870：新帶入（COPY）的相依也帶測試；相依的測試帶入的相依同一套規則，走到不再增加', t => {
  const { source, target, copier } = fixture(t);
  write(join(source, TEMPLATES_DIR), {
    'b.test.mjs': "import { b } from './b.mjs';\nimport './test/b-helper.mjs';\n",
    'test/b-helper.mjs': '// b 的測試 helper\n',
    'test/b-helper.test.mjs': "import './b-helper.mjs';\n",
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'b.test 與 helper');
  const result = run(copier, target, '--dry-run', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'COPY scripts/a.mjs',
    'COPY scripts/a.test.mjs',
    'COPY scripts/b.mjs',
    'COPY scripts/b.test.mjs',
    'COPY scripts/lib/pre.mjs',
    'COPY scripts/test/b-helper.mjs',
    'COPY scripts/test/b-helper.test.mjs',
    'COPY scripts/test/fixtures/orca/send.json',
    'COPY scripts/test/helper.mjs',
    'PLANNED 9',
  ]);
});

test('#870：手改過（DIFF）的相依帶入的測試會覆蓋本地測試時，CONFIRM_OVERWRITE 一樣註明來源範本', t => {
  const { source, target, copier } = fixture(t);
  write(join(source, TEMPLATES_DIR), { 'b.test.mjs': "import { b } from './b.mjs';\n" });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'b.test');
  write(target, { 'scripts/b.mjs': 'export const b = 2;\n', 'scripts/b.test.mjs': '// 本地測試\n' });
  const result = run(copier, target, 'a');
  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout.trim().split('\n').pop(), 'CONFIRM_OVERWRITE scripts/b.mjs（a 的相依） scripts/b.test.mjs（a 的相依）');
  assert.equal(readFileSync(join(target, 'scripts/b.test.mjs'), 'utf8'), '// 本地測試\n');
});

test('#870：目標是 ron-skills 本身時，清單已列的相依的測試算進 SKIP_UNLISTED_DEPS，清單沒列的相依不帶測試', t => {
  const { source, copier } = fixture(t);
  write(join(source, TEMPLATES_DIR), { 'b.test.mjs': "import { b } from './b.mjs';\n", 'lib/pre.test.mjs': "import './pre.mjs';\n" });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', '相依的測試');
  write(source, { [MANIFEST]: `${JSON.stringify({ source: 'ron03wlb/ron-skills', copies: { 'scripts/b.mjs': { template: 'x', commit: 'y', sha256: 'z' } } }, null, 2)}\n` });
  const result = run(copier, source, '--yes', 'a');
  assert.equal(result.status, 0, result.stderr);
  // 未登記相依：a.test.mjs、lib/pre.mjs、test/helper.mjs、test/fixtures/orca/send.json，加上 b（清單已列、COPY）的 b.test.mjs；lib/pre.test.mjs 不算。
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'SKIP_UNLISTED a.mjs（新範本：明列它並加 --register 登記）',
    'SKIP_UNLISTED_DEPS 5（帶入的未登記相依；要登記就明列它們並加 --register）',
    'COPY scripts/b.mjs',
    'COPY tests/helpers/fixtures/orca/send.json',
    'COPIED 2',
  ]);
  assert.equal(existsSync(join(source, 'scripts/b.test.mjs')), false);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(source, MANIFEST), 'utf8')).copies), ['scripts/b.mjs']);
});

test('--exclude：列出的檔與目錄不複製、不記清單、不追它們的相依，本地版留著不動；接受 scripts/ 前綴', t => {
  const { target, copier } = fixture(t);
  write(target, { 'scripts/test/helper.mjs': '// 本地版\n', 'scripts/test/fixtures/orca/send.json': '{"local":true}\n' });
  const result = run(copier, target, '--exclude', 'scripts/test/helper.mjs', '--exclude', 'test/fixtures/orca/', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['EXCLUDE scripts/test/helper.mjs', 'COPY scripts/a.mjs', 'COPY scripts/a.test.mjs', 'COPY scripts/b.mjs', 'COPY scripts/lib/pre.mjs', 'COPIED 4']);
  assert.equal(readFileSync(join(target, 'scripts/test/helper.mjs'), 'utf8'), '// 本地版\n');
  assert.equal(readFileSync(join(target, 'scripts/test/fixtures/orca/send.json'), 'utf8'), '{"local":true}\n');
  const { copies } = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  assert.deepEqual(Object.keys(copies), ['scripts/a.mjs', 'scripts/a.test.mjs', 'scripts/b.mjs', 'scripts/lib/pre.mjs']);
});

test('--exclude：只排除目錄時其餘相依照帶；排除明列的正本或沒有值時 exit 2、不寫任何檔', t => {
  const { target, copier } = fixture(t);
  const noValue = run(copier, target, 'a', '--exclude');
  assert.equal(noValue.status, 2);
  assert.match(noValue.stderr, /--exclude/);
  const named = run(copier, target, '--exclude', 'a.mjs', 'a');
  assert.equal(named.status, 2);
  assert.match(named.stderr, /a\.mjs/);
  assert.equal(existsSync(join(target, 'scripts')), false);
  const dir = run(copier, target, '--dry-run', '--exclude', 'test/fixtures/orca', 'a');
  assert.equal(dir.status, 0, dir.stderr);
  assert.match(dir.stdout, /^EXCLUDE scripts\/test\/fixtures\/orca\/send\.json$/m);
  assert.match(dir.stdout, /^COPY scripts\/test\/helper\.mjs$/m);
  assert.doesNotMatch(dir.stdout, /^COPY scripts\/test\/fixtures/m);
});

test('清單的 localExceptions：目標 repo 自己的檔不帶 --exclude 也不複製、不記清單，--yes 也不蓋掉；清單保留 localExceptions', t => {
  // retro spay2 1bb1d94c#1(a)：`copy-templates.mjs <repo> --yes …` 忘了帶 --exclude，spay2 的 scripts/test/fake-orca.mjs 與 fixtures/orca 被正本蓋掉。
  const { target, copier } = fixture(t);
  const localExceptions = ['scripts/test/helper.mjs', 'scripts/test/fixtures/orca'];
  write(target, {
    'scripts/test/helper.mjs': '// 本地版\n',
    'scripts/test/fixtures/orca/send.json': '{"local":true}\n',
    [MANIFEST]: `${JSON.stringify({ source: 'ron03wlb/ron-skills', localExceptions, copies: {} }, null, 2)}\n`,
  });
  const result = run(copier, target, '--yes', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['EXCLUDE scripts/test/helper.mjs', 'COPY scripts/a.mjs', 'COPY scripts/a.test.mjs', 'COPY scripts/b.mjs', 'COPY scripts/lib/pre.mjs', 'COPIED 4']);
  assert.equal(readFileSync(join(target, 'scripts/test/helper.mjs'), 'utf8'), '// 本地版\n');
  assert.equal(readFileSync(join(target, 'scripts/test/fixtures/orca/send.json'), 'utf8'), '{"local":true}\n');
  const manifest = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  assert.deepEqual(manifest.localExceptions, localExceptions);
  assert.deepEqual(Object.keys(manifest.copies), ['scripts/a.mjs', 'scripts/a.test.mjs', 'scripts/b.mjs', 'scripts/lib/pre.mjs']);
  const named = run(copier, target, 'test/helper.mjs');
  assert.equal(named.status, 2);
  assert.match(named.stderr, /localExceptions/);
});

// #549（investing retro 1123c，session b53c436f）：整批刷新要手拼名稱清單，localExceptions 留在 copies 時 --verify 只印 NO_ORIGIN。
test('--all：名稱取自清單 copies、扣掉 localExceptions，複製後接著 verify；重疊的項目印 UNLIST 並從 copies 拿掉', t => {
  const { source, target, copier } = fixture(t);
  withOrigin(source);
  assert.equal(run(copier, target, '--yes', 'a', 'other').status, 0);
  const manifest = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8'));
  // 本地改寫 helper 並列入 localExceptions，copies 卻沒拿掉（investing #616 的情形）。
  write(target, { 'scripts/test/helper.mjs': '// 本地版\n', [MANIFEST]: `${JSON.stringify({ ...manifest, localExceptions: ['scripts/test/helper.mjs'] }, null, 2)}\n` });
  const verify = run(copier, target, '--verify');
  assert.equal(verify.status, 1);
  assert.deepEqual(verify.stdout.trim().split('\n'), ['EXCEPTION_LISTED scripts/test/helper.mjs']);
  assert.match(verify.stderr, /--all/);
  const dry = run(copier, target, '--all', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^UNLIST scripts\/test\/helper\.mjs$/m);
  assert.ok(JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies['scripts/test/helper.mjs'], '--dry-run 不改清單');
  const result = run(copier, target, '--all');
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.deepEqual(lines.filter(line => !line.startsWith('SAME ')), ['UNLIST scripts/test/helper.mjs', 'EXCLUDE scripts/test/helper.mjs', 'COPIED 5', 'VERIFIED 6']);
  assert.deepEqual(lines.filter(line => line.startsWith('SAME ')).map(line => line.slice(5)),
    ['scripts/a.mjs', 'scripts/a.test.mjs', 'scripts/b.mjs', 'scripts/lib/pre.mjs', 'scripts/other.mjs']);
  // 只由被排除的 helper 帶入的 fixture 不再刷新，清單項目與檔案留著，verify 照驗。
  assert.equal(readFileSync(join(target, 'scripts/test/helper.mjs'), 'utf8'), '// 本地版\n');
  assert.equal(JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies['scripts/test/helper.mjs'], undefined);
  assert.equal(run(copier, target, '--verify').stdout.trim(), 'VERIFIED 6');
});

test('--all：清單列的副本正本已刪掉時印 RETIRED、從清單拿掉、檔案留著，其餘照常刷新；歷史沒有刪除紀錄時照舊 exit 2', t => {
  const { source, target, copier } = fixture(t);
  withOrigin(source);
  assert.equal(run(copier, target, '--yes', 'a', 'other').status, 0);
  const templates = 'skills/engineering/setup-workflow/templates';
  git(source, 'rm', '-q', `${templates}/other.mjs`, `${templates}/lib/pre.mjs`);
  write(join(source, templates), { 'a.mjs': `${ORIGIN}\nimport { b } from './b.mjs';\n` });
  git(source, 'commit', '-qam', 'drop');
  const copies = () => JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies;
  const gone = git(source, 'rev-parse', 'HEAD').slice(0, 8);
  const retired = [`RETIRED scripts/lib/pre.mjs (${gone})`, `RETIRED scripts/other.mjs (${gone})`];
  const dry = run(copier, target, '--all', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.stdout.split('\n').filter(line => line.startsWith('RETIRED')), retired);
  assert.ok(copies()['scripts/other.mjs'], '--dry-run 不改清單');
  const result = run(copier, target, '--all');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter(line => /^(RETIRED|UPDATE)/.test(line)), [...retired, 'UPDATE scripts/a.mjs']);
  assert.deepEqual([copies()['scripts/other.mjs'], copies()['scripts/lib/pre.mjs']], [undefined, undefined]);
  assert.ok(existsSync(join(target, 'scripts/other.mjs')), '檔案留著');
  write(target, { [MANIFEST]: `${JSON.stringify({ copies: { ...copies(), 'scripts/never.mjs': { sha256: 'x' } } })}\n` });
  const unknown = run(copier, target, '--all');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /正本不存在：templates\/never\.mjs/);
});

test('--all 不能再明列正本；沒有清單時 exit 2', t => {
  const { target, copier } = fixture(t);
  assert.equal(run(copier, target, '--all').status, 2);
  assert.equal(run(copier, target, '--yes', 'a').status, 0);
  const named = run(copier, target, '--all', 'a');
  assert.equal(named.status, 2);
  assert.match(named.stderr, /--all/);
});

test('清單的 localExceptions 不是字串陣列時 exit 2、不寫任何檔', t => {
  const { target, copier } = fixture(t);
  write(target, { [MANIFEST]: `${JSON.stringify({ localExceptions: 'scripts/test/helper.mjs', copies: {} })}\n` });
  const result = run(copier, target, 'a');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /localExceptions/);
  assert.equal(existsSync(join(target, 'scripts')), false);
});

test('#568：來源 checkout 落後 upstream 時 stderr 印 SOURCE_BEHIND、exit 1、不寫任何檔；快轉後照常複製；--dry-run、--status-only 印同一行但照常印計畫（#1063）', t => {
  const { source, target, copier } = fixture(t);
  const upstream = join(source, '..', 'upstream');
  git(join(source, '..'), 'clone', '-q', source, upstream);
  write(upstream, { 'skills/engineering/setup-workflow/templates/b.mjs': 'export const b = 2;\n' });
  git(upstream, 'commit', '-qam', 'b 2');
  git(source, 'remote', 'add', 'origin', upstream);
  git(source, 'fetch', '-q', 'origin');
  git(source, 'branch', '-q', '-u', 'origin/main');

  const behind = run(copier, target, 'a');
  assert.equal(behind.status, 1, behind.stderr);
  assert.equal(behind.stderr.trim(), `SOURCE_BEHIND 1 origin/main → git -C ${source} merge --ff-only origin/main`);
  assert.equal(existsSync(join(target, 'scripts')), false);
  assert.equal(existsSync(join(target, MANIFEST)), false);
  for (const flag of ['--dry-run', '--status-only']) {
    const preview = run(copier, target, flag, 'a');
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(preview.stderr, behind.stderr);
    assert.match(preview.stdout, /\nPLANNED \d+\n$/);
    assert.equal(existsSync(join(target, 'scripts')), false);
  }

  git(source, 'merge', '-q', '--ff-only', 'origin/main');
  const caughtUp = run(copier, target, 'a');
  assert.equal(caughtUp.status, 0, caughtUp.stderr);
  assert.equal(readFileSync(join(target, 'scripts/b.mjs'), 'utf8'), 'export const b = 2;\n');
});

// #1063：拿落後的來源驗收剛同步好的副本，6 個 UPDATE 全是「來源比副本舊」，看起來卻像沒同步完。
test('#1063：副本取自來源 HEAD 還沒有的 commit 時印 SOURCE_OLDER、不印 UPDATE 與 diff；複製時 exit 1、不寫檔', t => {
  const { source, target, copier, commit } = fixture(t);
  write(source, { 'skills/engineering/setup-workflow/templates/b.mjs': 'export const b = 2;\n' });
  git(source, 'commit', '-qam', 'b 2');
  assert.equal(run(copier, target, '--no-tests', 'a').status, 0);
  const newer = git(source, 'rev-parse', 'HEAD');
  const files = () => ['scripts/b.mjs', MANIFEST].map(file => readFileSync(join(target, file), 'utf8'));
  const before = files();
  git(source, 'branch', 'newer');
  git(source, 'reset', '-q', '--hard', commit);

  const preview = run(copier, target, '--no-tests', '--dry-run', 'a');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout, `SAME scripts/a.mjs\nSOURCE_OLDER scripts/b.mjs ${newer.slice(0, 8)}\nSAME scripts/lib/pre.mjs\nPLANNED 3\n`);
  const copied = run(copier, target, '--no-tests', '--yes', 'a');
  assert.equal(copied.status, 1);
  assert.match(copied.stderr, /1 個副本比來源/);
  assert.doesNotMatch(copied.stdout, /COPIED/);
  assert.deepEqual(files(), before);

  // 那個 commit 被 squash 合入、來源之後又往前走，舊分支沒刪：來源才是新的，維持 UPDATE、照常複製
  write(source, { 'skills/engineering/setup-workflow/templates/b.mjs': 'export const b = 3;\n' });
  git(source, 'commit', '-qam', 'b 3');
  assert.match(run(copier, target, '--no-tests', '--status-only', 'a').stdout, /^UPDATE scripts\/b\.mjs$/m);
  // commit 在來源查不到
  const manifest = JSON.parse(before[1]);
  manifest.copies['scripts/b.mjs'].commit = '0'.repeat(40);
  writeFileSync(join(target, MANIFEST), JSON.stringify(manifest));
  const unknown = run(copier, target, '--no-tests', 'a');
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.match(unknown.stdout, /^UPDATE scripts\/b\.mjs$/m);
});

test('#1063 負向：來源最新、副本真的落後時照舊印 UPDATE 並複製', t => {
  const { source, target, copier } = fixture(t);
  assert.equal(run(copier, target, '--no-tests', 'a').status, 0);
  write(source, { 'skills/engineering/setup-workflow/templates/b.mjs': 'export const b = 2;\n' });
  git(source, 'commit', '-qam', 'b 2');
  const result = run(copier, target, '--no-tests', 'a');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^UPDATE scripts\/b\.mjs$/m);
  assert.doesNotMatch(result.stdout, /SOURCE_OLDER/);
});

// #855：macOS 的 stdout 管道（Node 的 socketpair）緩衝小，寫不進去的輸出排在行程內的佇列；
// 印完整份 diff 就 process.exit 會丟掉佇列，PR #852 的 checks-macos 因此只讀到前 20 行 UPDATE。
// Linux 的緩衝較大，這裡讓讀端先不讀，把多 MB 的 diff 塞爆緩衝，重現同一條路徑。
test('#855：讀端慢時，--dry-run 印完 diff 後的結果行照樣送到（不因 process.exit 截斷）', async t => {
  const { source, target, copier } = fixture(t);
  write(source, { 'skills/engineering/setup-workflow/templates/big.mjs': `${'// '.padEnd(100, 'x')}\n`.repeat(8000) });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'big');
  write(target, { 'scripts/big.mjs': 'old\n' });
  const child = spawn('node', [copier, target, '--dry-run', 'big'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  const exited = new Promise(resolve => child.once('exit', resolve));
  // 先掛 listener 再 pause：沒有 listener 的 stdout 在子行程 exit 時會被 Node resume 掉、資料直接丟。
  const out = [];
  child.stdout.on('data', chunk => out.push(chunk)).pause();
  child.stderr.resume();
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))]);
  child.stdout.resume();
  assert.equal(await closed, 0);
  const lines = Buffer.concat(out).toString('utf8').trimEnd().split('\n');
  assert.equal(lines[0], 'DIFF scripts/big.mjs');
  assert.equal(lines.at(-1), 'PLANNED 1');
});

// #924：x、y 兩支範本互不相依；明列 x 時，同一個 commit 一起改到的 y 副本也落後，要提示，不能悄悄漏掉。
const TPL = 'skills/engineering/setup-workflow/templates';
/** x、y 副本先在舊 commit 複製好；再改兩支範本（together：同一個 commit，否則各一個 commit）。 */
function alsoChangedFixture(t, together = true) {
  const f = fixture(t);
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 1;\n', 'y.mjs': 'export const y = 1;\n' });
  git(f.source, 'add', '.');
  git(f.source, 'commit', '-qm', 'x y');
  assert.equal(run(f.copier, f.target, '--no-tests', 'x', 'y').status, 0);
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 2;\n' });
  if (!together) git(f.source, 'commit', '-qam', 'x 2');
  write(join(f.source, TPL), { 'y.mjs': 'export const y = 2;\n' });
  git(f.source, 'commit', '-qam', 'y 2');
  return { ...f, change: git(f.source, 'rev-parse', 'HEAD') };
}

test('明列的 UPDATE 副本的範本與另一支範本同一個 commit 改：印 ALSO_CHANGED，不複製、不動清單', t => {
  const { target, copier, change } = alsoChangedFixture(t);
  const manifest = readFileSync(join(target, MANIFEST), 'utf8');
  const result = run(copier, target, '--dry-run', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split('\n');
  assert.ok(lines.includes(`ALSO_CHANGED scripts/y.mjs (${change.slice(0, 8)})`), result.stdout);
  assert.ok(lines.indexOf('UPDATE scripts/x.mjs') < lines.indexOf(`ALSO_CHANGED scripts/y.mjs (${change.slice(0, 8)})`));
  assert.doesNotMatch(result.stdout, /UPDATE scripts\/y\.mjs/);
  assert.equal(readFileSync(join(target, 'scripts/y.mjs'), 'utf8'), 'export const y = 1;\n');
  assert.equal(readFileSync(join(target, 'scripts/x.mjs'), 'utf8'), 'export const x = 1;\n');
  assert.equal(readFileSync(join(target, MANIFEST), 'utf8'), manifest);
  const real = run(copier, target, '--no-tests', 'x');
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /^ALSO_CHANGED scripts\/y\.mjs /m);
  assert.equal(readFileSync(join(target, 'scripts/y.mjs'), 'utf8'), 'export const y = 1;\n');
  assert.equal(JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies['scripts/y.mjs'].sha256, JSON.parse(manifest).copies['scripts/y.mjs'].sha256);
});

test('ALSO_CHANGED 負向：兩支範本不同 commit 改、另一支已 SAME、另一支也明列，都不印', t => {
  const apart = alsoChangedFixture(t, false);
  assert.doesNotMatch(run(apart.copier, apart.target, '--dry-run', '--no-tests', 'x').stdout, /ALSO_CHANGED/);
  const same = alsoChangedFixture(t);
  assert.equal(run(same.copier, same.target, '--no-tests', 'y').status, 0);
  assert.doesNotMatch(run(same.copier, same.target, '--dry-run', '--no-tests', 'x').stdout, /ALSO_CHANGED/);
  const both = alsoChangedFixture(t);
  const result = run(both.copier, both.target, '--dry-run', '--no-tests', 'x', 'y');
  assert.doesNotMatch(result.stdout, /ALSO_CHANGED/);
  assert.match(result.stdout, /^UPDATE scripts\/y\.mjs$/m);
});

test('--status-only 只印狀態行（不接 diff）、不寫檔、不動清單；--dry-run 照舊接 diff', t => {
  const { target, copier } = alsoChangedFixture(t);
  const manifest = readFileSync(join(target, MANIFEST), 'utf8');
  const result = run(copier, target, '--status-only', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.pop(), 'PLANNED 1');
  for (const line of lines) assert.match(line, /^(UPDATE|MODE|ALSO_TESTED|ALSO_CHANGED) /);
  assert.ok(lines.some(line => line.startsWith('ALSO_CHANGED ')));
  assert.doesNotMatch(result.stdout, /^(@@|diff --git|---|\+\+\+)/m);
  assert.equal(readFileSync(join(target, 'scripts/x.mjs'), 'utf8'), 'export const x = 1;\n');
  assert.equal(readFileSync(join(target, MANIFEST), 'utf8'), manifest);
  assert.match(run(copier, target, '--dry-run', '--no-tests', 'x').stdout, /^@@/m);
});

test('--help 與 -h 印用法、exit 0、不用 <repo>、不寫任何檔；不認得的旗標仍 exit 2', t => {
  const { target, copier } = fixture(t);
  for (const flag of ['--help', '-h']) {
    const result = run(copier, flag);
    assert.equal(result.status, 0, result.stderr);
    for (const word of ['--status-only', '--dry-run', '--verify', '--all']) assert.ok(result.stdout.includes(word), `${flag} ${word}`);
  }
  const withRepo = run(copier, target, '--help');
  assert.equal(withRepo.status, 0, withRepo.stderr);
  assert.equal(existsSync(join(target, 'scripts')), false);
  assert.equal(existsSync(join(target, MANIFEST)), false);
  assert.equal(run(copier, target, '--bogus').status, 2);
});

test('ALSO_CHANGED：同一個 commit 刪掉另一支範本時不讀已刪的正本，照常印到 PLANNED', t => {
  const { source, target, copier } = alsoChangedFixture(t);
  write(join(source, TPL), { 'x.mjs': 'export const x = 3;\n' });
  git(source, 'rm', '-q', join(TPL, 'y.mjs'));
  git(source, 'commit', '-qam', 'x 3, drop y');
  const result = run(copier, target, '--status-only', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split('\n').at(-1), 'PLANNED 1');
});

test('ALSO_CHANGED：merge commit 解衝突時一起改的兩支範本也算同一個 commit', t => {
  const f = fixture(t);
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 1;\n', 'y.mjs': 'export const y = 1;\n' });
  git(f.source, 'add', '.');
  git(f.source, 'commit', '-qm', 'x y');
  assert.equal(run(f.copier, f.target, '--no-tests', 'x', 'y').status, 0);
  git(f.source, 'checkout', '-qb', 'side');
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 2;\n', 'y.mjs': 'export const y = 2;\n' });
  git(f.source, 'commit', '-qam', 'side');
  git(f.source, 'checkout', '-q', 'main');
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 3;\n', 'y.mjs': 'export const y = 3;\n' });
  git(f.source, 'commit', '-qam', 'main');
  assert.equal(spawnSync('git', ['-C', f.source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', 'side'], { env }).status, 1);
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 4;\n', 'y.mjs': 'export const y = 4;\n' });
  git(f.source, 'commit', '-qam', 'merge side');
  const merge = git(f.source, 'rev-parse', 'HEAD');
  assert.ok(git(f.source, 'rev-parse', 'HEAD^2'));
  const result = run(f.copier, f.target, '--status-only', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^ALSO_CHANGED scripts/y\\.mjs \\(${merge.slice(0, 8)}\\)$`, 'm'));
});

test('ALSO_CHANGED：merge 的另一側同時改兩支範本、主線只把明列那支改成相同內容時也印（不被歷史簡化略過）', t => {
  const f = fixture(t);
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 1;\n', 'y.mjs': 'export const y = 1;\n' });
  git(f.source, 'add', '.');
  git(f.source, 'commit', '-qm', 'x y');
  assert.equal(run(f.copier, f.target, '--no-tests', 'x', 'y').status, 0);
  git(f.source, 'checkout', '-qb', 'side');
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 2;\n', 'y.mjs': 'export const y = 2;\n' });
  git(f.source, 'commit', '-qam', 'side');
  const side = git(f.source, 'rev-parse', 'HEAD');
  git(f.source, 'checkout', '-q', 'main');
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 2;\n' });
  git(f.source, 'commit', '-qam', 'main x 2');
  git(f.source, 'merge', '-q', '--no-edit', 'side');
  const result = run(f.copier, f.target, '--status-only', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^ALSO_CHANGED scripts/y\\.mjs \\(${side.slice(0, 8)}\\)$`, 'm'));
});

test('ALSO_CHANGED 負向：merge 只在解衝突時改兄弟範本、明列的範本照抄一側時不印', t => {
  const f = fixture(t);
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 1;\n', 'y.mjs': 'export const y = 1;\n' });
  git(f.source, 'add', '.');
  git(f.source, 'commit', '-qm', 'x y');
  assert.equal(run(f.copier, f.target, '--no-tests', 'x', 'y').status, 0);
  git(f.source, 'checkout', '-qb', 'side');
  write(join(f.source, TPL), { 'x.mjs': 'export const x = 2;\n', 'y.mjs': 'export const y = 2;\n' });
  git(f.source, 'commit', '-qam', 'side');
  git(f.source, 'checkout', '-q', 'main');
  write(join(f.source, TPL), { 'y.mjs': 'export const y = 3;\n' });
  git(f.source, 'commit', '-qam', 'main y 3');
  assert.equal(spawnSync('git', ['-C', f.source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', 'side'], { env }).status, 1);
  write(join(f.source, TPL), { 'y.mjs': 'export const y = 4;\n' });
  git(f.source, 'commit', '-qam', 'merge side');
  const merge = git(f.source, 'rev-parse', 'HEAD');
  const result = run(f.copier, f.target, '--status-only', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(`ALSO_CHANGED scripts/y\\.mjs \\(${merge.slice(0, 8)}\\)`));
});

test('ALSO_CHANGED：同一個 commit 把另一支範本換成目錄時不讀那個目錄，照常印到 PLANNED', t => {
  const { source, target, copier } = alsoChangedFixture(t);
  write(join(source, TPL), { 'x.mjs': 'export const x = 3;\n' });
  git(source, 'rm', '-q', join(TPL, 'y.mjs'));
  write(join(source, TPL), { 'y.mjs/z.mjs': 'export const z = 1;\n' });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'x 3, y becomes a directory');
  const result = run(copier, target, '--status-only', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split('\n').at(-1), 'PLANNED 1');
});

test('ALSO_CHANGED：從目標 repo 的 git hook 呼叫（繼承 GIT_DIR／GIT_WORK_TREE）時仍查來源 checkout 的歷史', t => {
  const { target, copier, change } = alsoChangedFixture(t);
  const result = spawnSync('node', [copier, target, '--status-only', '--no-tests', 'x'], { encoding: 'utf8', env: { ...env, GIT_DIR: join(target, '.git'), GIT_WORK_TREE: target } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^ALSO_CHANGED scripts/y\\.mjs \\(${change.slice(0, 8)}\\)$`, 'm'));
});

// #924 r3：下游 hook 繼承的 GIT_* 讓清單 commit 查到下游（寫成空字串，之後 ALSO_CHANGED 靜靜失效）、未提交檢查也看不到正本。
// git 給 hook 的環境有兩種形狀：一般 repo 只設相對 cwd 的 GIT_INDEX_FILE；linked worktree 設絕對的 GIT_DIR 與 GIT_INDEX_FILE。
/** 目標 repo（下游）的 hook 呼叫 copy-templates 時繼承的 cwd 與環境，兩種形狀。 */
const downstreamHooks = target => ({
  'GIT_DIR／GIT_WORK_TREE／GIT_INDEX_FILE': { cwd: target, env: { ...env, GIT_DIR: join(target, '.git'), GIT_WORK_TREE: target, GIT_INDEX_FILE: join(target, '.git/index') } },
  '相對 GIT_INDEX_FILE': { cwd: target, env: { ...env, GIT_INDEX_FILE: '.git/index' } },
});
test('從目標 repo 的 git hook 呼叫時，清單 commit 取自正本 repo（最後改到該正本的 commit，非空）、正本未提交檢查看正本 repo；之後 ALSO_CHANGED 照常', t => {
  for (const shape of ['GIT_DIR／GIT_WORK_TREE／GIT_INDEX_FILE', '相對 GIT_INDEX_FILE']) {
    const { source, target, copier } = alsoChangedFixture(t);
    const hook = { ...downstreamHooks(target)[shape], encoding: 'utf8' };
    // 清單記的是正本 repo 裡最後改到該正本的 commit（和不在 hook 裡跑時一樣），不是下游的、也不是空字串；HEAD 是無關 commit，兩者不同。
    const last = git(source, 'rev-parse', 'HEAD');
    write(join(source, TPL), { 'other.mjs': '// unrelated HEAD\n' });
    git(source, 'commit', '-qam', 'unrelated');
    const copied = spawnSync('node', [copier, target, '--no-tests', 'x'], hook);
    assert.equal(copied.status, 0, `${shape}: ${copied.stderr}`);
    assert.equal(JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies['scripts/x.mjs'].commit, last, shape);
    write(join(source, TPL), { 'x.mjs': 'export const x = 3;\n', 'y.mjs': 'export const y = 3;\n' });
    const dirty = spawnSync('node', [copier, target, '--no-tests', 'x'], hook);
    assert.equal(dirty.status, 2, `${shape}: ${dirty.stdout}`);
    assert.match(dirty.stderr, /未提交/, shape);
    git(source, 'commit', '-qam', 'x y 3');
    const later = spawnSync('node', [copier, target, '--status-only', '--no-tests', 'x'], hook);
    assert.match(later.stdout, new RegExp(`^ALSO_CHANGED scripts/y\\.mjs \\(${git(source, 'rev-parse', 'HEAD').slice(0, 8)}\\)$`, 'm'), shape);
  }
});

// #924 r3：ron-skills 自己的 pre-commit（呼叫端就在正本 repo）裡，--staged 要讀這次 commit 的 index（GIT_INDEX_FILE），預設 index 裡沒暫存。
test('正本 repo 自己的 pre-commit 呼叫 --staged 時讀 GIT_INDEX_FILE 指的 index（一般 repo 與 linked worktree 的 hook 環境）', t => {
  for (const shape of ['相對 GIT_INDEX_FILE', 'GIT_DIR＋絕對 GIT_INDEX_FILE']) {
    const { source, target, copier, commit } = fixture(t);
    writeFileSync(join(source, TPL, 'b.mjs'), 'export const b = 2;\n');
    cpSync(join(source, '.git/index'), join(source, '.git/index.commit'));
    spawnSync('git', ['-C', source, 'add', join(TPL, 'b.mjs')], { env: { ...env, GIT_INDEX_FILE: join(source, '.git/index.commit') } });
    const hookEnv = shape === '相對 GIT_INDEX_FILE' ? { ...env, GIT_INDEX_FILE: '.git/index.commit' } : { ...env, GIT_DIR: join(source, '.git'), GIT_INDEX_FILE: join(source, '.git/index.commit') };
    const result = spawnSync('node', [copier, target, '--no-tests', '--staged', 'b'], { encoding: 'utf8', cwd: source, env: hookEnv });
    assert.equal(result.status, 0, `${shape}: ${result.stderr}`);
    assert.equal(readFileSync(join(target, 'scripts/b.mjs'), 'utf8'), 'export const b = 2;\n', shape);
    assert.equal(JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')).copies['scripts/b.mjs'].commit, commit, shape);
    assert.match(run(copier, target, '--no-tests', '--staged', 'b').stderr, /未暫存/, shape);
  }
});

test('ALSO_CHANGED：目標 repo 的兄弟副本路徑是目錄時不讀它，照常印到 PLANNED', t => {
  const { target, copier } = alsoChangedFixture(t);
  rmSync(join(target, 'scripts/y.mjs'));
  mkdirSync(join(target, 'scripts/y.mjs'));
  const result = run(copier, target, '--status-only', '--no-tests', 'x');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split('\n').at(-1), 'PLANNED 1');
});

// spay2 retro 06a30398#1：重抄帶入的 pilot-retro-due.mjs 要 SPINNER、測試要 fakeOrcaPrelude，兩支都是 localExceptions 的本地檔、沒有這兩個匯出；
// 只印 COPIED 22，副本一啟動就 SyntaxError。
function localExportFixture(t, local) {
  const { source, target, copier } = fixture(t);
  write(join(source, 'skills/engineering/setup-workflow/templates'), {
    'due.mjs': "import {\n  SPINNER, // 註解 { NOISE }\n  send as deliver,\n} from './session-send.mjs';\nimport { b } from './b.mjs';\n",
    'due.test.mjs': "import { FAST, fakeOrcaPrelude } from \"./test/orca-fake.mjs\";\n",
    'session-send.mjs': 'export const SPINNER = 1;\nexport function send() {}\n',
    'test/orca-fake.mjs': 'export const FAST = {};\nexport function fakeOrcaPrelude() {}\n',
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'due');
  write(target, {
    [MANIFEST]: `${JSON.stringify({ source: 'ron03wlb/ron-skills', localExceptions: ['scripts/session-send.mjs', 'scripts/test/orca-fake.mjs'], copies: {} }, null, 2)}\n`,
    ...local,
  });
  return { source, target, copier };
}
const missingExports = result => result.stdout.split('\n').filter(line => line.startsWith('LOCAL_EXPORT_MISSING'));

test('LOCAL_EXPORT_MISSING：副本具名 import 的本地例外檔沒有那個匯出時逐名印出；--dry-run 也印；照常複製、exit 0', t => {
  const { target, copier } = localExportFixture(t, {
    // 名稱只出現在註解、字串或沒有匯出的宣告裡，仍算缺。
    'scripts/session-send.mjs': "// export const SPINNER = 1;\nconst SPINNER = 'export const SPINNER';\nexport async function send() { return SPINNER; }\n",
    'scripts/test/orca-fake.mjs': 'export const FAST = {};\n',
  });
  const expected = [
    'LOCAL_EXPORT_MISSING scripts/due.mjs scripts/session-send.mjs SPINNER',
    'LOCAL_EXPORT_MISSING scripts/due.test.mjs scripts/test/orca-fake.mjs fakeOrcaPrelude',
  ];
  const dry = run(copier, target, '--dry-run', 'due');
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(missingExports(dry), expected);
  assert.deepEqual(dry.stdout.trim().split('\n').slice(-3), [...expected, 'PLANNED 3']);
  assert.equal(existsSync(join(target, 'scripts/due.mjs')), false);
  const copied = run(copier, target, 'due');
  assert.equal(copied.status, 0, copied.stderr);
  assert.deepEqual(copied.stdout.trim().split('\n').slice(-3), [...expected, 'COPIED 3']);
  // 印出的正是載入會失敗的匯出。
  assert.match(spawnSync('node', [join(target, 'scripts/due.mjs')], { encoding: 'utf8', env }).stderr, /does not provide an export named 'SPINNER'/);
  // --exclude 帶進來的排除同一套；本地檔不存在時每個名稱都缺。
  rmSync(join(target, MANIFEST));
  rmSync(join(target, 'scripts/session-send.mjs'));
  assert.deepEqual(missingExports(run(copier, target, '--dry-run', '--no-tests', '--exclude', 'session-send.mjs', 'due')), [
    'LOCAL_EXPORT_MISSING scripts/due.mjs scripts/session-send.mjs SPINNER',
    'LOCAL_EXPORT_MISSING scripts/due.mjs scripts/session-send.mjs send',
  ]);
});

test('LOCAL_EXPORT_MISSING 負向：本地檔已有匯出（多重宣告、解構、as、export *）、import 只在註解或字串裡、namespace import、會一起寫入的檔都不印', t => {
  const { source, target, copier } = localExportFixture(t, {
    'scripts/session-send.mjs': 'const a = 1;\nfunction inner() {}\nexport { a as SPINNER, inner as send };\n',
    'scripts/test/orca-fake.mjs': "export const other = { x: [1, 2] },\n  FAST = {};\nexport * from './prelude.mjs';\n",
    'scripts/test/prelude.mjs': 'export const { fakeOrcaPrelude } = { fakeOrcaPrelude() {} };\n',
  });
  write(join(source, 'skills/engineering/setup-workflow/templates'), {
    'near.mjs': "// import { GONE } from './session-send.mjs';\n/*\nimport { GONE } from './session-send.mjs';\n*/\n"
      + "const text = `\nimport { GONE } from './session-send.mjs';\n`;\nconst line = \"import { GONE } from './session-send.mjs'\";\nimport * as all from './session-send.mjs';\n",
  });
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'near');
  const result = run(copier, target, 'due', 'near');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(missingExports(result), []);
  // 本地檔轉出讀不到的模組：無法判定就不印。
  write(target, { 'scripts/session-send.mjs': "export * from 'some-package';\n" });
  assert.deepEqual(missingExports(run(copier, target, '--dry-run', '--no-tests', 'due')), []);
});
