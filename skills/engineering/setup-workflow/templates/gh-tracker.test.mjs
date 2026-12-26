// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './test/real-tmpdir.mjs';

// gh-tracker 是 auto mode 放行的 tracker 寫入（ron-skills #96、#244）：寫入目標只來自 adapter 的 `## Tracker` 段，命令列改不了。
const template = name => fileURLToPath(new URL(`./${name}`, import.meta.url));
const ADAPTER = repo => `# issue-run adapter

## Tracker

Issues live at ${repo}. Writes go through \`node scripts/gh-tracker.mjs\`; see [HOSTS.md](HOSTS.md).

## Delivery

Code host https://github.com/other/elsewhere (not the tracker).
`;

/**
 * 在暫存 repo 的 scripts/ 放正本副本與 lib/hosts.mjs，docs/agents/issue-run.md 寫 adapter（null 時不寫），PATH 上放假 gh：
 * 每次呼叫記一行 JSON argv；`api --hostname <h> repos/<o>/<r>/issues/<n> --jq .id` 回 9000+n（Issue 的 database id），#404 失敗；
 * `api … --method …` 回一大段 issue JSON（同真的 REST 回應，ron-skills #140）；`issue create` 依序回 #500、#501…的網址（計數存在 temp），
 * 其他 `issue …` 回該 Issue 的網址；參數串含 `fail` 時 exit 4。`temp` 可沿用上一次的暫存 repo（續跑），`files` 先寫進暫存 repo 根目錄。
 */
function run(t, args, { adapter = ADAPTER('https://github.com/acme/app'), cwd, temp = mkdtempSync(join(realTmpdir(), 'gh-tracker-')), files = {}, fail, env = {}, input } = {}) {
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(temp, name), typeof content === 'string' ? content : JSON.stringify(content));
  mkdirSync(join(temp, 'scripts', 'lib'), { recursive: true });
  rmSync(join(temp, 'calls.jsonl'), { force: true });
  copyFileSync(template('gh-tracker.mjs'), join(temp, 'scripts', 'gh-tracker.mjs'));
  copyFileSync(template('lib/hosts.mjs'), join(temp, 'scripts', 'lib', 'hosts.mjs'));
  if (adapter !== null) {
    mkdirSync(join(temp, 'docs', 'agents'), { recursive: true });
    writeFileSync(join(temp, 'docs', 'agents', 'issue-run.md'), adapter);
  }
  const bin = join(temp, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(temp, 'calls.jsonl');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (process.env.GH_HOST || process.env.GH_REPO) require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(['ENV', process.env.GH_HOST, process.env.GH_REPO]) + '\\n');
const fail = process.env.FAKE_GH_FAIL;
if (fail && args.join(' ').includes(fail)) { console.error('fake gh: fail'); process.exit(4); }
const fs = require('fs');
if (args.includes('--body-file=-')) fs.writeFileSync(${JSON.stringify(join(temp, 'stdin.txt'))}, fs.readFileSync(0));
const issuesFile = ${JSON.stringify(join(temp, 'issues.json'))};
const stored = () => (fs.existsSync(issuesFile) ? JSON.parse(fs.readFileSync(issuesFile, 'utf8')) : []);
if (args[0] === 'issue' && args[1] === 'list') {
  if (process.env.FAKE_GH_LIST_FAIL) { console.error('fake gh: list failed'); process.exit(1); }
  console.log(JSON.stringify(stored()));
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'create' && process.env.FAKE_GH_CREATE_FAIL) {
  const file = ${JSON.stringify(join(temp, 'created'))};
  const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 499) + 1;
  fs.writeFileSync(file, String(n));
  const title = args.find(a => a.startsWith('--title=')).slice(8);
  fs.writeFileSync(issuesFile, JSON.stringify([{ number: n, title, createdAt: new Date().toISOString(), url: 'https://github.com/acme/app/issues/' + n }, ...stored()]));
  console.error('GraphQL: Something went wrong while executing your query on 2026-12-09T08:23:56Z. Please include 4BBA:43E13:70F6B5:B1ABBD:6B191013 when reporting this issue.');
  process.exit(1);
}
if (args[0] === 'issue' && args[1] === 'create') {
  const file = ${JSON.stringify(join(temp, 'created'))};
  const n = (require('fs').existsSync(file) ? Number(require('fs').readFileSync(file, 'utf8')) : 499) + 1;
  require('fs').writeFileSync(file, String(n));
  console.log('Creating issue in acme/app\\n\\nhttps://github.com/acme/app/issues/' + n);
}
if (args[0] === 'issue' && args[1] !== 'create') console.log('https://github.com/acme/app/issues/' + args[2]);
const id = args.join(' ').match(/^api --hostname [^ ]+ repos\\/[^ ]+\\/issues\\/(\\d+) --jq \\.id$/);
if (id && id[1] === '404') process.exit(1);
if (id) console.log(9000 + Number(id[1]));
if (args.includes('--method')) console.log(JSON.stringify({ number: 1, user: { login: 'x' }, body: 'x'.repeat(40000) }));
`);
  chmodSync(join(bin, 'gh'), 0o755);
  const result = spawnSync('node', ['scripts/gh-tracker.mjs', ...args], {
    cwd: cwd ?? temp, encoding: 'utf8', input,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_REPO: 'other/repo', GH_HOST: 'other.example', CLAUDE_CODE_REMOTE: '', GH_TRACKER_REST: '', FAKE_GH_FAIL: fail ?? '', ...env },
  });
  let calls = [];
  try { calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch {}
  return { ...result, calls, temp };
}

test('repo 與 host 來自 adapter 的 Tracker 段：comment 帶 --repo <host>/<owner>/<repo>，gh 收不到 GH_HOST、GH_REPO', t => {
  const result = run(t, ['comment', '96', '--body-file', 'note.md']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [['issue', 'comment', '96', '--body-file=note.md', '--repo', 'github.com/acme/app']]);
});

test('換一份 adapter 就換目標：GitHub Enterprise 主機與它的專案，關係 API 也帶同一個 --hostname', t => {
  const adapter = ADAPTER('https://github.example.com/team/svc/issues');
  assert.deepEqual(run(t, ['close', '7', '-c', 'done'], { adapter }).calls,
    [['issue', 'close', '7', '--comment=done', '--repo', 'github.example.com/team/svc']]);
  assert.deepEqual(run(t, ['blocked-by', 'add', '7', '5'], { adapter }).calls, [
    ['api', '--hostname', 'github.example.com', 'repos/team/svc/issues/5', '--jq', '.id'],
    ['api', '--hostname', 'github.example.com', '--method', 'POST', 'repos/team/svc/issues/7/dependencies/blocked_by', '-F', 'issue_id=9005'],
  ]);
});

test('Tracker 段同一個專案的多個網址算一個；Tracker 段以外的網址不算', t => {
  const adapter = ADAPTER('https://github.com/acme/app').replace('## Delivery', 'See https://github.com/acme/app/issues/3 and https://github.com/acme/app.\n\n## Delivery');
  assert.deepEqual(run(t, ['reopen', '3'], { adapter }).calls, [['issue', 'reopen', '3', '--repo', 'github.com/acme/app']]);
});

test('adapter 讀不到目標：沒有檔、沒有 Tracker 段、段裡沒有或有兩個 GitHub 專案、只有 GitLab 網址，都 exit 2、不呼叫 gh', t => {
  for (const [label, adapter] of [
    ['沒有 adapter', null],
    ['沒有 Tracker 段', '# adapter\n\n## Delivery\n\nhttps://github.com/acme/app\n'],
    ['沒有網址', ADAPTER('the usual place')],
    ['兩個專案', ADAPTER('https://github.com/acme/app and https://github.com/acme/other')],
    ['GitLab', ADAPTER('https://gitlab.example.com/group/app')],
  ]) {
    const result = run(t, ['comment', '96', '--body', 'x'], { adapter });
    assert.equal(result.status, 2, `${label}：${result.stderr}`);
    assert.match(result.stderr, /Tracker/, label);
    assert.deepEqual(result.calls, [], label);
  }
});

test('不是專案的 GitHub 網址不算：文件站、API、gist、raw 與 orgs／users 這類保留路徑', t => {
  const adapter = ADAPTER('https://github.com/acme/app; docs https://docs.github.com/en/rest, https://api.github.com/repos/x/y, https://gist.github.com/u/abc, https://raw.githubusercontent.com/x/y/main/f, https://github.com/orgs/acme/projects/1, https://github.com/users/u/projects/2, https://github.com/settings/tokens');
  assert.deepEqual(run(t, ['comment', '5', '-b', 'x'], { adapter }).calls, [['issue', 'comment', '5', '--body=x', '--repo', 'github.com/acme/app']]);
  const only = run(t, ['comment', '5', '-b', 'x'], { adapter: ADAPTER('see https://docs.github.com/en/issues') });
  assert.equal(only.status, 2);
  assert.deepEqual(only.calls, []);
});

test('adapter 依腳本位置找，不依 cwd：從別的目錄跑仍寫同一個專案', t => {
  const first = run(t, ['comment', '1', '-b', 'x']);
  const result = spawnSync('node', [join(first.temp, 'scripts', 'gh-tracker.mjs'), 'comment', '1', '-b', 'x'], {
    cwd: realTmpdir(), encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_REMOTE: '', GH_TRACKER_REST: '', PATH: `${join(first.temp, 'bin')}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(first.temp, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1),
    ['issue', 'comment', '1', '--body=x', '--repo', 'github.com/acme/app']);
});

test('改寫目標 repo 或主機的參數：exit 2、不呼叫 gh', t => {
  for (const args of [
    ['comment', '96', '--body', 'x', '-R', 'other/repo'],
    ['comment', '96', '--body', 'x', '--repo=other/repo'],
    ['comment', '96', '--body', 'x', '--repo', 'other/repo'],
    ['comment', '96', '--body', 'x', '--hostname', 'other.example'],
    ['comment', '96', '-wR', 'other/repo'],
    ['comment', 'https://github.com/other/repo/issues/1', '--body', 'x'],
    ['comment', '96', 'https://github.com/other/repo/issues/1', '--body', 'x'],
    ['comment', '96', '--body', 'x', '--', '--repo', 'other/repo'],
    ['constructor', '96'],
    ['__proto__', '96'],
    ['comment', '096', '--body', 'x'],
    ['create', '96', '--title', 'T'],
    ['close', '96', '--duplicate-of', 'https://github.com/other/repo/issues/1'],
    ['reopen', '164', '--repo', 'other/repo'],
    ['sub-issue', 'add', '90'],
    ['blocked-by', 'add', '96', '79', 'x'],
    ['blocked-by', 'add', '96', 'other/repo#1'],
    ['blocked-by', 'list', '96', '79'],
    ['sub-issue', 'add', '90', '96', '--hostname', 'x'],
  ]) {
    const result = run(t, args);
    assert.equal(result.status, 2, `${args.join(' ')}：${result.stderr}`);
    assert.deepEqual(result.calls, [], args.join(' '));
  }
});

test('值以 - 開頭仍是值；短名換成長名', t => {
  assert.deepEqual(run(t, ['comment', '96', '-b', '-R other/repo']).calls,
    [['issue', 'comment', '96', '--body=-R other/repo', '--repo', 'github.com/acme/app']]);
  assert.deepEqual(run(t, ['edit', '96', '--add-label', 'parent', '--remove-label', 'ready-for-agent', '--add-assignee', '@me', '-t', 'T']).calls,
    [['issue', 'edit', '96', '--add-label=parent', '--remove-label=ready-for-agent', '--add-assignee=@me', '--title=T', '--repo', 'github.com/acme/app']]);
  assert.deepEqual(run(t, ['create', '-t', 'T', '-F', 'body.md', '-l', 'needs-triage', '-a', '@me']).calls,
    [['issue', 'create', '--title=T', '--body-file=body.md', '--label=needs-triage', '--assignee=@me', '--repo', 'github.com/acme/app']]);
  assert.deepEqual(run(t, ['reopen', '164', '-c', '子單還開著']).calls,
    [['issue', 'reopen', '164', '--comment=子單還開著', '--repo', 'github.com/acme/app']]);
});

test('sub-issue、blocked-by：先查 database id，stdout 每個對象只印一行結果', t => {
  const lookup = n => ['api', '--hostname', 'github.com', `repos/acme/app/issues/${n}`, '--jq', '.id'];
  const sub = run(t, ['sub-issue', 'add', '90', '96']);
  assert.equal(sub.stdout, 'SUB_ISSUE add 90 96\n');
  assert.deepEqual(sub.calls, [lookup(96), ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/90/sub_issues', '-F', 'sub_issue_id=9096']]);
  assert.deepEqual(run(t, ['sub-issue', 'remove', '90', '96']).calls.at(-1),
    ['api', '--hostname', 'github.com', '--method', 'DELETE', 'repos/acme/app/issues/90/sub_issue', '-F', 'sub_issue_id=9096']);
  assert.deepEqual(run(t, ['blocked-by', 'remove', '96', '79']).calls.at(-1),
    ['api', '--hostname', 'github.com', '--method', 'DELETE', 'repos/acme/app/issues/96/dependencies/blocked_by/9079']);
  const many = run(t, ['blocked-by', 'add', '193', '130', '404', '192']);
  assert.equal(many.status, 1);
  assert.equal(many.stdout, 'BLOCKED_BY add 193 130\nBLOCKED_BY add 193 192\n');
  assert.match(many.stderr, /blocked-by add 193 404 失敗/);
});

test('沒有子命令或子命令不認得：stderr 印用法、exit 2、不呼叫 gh', t => {
  for (const args of [[], ['label']]) {
    const result = run(t, args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /edit <n> \[--title/);
    assert.match(result.stderr, /blocked-by add\|remove <n> <blocker>\.\.\./);
    assert.deepEqual(result.calls, []);
  }
});

test('照 gh 習慣多打 issue／pr 前綴：第一行 GH_TRACKER_DROP_PREFIX 印去掉前綴的改用指令、exit 2、不呼叫 gh（#671）', t => {
  // base 已可觀察：stderr 第一行是通用的「不支援的子命令：issue」，不是 DROP_PREFIX。
  for (const [args, rest] of [
    [['issue', 'comment', '591', '--body-file', 'x.md'], 'comment 591 --body-file x.md'],
    [['pr', 'close', '7'], 'close 7'],
    [['issue', 'sub-issue', 'add', '1', '2'], 'sub-issue add 1 2'],
  ]) {
    const result = run(t, args);
    assert.equal(result.status, 2);
    assert.equal(result.stderr.split('\n')[0], `GH_TRACKER_DROP_PREFIX 改用：node scripts/gh-tracker.mjs ${rest}`);
    assert.deepEqual(result.calls, []);
  }
  // 前綴後不是已知子命令：仍是通用用法
  const unknown = run(t, ['issue', 'label']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr.split('\n')[0], /不支援的子命令：issue/);
});

const lookup = n => ['api', '--hostname', 'github.com', `repos/acme/app/issues/${n}`, '--jq', '.id'];
const BATCH = [
  { op: 'create', code: 'spec', title: 'Spec', bodyFile: 'spec.md', labels: ['parent'] },
  { op: 'create', code: 'a', title: 'A', body: 'part a', parent: 'spec', labels: ['ready-for-agent'] },
  { op: 'create', code: 'b', title: 'B', body: 'part b', parent: 'spec', blockedBy: ['a', '#350'] },
  { op: 'comment', issue: '#383', body: '拆成 a、b' },
  { op: 'edit', issue: 'b', addLabels: ['needs-info'], blockedBy: ['#12'] },
  { op: 'close', issue: '#383', reason: 'completed', comment: '見子單' },
];

test('batch：依序執行，同批 code 換成單號，設好 parent 與 blocked-by，每步一行結果', t => {
  const result = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': BATCH, 'spec.md': 'spec body' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    'CREATED spec 500', 'CREATED a 501', 'SUB_ISSUE add 500 501', 'CREATED b 502', 'SUB_ISSUE add 500 502',
    'BLOCKED_BY add 502 501', 'BLOCKED_BY add 502 350', 'COMMENTED 383', 'EDITED 502', 'BLOCKED_BY add 502 12', 'CLOSED 383', 'BATCH_DONE 6',
  ].join('\n') + '\n');
  const repo = ['--repo', 'github.com/acme/app'];
  assert.deepEqual(result.calls, [
    ['issue', 'create', `--title=Spec`, `--body-file=${join(result.temp, 'spec.md')}`, '--label=parent', ...repo],
    ['issue', 'create', '--title=A', '--body=part a', '--label=ready-for-agent', ...repo],
    lookup(501), ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/500/sub_issues', '-F', 'sub_issue_id=9501'],
    ['issue', 'create', '--title=B', '--body=part b', ...repo],
    lookup(502), ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/500/sub_issues', '-F', 'sub_issue_id=9502'],
    lookup(501), ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/502/dependencies/blocked_by', '-F', 'issue_id=9501'],
    lookup(350), ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/502/dependencies/blocked_by', '-F', 'issue_id=9350'],
    ['issue', 'comment', '383', '--body=拆成 a、b', ...repo],
    ['issue', 'edit', '502', '--add-label=needs-info', ...repo],
    lookup(12), ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/502/dependencies/blocked_by', '-F', 'issue_id=9012'],
    ['issue', 'close', '383', '--comment=見子單', '--reason=completed', ...repo],
  ]);
});

test('batch：中途失敗就停、以 gh 的 exit code 結束；重跑只做剩下的步驟', t => {
  const files = { 'tickets.json': BATCH, 'spec.md': 'spec body' };
  const first = run(t, ['batch', 'tickets.json'], { files, fail: 'issues/502/dependencies/blocked_by -F issue_id=9350' });
  assert.equal(first.status, 4);
  assert.equal(first.stdout, ['CREATED spec 500', 'CREATED a 501', 'SUB_ISSUE add 500 501', 'CREATED b 502', 'SUB_ISSUE add 500 502', 'BLOCKED_BY add 502 501', ''].join('\n'));
  assert.match(first.stderr, /blocked-by add 502 350 失敗/);
  const again = run(t, ['batch', 'tickets.json'], { temp: first.temp });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, ['BLOCKED_BY add 502 350', 'COMMENTED 383', 'EDITED 502', 'BLOCKED_BY add 502 12', 'CLOSED 383', 'BATCH_DONE 6', ''].join('\n'));
  assert.deepEqual(again.calls.filter(call => call[1] === 'create'), []);
  const done = run(t, ['batch', 'tickets.json'], { temp: first.temp });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, 'BATCH_DONE 6\n');
  assert.deepEqual(done.calls, []);
});

test('batch：不合白名單或引用不到的內容 exit 2、不呼叫 gh', t => {
  for (const [label, steps] of [
    ['不認得的 op', [{ op: 'transfer', issue: '#1' }]],
    ['不認得的欄位', [{ op: 'create', title: 'T', body: 'x', repo: 'other/repo' }]],
    ['comment 帶 create 的欄位', [{ op: 'comment', issue: '#1', body: 'x', title: 'T' }]],
    ['create 沒有標題', [{ op: 'create', body: 'x' }]],
    ['create 沒有內文', [{ op: 'create', title: 'T' }]],
    ['body 與 bodyFile 並用', [{ op: 'comment', issue: '#1', body: 'x', bodyFile: 'spec.md' }]],
    ['不存在的 bodyFile', [{ op: 'comment', issue: '#1', bodyFile: 'missing.md' }]],
    ['別的 repo 的單', [{ op: 'comment', issue: 'other/repo#1', body: 'x' }]],
    ['網址', [{ op: 'close', issue: 'https://github.com/other/repo/issues/1' }]],
    ['裸數字', [{ op: 'close', issue: 1 }]],
    ['之後才建立的 code', [{ op: 'comment', issue: 'a', body: 'x' }, { op: 'create', code: 'a', title: 'A', body: 'x' }]],
    ['重複的 code', [{ op: 'create', code: 'a', title: 'A', body: 'x' }, { op: 'create', code: 'a', title: 'B', body: 'x' }]],
    ['code 像單號', [{ op: 'create', code: '#5', title: 'A', body: 'x' }]],
    ['labels 不是字串陣列', [{ op: 'create', title: 'A', body: 'x', labels: 'bug' }]],
    ['值不是字串', [{ op: 'comment', issue: '#1', body: { x: 1 } }]],
    ['__proto__', JSON.parse('[{"op":"comment","issue":"#1","body":"x","__proto__":{"repo":"o/r"}}]')],
    ['不是陣列', { steps: [] }],
    ['空陣列', []],
  ]) {
    const result = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': steps, 'spec.md': 'x' } });
    assert.equal(result.status, 2, `${label}：${result.stderr}`);
    assert.deepEqual(result.calls, [], label);
  }
  for (const args of [['batch'], ['batch', 'missing.json'], ['batch', 'tickets.json', 'more.json'], ['batch', 'tickets.json', '--repo', 'o/r']]) {
    const result = run(t, args, { files: { 'tickets.json': [{ op: 'comment', issue: '#1', body: 'x' }] } });
    assert.equal(result.status, 2, `${args.join(' ')}：${result.stderr}`);
    assert.deepEqual(result.calls, [], args.join(' '));
  }
  const broken = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': '{ not json' } });
  assert.equal(broken.status, 2);
  assert.deepEqual(broken.calls, []);
});

test('batch：bodyFile 找不到時，錯誤訊息印出相對批次檔目錄的規則與解析後的絕對路徑', t => {
  const rel = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': [{ op: 'comment', issue: '#1', bodyFile: 'sub/c.md' }] } });
  assert.equal(rel.status, 2, rel.stderr);
  assert.deepEqual(rel.calls, []);
  assert.ok(rel.stderr.includes(`找不到 bodyFile：sub/c.md（相對於批次檔目錄 → ${join(rel.temp, 'sub', 'c.md')}）`), rel.stderr);
  const abs = join(rel.temp, 'nope', 'abs.md');
  const absolute = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': [{ op: 'comment', issue: '#1', bodyFile: abs }] } });
  assert.equal(absolute.status, 2, absolute.stderr);
  assert.ok(absolute.stderr.includes(`找不到 bodyFile：${abs}`), absolute.stderr);
  assert.ok(!absolute.stderr.includes('相對於批次檔目錄'), absolute.stderr);
});

test('batch：狀態檔和批次檔對不上（改過步驟順序）時 exit 2、不呼叫 gh', t => {
  const steps = [{ op: 'create', code: 'a', title: 'A', body: 'x' }, { op: 'comment', issue: 'a', body: 'y' }];
  const first = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': steps }, fail: 'issue comment' });
  assert.equal(first.status, 4);
  const swapped = run(t, ['batch', 'tickets.json'], { temp: first.temp, files: { 'tickets.json': [{ op: 'comment', issue: '#9', body: 'y' }, ...steps] } });
  assert.equal(swapped.status, 2, swapped.stderr);
  assert.match(swapped.stderr, /狀態檔/);
  assert.deepEqual(swapped.calls, []);
});

test('batch：狀態檔的單號不是正整數（被改成路徑、網址、旗標）、掛在非 create 步驟，或已完成的 create 沒有單號時 exit 2、不呼叫 gh', t => {
  const steps = [{ op: 'create', code: 'a', title: 'A', body: 'x' }, { op: 'comment', issue: 'a', body: 'y' }];
  const noNumber = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': steps, 'tickets.json.state.json': { created: {}, done: ['0 create a'] } } });
  assert.equal(noNumber.status, 2, noNumber.stderr);
  assert.match(noNumber.stderr, /沒有它建立的單號/);
  assert.deepEqual(noNumber.calls, []);
  for (const created of [{ 0: '1/../../../evil/x/issues/7' }, { 0: 'https://github.com/other/repo/issues/1' }, { 0: '-Rfoo/bar' }, { 0: 0 }, { 0: 1.5 }, { 1: 7 }, [7]]) {
    const result = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': steps, 'tickets.json.state.json': { created, done: ['0 create a'] } } });
    assert.equal(result.status, 2, `${JSON.stringify(created)}：${result.stderr}`);
    assert.match(result.stderr, /狀態檔/);
    assert.deepEqual(result.calls, [], JSON.stringify(created));
  }
});

// 建單成功卻回報失敗（#883-4）：gh issue create 建出 Issue 後才 exit 1，重跑會開出重複單，所以失敗後查一次同標題的新單。
const failing = { FAKE_GH_CREATE_FAIL: '1' };
const issue = (number, title, createdAt) => ({ number, title, createdAt, url: `https://github.com/acme/app/issues/${number}` });
const HOUR_AGO = () => new Date(Date.now() - 3600_000).toISOString();
const LIST = ['issue', 'list', '--repo', 'github.com/acme/app', '--state', 'all', '--limit', '30', '--json', 'number,title,createdAt,url'];

test('create：gh 建單後才失敗、list 查得到剛建的單 -> exit 0、stdout 印網址、stderr 留復原說明與 gh 原錯誤', t => {
  const result = run(t, ['create', '-t', 'T', '-F', 'body.md', '-l', 'retro-candidates'], { env: failing });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'https://github.com/acme/app/issues/500\n');
  assert.match(result.stderr, /GraphQL: Something went wrong/);
  assert.match(result.stderr, /create 回報失敗（exit 1）.*#500 已存在/);
  assert.deepEqual(result.calls, [
    ['issue', 'create', '--title=T', '--body-file=body.md', '--label=retro-candidates', '--repo', 'github.com/acme/app'],
    LIST,
  ]);
});

test('create：失敗且 list 沒有同標題的單，或只有建單前就有的同標題舊單 -> gh 的 exit code、沒有網址', t => {
  const failOnly = run(t, ['create', '-t', 'T', '-b', 'x'], { env: { FAKE_GH_FAIL: 'issue create' }, fail: 'issue create' });
  assert.equal(failOnly.status, 4);
  assert.equal(failOnly.stdout, '');
  assert.match(failOnly.stderr, /fake gh: fail/);
  assert.doesNotMatch(failOnly.stderr, /已存在/);
  const old = run(t, ['create', '-t', 'T', '-b', 'x'], { fail: 'issue create', files: { 'issues.json': [issue(77, 'T', HOUR_AGO()), issue(78, 'other', new Date().toISOString())] } });
  assert.equal(old.status, 4);
  assert.equal(old.stdout, '');
  assert.deepEqual(old.calls.at(-1), LIST);
});

test('create：失敗且 list 有兩個以上同標題的新單 -> 不猜，失敗並列出候選單號', t => {
  const now = new Date().toISOString();
  const result = run(t, ['create', '-t', 'T', '-b', 'x'], { fail: 'issue create', files: { 'issues.json': [issue(91, 'T', now), issue(90, 'T', now)] } });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /#91.*#90|#90.*#91/);
  assert.match(result.stderr, /tracker/);
});

test('create：list 本身失敗 -> 當作沒查到（gh 的 exit code），stderr 提 list 失敗', t => {
  const result = run(t, ['create', '-t', 'T', '-b', 'x'], { fail: 'issue create', env: { FAKE_GH_LIST_FAIL: '1' } });
  assert.equal(result.status, 4);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /list 失敗/);
});

test('batch：create 建單後才失敗 -> CREATED 照印、記進狀態檔、後面的步驟用這個單號；重跑不再建單', t => {
  const steps = [{ op: 'create', code: 'a', title: 'A', body: 'x' }, { op: 'comment', issue: 'a', body: 'y' }];
  const first = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': steps }, env: failing });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, 'CREATED a 500\nCOMMENTED 500\nBATCH_DONE 2\n');
  assert.match(first.stderr, /create 回報失敗（exit 1）.*#500 已存在/);
  assert.deepEqual(first.calls.at(-1), ['issue', 'comment', '500', '--body=y', '--repo', 'github.com/acme/app']);
  const again = run(t, ['batch', 'tickets.json'], { temp: first.temp, env: failing });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, 'BATCH_DONE 2\n');
  assert.deepEqual(again.calls, []);
});

test('batch：create 失敗且沒查到 -> 照舊停在該步', t => {
  const result = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': [{ op: 'create', code: 'a', title: 'A', body: 'x' }] }, fail: 'issue create' });
  assert.equal(result.status, 4);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /batch 停在「0 create a」，重跑同一份檔會從這裡接著做/);
});

// 空白內文（#1097）：前一步讀 Issue 失敗留下 0 byte 的檔，edit --body-file 照送就把 Issue 清空；body 只有空白時 exit 2、不呼叫 gh。
const REPO = ['--repo', 'github.com/acme/app'];
const BLANK_FILES = { 'empty.md': '', 'newline.md': '\n', 'spaces.md': ' \t\r\n\u3000\n', 'body.md': '內文\n' };

test('edit、create、comment：body 只有空白（0 byte 檔、只有換行的檔、--body ""）時 exit 2、不呼叫 gh', t => {
  for (const command of [['edit', '7'], ['create', '--title', 'T'], ['comment', '7']]) {
    for (const body of [
      ['--body-file', 'empty.md'], ['--body-file', 'newline.md'], ['--body-file=spaces.md'], ['-F', 'empty.md'],
      ['--body', ''], ['--body='], ['-b', ' \n\t'],
      ['--body', 'x', '--body', ''],
    ]) {
      const args = [...command, ...body];
      const result = run(t, args, { files: BLANK_FILES });
      assert.equal(result.status, 2, `${JSON.stringify(args)}：${result.stderr}`);
      assert.match(result.stderr, /只有空白/, JSON.stringify(args));
      assert.deepEqual(result.calls, [], JSON.stringify(args));
    }
  }
});

test('非空的 body 照常送出；edit 只改標題或 label、沒帶 body 時照常', t => {
  for (const [args, sent] of [
    [['edit', '7', '--body-file', 'body.md'], ['edit', '7', '--body-file=body.md']],
    [['create', '-t', 'T', '-F', 'body.md'], ['create', '--title=T', '--body-file=body.md']],
    [['comment', '7', '--body-file', 'body.md'], ['comment', '7', '--body-file=body.md']],
    [['edit', '7', '--body', ' x\n'], ['edit', '7', '--body= x\n']],
    [['edit', '7', '--title', 'T'], ['edit', '7', '--title=T']],
    [['edit', '7', '--add-label', 'bug'], ['edit', '7', '--add-label=bug']],
  ]) {
    const result = run(t, args, { files: BLANK_FILES });
    assert.equal(result.status, 0, `${args.join(' ')}：${result.stderr}`);
    assert.deepEqual(result.calls, [['issue', ...sent, ...REPO]], args.join(' '));
  }
});

test('--body-file 是 stdin 或 pipe：只能讀一次，檢查後把同一份內容交給 gh；空白時 exit 2、不呼叫 gh', t => {
  for (const file of ['-', '/dev/stdin']) {
    const sent = run(t, ['edit', '7', '--body-file', file], { input: '內文\n' });
    assert.equal(sent.status, 0, `${file}：${sent.stderr}`);
    assert.deepEqual(sent.calls, [['issue', 'edit', '7', '--body-file=-', ...REPO]], file);
    assert.equal(readFileSync(join(sent.temp, 'stdin.txt'), 'utf8'), '內文\n', file);
    const blank = run(t, ['edit', '7', '--body-file', file], { input: '\n' });
    assert.equal(blank.status, 2, `${file}：${blank.stderr}`);
    assert.deepEqual(blank.calls, [], file);
  }
  for (const [source, status] of [['body.md', 0], ['newline.md', 2]]) {
    const temp = mkdtempSync(join(realTmpdir(), 'gh-tracker-'));
    const pipe = join(temp, 'pipe');
    assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
    writeFileSync(join(temp, source), BLANK_FILES[source]);
    const writer = spawn('cp', [join(temp, source), pipe], { stdio: 'ignore' });
    t.after(() => writer.kill());
    const result = run(t, ['comment', '7', '--body-file', 'pipe'], { temp });
    assert.equal(result.status, status, `${source}：${result.stderr}`);
    assert.deepEqual(result.calls, status ? [] : [['issue', 'comment', '7', '--body-file=-', ...REPO]], source);
    if (!status) assert.equal(readFileSync(join(temp, 'stdin.txt'), 'utf8'), BLANK_FILES[source]);
  }
});

test('edit --clear-body：明確清空內文；不收值、不能和 body 並用，其他子命令不接受；--body-file 是目錄也 exit 2', t => {
  const result = run(t, ['edit', '7', '--clear-body', '--add-label', 'bug']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [['issue', 'edit', '7', '--body=', '--add-label=bug', ...REPO]]);
  for (const args of [
    ['edit', '7', '--clear-body', '--body', 'x'],
    ['edit', '7', '--body-file', 'empty.md', '--clear-body'],
    ['edit', '7', '--clear-body=true'],
    ['edit', '7', '--body-file', 'bin'],
    ['comment', '7', '--clear-body'],
    ['create', '--title', 'T', '--clear-body'],
  ]) {
    const refused = run(t, args, { files: BLANK_FILES });
    assert.equal(refused.status, 2, `${args.join(' ')}：${refused.stderr}`);
    assert.deepEqual(refused.calls, [], args.join(' '));
  }
});

test('batch：後面某步的 body 只有空白時 exit 2，前面的步驟也不執行', t => {
  const first = { op: 'comment', issue: '#1', body: 'x' };
  for (const blank of [{ body: '' }, { body: ' \n' }, { bodyFile: 'empty.md' }, { bodyFile: 'newline.md' }]) {
    for (const step of [{ op: 'edit', issue: '#2' }, { op: 'create', title: 'T' }, { op: 'comment', issue: '#2' }]) {
      const label = JSON.stringify({ ...step, ...blank });
      const result = run(t, ['batch', 'tickets.json'], { files: { ...BLANK_FILES, 'tickets.json': [first, { ...step, ...blank }] } });
      assert.equal(result.status, 2, `${label}：${result.stderr}`);
      assert.match(result.stderr, /第 2 步：.*只有空白/, label);
      assert.deepEqual(result.calls, [], label);
    }
  }
});

test('batch：edit 的 clearBody: true 清空內文；其他值、和 body 並用、其他 op 都 exit 2、不呼叫 gh', t => {
  const result = run(t, ['batch', 'tickets.json'], { files: { 'tickets.json': [{ op: 'edit', issue: '#2', clearBody: true }] } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'EDITED 2\nBATCH_DONE 1\n');
  assert.deepEqual(result.calls, [['issue', 'edit', '2', '--body=', ...REPO]]);
  for (const step of [
    { op: 'edit', issue: '#2', title: 'T', clearBody: false },
    { op: 'edit', issue: '#2', clearBody: 'true' },
    { op: 'edit', issue: '#2', clearBody: true, body: 'x' },
    { op: 'edit', issue: '#2', clearBody: true, bodyFile: 'body.md' },
    { op: 'comment', issue: '#2', clearBody: true },
    { op: 'create', title: 'T', clearBody: true },
  ]) {
    const refused = run(t, ['batch', 'tickets.json'], { files: { ...BLANK_FILES, 'tickets.json': [step] } });
    assert.equal(refused.status, 2, `${JSON.stringify(step)}：${refused.stderr}`);
    assert.deepEqual(refused.calls, [], JSON.stringify(step));
  }
});

// 雲端 session 的 gh 只能用 REST（ADR 0006）：同一組子命令改走 gh api；沒設環境變數時上面的測試證明行為不變。
/** 假 gh 只認 `api --hostname … --method …`，記下方法、路徑與 stdin 的 JSON；fail 是「方法 路徑」裡的字串。 */
function runRest(t, args, { env = { CLAUDE_CODE_REMOTE: 'true' }, fail, issues = [], files = {}, input } = {}) {
  const temp = mkdtempSync(join(realTmpdir(), 'gh-tracker-rest-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  for (const [name, content] of Object.entries({ 'issues.json': issues, ...files })) writeFileSync(join(temp, name), typeof content === 'string' ? content : JSON.stringify(content));
  mkdirSync(join(temp, 'scripts/lib'), { recursive: true });
  mkdirSync(join(temp, 'docs/agents'), { recursive: true });
  copyFileSync(template('gh-tracker.mjs'), join(temp, 'scripts/gh-tracker.mjs'));
  copyFileSync(template('lib/hosts.mjs'), join(temp, 'scripts/lib/hosts.mjs'));
  writeFileSync(join(temp, 'docs/agents/issue-run.md'), ADAPTER('https://github.com/acme/app'));
  mkdirSync(join(temp, 'bin'));
  const log = join(temp, 'calls.jsonl');
  writeFileSync(log, '');
  writeFileSync(join(temp, 'bin/gh'), `#!/usr/bin/env node
const fs = require('fs');
const [api, hostFlag, host, ...args] = process.argv.slice(2);
if (api !== 'api' || hostFlag !== '--hostname' || host !== 'github.com') { console.error('GraphQL is not available'); process.exit(9); }
if (args.includes('--jq')) { console.log(9000 + Number(args[0].split('/').at(-1))); process.exit(0); }
const [method, path] = [args[1], args[2]];
const text = args.includes('--input') ? fs.readFileSync(0, 'utf8') : '';
const data = text ? JSON.parse(text) : undefined;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([method, path.replace('repos/acme/app', ''), ...(data ? [data] : [])]) + '\\n');
if (process.env.FAKE_FAIL && (method + ' ' + path).includes(process.env.FAKE_FAIL)) process.exit(4);
const issues = JSON.parse(fs.readFileSync(${JSON.stringify(join(temp, 'issues.json'))}, 'utf8'));
const page = Number(path.match(/[?&]page=(\\d+)/)?.[1] ?? 1);
if (path === 'user') console.log('{"login":"me"}');
else if (method === 'GET' && /\\/comments\\?/.test(path)) console.log(JSON.stringify(page === 1 ? [{ id: 1, user: { login: 'a' }, body: '留言', created_at: 't' }] : []));
else if (method === 'GET' && /\\/issues\\?/.test(path)) console.log(JSON.stringify(issues.slice((page - 1) * 100, page * 100)));
else if (method === 'GET') console.log(JSON.stringify(issues[0]));
else if (method !== 'DELETE') console.log(JSON.stringify({ number: 500, html_url: 'https://github.com/acme/app/issues/500' }));
`);
  chmodSync(join(temp, 'bin/gh'), 0o755);
  const result = spawnSync('node', ['scripts/gh-tracker.mjs', ...args], { cwd: temp, encoding: 'utf8', input, env: { ...process.env, CLAUDE_CODE_REMOTE: '', GH_TRACKER_REST: '', ...env, PATH: `${join(temp, 'bin')}:${process.env.PATH}`, ...(fail ? { FAKE_FAIL: fail } : {}) } });
  return { ...result, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}
const raw = (number, extra = {}) => ({ number, title: `t${number}`, state: 'open', labels: [{ name: 'bug' }], assignees: [{ login: 'a' }], created_at: 't', html_url: `u${number}`, body: '內文', ...extra });

test('REST：雲端 session 或 GH_TRACKER_REST=1 時寫入都走 gh api，不用 gh issue', t => {
  const cases = [
    [['comment', '7', '--body', 'x'], [['POST', '/issues/7/comments', { body: 'x' }]]],
    [['close', '7', '--comment', 'x', '--reason', 'not planned'], [['POST', '/issues/7/comments', { body: 'x' }], ['PATCH', '/issues/7', { state: 'closed', state_reason: 'not_planned' }]]],
    [['reopen', '7'], [['PATCH', '/issues/7', { state: 'open' }]]],
    [['edit', '7', '--title', 'T', '--add-label', 'a', '--add-label', 'b', '--remove-label', 'c d', '--add-assignee', '@me'], [['PATCH', '/issues/7', { title: 'T' }], ['POST', '/issues/7/labels', { labels: ['a', 'b'] }], ['DELETE', '/issues/7/labels/c%20d'], ['GET', 'user'], ['POST', '/issues/7/assignees', { assignees: ['me'] }]]],
    [['edit', '7', '--clear-body'], [['PATCH', '/issues/7', { body: '' }]]],
    [['create', '--title', 'T', '--body-file', 'note.md', '--label', 'a'], [['POST', '/issues', { title: 'T', body: '檔案內文', labels: ['a'], assignees: [] }]]],
  ];
  for (const [args, calls] of cases) for (const env of [{ CLAUDE_CODE_REMOTE: 'true' }, { GH_TRACKER_REST: '1' }]) {
    const result = runRest(t, args, { env, files: { 'note.md': '檔案內文' } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, calls);
    assert.match(result.stdout, /^https:\/\/github\.com\/acme\/app\/issues\/\d+\n$/);
  }
  assert.deepEqual(runRest(t, ['comment', '7', '--body-file', '-'], { input: '標準輸入' }).calls, [['POST', '/issues/7/comments', { body: '標準輸入' }]]);
});

test('REST：label 與 assignee 的逗號寫法和 gh 相同（CSV：引號裡的逗號不拆，不去空白）', t => {
  assert.deepEqual(runRest(t, ['edit', '7', '--add-label', 'a,b', '--add-label', 'c', '--remove-label', 'x y,z', '--add-assignee', '@me,bob', '--remove-assignee', 'eve,mal']).calls, [
    ['POST', '/issues/7/labels', { labels: ['a', 'b', 'c'] }], ['DELETE', '/issues/7/labels/x%20y'], ['DELETE', '/issues/7/labels/z'],
    ['GET', 'user'], ['POST', '/issues/7/assignees', { assignees: ['me', 'bob'] }], ['DELETE', '/issues/7/assignees', { assignees: ['eve', 'mal'] }],
  ]);
  assert.deepEqual(runRest(t, ['edit', '7', '--add-label', '"a,b",c ""d""']).calls.length, 0, '引號不合 CSV 時不送');
  assert.deepEqual(runRest(t, ['edit', '7', '--add-label', '"a,b","say ""hi"""']).calls, [['POST', '/issues/7/labels', { labels: ['a,b', 'say "hi"'] }]]);
  assert.deepEqual(runRest(t, ['create', '--title', 'T, U', '--body', 'x,y', '--label', 'a,b', '--assignee', 'bob,eve']).calls, [['POST', '/issues', { title: 'T, U', body: 'x,y', labels: ['a', 'b'], assignees: ['bob', 'eve'] }]]);
  assert.equal(runRest(t, ['list', '--label', 'cloud,bug']).calls[0][1], '/issues?state=open&labels=cloud%2Cbug&per_page=100&page=1');
});
test('REST：某一步失敗就停、帶 gh 的 exit code；白名單與空白內文的檢查照舊', t => {
  const failed = runRest(t, ['close', '7', '--comment', 'x'], { fail: 'POST' });
  assert.equal(failed.status, 4);
  assert.equal(failed.calls.length, 1, '留言失敗就不關單');
  for (const args of [['comment', '7', '--body', ' '], ['comment', '7', '--repo', 'x/y'], ['view', 'x'], ['list', '--state', 'nope'], ['list', '7']]) {
    const result = runRest(t, args);
    assert.equal(result.status, 2, args.join(' '));
    assert.deepEqual(result.calls, []);
  }
});

test('REST：batch 的結果行與續跑不變，create 失敗但其實建成時用 REST 查回', t => {
  const steps = [{ op: 'create', code: 'a', title: 'T', body: 'x', blockedBy: ['#3'] }, { op: 'close', issue: 'a', comment: '好' }];
  const result = runRest(t, ['batch', 'b.json'], { files: { 'b.json': steps } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'CREATED a 500\nBLOCKED_BY add 500 3\nCLOSED 500\nBATCH_DONE 2\n');
  const recovered = runRest(t, ['create', '--title', 'T', '--body', 'x'], { fail: 'POST', issues: [raw(501, { title: 'T', created_at: new Date().toISOString() })] });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.stdout, 'u501\n');
});

test('view、list：不論環境都走 REST；list 不列 PR、讀完全部頁', t => {
  for (const env of [{}, { CLAUDE_CODE_REMOTE: 'true' }]) {
    const view = runRest(t, ['view', '7'], { env, issues: [raw(7)] });
    assert.deepEqual(JSON.parse(view.stdout), { number: 7, title: 't7', state: 'open', labels: ['bug'], createdAt: 't', url: 'u7', body: '內文', assignees: ['a'], comments: [{ id: 1, author: 'a', body: '留言', createdAt: 't' }] });
    const list = runRest(t, ['list', '--label', 'cloud', '-l', 'retro-candidates', '--state', 'all'], { env, issues: [raw(1, { pull_request: {} }), ...Array.from({ length: 120 }, (_, i) => raw(i + 2))] });
    assert.equal(JSON.parse(list.stdout).length, 120);
    assert.deepEqual(list.calls, [1, 2].map(page => ['GET', `/issues?state=all&labels=cloud%2Cretro-candidates&per_page=100&page=${page}`]));
  }
});
