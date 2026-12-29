// 總管在雲端執行時的鎖（scripts/cloud/lib/lock.mjs）：真的 git 遠端，不用假的。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LOCK_MS, LOCK_REF, Lock } from '../scripts/cloud/lib/lock.mjs';
import { scrub } from '../scripts/cloud/lib/public.mjs';
import { env, git } from './helpers/git-fixture.mjs';
import { realTmpdir } from './helpers/real-tmpdir.mjs';

const temp = mkdtempSync(join(realTmpdir(), 'cloud-lock-'));
after(() => rmSync(temp, { recursive: true, force: true }));
let count = 0;
/** 一個空的遠端和 n 個 clone。 */
const setup = n => {
  const base = join(temp, `r${count += 1}`);
  git(temp, 'init', '-q', '--bare', base);
  return { base, clones: Array.from({ length: n }, (_, i) => { const dir = `${base}-${i}`; git(temp, 'clone', '-q', base, dir); return dir; }) };
};

test('拿著時別人拿不到，放開後拿得到；全程沒有強推，歷史都在', () => {
  const { base, clones: [a, b] } = setup(2);
  const [one, two] = [a, b].map((cwd, i) => new Lock({ owner: `s${i}`, cwd, env }));
  assert.ok(one.acquire());
  assert.ok(!two.acquire());
  assert.ok(one.renew());
  one.release();
  assert.ok(two.acquire());
  two.release();
  assert.equal(git(base, 'rev-list', '--count', LOCK_REF).toString().trim(), '5');
});

test('過期可以接手；原本拿著的續期失敗，也放不掉別人的鎖', () => {
  const { clones: [a, b] } = setup(2);
  let now = 1_000_000;
  const [one, two] = [a, b].map((cwd, i) => new Lock({ owner: `s${i}`, cwd, env, now: () => now }));
  assert.ok(one.acquire());
  now += LOCK_MS - 1;
  assert.ok(!two.acquire(), '還沒過期');
  now += 1;
  assert.ok(two.acquire());
  assert.ok(!one.renew());
  one.release();
  assert.ok(two.renew(), '還是 two 的');
});

test('真的同時搶：每一輪都剛好一個拿到', async () => {
  const lib = new URL('../scripts/cloud/lib/lock.mjs', import.meta.url).href;
  for (let round = 0; round < 3; round += 1) {
    const { clones } = setup(4);
    // 第二輪起鎖已經存在而且過期，測接手時的搶。
    if (round) new Lock({ owner: 'old', cwd: clones[0], env, now: () => 0 }).acquire();
    const start = Date.now() + 1500;
    const code = `import { Lock } from ${JSON.stringify(lib)}; const lock = new Lock({ owner: 'p', cwd: process.argv[1] }); while (Date.now() < ${start}); console.log(lock.acquire());`;
    const results = await Promise.all(clones.map(dir => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir], { env, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', data => { out += data; });
      child.on('error', reject);
      child.on('close', () => resolve(out.trim()));
    })));
    assert.deepEqual(results.sort(), ['false', 'false', 'false', 'true']);
  }
});

test('推送被遠端拒絕時丟錯，不當成別人拿著鎖', () => {
  const { base, clones: [a] } = setup(1);
  mkdirSync(join(base, 'hooks'), { recursive: true });
  writeFileSync(join(base, 'hooks/pre-receive'), '#!/bin/sh\necho denied >&2\nexit 1\n', { mode: 0o755 });
  // 整句比對：git 的原始輸出帶遠端位址，不能出現在可能貼到公開 Issue 的訊息裡；原因另外留在這個 session 的紀錄。
  const notes = [];
  assert.throws(() => new Lock({ owner: 's', cwd: a, env, note: line => notes.push(line) }).acquire(), { message: '推不上 cloud/lock，試了 3 次：git push 失敗（exit 1）' });
  assert.match(notes.join('\n'), /denied/);
  assert.ok(notes.every(line => line.startsWith('git: ')));
  assert.equal(scrub(notes.join('\n')), '（git 的輸出已略過）');
});

test('遠端讀不到或鎖的內容讀不懂時丟錯，不當成拿到', () => {
  const { base, clones: [a] } = setup(1);
  git(a, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  git(a, 'push', '-q', 'origin', `HEAD:${LOCK_REF}`);
  assert.throws(() => new Lock({ owner: 's', cwd: a, env }).acquire(), /不是鎖的格式/);
  rmSync(base, { recursive: true });
  assert.throws(() => new Lock({ owner: 's', cwd: a, env, note: () => {} }).acquire(), { message: 'git ls-remote 失敗（exit 128）' });
});
