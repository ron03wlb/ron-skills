// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./run-detached.mjs', import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(realTmpdir(), 'run-detached-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => spawnSync('node', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
  const read = name => (existsSync(join(dir, `run-${name}.out`)) ? readFileSync(join(dir, `run-${name}.out`), 'utf8') : '');
  const ended = async name => {
    for (let i = 0; i < 400 && !/^EXIT /m.test(read(name)); i++) await sleep(50);
    return read(name);
  };
  return { dir, run, read, ended };
}

test('立刻返回、輸出檔收到 stdout 與 stderr，最後一行是 EXIT <code>', async t => {
  const f = fixture(t);
  const result = f.run('--name', 'check', '--dir', f.dir, '--', 'sh', '-c', 'echo out; echo err >&2; printf tail; exit 3');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^DETACHED check pid=\\d+ out=${f.dir}/run-check\\.out\\n$`));
  assert.equal(await f.ended('check'), 'out\nerr\ntail\nEXIT 3\n');
});

// #1055：外層 shell 被收掉後，`bin/check && land` 的後半段沒人跑。
test('呼叫端的整個程序群組被 SIGTERM 後，指令照樣跑完後半段', async t => {
  const f = fixture(t);
  const shell = spawn(...noDesktop('sh', ['-c', `node '${SCRIPT}' --name land --dir '${f.dir}' -- sh -c 'sleep 2; echo landed'; sleep 60`]), { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => shell.kill());
  let out = '';
  shell.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  for (let i = 0; i < 400 && !out.includes('DETACHED'); i++) await sleep(25);
  assert.match(out, /^DETACHED land /);
  process.kill(-shell.pid, 'SIGTERM');
  assert.equal(await f.ended('land'), 'landed\nEXIT 0\n');
});

test('同名的還在跑時 STOP running、不啟動第二次；結束後可以再跑，輸出重新開始', async t => {
  const f = fixture(t);
  const pid = f.run('--name', 'x', '--dir', f.dir, '--', 'sleep', '30').stdout.match(/pid=(\d+)/)[1];
  const again = f.run('--name', 'x', '--dir', f.dir, '--', 'echo', 'second');
  assert.equal(again.stdout, `STOP running x pid=${pid}\n`);
  assert.equal(again.status, 4);
  process.kill(-Number(pid), 'SIGKILL');
  for (let i = 0; i < 100 && spawnSync('kill', ['-0', pid]).status === 0; i++) await sleep(50);
  assert.equal(f.run('--name', 'x', '--dir', f.dir, '--', 'echo', 'second').status, 0);
  assert.equal(await f.ended('x'), 'second\nEXIT 0\n');
});

test('找不到指令記 EXIT 127；用法錯誤 exit 2、不寫檔', async t => {
  const f = fixture(t);
  f.run('--name', 'gone', '--dir', f.dir, '--', 'no-such-command-1055');
  assert.match(await f.ended('gone'), /ENOENT\nEXIT 127\n$/);
  for (const args of [[], ['--name', 'a'], ['--name', 'a', '--'], ['--name', 'a/b', '--', 'true'], ['--', 'true'], ['--name', '--', 'true'], ['--nope', 'a', '--', 'true']]) {
    const result = f.run(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /^用法/);
  }
  assert.equal(existsSync(join(f.dir, 'run-a.out')), false);
});
