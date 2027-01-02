// 自動合併（docs/cloud-flow.md 的「誰決定合併」）：合併 job、「可以合併」標籤、逐檔的放寬判定、合併前的重新核對。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { BOT_LOGIN } from '../scripts/cloud/lib/config.mjs';
import { MANIFEST, decisionReason, manifestReason, ownerReasons, testReason } from '../scripts/cloud/lib/owner-gate.mjs';
import { classifyHits, namesOf } from '../scripts/cloud/lib/paths.mjs';
import { format, parse } from '../scripts/cloud/lib/protocol.mjs';
import { CONTROL, HOUR, World, auto, session } from './helpers/fake-cloud-github.mjs';

const LABEL = { merge_mode: 'auto' };
const ready = async (config = LABEL, push) => {
  const w = new World(config);
  w.issue(7);
  const pr = await w.implement(7, push);
  return { w, pr, d: await w.startReview(7) };
};
/** 走到「前一個 job 說可以合併」：label 模式的總管 job 自己不合併。 */
const pending = async push => {
  const all = await ready(LABEL, push);
  all.w.review(all.d, 2, 'pass');
  assert.equal(await all.w.run(), 0);
  assert.equal(all.w.log.at(-1), 'MERGE_PENDING');
  assert.equal(all.w.merges().length, 0, '總管 job 不合併');
  return all;
};
const writes = w => w.requests.filter(({ method }) => method !== 'GET');
const readies = w => w.comments.map(({ body }) => parse.ready(body)).filter(Boolean);

// ── 合併 job ──
test('合併 job 只在 PR 留紀錄再合併，帶實作與審查的代號和 session；收尾由後面的總管做', async () => {
  const { w, pr, d } = await pending();
  w.requests = [];
  assert.equal(await w.run('merge'), 0);
  assert.deepEqual(writes(w).map(({ method, path }) => `${method} ${path}`), [`POST /issues/${pr.number}/comments`, `PUT /pulls/${pr.number}/merge`]);
  const work = w.dispatches().find(({ role }) => role === 'work');
  assert.equal(w.bodies(pr.number).at(-1).split('\n')[0], `CLOUD_MERGE pr=${pr.number} sha=${pr.sha} work=${work.id} work_session=${session(1)} review=${d.id} review_session=${session(2)}`);
  await w.run();
  assert.equal(w.issues.get(7).state, 'closed');
  assert.ok(!w.labelsOf(CONTROL).includes('cloud-stop'), '主線核對認得這次合併');
});

test('有 PR 等合併時總管先不啟動別的工作，合併後才派下一張', async () => {
  const { w } = await pending();
  w.issue(8);
  await w.run();
  assert.equal(w.active().length, 0);
  await w.cycle();
  assert.deepEqual(w.active().map(({ issue }) => issue), [8]);
});

test('合併 job 在 human 或 api 模式什麼都不做', async () => {
  for (const config of [{}, auto, { start_mode: 'api' }]) {
    const { w, d } = await ready(config);
    w.review(d, 2, 'pass');
    w.requests = [];
    assert.equal(await w.run('merge'), 0);
    assert.match(w.log.at(-1), /^MERGE_SKIPPED merge_mode=/);
    assert.deepEqual(writes(w), []);
  }
});

const CHANGED = {
  '停用': w => { w.config.enabled = false; },
  '改成 human': w => { w.config.merge_mode = 'human'; },
  '總開關停下': w => w.issues.get(CONTROL).labels.add('cloud-stop'),
  '主線前進': w => w.land(w.otherPull()),
  'PR 有新的 commit': w => { const pr = w.push(7, 1); w.check(pr); },
  '補了要修正的結論': (w, { d }) => w.review(d, 2, 'fix'),
  '檢查變成失敗': (w, { pr }) => w.check(pr, 'failure'),
  '審查留言被編輯': w => { w.comments.find(({ body }) => /^CLOUD_REVIEW/m.test(body)).edited = w.tick(); },
  '認領被放開': w => w.issues.get(7).assignees.clear(),
  '雲端標籤拿掉': w => w.issues.get(7).labels.delete('cloud'),
};
for (const [name, change] of Object.entries(CHANGED)) test(`合併 job 自己重新核對，不信前一個 job 的結論：${name}`, async () => {
  const all = await pending();
  change(all.w, all);
  await all.w.run('merge');
  assert.equal(all.w.merges().length, 0);
});

/** 判斷完、送出合併之前才發生的改變：在它讀完主線的檢查結果之後動手。 */
const LATE = {
  'config-changed': w => { w.config.enabled = false; },
  stopped: w => w.issues.get(CONTROL).labels.add('cloud-stop'),
  behind: w => w.land(w.otherPull()),
  'pr-changed': (w, pr) => { pr.sha = 'e'.repeat(40); pr.versions.set(pr.sha, new Map()); },
};
const RECHECKED = {
  檢查變失敗: (w, pr) => w.check(pr, 'failure'),
  變成草稿: (w, pr) => { pr.draft = true; },
  補了要修正: (w, pr, d) => w.review(d, 2, 'fix'),
  第二個接手者: (w, pr, d) => w.ack(d, 3),
};
for (const config of [LABEL, auto]) for (const [reason, change] of Object.entries(LATE)) test(`送出合併前最後再看一次：${config.start_mode ?? 'label'} ${reason}`, async () => {
  const { w, d, pr } = await ready(config);
  w.review(d, 2, 'pass');
  if (config === LABEL) await w.run();
  const real = w.route.bind(w);
  let armed = true;
  let judging = false;
  w.route = (method, path, ...rest) => {
    const result = real(method, path, ...rest);
    // 每次讀狀態最後看的是主線的檢查結果，再確認一次主線的位置；api 模式要等審查結案後的那一次讀取。
    if (path === '/actions/workflows' && !w.active().length) judging = true;
    if (armed && judging && path === '/branches/main') { armed = false; change(w, pr); }
    return result;
  };
  await w.run(config === LABEL ? 'merge' : 'run');
  assert.equal(armed, false);
  assert.ok(w.log.includes(`ACTION merge-skipped PR #${pr.number} ${reason}`), w.log.join('\n'));
  assert.equal(w.merges().length, 0);
});

for (const config of [LABEL, auto]) for (const [name, change] of Object.entries(RECHECKED)) test(`送出合併前重看審查、檢查與草稿：${config.start_mode ?? 'label'} ${name}`, async () => {
  const { w, d, pr } = await ready(config);
  w.review(d, 2, 'pass');
  if (config === LABEL) await w.run();
  const real = w.route.bind(w);
  let armed = true;
  w.route = (method, path, ...rest) => {
    const result = real(method, path, ...rest);
    // 判斷合併的那次讀取，最後讀的是 PR 留言（label 的合併 job）或執行紀錄（api，留言先前讀過）。
    if (armed && method === 'GET' && path === (config === LABEL ? `/issues/${pr.number}/comments` : '/actions/runs') && !w.active().length) { armed = false; change(w, pr, d); }
    return result;
  };
  await w.run(config === LABEL ? 'merge' : 'run');
  assert.equal(armed, false);
  assert.ok(w.log.includes(`ACTION merge-skipped PR #${pr.number} state-changed`), w.log.join('\n'));
  assert.equal(w.merges().length, 0);
});

// ── 可以合併，等外部工具 ──
test('GitHub 拒絕合併：下一輪標成可以合併、留固定格式、叫醒一次，之後不重試', async () => {
  const { w, pr } = await pending();
  w.failures = [{ method: 'PUT', path: /merge$/, status: 403 }];
  w.deployments = [];
  await w.run('merge');
  for (let i = 0; i < 3; i += 1) { await w.run(); await w.run('merge'); }
  assert.equal(w.merges().length, 1);
  assert.deepEqual(readies(w).map(({ sha, by, state }) => [sha, by, state]), [[pr.sha, 'auto', 'open']]);
  assert.ok(pr.labels.has('ready-to-merge'));
  assert.deepEqual(w.deployments.map(({ environment }) => environment), ['ready-to-merge']);
  w.failures = [];
  w.land(pr);
  await w.run();
  assert.equal(w.issues.get(7).state, 'closed');
  assert.ok(!pr.labels.has('ready-to-merge'), '合併後拿掉標籤');
});

test('擁有者同意後標成可以合併；有新 commit 或停下時拿掉標籤、留言作廢', async () => {
  for (const change of [w => w.push(7, 1), w => w.issues.get(CONTROL).labels.add('cloud-stop')]) {
    const { w, d, pr } = await ready({});
    w.review(d, 2, 'pass');
    await w.run();
    w.answer(7, 'merge');
    await w.run();
    assert.equal(readies(w)[0].by, 'owner');
    assert.ok(pr.labels.has('ready-to-merge'));
    change(w);
    await w.run();
    assert.ok(!pr.labels.has('ready-to-merge'));
    assert.deepEqual(readies(w).map(({ state }) => state), ['void']);
  }
});

test('不能在 PR 上加標籤或留言時明確報錯、停在可以合併，其他單照做', async () => {
  for (const path of [/^\/issues\/100\/comments$/, /^\/issues\/100\/labels$/]) {
    const { w, d, pr } = await ready({});
    w.review(d, 2, 'pass');
    await w.run();
    w.answer(7, 'merge');
    w.issue(8);
    assert.equal(pr.number, 100);
    w.failures = [{ method: 'POST', path, status: 403 }];
    assert.equal(await w.run(), 1);
    assert.equal(w.log.filter(line => /^READY_REFUSED PR #100 .*pull-requests: write/.test(line)).length, 1);
    assert.deepEqual(w.active().map(({ issue }) => issue), [8]);
    assert.equal(w.merges().length, 0);
  }
});

// ── 審查的固定欄位 ──
const NONE = format.ownerGate('none', '沒有');
const FILE = format.fileGate('hooks/a.sh', 'none', 'x');
const INVALID = {
  '沒寫 owner_gate': () => FILE,
  'owner_gate 沒有理由': () => `owner_gate: none\n${FILE}`,
  'owner_gate 不認得的值': () => `owner_gate: ok 沒有\n${FILE}`,
  'owner_gate 寫兩行': () => `${NONE}\n${NONE}\n${FILE}`,
  '漏寫保護檔案': () => NONE,
  '保護檔案寫兩行': () => [NONE, format.fileGate('hooks/a.sh', 'none', 'x'), format.fileGate('hooks/a.sh', 'loosened', 'x')].join('\n'),
  '另一個檔的格式不對': () => `${NONE}\n${FILE}\nfile_gate: maybe "hooks/b.sh" x`,
  '保護檔案格式不對': () => `${NONE}\nfile_gate: none hooks/a.sh 沒放寬`,
};
for (const [name, gates] of Object.entries(INVALID)) test(`固定欄位不對時審查無效：重審一次，再不對才問擁有者：${name}`, async () => {
  const { w, d } = await ready(LABEL, { files: [{ filename: 'hooks/a.sh' }] });
  w.review(d, 2, 'pass', { gates: gates() });
  const again = await w.startReview(7, 3);
  assert.equal(w.outcomes().at(-1), 'ok gates-missing');
  w.review(again, 3, 'pass', { gates: gates() });
  assert.equal(await w.cycle(), 0);
  assert.equal(w.merges().length, 0);
  assert.equal(w.request(7).kind, 'decision');
  assert.match(w.bodies(7).join('\n'), /有沒有放寬規則/);
});

test('沒碰保護檔案，審查寫要問或不確定時一樣問擁有者', async () => {
  for (const [owner, merged] of [['none', 1], ['needed', 0], ['unsure', 0]]) {
    const { w, d } = await ready();
    w.review(d, 2, 'pass', { gates: format.ownerGate(owner, '拿掉產品檢查裡的一項') });
    await w.cycle();
    assert.equal(w.merges().length, merged, owner);
    if (!merged) assert.match(w.bodies(7).join('\n'), /拿掉產品檢查裡的一項/);
  }
});

// ── 改到流程檔或檢查入口 ──
const FLOW = '.github/workflows/checks.yml';
const touched = { files: [{ filename: FLOW }], texts: { [FLOW]: '# 說明\non: pull_request\n' } };
test('改到流程檔：沒有主線版 verify.mjs 的檢查行時，請求裡寫明 GitHub 檢查單獨不算', async () => {
  for (const [line, checked] of [[() => undefined, false], [w => w.passLine('c'.repeat(40), { sha: 'c'.repeat(40) }), false], [(w, sha) => w.passLine(sha), true]]) {
    const { w, d, pr } = await ready(LABEL, touched);
    w.review(d, 2, 'pass', { check: line(w, pr.sha) });
    await w.cycle();
    assert.equal(w.merges().length, 0);
    assert.equal(/沒有附上用主線版 verify\.mjs/.test(w.bodies(7).join('\n')), !checked);
  }
});
test('改到流程檔而 GitHub 檢查沒過時，有檢查行也不合併', async () => {
  const w = new World(LABEL);
  w.issue(7);
  const pr = await w.implement(7, { ...touched, conclusion: 'none' });
  w.check(pr, 'failure');
  await w.run();
  assert.equal(w.active()[0].mode, 'fix');
});

test('分支跑過主線沒有或內容不同的流程檔時問擁有者，之後改回去也算', async () => {
  const { w, d, pr } = await ready(LABEL);
  const old = 'd'.repeat(40);
  pr.versions.set(old, new Map([[FLOW, 'on: push\n']]));
  w.runs.push({ id: 5, sha: old, runSha: old, conclusion: 'success', path: FLOW, event: 'push', branch: pr.ref });
  w.review(d, 2, 'pass');
  await w.cycle();
  assert.equal(w.merges().length, 0);
  assert.match(w.bodies(7).join('\n'), /執行過主線沒有、或內容不同的流程檔/);
});
test('主線之後才改流程檔、分支用的是分岔點版本時不算異常', async () => {
  const { w } = await pending();
  const old = w.mainSha;
  // 第一版的檢查跑的是分岔點的流程檔；之後主線改了它，分支跟上主線。
  w.land(w.otherPull());
  const forked = w.route.bind(w);
  w.route = (method, path, query, data) => (path === `/contents/${FLOW}` && query.get('ref') === old ? { content: Buffer.from('on: pull_request\n').toString('base64'), sha: 'old', size: 1 } : path === `/contents/${FLOW}` && query.get('ref') === first ? { content: 'eA==', sha: 'old', size: 1 } : forked(method, path, query, data));
  const first = [...w.pulls.values()].find(({ issue }) => issue === 7).sha;
  w.push(7, 1);
  w.files.set(FLOW, 'on: pull_request\n# 新版\n');
  [...w.pulls.values()].find(({ issue }) => issue === 7).base = old;
  const [pr] = (await w.state()).prs.values();
  assert.deepEqual(pr.ownerReasons, []);
});

// ── 程式判定的放寬 ──
const YAML = `name: x
on:
  pull_request:
permissions: {}
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;
test('流程檔任何改動都問，只加註解也一樣；用特殊空白偽裝成註解的那一行也不會放行', async () => {
  // YAML 不把 U+00A0、U+3000 當空白：看起來像註解的一行其實接在 npm test 後面，指令變成 `npm test … || true`。
  const disguised = ['\u00a0', '\u3000'].map(space => YAML.replace('npm test', `npm test\n          ${space}# || true`));
  for (const head of [...disguised, `# 說明\n${YAML}`, `${YAML}\n`, `${YAML}      - run: npm run lint\n`, YAML.replace('permissions: {}', 'permissions: write-all')]) {
    const { w, d, pr } = await ready(LABEL, { files: [{ filename: FLOW }], texts: { [FLOW]: head } });
    w.review(d, 2, 'pass', { check: w.passLine(pr.sha) });
    await w.cycle();
    assert.equal(w.merges().length, 0, JSON.stringify(head));
    assert.match(w.bodies(7).join('\n'), /checks\.yml：決定檢查、權限或合併的檔案/);
  }
});
test('測試：少了案例、多了略過或只跑一部分、認不出案例都要問；單純加案例不用', () => {
  const base = "test('a', () => {});\ntest('b', () => {});\n";
  assert.equal(testReason(base, `${base}test('c', () => {});\n`), null);
  for (const head of ["test('a', () => {});\n", base.replace("test('b'", "test.skip('b'"), base.replace("test('b'", "test.only('b'"), base.replace("test('b'", "fit('b'"), `if (false) {\n${base}}\n`, `/*\n${base}*/\n`, `process.exit();\n${base}`, base.replace('() => {});', "t => { t.skip('x'); });")]) assert.ok(testReason(base, head), head);
  const go = 'func TestA(t *testing.T) {\n\tcheck(t)\n}\n';
  assert.ok(testReason(go, go.replace('check', 't.Skip()\n\tcheck')));
  assert.ok(testReason('自製框架(1)\n自製框架(2)\n', '自製框架(1)\n'), '認不出案例就問');
  assert.equal(testReason('自製框架(1)\n', '自製框架(1)\n\n'), null, '只差空行');
  assert.equal(testReason("test('a', () => {\n  one();\n});\n", "test('a', () => {\n  one();\n  two();\n});\n"), null, '案例裡多做一點');
  for (const head of [`const never = () => {\n${base}};\n`, `describe('x', () => {\n${base}});\n`]) assert.ok(testReason(base, head), `案例被包起來：${head}`);
  assert.equal(decisionReason('只有擁有者能合併\nx', '只有擁有者能合併\ny'), null);
  assert.ok(decisionReason('只有擁有者能合併\nx', 'x'));
});

const CHECKER = 'scripts/check-x.mjs';
const moved = (from, to) => ({ files: [{ filename: to, previous_filename: from, status: 'renamed' }], main: { [from]: "test('a', f);\n" }, texts: { [to]: "test('a', f);\n" } });
const edited = (path, head, base = 'a\nb\n') => ({ files: [{ filename: path }], main: { [path]: base }, texts: { [path]: head } });
const ASKED = {
  '檢查入口包進 if false': edited('bin/check', 'if false; then\na\nfi\nb\n'),
  '檢查入口用 heredoc 包起來': edited('bin/check', ": <<'X'\na\nX\nb\n"),
  '檢查入口蓋掉指令': edited('bin/check', 'node() { :; }\na\nb\n'),
  '檢查入口關掉 errexit': edited('bin/check', 'set +o errexit\na\nb\n'),
  '檢查入口只加註解也問：看不出註解有沒有作用': edited('bin/check', '# x\na\nb\n'),
  '檢查程式清成直接通過': edited(CHECKER, 'process.exit(0)\n'),
  'hook 開頭直接結束': edited('tools/claude-hook-x.mjs', 'process.exit(0);\na\nb\n'),
  '其他受保護的程式': edited('hooks/lib.sh', 'a\nb\nc\n'),
  '測試搬到不會執行的地方': moved('tests/a.test.mjs', 'archive/a.test.mjs'),
  '測試只改檔案權限': { files: [{ filename: 'tests/a.test.sh' }], main: { 'tests/a.test.sh': 'x\n' }, texts: { 'tests/a.test.sh': 'x\n' } },
  '新增檢查程式': { files: [{ filename: CHECKER, status: 'added' }], texts: { [CHECKER]: 'x\n' } },
  '測試改名': moved('tests/a.test.mjs', 'tests/a.mjs'),
  'hook 搬走': moved('scripts/claude-hook-x.mjs', 'old/claude-hook-x.mjs'),
  '檢查程式搬走': moved(CHECKER, 'old/check-x.mjs'),
  '測試資料夾裡的檔搬走': moved('tests/helpers/x.mjs', 'archive/x.mjs'),
  '刪掉測試檔': { files: [{ filename: 'tests/a.test.mjs', status: 'removed' }] },
  '停用測試': { files: [{ filename: 'tests/a.test.mjs' }], main: { 'tests/a.test.mjs': "test('a', f);\n" }, texts: { 'tests/a.test.mjs': "test.skip('a', f);\n" } },
  '刪掉 hook': { files: [{ filename: 'hooks/a.sh', status: 'removed' }] },
  '改檢查入口': { files: [{ filename: 'bin/check' }], main: { 'bin/check': 'a\nb\n' }, texts: { 'bin/check': 'a\n' } },
  '鑰匙相關': { files: [{ filename: 'src/.env.local', status: 'added' }] },
  '總管程式': { files: [{ filename: 'scripts/cloud/lib/x.mjs', status: 'added' }] },
  '拿掉只有擁有者能決定的規則': { files: [{ filename: 'docs/agents/a.md' }], main: { 'docs/agents/a.md': '合併只有擁有者能決定\n' }, texts: { 'docs/agents/a.md': 'x\n' } },
  '刪掉寫著那條規則的檔': { files: [{ filename: 'docs/agents/a.md', status: 'removed' }], main: { 'docs/agents/a.md': '合併只有擁有者能決定\n' } },
};
for (const [name, { main = {}, ...push }] of Object.entries(ASKED)) test(`一定問擁有者，寫明是哪個檔：${name}`, async () => {
  const w = new World(LABEL);
  for (const [path, text] of Object.entries(main)) w.files.set(path, text);
  w.issue(7);
  const pr = await w.implement(7, push);
  w.review(await w.startReview(7), 2, 'pass', { check: w.passLine(pr.sha) });
  await w.cycle();
  assert.equal(w.merges().length, 0);
  assert.equal(w.request(7).kind, 'merge');
  assert.ok(w.bodies(7).join('\n').includes(`\`${push.files[0].filename}：`));
});

test('決定檢查、權限或合併的每一種檔案與第一級保護檔案，改了就問；一般檔不問', async () => {
  const config = { check_command: ['node', 'tools/run-checks.mjs'], protected_paths: ['docs/agents/**', 'lib/shared/**'], review_paths: [] };
  const why = async (path, more = {}) => (await ownerReasons({ files: [{ filename: path, ...more }], opaque: [], config, read: async (p, side) => (p === MANIFEST ? null : side === 'base' ? 'a\n' : 'a\nb\n') })).length;
  for (const path of ['.github/CODEOWNERS', '.github/workflows/a.yml', 'x/action.yaml', 'action.yml', '.claude/settings.json', '.claude/settings.local.json', 'hooks/a', '.githooks/pre-commit', 'bin/check', 'tools/run-checks.mjs', 'a/check-b.py', 'a/claude-hook-b.mjs', 'lib/shared/x.mjs', 'docs/agents/x.json', 'docs/agents/a.md', 'docs/agents/x.test.mjs', 'scripts/cloud-sync.mjs', 'a/.env', 'b/secret.txt']) assert.equal(await why(path), 1, path);
  for (const path of ['src/a.mjs', 'docs/a.md', 'tests/helpers/a.mjs', 'bin/other', 'a/check-b.test.mjs']) assert.equal(await why(path), 0, path);
  for (const path of ['spec/a.rb', 'x/__tests__/a.ts', 'src/ATest.java', 'test/a.txt', 'a_test.go', 'tests/data/a.json']) assert.equal(await why(path, { status: 'removed' }), 1, path);
});

const REAL = { '.claude/settings.json': 'conf/s.json', 'bin/check': 'tools/check.sh', 'scripts/cloud': 'pkg/cloud', '.github/cloud-flow.json': 'conf/flow.json' };
for (const [link, target] of Object.entries(REAL)) test(`主線上是 symlink 時，改它實際指到的檔一樣問擁有者：${link}`, async () => {
  const w = new World(LABEL);
  const path = link === 'scripts/cloud' ? `${target}/lib/x.mjs` : target;
  w.mainTree.set(link, { mode: '120000', target: `${'../'.repeat(link.split('/').length - 1)}${target}` });
  w.files.set(path, '{}');
  w.issue(7);
  const pr = await w.implement(7, { files: [{ filename: path }], texts: { [path]: '{"permissions":{"allow":["x"]}}' } });
  w.review(await w.startReview(7), 2, 'pass', { check: w.passLine(pr.sha), gates: `${format.ownerGate('none', 'x')}\n${format.fileGate(path, 'none', 'x')}` });
  await w.cycle();
  assert.equal(w.merges().length, 0);
  assert.equal(w.request(7).kind, 'merge');
  assert.ok(w.bodies(7).join('\n').includes(`\`${path}：`));
  if (link === 'bin/check') assert.equal((await w.state()).prs.get(7).changesChecks, true);
});
test('symlink 的別名：一層、多層、資料夾裡面都解得到，繞圈不會卡住', () => {
  const links = [{ path: 'a/x', target: '../b/y' }, { path: 'b/y', target: '../real/z' }, { path: 'dir', target: 'real' }, { path: 'l1', target: 'l2' }, { path: 'l2', target: 'l1' }];
  assert.deepEqual(namesOf('real/z', links).sort(), ['a/x', 'b/y', 'dir/z', 'real/z']);
  assert.deepEqual(namesOf('src/a', links), ['src/a']);
  assert.deepEqual(namesOf('d/x', [{ path: 'd/self', target: '.' }]), ['d/x', 'd/self/x']);
  assert.deepEqual(namesOf('tools/x', [{ path: 'all', target: '.' }, { path: 'out', target: '/tools' }]), ['tools/x', 'all/tools/x']);
});

// ── 結論或檢查不再成立 ──
test('同一則審查寫了兩種結論：那次派工作廢重審；重審通過後那一則還在，停下來問', async () => {
  for (const order of ['before', 'after', 'only']) {
    const { w, d, pr } = await ready();
    const both = () => w.say(pr.number, `${format.review(d.id, pr.sha, 'pass', session(2))}\n${format.review(d.id, pr.sha, 'fix', session(2))}\n${w.gates(pr.number)}`);
    if (order !== 'after') both();
    if (order !== 'only') w.review(d, 2, 'pass');
    if (order === 'after') both();
    await w.cycle();
    assert.equal(w.merges().length, 0, order);
    assert.ok(w.outcomes().includes('failed conflict'));
    const again = w.active().find(({ role }) => role === 'review');
    assert.ok(again && again.id !== d.id, '派新的審查');
    w.ack(again, 3);
    w.review(again, 3, 'pass');
    await w.cycle();
    assert.equal(w.merges().length, 0, `${order}：裡面有一行要修正，不自動合併`);
    assert.equal(w.request(7).kind, 'merge');
    assert.match(w.bodies(7).join('\n'), /程式看不懂意思/);
  }
});
test('擁有者同意後，檢查重跑失敗或還沒跑完、審查變了：收回「可以合併」', async () => {
  const changes = {
    失敗: (w, pr) => w.check(pr, 'failure'), 跑到一半: (w, pr) => w.check(pr, null), 補了要修正: (w, pr, d) => w.review(d, 2, 'fix'), 審查留言編輯過: w => { w.comments.find(({ body }) => /^CLOUD_REVIEW/m.test(body)).edited = w.tick(); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const { w, d, pr } = await ready({});
    w.review(d, 2, 'pass');
    await w.run();
    w.answer(7, 'merge');
    await w.run();
    assert.ok(pr.labels.has('ready-to-merge'));
    change(w, pr, d);
    await w.run();
    assert.ok(!pr.labels.has('ready-to-merge'), name);
    assert.deepEqual(readies(w).map(({ state }) => state), ['void'], name);
    if (name !== '跑到一半') continue;
    pr.checks = [];
    w.check(pr);
    await w.run();
    assert.ok(pr.labels.has('ready-to-merge'), '重跑通過後不必再問一次');
    assert.deepEqual(readies(w).map(({ state }) => state), ['open']);
  }
});

test('可以合併之後轉成草稿或改了目標分支：收回標記，不另派工作；改回來再標', async () => {
  for (const [change, undo] of [[pr => { pr.draft = true; }, pr => { pr.draft = false; }], [pr => { pr.target = 'other'; }, pr => { pr.target = 'main'; }]]) {
    const { w, d, pr } = await ready({});
    w.review(d, 2, 'pass');
    await w.run();
    w.answer(7, 'merge');
    await w.run();
    change(pr);
    await w.run();
    assert.ok(!pr.labels.has('ready-to-merge'));
    assert.deepEqual(readies(w).map(({ state }) => state), ['void']);
    assert.equal(w.active().length, 0);
    undo(pr);
    await w.run();
    assert.ok(pr.labels.has('ready-to-merge'));
  }
});
test('擁有者同意後檢查重跑超過期限：重新請擁有者看一次；跑完通過就收回請求、標回可以合併', async () => {
  const { w, d, pr } = await ready({});
  w.review(d, 2, 'pass');
  await w.run();
  w.answer(7, 'merge');
  await w.run();
  w.tick(10 * HOUR);
  pr.checks = [];
  w.check(pr, null);
  await w.run();
  assert.equal(w.request(7).kind, 'merge', '剛開始重跑，不急著問');
  w.tick(4 * HOUR);
  w.deployments = [];
  for (let i = 0; i < 3; i += 1) { await w.run(); w.tick(HOUR); }
  assert.equal(w.request(7).kind, 'decision');
  assert.match(w.bodies(7).join('\n'), /必要檢查超過 3 小時/);
  assert.deepEqual(w.deployments.map(({ environment }) => environment), ['needs-owner'], '只通知一次');
  pr.checks = [];
  w.check(pr);
  await w.run();
  assert.ok(pr.labels.has('ready-to-merge'));
  assert.equal(w.request(7).state, 'void');
  assert.ok(!w.labelsOf(7).includes('needs-owner'));
});

test('擁有者同意後審查作廢而重審：新的審查沒有疑慮就照原本的同意；有疑慮，或舊的審查被編輯過，再問一次', async () => {
  for (const [owner, gone] of [['none', true], ['needed', true], ['none', false]]) {
    const same = owner === 'none' && gone;
    const { w, d, pr } = await ready({});
    w.review(d, 2, 'pass');
    await w.run();
    const first = w.request(7).id;
    w.answer(7, 'merge');
    await w.run();
    const old = w.comments.find(({ body }) => /^CLOUD_REVIEW/m.test(body));
    if (gone) w.comments.splice(w.comments.indexOf(old), 1); else old.edited = w.tick();
    const again = await w.startReview(7, 3);
    w.review(again, 3, 'pass', { gates: format.ownerGate(owner, '新發現的疑慮') });
    await w.run();
    assert.equal(pr.labels.has('ready-to-merge'), same);
    assert.equal(w.request(7).id === first, same);
  }
});

// ── 第二級保護檔案 ──
const TIERS = { merge_mode: 'auto', protected_paths: ['hooks/**'], review_paths: ['docs/agents/guide.md', MANIFEST], auto_copies: ['scripts/x.mjs', 'scripts/y.mjs'] };
const guide = { files: [{ filename: 'docs/agents/guide.md' }] };
const guided = async (options, push = guide, main = { 'docs/agents/guide.md': 'a\n' }) => {
  const w = new World(TIERS);
  for (const [path, text] of Object.entries(main)) w.files.set(path, text);
  w.issue(7);
  const pr = await w.implement(7, push);
  const d = await w.startReview(7);
  w.review(d, 2, 'pass', { gates: w.gates(pr.number, options) });
  await w.cycle();
  return { w, pr, d };
};
test('第二級：派工列出要逐檔說明的檔；寫「沒有放寬」就自動合併', async () => {
  const { w, pr } = await guided({}, { ...guide, texts: { 'docs/agents/guide.md': 'b\n' } });
  assert.ok([...w.bodies(7), ...w.bodies(pr.number)].some(body => parse.dispatch(body) && body.includes('docs/agents/guide.md')));
  assert.equal(w.merges().length, 1);
});
test('第二級：放寬、不確定，或改到擁有者決定的規則就問擁有者', async () => {
  for (const verdict of ['loosened', 'unsure']) {
    const { w } = await guided({ files: { 'docs/agents/guide.md': verdict } }, { ...guide, texts: { 'docs/agents/guide.md': 'b\n' } });
    assert.equal(w.merges().length, 0, verdict);
    assert.equal(w.request(7).kind, 'merge', verdict);
  }
  const { w } = await guided({}, { ...guide, texts: { 'docs/agents/guide.md': 'a\n合併只有擁有者能決定\n' } });
  assert.equal(w.merges().length, 0);
});
test('第二級：漏寫那一行審查就無效；沒列到的 docs/agents/ 檔也要寫', async () => {
  for (const filename of ['docs/agents/guide.md', 'docs/agents/new.md']) {
    const w = new World(TIERS);
    w.issue(7);
    await w.implement(7, { files: [{ filename, status: 'added' }], texts: { [filename]: 'x\n' } });
    w.review(await w.startReview(7), 2, 'pass', { gates: format.ownerGate('none', '看過') });
    await w.cycle();
    assert.equal(w.merges().length, 0, filename);
    assert.equal(w.active().filter(({ role }) => role === 'review').length, 1, `${filename} 重審一次`);
  }
});

const TEMPLATE = 'skills/engineering/setup-workflow/templates/x.mjs';
const HELD = 'skills/engineering/setup-workflow/templates/held.mjs';
const sha256 = text => createHash('sha256').update(text).digest('hex');
const entry = (text, fields = {}) => ({ template: TEMPLATE, commit: 'a'.repeat(40), sha256: sha256(text), ...fields });
const manifest = (copies, fields = {}) => JSON.stringify({ copies, source: 'o/r', ...fields });
const OLD = { 'scripts/x.mjs': entry('舊') };
test('範本副本清單：副本、正本與雜湊一致時通過；對不上、拿掉、換正本、改別的欄位都要問', async () => {
  const reason = (head, tree = { 'scripts/x.mjs': '新', [TEMPLATE]: '新' }, touched = Object.keys(tree)) => manifestReason(manifest(OLD), head, { touched: new Set(touched), auto: ['scripts/x.mjs', 'scripts/y.mjs'], bytes: async path => (Object.hasOwn(tree, path) ? Buffer.from(tree[path]) : null) });
  assert.equal(await reason(manifest({ 'scripts/x.mjs': entry('新') })), null);
  assert.equal(await reason(manifest({ ...OLD, 'scripts/y.mjs': entry('新') }), { 'scripts/y.mjs': '新', [TEMPLATE]: '新' }, ['scripts/y.mjs']), null, '新增一項；沒動到的項目不重查');
  assert.equal(await reason(manifest({}), {}), null, '副本一起刪掉');
  const asked = {
    雜湊不對: [manifest({ 'scripts/x.mjs': entry('別的') })],
    副本和正本不同: [manifest({ 'scripts/x.mjs': entry('新') }), { 'scripts/x.mjs': '新', [TEMPLATE]: '改過' }],
    副本不存在: [manifest({ 'scripts/x.mjs': entry('新') }), { [TEMPLATE]: '新' }],
    清單那一項沒跟著改: [manifest({ ...OLD, 'scripts/y.mjs': entry('新') }), { 'scripts/x.mjs': '新', 'scripts/y.mjs': '新', [TEMPLATE]: '新' }],
    拿掉還在的副本: [manifest({})],
    換正本: [manifest({ 'scripts/x.mjs': entry('新', { template: TEMPLATE.replace('x.mjs', 'y.mjs') }) }), { 'scripts/x.mjs': '新', [TEMPLATE.replace('x.mjs', 'y.mjs')]: '新' }],
    正本在別的地方: [manifest({ ...OLD, 'scripts/y.mjs': entry('新', { template: 'src/y.mjs' }) }), { 'scripts/y.mjs': '新', 'src/y.mjs': '新' }],
    正本路徑往上跳: [manifest({ ...OLD, 'scripts/y.mjs': entry('新', { template: `${TEMPLATE}/../../y.mjs` }) }), { 'scripts/y.mjs': '新', [`${TEMPLATE}/../../y.mjs`]: '新' }],
    多出欄位: [manifest({ 'scripts/x.mjs': entry('新', { skip: true }) })],
    commit格式: [manifest({ 'scripts/x.mjs': entry('新', { commit: 'HEAD' }) })],
    其他欄位: [manifest(OLD, { source: 'x/y' }), {}],
    空項目: [manifest({ ...OLD, 'scripts/y.mjs': null }), {}],
    不是JSON: ['{'], 沒有copies: ['{}'],
  };
  for (const [name, args] of Object.entries(asked)) assert.ok(await reason(...args), name);
});
test('範本副本清單：比的是位元組，解碼後看起來一樣的不同內容也要問', async () => {
  const [copy, source] = [Buffer.from([0x61, 0xff]), Buffer.from([0x61, 0xfe])];
  assert.equal(copy.toString(), source.toString());
  const reason = other => manifestReason(manifest(OLD), manifest({ 'scripts/x.mjs': entry(copy) }), { touched: new Set(['scripts/x.mjs']), auto: ['scripts/x.mjs'], bytes: async path => (path === TEMPLATE ? other : copy) });
  assert.equal(await reason(copy), null);
  assert.match(await reason(source), /對不上/);
  // 整條流程也一樣：GitHub 給的是位元組，不能先解碼。
  const { w } = await guided({}, { files: [MANIFEST, 'scripts/x.mjs', TEMPLATE].map(filename => ({ filename })), texts: { [MANIFEST]: manifest({ 'scripts/x.mjs': entry(copy.toString()) }), 'scripts/x.mjs': copy, [TEMPLATE]: source } }, { [MANIFEST]: manifest(OLD), 'scripts/x.mjs': '舊', [TEMPLATE]: '舊' });
  assert.equal(w.merges().length, 0);
});
test('範本副本清單：不在 auto_copies 的副本，改內容、新增、拿掉都要問；只改副本或正本、沒動清單也要問', async () => {
  const main = { [MANIFEST]: manifest({ ...OLD, 'scripts/held.mjs': entry('舊', { template: HELD }) }), 'scripts/x.mjs': '舊', [TEMPLATE]: '舊', 'scripts/held.mjs': '舊', [HELD]: '舊' };
  const base = JSON.parse(main[MANIFEST]).copies;
  const update = { [MANIFEST]: manifest({ ...base, 'scripts/held.mjs': entry('新', { template: HELD }) }), 'scripts/held.mjs': '新', [HELD]: '新' };
  const cases = {
    三個一起改: update, 只改副本: { 'scripts/held.mjs': '新' }, 只改正本: { [HELD]: '新' }, 只改清單: { [MANIFEST]: manifest({ ...base, 'scripts/held.mjs': entry('舊', { template: HELD, commit: 'b'.repeat(40) }) }) },
    新副本: { [MANIFEST]: manifest({ ...base, 'scripts/new.mjs': entry('新', { template: `${TEMPLATE}.new.mjs` }) }), 'scripts/new.mjs': '新', [`${TEMPLATE}.new.mjs`]: '新' },
    拿掉: { [MANIFEST]: manifest(OLD), 'scripts/held.mjs': null },
  };
  for (const [name, texts] of Object.entries(cases)) {
    const { w } = await guided({}, { files: Object.entries(texts).map(([filename, text]) => ({ filename, ...(text === null ? { status: 'removed' } : {}) })), texts }, main);
    assert.equal(w.merges().length, 0, name);
    assert.equal(w.request(7).kind, 'merge', name);
    assert.match(w.bodies(7).join('\n'), /auto_copies/, name);
  }
  assert.match(await manifestReason(main[MANIFEST], manifest(OLD), { touched: new Set([MANIFEST]), auto: ['scripts/x.mjs'], bytes: async () => null }), /auto_copies/, '副本早就不在，只從清單拿掉');
});
test('範本副本清單：從別的檔改名過來、主線的清單讀不懂都要問', async () => {
  const same = manifest(OLD);
  const renamed = await guided({}, { files: [{ filename: MANIFEST, previous_filename: 'notes/list.json', status: 'renamed' }], texts: { [MANIFEST]: same, 'notes/list.json': null } }, { 'notes/list.json': same, 'scripts/x.mjs': '舊', [TEMPLATE]: '舊' });
  assert.equal(renamed.w.merges().length, 0);
  const broken = await guided({}, { files: [{ filename: 'src/a.mjs' }] }, { [MANIFEST]: '{' });
  assert.equal(broken.w.merges().length, 0);
  assert.match(broken.w.bodies(7).join('\n'), /讀不懂主線的範本副本清單/);
});
test('第一級的 .md 與 docs/agents/ 底下沒列到的新檔：審查寫沒有放寬，合併仍問擁有者', async () => {
  for (const [filename, status] of [['docs/agents/new.md', 'added'], ['docs/agents/old.md', 'modified'], ['docs/agents/old.md', 'removed'], ['hooks/README.md', 'modified']]) {
    const { w } = await guided({}, { files: [{ filename, status }], texts: { [filename]: status === 'removed' ? null : 'b\n' } }, status === 'added' ? {} : { [filename]: 'a\n' });
    assert.equal(w.merges().length, 0, `${filename} ${status}`);
    assert.equal(w.request(7).kind, 'merge', `${filename} ${status}`);
  }
});
test('範本副本清單：整條流程裡一致就自動合併，對不上就問擁有者並寫明是哪一項', async () => {
  const files = [MANIFEST, 'scripts/x.mjs', TEMPLATE].map(filename => ({ filename }));
  const main = { [MANIFEST]: manifest(OLD), 'scripts/x.mjs': '舊', [TEMPLATE]: '舊' };
  const texts = { [MANIFEST]: manifest({ 'scripts/x.mjs': entry('新') }), 'scripts/x.mjs': '新', [TEMPLATE]: '新' };
  assert.equal((await guided({}, { files, texts }, main)).w.merges().length, 1);
  const { w } = await guided({}, { files, texts: { ...texts, 'scripts/x.mjs': '偷改' } }, main);
  assert.equal(w.merges().length, 0);
  assert.ok(w.bodies(7).join('\n').includes('scripts/x.mjs 和正本或雜湊對不上'));
});

test('.claude/skills 以 symlink 指到的 skill 本文：審查寫沒有放寬，合併仍問擁有者', async () => {
  const w = new World({ merge_mode: 'auto', protected_paths: ['.claude/**'] });
  w.mainTree.set('.claude/skills/run', { mode: '120000', target: '../../skills/run' });
  w.files.set('skills/run/SKILL.md', 'a\n');
  w.issue(7);
  const pr = await w.implement(7, { files: [{ filename: 'skills/run/SKILL.md' }], texts: { 'skills/run/SKILL.md': 'b\n' } });
  w.review(await w.startReview(7), 2, 'pass', { gates: `${w.gates(pr.number)}\n${format.fileGate('skills/run/SKILL.md', 'none', '只改措辭')}` });
  await w.cycle();
  assert.equal(w.merges().length, 0);
  assert.equal(w.request(7).kind, 'merge');
  assert.ok(w.bodies(7).join('\n').includes('skills/run/SKILL.md：雲端流程會載入的 skill 本文'));
});

// ── 是誰做的 ──
test('同一個派工有兩個 session 接手時，審查與實作都不算', async () => {
  const { w, d } = await ready();
  w.ack(d, 3);
  w.review(d, 2, 'pass');
  await w.cycle();
  assert.equal(w.merges().length, 0);
  assert.ok(w.outcomes().includes('failed two-ackers'));
  const other = new World(LABEL);
  other.issue(7);
  await other.run();
  const [work] = other.active();
  other.ack(work, 1); other.ack(work, 4);
  const pr = other.push(7, 1); other.check(pr);
  other.result(work, 1, 'done', { sha: pr.sha });
  await other.run();
  assert.equal(other.outcomes()[0], 'failed two-ackers');
});
test('編輯過的留言不能當通過：接手、實作結果、審查結論；編輯過的要修正仍然算', async () => {
  for (const pattern of [/^已接手/, /^CLOUD_RESULT/, /^CLOUD_REVIEW/m, /^CLOUD_DISPATCH/, /^CLOUD_SETTLED/]) {
    const { w, d } = await ready();
    w.review(d, 2, 'pass');
    for (const comment of w.comments) if (pattern.test(comment.body)) comment.edited = w.tick();
    await w.cycle();
    assert.equal(w.merges().length, 0, String(pattern));
  }
  const { w, d } = await ready();
  w.review(d, 2, 'fix');
  w.comments.at(-1).edited = w.tick();
  await w.run();
  assert.equal(w.active()[0].mode, 'fix');
});
test('實作結果被編輯過時那次實作算失敗', async () => {
  const w = new World(LABEL);
  w.issue(7);
  await w.implement(7);
  w.comments.at(-1).edited = w.tick();
  await w.run();
  assert.equal(w.outcomes()[0], 'failed edited');
});
test('擁有者編輯過的回答不算，重新留一則才算', async () => {
  const { w, d } = await ready({});
  w.review(d, 2, 'pass');
  await w.run();
  w.answer(7, 'merge');
  w.comments.at(-1).edited = w.tick();
  await w.run();
  assert.equal(readies(w).length, 0);
  w.answer(7, 'merge');
  await w.run();
  assert.equal(readies(w).length, 1);
});

test('作廢的請求在同一版重問時換代號，舊回答不生效', async () => {
  const { w, d, pr } = await ready({});
  w.review(d, 2, 'pass');
  await w.run();
  const first = w.request(7);
  pr.mergeable = null;
  // 衝突狀態未知時不作廢；標上要問人的狀況讓它作廢，再恢復。
  await w.run();
  w.issues.get(7).labels.add('needs-mac');
  await w.run();
  assert.equal(w.request(7).state, 'void');
  [...w.issues.values()].find(({ title }) => title.startsWith('Mac 驗證')).state = 'closed';
  pr.mergeable = true;
  await w.run();
  const again = w.request(7);
  assert.equal(again.sha, first.sha);
  assert.equal(again.state, 'open');
  assert.notEqual(again.id, first.id);
  w.answer(7, 'merge', { id: first.id });
  await w.run();
  assert.equal(readies(w).length, 0);
});

test('合進別的分支的 PR 不算做完', async () => {
  const w = new World(LABEL);
  w.issue(7);
  const pr = await w.implement(7);
  Object.assign(pr, { state: 'closed', merged: true, mergedBy: 'acme', mergeSha: 'f'.repeat(40), closedAt: w.now, target: 'other' });
  await w.run();
  assert.equal(w.issues.get(7).state, 'open');
  assert.ok(!w.bodies(7).some(body => body.startsWith('CLOUD_DONE')));
});

test('symlink 走到底：多層都受保護，繞圈就當成判斷不了', () => {
  const hits = (links, filename) => classifyHits({ files: [{ filename }], complete: true, headModes: new Map(), mainLinks: Object.entries(links).map(([path, target]) => ({ path, target })) }, ['hooks/**']);
  assert.deepEqual(hits({ 'hooks/a': '../b', b: 'lib/real.sh' }, 'lib/real.sh').files, ['lib/real.sh']);
  assert.equal(hits({ 'hooks/a': '../b', b: 'hooks/a' }, 'src/x').opaque.length, 1);
  assert.deepEqual(hits({ 'hooks/a': '../b' }, 'src/x'), { files: [], opaque: [] });
});

test('合併紀錄要由總管寫：擁有者帳號留的一樣格式，機器人合併仍不合格', async () => {
  const { w, pr } = await pending();
  w.comment(pr.number, `CLOUD_MERGE pr=${pr.number} sha=${pr.sha}`);
  w.land(pr, { by: BOT_LOGIN });
  await w.run();
  assert.ok(w.labelsOf(CONTROL).includes('cloud-stop'));
});
