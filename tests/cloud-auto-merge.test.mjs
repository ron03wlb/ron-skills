// 自動合併（docs/cloud-flow.md 的「誰決定合併」）：合併 job、「可以合併」標籤、逐檔的放寬判定、合併前的重新核對。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOT_LOGIN } from '../scripts/cloud/lib/config.mjs';
import { decisionReason, ownerReasons, settingsReason, testReason, workflowReason } from '../scripts/cloud/lib/owner-gate.mjs';
import { classifyHits, namesOf } from '../scripts/cloud/lib/paths.mjs';
import { format, parse } from '../scripts/cloud/lib/protocol.mjs';
import { CONTROL, World, auto, session } from './helpers/fake-cloud-github.mjs';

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

/** 判斷完、送出合併之前才發生的改變：在它讀 PR 檔案之後動手。 */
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
  w.route = (method, path, ...rest) => {
    const result = real(method, path, ...rest);
    // Store.load() 最後讀的是這條分支的執行紀錄；api 模式要等審查結案後的那一次讀取。
    if (armed && path === '/actions/runs' && !w.active().length) { armed = false; change(w, pr); }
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
test('只改流程檔註解：要有主線版 verify.mjs 的檢查行才自動合併，GitHub 檢查單獨不算', async () => {
  for (const [line, merged] of [[() => undefined, 0], [(w, sha) => w.passLine('c'.repeat(40), { sha: 'c'.repeat(40) }), 0], [(w, sha) => w.passLine(sha), 1]]) {
    const { w, d, pr } = await ready(LABEL, touched);
    w.review(d, 2, 'pass', { check: line(w, pr.sha) });
    await w.cycle();
    assert.equal(w.merges().length, merged);
    if (!merged) assert.match(w.bodies(7).join('\n'), /沒有附上用主線版 verify\.mjs/);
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

test('放寬流程檔權限：審查寫沒有放寬也要問擁有者', async () => {
  const { w, d, pr } = await ready(LABEL, { ...touched, texts: { [FLOW]: 'on: pull_request\npermissions: write-all\n' } });
  w.review(d, 2, 'pass', { check: w.passLine(pr.sha) });
  await w.cycle();
  assert.equal(w.merges().length, 0);
  assert.match(w.bodies(7).join('\n'), /checks\.yml：流程檔的改動不只是/);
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
test('流程檔：只有整行註解與空行的改動不用問，其他一律問', () => {
  const block = YAML.replace('- run: npm test', '- run: |\n          cat <<X\n          # 內容\n          X\n          npm test');
  for (const [base, head] of [[YAML, YAML], [YAML, `# 說明\n${YAML}`], [YAML, YAML.replace('jobs:', '\n# 說明\njobs:')], [`# 舊\n${YAML}`, `# 新\n${YAML}`], [block, block.replace('jobs:', '# 說明\njobs:')]]) assert.equal(workflowReason(base, head), null, head);
  for (const head of [YAML.replace('permissions: {}', 'permissions: # x\n  contents: write'), YAML.replace('ubuntu-latest', 'self-hosted'), YAML.replace('      - run: npm test\n', ''), YAML.replace('npm test', 'true'), YAML.replace('npm test', 'npm test # 說明'),
    `${YAML}      - run: npm run lint\n`, YAML.replace('      - run', '      - run: echo true > bin/check\n      - run'), `${YAML}        shell: "true {0}"\n`, YAML.replace('- run: npm test', '- run:\n          npm test\n          # x\n          && true'), null]) assert.ok(workflowReason(YAML, head), head);
  assert.ok(workflowReason(null, YAML), '新增流程檔');
  assert.ok(workflowReason(block, block.replace('# 內容', '# 別的')), '多行區塊裡的 # 是內容');
  const quoted = YAML.replace('npm test', '"npm test\n          # x\n          "');
  assert.ok(workflowReason(quoted, quoted.replace('# x', '# y')), '看不懂的寫法不猜');
});
test('Claude 設定：只有排版不同才不用問，多掛 hook 也要問', () => {
  const hook = command => ({ matcher: 'Bash', hooks: [{ type: 'command', command }] });
  const text = (hooks, extra = {}) => JSON.stringify({ permissions: { allow: ['a'] }, hooks: { PreToolUse: hooks }, ...extra });
  const base = text([hook('a')]);
  assert.equal(settingsReason(base, JSON.stringify(JSON.parse(base), null, 2)), null);
  for (const head of [text([hook('a'), hook('b')]), text([]), text([hook('b')]), text([hook('a')], { permissions: { allow: ['a', 'b'] } }), text([hook('a')], { disableAllHooks: true }), 'x', null]) assert.ok(settingsReason(base, head), head);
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

test('流程檔：看不懂的 YAML 寫法不猜，會影響工具的註解也算內容', () => {
  const step = text => YAML.replace('- run: npm test', text);
  const pairs = [['- run: npm\n          - x', '- run: npm\n\n          - x'], ['- run: "a\n\n          b: c"', '- run: "a\n          b: c"'], ['- run: |\n          a\n          b: c', '- run: |\n          a\n# x\n          b: c'],
    ['- run: |\n          a\n          b: c\n      - run: z', '- run: |\n          a\n# x\n          b: c\n      - run: z'], ['- run: a # 甲', '- run: a # 乙'], ['- run: a', '# zizmor: ignore\n      - run: a'], ['- run: a', '- run: a\r'], ['- run: a\n        with: { a: b,\n          c: d }', '- run: a\n        with: { a: b,\n          # x\n          c: d }']];
  for (const [base, head] of pairs) assert.ok(workflowReason(step(base), step(head)), head);
  for (const hidden of ['\r', '\u0085', '\u2028']) assert.ok(workflowReason(YAML, `# x${hidden}permissions: write-all\n${YAML}`), '註解後面藏了一行');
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

test('決定檢查、權限或合併的每一種檔案，改了就問；一般檔與保護的 .md 不問', async () => {
  const config = { check_command: ['node', 'tools/run-checks.mjs'], protected_paths: ['docs/agents/**', 'lib/shared/**'] };
  const why = async (path, more = {}) => (await ownerReasons({ files: [{ filename: path, ...more }], opaque: [], config, read: async (p, side) => (side === 'base' ? 'a\n' : 'a\nb\n') })).length;
  for (const path of ['.github/CODEOWNERS', '.github/workflows/a.yml', 'x/action.yaml', 'action.yml', '.claude/settings.json', '.claude/settings.local.json', 'hooks/a', '.githooks/pre-commit', 'bin/check', 'tools/run-checks.mjs', 'a/check-b.py', 'a/claude-hook-b.mjs', 'lib/shared/x.mjs', 'docs/agents/x.json', 'scripts/cloud-sync.mjs', 'a/.env', 'b/secret.txt']) assert.equal(await why(path), 1, path);
  for (const path of ['src/a.mjs', 'docs/agents/a.md', 'docs/a.md', 'tests/helpers/a.mjs', 'bin/other', 'a/check-b.test.mjs']) assert.equal(await why(path), 0, path);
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
test('同一則審查寫了兩種結論：那次派工作廢重審，之後補一則乾淨的通過也不算', async () => {
  for (const order of ['before', 'after', 'only']) {
    const { w, d, pr } = await ready();
    const both = () => w.comment(pr.number, `${format.review(d.id, pr.sha, 'pass', session(2))}\n${format.review(d.id, pr.sha, 'fix', session(2))}\n${w.gates(pr.number)}`);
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
    assert.equal(w.merges().length, 1, `${order}：重審通過後才合併`);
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

test('擁有者同意後審查作廢而重審：新的審查沒有疑慮就照原本的同意，有疑慮再問一次', async () => {
  for (const owner of ['none', 'needed']) {
    const { w, d, pr } = await ready({});
    w.review(d, 2, 'pass');
    await w.run();
    const first = w.request(7).id;
    w.answer(7, 'merge');
    await w.run();
    w.comments.find(({ body }) => /^CLOUD_REVIEW/m.test(body)).edited = w.tick();
    const again = await w.startReview(7, 3);
    w.review(again, 3, 'pass', { gates: format.ownerGate(owner, '新發現的疑慮') });
    await w.run();
    assert.equal(pr.labels.has('ready-to-merge'), owner === 'none');
    assert.equal(w.request(7).id === first, owner === 'none');
  }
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
