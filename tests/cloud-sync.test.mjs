// 雲端流程的檔案同步：本 repo 的副本沒有走樣、來源跟得上 pin 與 overlay，以及 cloud-sync 對別的 repo 的行為。
// 不重建上游 skill 來比對：CI 用 --upstream 時上游是最新版，和 pin 不同是正常的。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './helpers/real-tmpdir.mjs';
import { MANIFEST, digest, drift } from '../scripts/cloud/check-sync.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST), 'utf8'));
const temp = mkdtempSync(join(realTmpdir(), 'cloud-sync-test-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const node = (...args) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
const lines = result => result.stdout.trim().split('\n');

test('本 repo 的 .claude/skills 和清單相同', () => assert.deepEqual(drift(ROOT, manifest), [], '重跑 node scripts/cloud-sync.mjs .'));

test('本 repo 的 skill 副本來自現在的 pin 與 overlay', () => {
  const pin = file => readFileSync(join(ROOT, file), 'utf8').match(/^# pin: *([0-9a-f]{40})/m)?.[1];
  const pins = [pin('matt-skills.txt'), pin('pstack-skills.txt')];
  for (const sha of Object.values(manifest.source)) assert.ok(pins.includes(sha), `${sha} 不是現在的 pin：重跑 node scripts/cloud-sync.mjs .`);
  for (const dir of manifest.managed) {
    const name = dir.split('/').at(-1);
    const patch = join(ROOT, 'overlays', `${name}.patch`);
    assert.equal(manifest.overlays[name], existsSync(patch) ? digest(patch) : undefined, `overlays/${name}.patch 改過：重跑 node scripts/cloud-sync.mjs .`);
  }
});

test('同步到別的 repo：檔案齊全、重跑沿用 --signal、走樣抓得到、別人的 skill 不覆寫', () => {
  const target = join(temp, 'target');
  mkdirSync(target);
  spawnSync('git', ['init', '-q', target]);
  const config = fields => { mkdirSync(join(target, '.github'), { recursive: true }); writeFileSync(join(target, '.github/cloud-flow.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(ROOT, '.github/cloud-flow.json'), 'utf8')), coordinator: 'actions', checks_mode: 'github', ...fields })); };
  const first = node('scripts/cloud-sync.mjs', target, '--signal', 'My checks');
  assert.equal(first.status, 0, first.stderr);
  assert.match(lines(first)[0], /^SYNCED \d+ /);
  assert.equal(lines(first).filter(line => line.startsWith('NEXT ')).length, 3, '沒有流程檔、沒有設定檔、沒掛 hook 各提醒一次');
  assert.ok(!existsSync(join(target, '.github')), '沒打開時不產生流程檔');
  config({ enabled: true });
  assert.equal(node('scripts/cloud-sync.mjs', target).status, 0);
  const flow = () => readFileSync(join(target, '.github/workflows/cloud-coordinator.yml'), 'utf8');
  assert.match(flow(), /^ {4}workflows: \[Cloud PR signal, My checks\]$/m);
  for (const path of ['.github/workflows/cloud-coordinator.yml', '.github/workflows/cloud-pr-signal.yml', '.github/workflows/cloud-check-status.yml', 'scripts/cloud/coordinator.mjs', 'scripts/cloud/roles/work.md', '.claude/skills/issue-run/SKILL.md', '.claude/skills/code-review/SKILL.md', '.claude/cloud-skills-LICENSE.txt']) assert.ok(existsSync(join(target, path)), path);

  // 使用端 2026-12-26 回報：issue-run/ADAPTER.md 指到沒同步的 setup-workflow、issue-pilot，目標的連結檢查會失敗。
  const links = spawnSync(process.execPath, [join(ROOT, 'skills/engineering/setup-workflow/templates/check-markdown-links.mjs')], { cwd: target, encoding: 'utf8' });
  assert.equal(links.status, 0, links.stderr);
  const adapter = readFileSync(join(target, '.claude/skills/issue-run/ADAPTER.md'), 'utf8');
  assert.match(adapter, /\]\(https:\/\/github\.com\/ron03wlb\/ron-skills\/blob\/main\/skills\/engineering\/issue-pilot\/PILOT-STORE\.md#canonical-scripts\)/);
  assert.match(adapter, /\]\(PILOT-TEMPLATE\.md\)/, '同步過去的檔照樣用相對連結');

  const check = () => spawnSync(process.execPath, ['scripts/cloud/check-sync.mjs'], { cwd: target, encoding: 'utf8' });
  assert.match(check().stdout, /^CLOUD_SYNC_OK \d+$/m);
  appendFileSync(join(target, 'scripts/cloud/verify.mjs'), '// x\n');
  rmSync(join(target, 'scripts/cloud/roles/review.md'));
  writeFileSync(join(target, '.claude/skills/issue-run/多的.md'), 'x');
  const bad = check();
  assert.equal(bad.status, 1);
  assert.deepEqual(lines(bad).sort(), ['CLOUD_SYNC_DRIFT changed scripts/cloud/verify.mjs', 'CLOUD_SYNC_DRIFT extra .claude/skills/issue-run/多的.md', 'CLOUD_SYNC_DRIFT missing scripts/cloud/roles/review.md']);

  assert.equal(node('scripts/cloud-sync.mjs', target).status, 0);
  assert.equal(check().status, 0, '重跑就修好');
  assert.match(flow(), /\[Cloud PR signal, My checks\]/);

  for (const fields of [{ enabled: false }, { enabled: true, coordinator: 'cloud', checks_mode: 'reviewer' }]) {
    config(fields);
    assert.match(check().stdout, /^CLOUD_SYNC_DRIFT workflows .*重跑/m, '改了設定沒重跑');
    assert.equal(node('scripts/cloud-sync.mjs', target).status, 0);
    assert.deepEqual(readdirSync(join(target, '.github/workflows')), [], '不會白開機器');
    assert.equal(check().status, 0);
    config({ enabled: true });
    assert.equal(check().status, 1, '打開了卻沒有流程檔');
    assert.equal(node('scripts/cloud-sync.mjs', target).status, 0);
    assert.match(flow(), /My checks/);
  }

  const other = join(temp, 'other');
  spawnSync('git', ['init', '-q', other]);
  mkdirSync(join(other, '.claude/skills/tdd'), { recursive: true });
  const stop = node('scripts/cloud-sync.mjs', other);
  assert.deepEqual([stop.status, stop.stdout.trim()], [4, 'STOP foreign-skill .claude/skills/tdd']);
  assert.deepEqual(readdirSync(other).sort(), ['.claude', '.git'], '什麼都沒寫');
});

test('用法錯誤 exit 2，流程名稱有特殊字元時拒絕', () => {
  assert.equal(node('scripts/cloud-sync.mjs').status, 2);
  assert.equal(node('scripts/cloud-sync.mjs', temp, '--signal', 'a, b]').status, 1);
});

test('setup-workflow 的偵測不把複製來的 triage 當成專案自訂的分級，專案自己的照樣列出', () => {
  const repo = join(temp, 'detect');
  mkdirSync(repo);
  spawnSync('git', ['init', '-q', repo]);
  for (const name of ['triage', 'my-triage']) {
    mkdirSync(join(repo, '.claude/skills', name), { recursive: true });
    writeFileSync(join(repo, '.claude/skills', name, 'SKILL.md'), 'x');
  }
  const evidence = () => {
    spawnSync('git', ['-C', repo, 'add', '-A']);
    const result = node('skills/engineering/setup-workflow/scripts/detect.mjs', repo, '--json');
    return JSON.parse(result.stdout).extensions.customTriage.evidence.sort();
  };
  assert.deepEqual(evidence(), ['.claude/skills/my-triage', '.claude/skills/triage']);
  writeFileSync(join(repo, MANIFEST), JSON.stringify({ managed: ['.claude/skills/triage'], files: {} }));
  assert.deepEqual(evidence(), ['.claude/skills/my-triage']);
});
