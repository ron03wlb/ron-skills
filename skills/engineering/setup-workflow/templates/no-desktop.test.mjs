// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 這裡會真的叫到 `open`：每個測試先用只印用法的 `-h` 證明保護有效，才試會開視窗的寫法；證明不了就停在那裡。
import { test } from 'node:test';
import './test/isolate-git-env.mjs';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './test/real-tmpdir.mjs';

const script = fileURLToPath(new URL('./no-desktop.sh', import.meta.url));
const dir = mkdtempSync(join(realTmpdir(), 'no-desktop-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const mac = process.platform === 'darwin';
const macOnly = !mac && '只有 macOS 用 sandbox-exec';
const run = (args, options = {}) => spawnSync('/bin/bash', [script, ...args], { encoding: 'utf8', cwd: dir, ...options });
const shell = (command, options) => run(['--', 'bash', '-c', command], options);

/** 無害的呼叫先證明擋得住；擋不住就丟錯，後面會開視窗的指令不會執行。 */
const provenBlocked = (options) => {
  for (const command of ['open -h', ...(mac ? ['/usr/bin/open -h'] : [])]) {
    const result = shell(command, options);
    assert.equal(result.status, 126, `保護無效，${command} 沒有被擋：${result.stdout}${result.stderr}`);
  }
};

test('open f 與 /usr/bin/open f 都開不了視窗', () => {
  provenBlocked();
  writeFileSync(join(dir, 'f'), 'x\n');
  writeFileSync(join(dir, 'f.command'), 'touch ran\n', { mode: 0o755 });
  for (const command of ['open f', 'open f.command', 'open -a Terminal f', ...(mac ? ['/usr/bin/open f', '/usr/bin/open f.command'] : [])]) {
    assert.equal(shell(command).status, 126, command);
  }
  assert.equal(existsSync(join(dir, 'ran')), false);
});

test('其他桌面程式依名稱擋下', () => {
  provenBlocked();
  for (const name of ['osascript', 'say', 'qlmanage', 'launchctl', 'screencapture', 'automator', 'shortcuts', 'afplay']) assert.equal(shell(`${name} -h`).status, 126, name);
});

test('繞過 PATH 的寫法也擋得住', { skip: macOnly }, () => {
  provenBlocked();
  for (const command of ['command -p open -h', 'env -i /usr/bin/open -h', 'bash -lc "/usr/bin/open -h"', 'cp /usr/bin/open copied && ./copied -h', '/bin/launchctl help', '/usr/bin/osascript -h', '/usr/bin/say -h', '/usr/bin/qlmanage -h', '/usr/sbin/screencapture -h']) {
    // 複製那條停在讀不到，cp 自己的 exit code 是 1
    assert.equal(shell(command).status, command.startsWith('cp ') ? 1 : 126, command);
  }
  assert.equal(spawnSync(join(dir, 'copied'), ['-h']).status, null, '複製出來的檔能執行');
});

const noPython = spawnSync('python3', ['-c', '']).status !== 0;
test('Python 測試開的子行程也受保護', { skip: noPython && 'python3 不能用' }, () => {
  provenBlocked();
  const target = mac ? '/usr/bin/open -h' : 'open -h';
  const { status, stdout } = run(['--', 'python3', '-c', `import subprocess; print(subprocess.run(${JSON.stringify(target)}, shell=True).returncode)`]);
  assert.equal(status, 0);
  assert.equal(stdout.trim(), '126');
});

test('指令的 stdin、stdout、stderr 與 exit code 原樣通過', () => {
  const result = shell('cat; echo err >&2; exit 7', { input: 'in\n' });
  assert.deepEqual([result.status, result.stdout, result.stderr], [7, 'in\n', 'err\n']);
  assert.equal(run(['--', 'printf', '%s|', 'a b', '', '*']).stdout, 'a b||*|');
});

test('一般程式照常：ps、git，以及 --allow-exec 目錄裡的程式', () => {
  assert.equal(shell('ps -p $$ -o pid=').status, 0);
  assert.equal(shell('git --version').status, 0);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'open'), '#!/bin/sh\necho fake "$@"\n');
  chmodSync(join(bin, 'open'), 0o755);
  assert.equal(run(['--allow-exec', bin, '--', join(bin, 'open'), 'x']).stdout, 'fake x\n');
});

test('PATH 只有假程式時保護照樣有效', () => {
  const bin = join(dir, 'only');
  mkdirSync(bin);
  const options = { env: { PATH: bin } };
  assert.equal(run(['--', '/bin/bash', '-c', mac ? '/usr/bin/open -h' : 'open -h'], options).status, 126);
  assert.equal(run(['--', '/bin/echo', 'x'], options).stdout, 'x\n');
});

test('--deny 另外擋下指定的程式', () => {
  assert.equal(run(['--deny', 'git', '--', 'bash', '-c', 'git --version']).status, 126);
});

const orca = '/Applications/Orca.app/Contents/Resources/bin/orca';
test('擋 /Applications 時 Orca 的 CLI 照常能用', { skip: !existsSync(orca) && '沒裝 Orca' }, () => {
  assert.equal(run(['--', orca, '--version']).status, 0);
});

test('已經在保護裡時不再包一層', () => {
  const inner = run(['--', '/bin/bash', script, '--', 'bash', '-c', 'echo inner; open -h']);
  assert.equal(inner.stdout, 'inner\n');
  assert.equal(inner.status, 126);
});

test('會自己啟動沙箱的指令：帶 --allow-nested 才能跑，其餘仍受保護', { skip: macOnly }, () => {
  const own = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/bin/echo', 'nested'];
  // bin/check 已經帶 --allow-nested 包在外面時，裡面這層沿用它，不帶旗標也能跑
  const outside = spawnSync('/bin/bash', ['-c', '/usr/bin/open -h']).status === 126;
  if (!outside) assert.notEqual(run(['--', ...own]).status, 0);
  assert.equal(run(['--allow-nested', '--', ...own]).stdout, 'nested\n');
  assert.equal(run(['--allow-nested', '--', 'bash', '-c', '/usr/bin/open -h']).status, 126);
});

test('保護起不來時不執行指令', { skip: macOnly }, () => {
  // 外層沙箱沒有擋 open，所以不算已受保護；系統又不准再套一層
  const outer = '(version 1)(allow default)';
  const { status, stderr } = spawnSync('/usr/bin/sandbox-exec', ['-p', outer, '/bin/bash', script, '--', 'touch', 'ran-unprotected'], { encoding: 'utf8', cwd: dir });
  assert.equal(status, 70);
  assert.match(stderr, /^NO_DESKTOP_FAILED sandbox-exec 起不來.*Operation not permitted/);
  assert.equal(existsSync(join(dir, 'ran-unprotected')), false);
});

test('PATH 上找不到指令是 127，被擋是 126', () => {
  assert.equal(run(['--', 'no-such-command-1048']).status, 127);
  assert.equal(run(['--', mac ? '/usr/bin/open' : 'open', '-h']).status, 126);
});

test('環境變數 OSTYPE 改不掉 macOS 的保護', { skip: macOnly }, () => {
  assert.equal(shell('/usr/bin/open -h', { env: { ...process.env, OSTYPE: 'linux-gnu' } }).status, 126);
});

// macOS 上也驗一次其他系統的做法：複製一份、把認 macOS 的目錄改成不存在的。只用 `-h`，擋不住也不開視窗。
const other = join(dir, 'other.sh');
writeFileSync(other, readFileSync(script, 'utf8').replace('/System/Library/CoreServices', '/no-such-directory'));
const runOther = args => spawnSync('/bin/bash', [other, ...args], { encoding: 'utf8', cwd: dir });

test('沒有 sandbox-exec 的系統用 PATH 上的假程式', () => {
  const result = runOther(['--', 'bash', '-c', 'open -h; echo "$?"; osascript -h; echo "$?"; exit 5']);
  assert.deepEqual([result.status, result.stdout], [5, '126\n126\n']);
  assert.equal(runOther(['--deny', 'git', '--', 'git', '--version']).status, 126);
  assert.equal(runOther(['--', 'git', '--version']).status, 0, '沒帶 --deny 時不受影響');
  // 名稱不和桌面程式相同：這支測試包在 bin/check 的保護裡時，外層連叫 open 的假程式都不給跑
  const made = runOther(['--deny', 'made-up', '--', 'made-up']);
  assert.deepEqual([made.status, made.stderr], [126, 'no-desktop：made-up 被擋下\n']);
  // 測試自己放的假程式優先
  const bin = join(dir, 'recorded');
  mkdirSync(bin);
  writeFileSync(join(bin, 'made-up'), '#!/bin/sh\necho recorded\n', { mode: 0o755 });
  assert.equal(runOther(['--deny', 'made-up', '--allow-exec', bin, '--', 'bash', '-c', 'made-up']).stdout, 'recorded\n');
});

for (const [name, file] of [['這個系統', script], ['沒有 sandbox-exec 的系統', other]]) {
  test(`收到 TERM、INT 時指令跟著結束：${name}`, async () => {
    for (const signal of ['SIGTERM', 'SIGINT']) {
      const child = spawn('/bin/bash', [file, '--', 'bash', '-c', 'echo $$; exec sleep 30'], { stdio: ['ignore', 'pipe', 'inherit'] });
      try {
        const pid = Number(await new Promise(done => child.stdout.once('data', chunk => done(String(chunk)))));
        assert.equal(pid, child.pid, '中間沒有多一層行程');
        const closed = new Promise(done => child.once('close', (_code, by) => done(by)));
        child.kill(signal);
        assert.equal(await closed, signal);
      } finally {
        child.kill('SIGKILL');
      }
    }
  });
}

test('用法錯誤 exit 2，不執行指令', () => {
  for (const args of [[], ['--'], ['touch', 'ran-usage'], ['--deny', 'a b', '--', 'true'], ['--deny'], ['--allow-exec', 'relative', '--', 'true'], ['--what', '--', 'true']]) {
    const { status, stderr } = run(args);
    assert.equal(status, 2, args.join(' '));
    assert.match(stderr, /^用法：/);
  }
  assert.equal(existsSync(join(dir, 'ran-usage')), false);
  assert.match(readFileSync(script, 'utf8'), /^#!\/bin\/bash\n/);
});
