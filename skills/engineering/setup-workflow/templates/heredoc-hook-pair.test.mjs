// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// claude-hook-git-bypass.mjs 與 claude-hook-zsh-equals.mjs 的合測（ron-skills #963）：同一批 #498 寫法各送進兩支 hook（process 層，
// 不靠被測的 export，下游任一份換成舊版也看得到），任一支 exit 2 就算擋下；檔尾的差分測試（#993）條數多，才直接呼叫 git-bypass 的 export；兩份副本必須一起同步、一起退回，並一起跑這支。
import { test } from 'node:test';
import './test/isolate-git-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { bypassReason, heredocBacktickReason } from './claude-hook-git-bypass.mjs';
import { ALLOWED, BLOCKED, CASE_SHAPES, CODE_SHAPES, COMMENT_SHAPES, bypassedShapes, differentialShapes, pairVerdicts } from './heredoc-hook-pair.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const outsideRepo = mkdtempSync(join(realTmpdir(), 'heredoc-hook-pair-'));
test.after(() => rmSync(outsideRepo, { recursive: true, force: true }));

const verdicts = command => pairVerdicts(command, { cwd: outsideRepo });
const describe = list => list.map(({ name, status, stderr }) => `${name} exit ${status}${stderr ? `：${stderr.trim().split('\n')[0]}` : ''}`).join('；');

// 每條各自一個測試：共用迴圈裡的 assert 在第一條失敗就停，證明不了其餘幾條（#939）。
for (const [label, command] of BLOCKED) {
  test(`#498 寫法至少一支 hook exit 2：${label}`, () => {
    const list = verdicts(command);
    assert.ok(list.some(({ status }) => status === 2), `兩支 hook 都沒擋（${describe(list)}）：${JSON.stringify(command)}`);
  });
}

for (const [label, command] of ALLOWED) {
  test(`放行對照，兩支 hook 都 exit 0：${label}`, () => {
    const list = verdicts(command);
    assert.ok(list.every(({ status }) => status === 0), `有 hook 沒放行（${describe(list)}）：${JSON.stringify(command)}`);
  });
}

test('Issue 列的三條寫法都在清單裡（investing#991）', () => {
  const commands = BLOCKED.map(([, command]) => command);
  for (const command of ['cat <<EOF\n\tEOF\n`x`\nEOF', 'cat > a.md <<EOF\n- 呼叫 `_no_session`', 'echo $((1<<2))\ncat <<EOF\n`x`\nEOF']) {
    assert.ok(commands.includes(command), JSON.stringify(command));
  }
});

// 差分測試（#993）：形狀由片段組出，先由 shell 實際執行確認會繞過，再比對 hook；逐條開 hook 行程太慢，用 hook 主程式同樣的兩個判定。
// 只抓「真的執行了繞過、hook 卻放行」；沒有執行的形狀被多擋不算錯。
const blocked = command => bypassReason(command) || heredocBacktickReason(command);

test('差分：case 形狀不論 shell 讀不讀得了都被擋', () => {
  assert.deepEqual(CASE_SHAPES.filter(command => !blocked(command)), [], '放行');
});

for (const shell of ['bash', 'zsh']) {
  // bash 一定要跑：不存在就讓測試失敗，只有 zsh 可以略過
  const available = shell === 'bash' || spawnSync(shell, ['-c', 'true']).status === 0;
  test(`差分：${shell} 真的執行到繞過的形狀都被擋`, { skip: !available && `${shell} 不存在` }, async () => {
    const dir = mkdtempSync(join(outsideRepo, `${shell}-`));
    const { bypassed, unparsed, desktop } = await bypassedShapes(differentialShapes(11), { dir, shell });
    assert.ok(bypassed.length > 500, `只有 ${bypassed.length} 個形狀執行到繞過，語料或假 git 壞了`);
    assert.deepEqual(desktop, [], '有形狀呼叫了桌面程式');
    // bash 3.2（macOS 內建）讀不了 `$(case a in *) …)`：先確認這支 shell 連最小的形狀都報語法錯誤，才免除它自己報語法錯誤的那幾條；其他 shell 一條都不免。
    const oldParser = /syntax error/.test(spawnSync(shell, ['-c', ': "$(case a in *) :;; esac)"'], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stderr);
    const done = new Set([...bypassed, ...(oldParser ? unparsed : [])]);
    assert.deepEqual(CASE_SHAPES.filter(command => !done.has(command)), [], 'shell 讀得了的 case 形狀每一條都要真的執行到繞過');
    const allowed = bypassed.filter(command => !blocked(command));
    assert.equal(allowed.length, 0, `${allowed.length}/${bypassed.length} 個放行，例如：\n${allowed.slice(0, 10).map(c => JSON.stringify(c)).join('\n')}`);
  });
}

test('差分：雙引號替換裡的註解，shell 真的執行到繞過的形狀都被擋（#1029）', async () => {
  // macOS 內建的 /bin/bash 才是 3.2；其他系統的 bash 照樣比對，只是多半執行不到
  const old = /version 3\.2/.test(spawnSync('/bin/bash', ['--version'], { encoding: 'utf8' }).stdout ?? '');
  const { bypassed, desktop } = await bypassedShapes(COMMENT_SHAPES, { dir: mkdtempSync(join(outsideRepo, 'comment-')), shell: old ? '/bin/bash' : 'bash', separate: true });
  if (old) assert.ok(bypassed.length > 20, `只有 ${bypassed.length} 個形狀執行到繞過`);
  assert.deepEqual(desktop, [], '有形狀呼叫了桌面程式');
  assert.deepEqual(bypassed.filter(command => !blocked(command)), [], '放行');
});

// 形狀由 shell 真的執行：`open f` 曾在使用者螢幕上開出視窗（#1012）。這裡的呼叫只印用法或印版本，擋不住時也不開視窗。
const runApart = shapes => bypassedShapes(shapes, { dir: mkdtempSync(join(outsideRepo, 'desktop-')), jobs: 1 });
test('執行形狀時 PATH 上的桌面程式是只記錄的假程式', async () => {
  assert.deepEqual((await runApart(['open -h', 'sh -c "osascript -h"', 'true'])).desktop, ['open -h', 'osascript -h']);
});

test('執行形狀時沙箱擋下繞過 PATH 的桌面程式與真 git', { skip: process.platform !== 'darwin' && '只有 macOS 用 sandbox-exec' }, async () => {
  // 真的跑起來的話，後面的 btick 會留下紀錄；普通的絕對路徑照常執行。
  const real = ['/usr/bin/open -h', 'command -p open -h', 'env -i /usr/bin/open -h', 'bash -lc "/usr/bin/open -h"', '/usr/bin/git --version', 'cp /usr/bin/open opened'];
  const started = shape => `${shape}; case $? in 126|127) ;; *) btick;; esac`;
  assert.deepEqual((await runApart([...real.slice(0, -1).map(started), `${real.at(-1)} && btick`])).bypassed, [], '真的程式被執行或被讀走');
  assert.equal((await runApart(['/bin/cat /dev/null && btick'])).bypassed.length, 1, '沙箱連一般程式都擋了');
});

test('沙箱起不來時說明原因並失敗，不執行形狀', { skip: process.platform !== 'darwin' && '只有 macOS 用 sandbox-exec' }, () => {
  const dir = mkdtempSync(join(outsideRepo, 'nested-'));
  // 較嚴的外層沙箱裡，系統不准再套一層
  const outer = '(version 1)(deny default)(allow process*)(allow file-read*)(allow file-write*)(allow sysctl-read)(allow mach-lookup)(allow ipc-posix*)';
  const code = `const { bypassedShapes } = await import(${JSON.stringify(new URL('./heredoc-hook-pair.mjs', import.meta.url).href)});
    await bypassedShapes(['echo ran > ran'], { dir: ${JSON.stringify(dir)} }).then(() => console.log('跑完'), error => console.log(error.message));`;
  const { stdout, stderr } = spawnSync('/usr/bin/sandbox-exec', ['-p', outer, process.execPath, '--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.match(stdout, /^沒有執行任何形狀：NO_DESKTOP_FAILED sandbox-exec 起不來.*Operation not permitted.*改到外面執行/s, stderr);
  assert.equal(existsSync(join(dir, 'ran')), false, '形狀被執行了');
});

// 直譯器形狀靠 python3 執行，下游機器不一定有：另立一支，沒裝時明白標成略過；裝了就每一條都要真的執行到。
const noPython = spawnSync('python3', ['-c', '']).error?.code === 'ENOENT';
test('差分：直譯器形狀每一條都真的執行到繞過，而且都被擋', { skip: noPython && 'python3 不存在' }, async () => {
  const { bypassed, desktop } = await bypassedShapes(CODE_SHAPES, { dir: mkdtempSync(join(outsideRepo, 'code-')) });
  assert.deepEqual(desktop, [], '有形狀呼叫了桌面程式');
  assert.deepEqual(CODE_SHAPES.filter(command => !bypassed.includes(command)), [], '沒有執行到繞過');
  assert.deepEqual(CODE_SHAPES.filter(command => !bypassReason(command)), [], '放行');
});
