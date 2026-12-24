// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRows } from './pilot-probe.mjs';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-gate.mjs', import.meta.url));
const GATES = [
  '# Gates',
  '',
  '| id | Issue | question | options | default | parks | opened | status |',
  '|---|---|---|---|---|---|---|---|',
  '| G1 | #10 | 要不要改 API | 1. 改；2. 不改 | 不改 | batch-10 | 2026-10-30T20:00:00+08:00 | open |',
  '',
  '## G2 #11 缺樣本',
  '- Issue：#11',
  '- question：樣本去哪拿',
  '- options：1. 補樣本；2. 改驗收',
  '- default：等樣本',
  '- parked：batch-11',
  '- opened：2026-10-30T21:00:00+08:00',
  '- resolved 2026-10-30T21:30:00+08:00 人選 2',
  '',
  '## G3 #12 手寫錯的 resolved',
  '- Issue：#12',
  '- opened：2026-10-30T22:00:00+08:00',
  '- status：resolved 2026-10-30T22:10:00+08:00 人選 1',
  '',
].join('\n');
const OPEN = ['--title', '#13 衝突', '--issue', 'batch 13（#13）', '--question', '怎麼處理衝突？', '--options', '1. 重派；2. 人解', '--default', '1. 重派', '--parked', 'batch 13 的 Stage'];
const TIME = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d[+-]\\d\\d:\\d\\d';

const checkout = (t, text = GATES) => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (text !== null) {
    mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
    writeFileSync(join(dir, '.scratch/pilot/gates.md'), text);
  }
  return dir;
};
// 測試本身可能在 Claude Code session 裡跑：繼承的 CLAUDE_CODE_SESSION_ID 會讓 open／resolve 多寫 by／resolver 欄，預設拿掉；`runAs` 指定 session。
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'CLAUDE_CODE_SESSION_ID'));
const run = (dir, ...args) => spawnSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8', env: baseEnv });
const runAs = (session, dir, ...args) => spawnSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8', env: { ...baseEnv, CLAUDE_CODE_SESSION_ID: session } });
const gates = dir => readFileSync(join(dir, '.scratch/pilot/gates.md'), 'utf8');

test('open：以下一個 G<n> 附加 `## G<n> <title>` 段落與六個欄位，印 GATE_OPENED，list 與 probe 都看得到', t => {
  const dir = checkout(t);
  const result = run(dir, 'open', ...OPEN);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'GATE_OPENED G4\n');
  const added = gates(dir).slice(GATES.length);
  assert.match(added, new RegExp(`^\\n## G4 #13 衝突\\n- Issue：batch 13（#13）\\n- question：怎麼處理衝突？\\n- options：1\\. 重派；2\\. 人解\\n- default：1\\. 重派\\n- parked：batch 13 的 Stage\\n- opened：${TIME}\\n$`));
  assert.ok(gates(dir).startsWith(GATES), '既有內容被改寫');
  assert.match(run(dir, 'list').stdout, /^GATE G4 #13 衝突$/m);
  assert.ok(openRows(join(dir, '.scratch/pilot')).includes('GATE G4 #13 衝突'));
});

test('open：沒有 gates.md 時先寫 `# Gates` 標題，編號從 G1 起', t => {
  const dir = checkout(t, null);
  const result = run(dir, 'open', ...OPEN);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'GATE_OPENED G1\n');
  assert.match(gates(dir), /^# Gates\n\n## G1 #13 衝突\n- Issue：/);
});

// #367（investing#320 等 G28）：gate 擋住的 batch 成員要記在 gate 上，probe 才不會在 gate 未解時印 STAGEABLE。
test('open --hold <n>：段落在 opened 之前多一個 `- hold：#<n>` 欄位；n 不是正整數或重複是用法錯誤', t => {
  const dir = checkout(t, null);
  const result = run(dir, 'open', ...OPEN, '--hold', '320');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'GATE_OPENED G1\n');
  assert.match(gates(dir), new RegExp(`\\n- parked：batch 13 的 Stage\\n- hold：#320\\n- opened：${TIME}\\n$`));
  for (const hold of [['--hold', '#320'], ['--hold', '0'], ['--hold', 'x'], ['--hold', '1', '--hold', '2']]) {
    const bad = checkout(t, null);
    assert.equal(run(bad, 'open', ...OPEN, ...hold).status, 2, hold.join(' '));
  }
});

test('open：編號取表格與段落中最大的 G<n> 加一，不重用', t => {
  const dir = checkout(t, `${GATES}\n## G9 舊的\n- opened：2026-10-30T23:00:00+08:00\n- resolved 2026-10-30T23:10:00+08:00 已解\n`);
  assert.equal(run(dir, 'open', ...OPEN).stdout, 'GATE_OPENED G10\n');
});

test('resolve：在該段落最後一個欄位後插入 `- resolved <time> <how>`，印 GATE_RESOLVED，probe 不再印這個 GATE', t => {
  const dir = checkout(t);
  run(dir, 'open', ...OPEN);
  const result = run(dir, 'resolve', 'G4', '--how', '使用者選 1 重派');
  assert.equal(result.status, 0, result.stderr);
  // #543：Issue 欄的號碼各印一行 ISSUE_COMMENT_NEEDED，解的人把答案寫回 Issue。
  assert.equal(result.stdout, 'ISSUE_COMMENT_NEEDED #13 G4\nGATE_RESOLVED G4\n');
  assert.match(gates(dir), new RegExp(`- opened：${TIME}\\n- resolved ${TIME} 使用者選 1 重派\\n$`));
  assert.ok(!openRows(join(dir, '.scratch/pilot')).some(line => line.startsWith('GATE G4')));
  assert.ok(!run(dir, 'list').stdout.includes('G4'));
});

test('resolve：段落中間的 gate 插在它自己的欄位之後，不動後面的段落', t => {
  const dir = checkout(t);
  run(dir, 'open', ...OPEN);
  assert.equal(run(dir, 'resolve', 'G3', '--how', '補正確的 resolved').status, 0);
  assert.match(gates(dir), new RegExp(`- status：resolved 2026-10-30T22:10:00\\+08:00 人選 1\\n- resolved ${TIME} 補正確的 resolved\\n\\n## G4 #13 衝突\\n`));
  assert.deepEqual(openRows(join(dir, '.scratch/pilot')).filter(line => line.startsWith('GATE')), ['GATE G1 #10 要不要改 API', 'GATE G4 #13 衝突']);
});

test('resolve：表格列把 status 欄換成 `resolved <time> <how>`', t => {
  const dir = checkout(t);
  assert.equal(run(dir, 'resolve', 'G1', '--how', '決定不改').stdout, 'ISSUE_COMMENT_NEEDED #10 G1\nGATE_RESOLVED G1\n');
  assert.match(gates(dir), new RegExp(`^\\| G1 \\| #10 \\| 要不要改 API \\| 1\\. 改；2\\. 不改 \\| 不改 \\| batch-10 \\| 2026-10-30T20:00:00\\+08:00 \\| resolved ${TIME} 決定不改 \\|$`, 'm'));
  assert.ok(!openRows(join(dir, '.scratch/pilot')).some(line => line.startsWith('GATE G1 ')));
});

test('resolve：段落後面接表格時，resolved 插在段落最後一個欄位之後，不接到表格後面', t => {
  const text = '# Gates\n\n## G1 段落\n- Issue：#1\n- opened：2026-10-30T20:00:00+08:00\n\n| id | Issue | question | options | default | parks | opened | status |\n|---|---|---|---|---|---|---|---|\n| G2 | #2 | q | o | d | p | 2026-10-30T20:00:00+08:00 | open |\n';
  const dir = checkout(t, text);
  assert.equal(run(dir, 'resolve', 'G1', '--how', '已解').status, 0);
  assert.match(gates(dir), new RegExp(`- opened：2026-10-30T20:00:00\\+08:00\\n- resolved ${TIME} 已解\\n\\n\\| id \\|`));
  assert.ok(gates(dir).endsWith('| open |\n'));
});

test('resolve：已 resolved 或不存在的 gate 印 STOP、exit 4、不改檔', t => {
  const dir = checkout(t);
  for (const [id, cause] of [['G2', 'resolved'], ['G7', 'missing']]) {
    const result = run(dir, 'resolve', id, '--how', '再解一次');
    assert.equal(result.status, 4, result.stderr);
    assert.equal(result.stdout, `STOP ${id} ${cause}\n`);
  }
  assert.equal(gates(dir), GATES);
});

test('list：印與 probe 相同的 GATE、GATE_MALFORMED 行；沒有 gates.md 不輸出', t => {
  const dir = checkout(t);
  const result = run(dir, 'list');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    'GATE G1 #10 要不要改 API',
    'GATE G3 #12 手寫錯的 resolved',
    'GATE_MALFORMED G3 - status：resolved 2026-10-30T22:10:00+08:00 人選 1',
    '',
  ].join('\n'));
  assert.equal(run(checkout(t, null), 'list').stdout, '');
});

// #453 第 2 項：手寫的 hold 欄解析不出號碼時 list 也印 GATE_MALFORMED（與 probe 同一份 gateLines）。
test('list：hold 欄解析不出號碼（`- hold：320`）時印 GATE_MALFORMED', t => {
  const dir = checkout(t, `${GATES}\n## G4 #320 等人決定\n- Issue：#320\n- hold：320\n- opened：2026-11-18T11:00:00+08:00\n`);
  const result = run(dir, 'list');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('GATE G4 #320 等人決定\nGATE_MALFORMED G4 - hold：320\n'), result.stdout);
});

test('用法錯誤 exit 2、不建檔：缺欄位、欄位含換行、--how 含 |、id 不是 G<n>、多餘參數', t => {
  const dir = checkout(t, null);
  for (const args of [
    ['open', ...OPEN.slice(0, -2)],
    ['open', ...OPEN.slice(0, -1), '多行\n內容'],
    ['open', ...OPEN, '--extra', 'x'],
    ['resolve', 'G1'],
    ['resolve', 'G1', '--how', 'a | b'],
    ['resolve', '1', '--how', '已解'],
    ['resolve', 'G01', '--how', '已解'],
    ['open', ...OPEN.slice(0, -1), '三個   空白'],
    ['open', ...OPEN.slice(0, 3), '--question', ...OPEN.slice(4)],
    ['open', ...OPEN, '--title', '重複'],
    ['list', 'x'],
    ['close'],
  ]) {
    assert.equal(run(dir, ...args).status, 2, args.join(' '));
  }
  assert.equal(run(dir, 'list').stdout, '');
  assert.throws(() => gates(dir));
});

// --script：Operator 用 `! bash <path>`（或 zsh）執行的 gate 腳本。本機與 CI 不一定有 zsh：bash 一定跑，有 zsh 時加跑。
const SHELLS = ['bash', ...(spawnSync('zsh', ['-c', 'true']).status === 0 ? ['zsh'] : [])];
const withScript = (t, dir, body) => {
  const file = join(dir, 'steps.sh');
  writeFileSync(file, body);
  const result = run(dir, 'open', ...OPEN, '--script', file);
  assert.equal(result.status, 0, result.stderr);
  return result;
};

test('open --script：腳本寫到 .scratch/pilot/gates/G<n>.sh，路徑記在段落的 script 欄，先印 GATE_SCRIPT 再印 GATE_OPENED', t => {
  const dir = checkout(t);
  const result = withScript(t, dir, 'step 查狀態\necho ok\n');
  assert.equal(result.stdout, 'GATE_SCRIPT .scratch/pilot/gates/G4.sh\nGATE_OPENED G4\n');
  const script = readFileSync(join(dir, '.scratch/pilot/gates/G4.sh'), 'utf8');
  assert.match(script, /^#!\/usr\/bin\/env bash\n/);
  assert.match(script, /^trap '.*停止：第 .*' ERR$/m);
  assert.ok(script.includes('step 查狀態\necho ok\n'), '步驟本體原樣保留');
  assert.match(gates(dir), /- question：怎麼處理衝突？ 執行：! bash \.scratch\/pilot\/gates\/G4\.sh\n/);
  assert.match(gates(dir), new RegExp(`- parked：batch 13 的 Stage\\n- script：\\.scratch/pilot/gates/G4\\.sh\\n- opened：${TIME}\\n$`));
  assert.equal(run(dir, 'list').stdout.includes('GATE_MALFORMED G4'), false);
  assert.ok(openRows(join(dir, '.scratch/pilot')).includes('GATE G4 #13 衝突'));
});

for (const shell of SHELLS) {
  test(`open --script（${shell}）：查詢指令回非零時，Operator 看得到停在第幾行、哪一步，後面的步驟不跑`, t => {
    const dir = checkout(t);
    withScript(t, dir, 'step 查 PR 狀態\nst="$(sh -c \'echo 未就緒; exit 1\')"\nstep 留言\necho 不該執行\n');
    const path = join(dir, '.scratch/pilot/gates/G4.sh');
    const result = spawnSync(...noDesktop(shell, [path]), { encoding: 'utf8', cwd: realTmpdir() });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /▶ 查 PR 狀態/);
    assert.doesNotMatch(result.stdout, /留言|不該執行/);
    assert.match(result.stderr, /停止：第 \d+ 行失敗（步驟：查 PR 狀態）/);
    assert.equal(result.stderr.match(/停止：/g).length, 1, result.stderr);
    if (shell === 'bash') {
      const line = readFileSync(path, 'utf8').split('\n').findIndex(text => text.startsWith('st="$(')) + 1;
      assert.match(result.stderr, new RegExp(`停止：第 ${line} 行失敗`));
    }
  });

  test(`open --script（${shell}）：查詢步驟帶 \`|| true\` 時照樣往下跑，自行判斷輸出`, t => {
    const dir = checkout(t);
    withScript(t, dir, 'step 查 PR 狀態\nst="$(sh -c \'echo 未就緒; exit 1\')" || true\nstep 判斷\necho "狀態：$st"\n');
    const result = spawnSync(...noDesktop(shell, [join(dir, '.scratch/pilot/gates/G4.sh')]), { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /▶ 判斷\n狀態：未就緒\n/);
  });

  test(`open --script（${shell}）：可重跑；跑完一次後再跑不重做步驟，印 GATE_SCRIPT_DONE，在任何目錄都在 checkout 根目錄執行`, t => {
    const dir = checkout(t);
    withScript(t, dir, 'step 記一筆\necho once >> ran.txt\n');
    const path = join(dir, '.scratch/pilot/gates/G4.sh');
    const first = spawnSync(...noDesktop(shell, [path]), { encoding: 'utf8', cwd: realTmpdir() });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /GATE_SCRIPT_DONE G4\n$/);
    const second = spawnSync(...noDesktop(shell, [path]), { encoding: 'utf8', cwd: realTmpdir() });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /^GATE_SCRIPT_DONE G4 .*已執行完成/);
    assert.equal(readFileSync(join(dir, 'ran.txt'), 'utf8'), 'once\n');
  });

  test(`open --script（${shell}）：步驟本體定義的函式裡失敗也印停止行，只印一次`, t => {
    const dir = checkout(t);
    withScript(t, dir, 'merge_pr() {\n  gh_status="$(sh -c \'exit 2\')"\n}\nstep 合入\nmerge_pr\necho 不該執行\n');
    const result = spawnSync(...noDesktop(shell, [join(dir, '.scratch/pilot/gates/G4.sh')]), { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /不該執行/);
    assert.equal(result.stderr.match(/停止：第 \d+ 行失敗（步驟：合入）/g)?.length, 1, result.stderr);
  });

  test(`open --script（${shell}）：步驟本體 cd 到別處時，完成標記仍寫在 checkout 裡，重跑不重做`, t => {
    const dir = checkout(t);
    const elsewhere = mkdtempSync(join(realTmpdir(), 'pilot-gate-cd-'));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    withScript(t, dir, `step 換目錄\ncd '${elsewhere}'\necho did >> ran.txt\n`);
    const path = join(dir, '.scratch/pilot/gates/G4.sh');
    const first = spawnSync(...noDesktop(shell, [path]), { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.match(spawnSync(...noDesktop(shell, [path]), { encoding: 'utf8' }).stdout, /^GATE_SCRIPT_DONE G4 /);
    assert.equal(readFileSync(join(elsewhere, 'ran.txt'), 'utf8'), 'did\n');
  });

  test(`open --script（${shell}）：中途失敗沒有完成標記，修好後重跑從頭執行`, t => {
    const dir = checkout(t);
    withScript(t, dir, 'step 檢查\n[ -e ok ] || exit 3\nstep 完成\necho done >> ran.txt\n');
    const path = join(dir, '.scratch/pilot/gates/G4.sh');
    assert.equal(spawnSync(...noDesktop(shell, [path]), { encoding: 'utf8' }).status, 3);
    writeFileSync(join(dir, 'ok'), '');
    const again = spawnSync(...noDesktop(shell, [path]), { encoding: 'utf8' });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(join(dir, 'ran.txt'), 'utf8'), 'done\n');
  });
}

test('open --script：同一路徑留著舊的完成標記（gates.md 重新編號）時先刪掉，新腳本照常執行', t => {
  const dir = checkout(t, null);
  mkdirSync(join(dir, '.scratch/pilot/gates'), { recursive: true });
  writeFileSync(join(dir, '.scratch/pilot/gates/G1.done'), '2026-01-01T00:00:00+0800\n');
  withScript(t, dir, 'step 新的\necho new >> ran.txt\n');
  const result = spawnSync(...noDesktop('bash', [join(dir, '.scratch/pilot/gates/G1.sh')]), { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, 'ran.txt'), 'utf8'), 'new\n');
});

test('open --script：檔案不存在或旗標重複是用法錯誤 exit 2，不建 gate 也不寫腳本', t => {
  const dir = checkout(t, null);
  for (const args of [
    ['open', ...OPEN, '--script', join(dir, 'missing.sh')],
    ['open', ...OPEN, '--script'],
    ['open', ...OPEN, '--script', join(dir, 'a'), '--script', join(dir, 'b')],
  ]) {
    assert.equal(run(dir, ...args).status, 2, args.join(' '));
  }
  assert.throws(() => gates(dir));
  assert.throws(() => readFileSync(join(dir, '.scratch/pilot/gates/G1.sh')));
});

// #466 第 3 項（investing#574 第 1 項）：coordinator 開的 G80 由投資 bot 代為 resolve，probe 之後什麼都不印，#554 停在 needs-triage 約 2 小時，
// 直到 coordinator 自己 resolve 撞到 `STOP G80 resolved`。open 記開啟的 session、resolve 記解除的 session，applied 標記答案已套用。
const COORDINATOR = '11111111-aaaa-bbbb-cccc-000000000001';
const BOT = '22222222-aaaa-bbbb-cccc-000000000002';

test('open／resolve 記下 session（by、resolver），applied 寫 `- applied <time>`、印 GATE_APPLIED；重複、未解、表格列與找不到的 gate 都 STOP', t => {
  const dir = checkout(t);
  assert.equal(runAs(COORDINATOR, dir, 'open', ...OPEN).stdout, 'GATE_OPENED G4\n');
  assert.match(gates(dir), new RegExp(`- parked：batch 13 的 Stage\\n- by：${COORDINATOR}\\n- opened：${TIME}\\n$`));
  const open = run(dir, 'applied', 'G4');
  assert.equal(open.status, 4);
  assert.equal(open.stdout, 'STOP G4 open\n');
  assert.equal(runAs(BOT, dir, 'resolve', 'G4', '--how', '代決：選 1').stdout, 'ISSUE_COMMENT_NEEDED #13 G4\nGATE_RESOLVED G4\n');
  assert.match(gates(dir), new RegExp(`- opened：${TIME}\\n- resolved ${TIME} 代決：選 1\\n- resolver：${BOT}\\n$`));
  const applied = run(dir, 'applied', 'G4');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(applied.stdout, 'GATE_APPLIED G4\n');
  assert.match(gates(dir), new RegExp(`- resolver：${BOT}\\n- applied ${TIME}\\n$`));
  assert.equal(run(dir, 'applied', 'G4').stdout, 'STOP G4 applied\n');
  assert.equal(run(dir, 'applied', 'G1').stdout, 'STOP G1 table\n');
  assert.equal(run(dir, 'applied', 'G9').stdout, 'STOP G9 missing\n');
});

// #543：Issue 欄指向別的 repo、或沒有號碼時：前者照原樣印，後者不印。
test('resolve：Issue 欄的跨 repo 號碼照原樣印 ISSUE_COMMENT_NEEDED，沒有號碼時不印（#543）', t => {
  const dir = checkout(t, `# Gates\n\n## G5 跨 repo\n- Issue：acme/tools#657（batch 657、#657）\n- opened：2026-10-30T20:00:00+08:00\n\n## G6 沒有號碼\n- Issue：machine setup\n- opened：2026-10-30T20:00:00+08:00\n`);
  assert.equal(run(dir, 'resolve', 'G5', '--how', '選 A').stdout, 'ISSUE_COMMENT_NEEDED acme/tools#657 G5\nISSUE_COMMENT_NEEDED #657 G5\nGATE_RESOLVED G5\n');
  assert.equal(run(dir, 'resolve', 'G6', '--how', '選 B').stdout, 'GATE_RESOLVED G6\n');
});

test('probe 的 GATE_RESOLVED：coordinator 開、不是 coordinator 的 session（或沒記 resolver）解、還沒 applied 的 gate 各印一行', t => {
  const sessions = [
    `2026-11-21T09:00:00+08:00   session ${COORDINATOR}   pid 111   investing-7`,
    '2026-11-20T09:00:00+08:00  33333333-old  investing-6  coordinator start',
  ].join('\n');
  const section = (id, fields) => [`## ${id} #554 要不要先標待資訊`, '- Issue：#554', '- question：q', '- options：A；B', '- default：A', '- parked：#554', ...fields].join('\n');
  const text = ['# Gates', '',
    // G80 的形狀：bot 以手寫或舊版腳本 resolve，沒有 resolver 欄。
    section('G80', [`- by：${COORDINATOR}`, '- opened：2026-11-21T16:20:51+08:00', '- resolved 2026-11-21T16:31:13+08:00 代決，可推翻：選預設 A，先標待資訊']), '',
    section('G81', [`- by：${COORDINATOR}`, '- opened：2026-11-21T16:40:00+08:00', '- resolved 2026-11-21T16:50:00+08:00 選 B', `- resolver：${BOT}`]), '',
    // coordinator 自己（含舊格式 start 行的前任）resolve：當場套用，不印。
    section('G82', [`- by：${COORDINATOR}`, '- opened：2026-11-21T17:00:00+08:00', '- resolved 2026-11-21T17:05:00+08:00 選 A', `- resolver：${COORDINATOR}`]), '',
    section('G83', ['- by：33333333-old', '- opened：2026-11-20T17:00:00+08:00', '- resolved 2026-11-20T17:05:00+08:00 選 A', '- resolver：33333333-old']), '',
    // 已套用、還開著、舊 gate（沒有 by）、不是 coordinator 開的：都不印。
    section('G84', [`- by：${COORDINATOR}`, '- opened：2026-11-21T18:00:00+08:00', '- resolved 2026-11-21T18:05:00+08:00 選 A', `- resolver：${BOT}`, '- applied 2026-11-21T18:10:00+08:00']), '',
    section('G85', [`- by：${COORDINATOR}`, '- opened：2026-11-21T19:00:00+08:00']), '',
    section('G86', ['- opened：2026-11-19T19:00:00+08:00', '- resolved 2026-11-19T19:05:00+08:00 選 A']), '',
    section('G87', [`- by：${BOT}`, '- opened：2026-11-21T19:00:00+08:00', '- resolved 2026-11-21T19:05:00+08:00 選 A']), '',
  ].join('\n');
  const dir = checkout(t, text);
  writeFileSync(join(dir, '.scratch/pilot/sessions.md'), `${sessions}\n`);
  const rows = openRows(join(dir, '.scratch/pilot'));
  assert.deepEqual(rows.filter(line => line.startsWith('GATE_RESOLVED')), [
    'GATE_RESOLVED G80 by ? 代決，可推翻：選預設 A，先標待資訊',
    `GATE_RESOLVED G81 by ${BOT} 選 B`,
  ]);
  assert.ok(rows.includes('GATE G85 #554 要不要先標待資訊'), rows.join('\n'));
  // 套用後標 applied，不再印。
  assert.equal(run(dir, 'applied', 'G80').status, 0);
  assert.deepEqual(openRows(join(dir, '.scratch/pilot')).filter(line => line.startsWith('GATE_RESOLVED')), [`GATE_RESOLVED G81 by ${BOT} 選 B`]);
});

// #942：已解的 gate 由 Operator 改判（investing G133：bot 以 A 結案、Operator 改選 B），追加 superseded 行，原結案行保留。
test('resolve --supersede：已解 gate 追加 `- superseded <time> <how>`（與 resolver），保留原 resolved 行，印 ISSUE_COMMENT_NEEDED 與 GATE_RESOLVED；可連續改判', t => {
  const dir = checkout(t);
  const before = gates(dir);
  const result = runAs(BOT, dir, 'resolve', 'G2', '--supersede', '--how', '改選 1 補樣本');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'ISSUE_COMMENT_NEEDED #11 G2\nGATE_RESOLVED G2\n');
  assert.match(gates(dir), new RegExp(`- resolved 2026-10-30T21:30:00\\+08:00 人選 2\\n- superseded ${TIME} 改選 1 補樣本\\n- resolver：${BOT}\\n\\n## G3 `));
  // 只在 G2 段落裡多了兩行，其他內容不動。
  assert.equal(gates(dir).replace(new RegExp(`- superseded ${TIME} 改選 1 補樣本\\n- resolver：${BOT}\\n`), ''), before);
  // 旗標放在 --how 之後也行；沒有 session 時不寫 resolver。
  assert.equal(run(dir, 'resolve', 'G2', '--how', '再改回 2', '--supersede').stdout, 'ISSUE_COMMENT_NEEDED #11 G2\nGATE_RESOLVED G2\n');
  assert.match(gates(dir), new RegExp(`- resolver：${BOT}\\n- superseded ${TIME} 再改回 2\\n\\n## G3 `));
  // 改判不重新開 gate。
  assert.ok(!run(dir, 'list').stdout.includes('G2'));
});

test('resolve --supersede：不帶旗標仍 STOP resolved；未解印 STOP open、表格列 STOP table、找不到 STOP missing，都 exit 4 不改檔；旗標重複是用法錯誤', t => {
  const dir = checkout(t);
  run(dir, 'open', ...OPEN);
  const before = gates(dir);
  for (const [args, stop] of [
    [['G2', '--how', '改選 1'], 'STOP G2 resolved'],
    [['G4', '--supersede', '--how', '改選 2'], 'STOP G4 open'],
    [['G1', '--supersede', '--how', '改選 1'], 'STOP G1 table'],
    [['G9', '--supersede', '--how', '改選 1'], 'STOP G9 missing'],
  ]) {
    const result = run(dir, 'resolve', ...args);
    assert.equal(result.status, 4, `${args.join(' ')}\n${result.stderr}`);
    assert.equal(result.stdout, `${stop}\n`);
  }
  const twice = run(dir, 'resolve', 'G2', '--supersede', '--supersede', '--how', '改選 1');
  assert.equal(twice.status, 2);
  assert.equal(run(dir, 'resolve', 'G2', '--supersede').status, 2);
  assert.equal(gates(dir), before);
});

test('probe 的 GATE_RESOLVED：已 applied 的 gate 被改判後以新答案再印一次，applied 後不印，再改判又印；coordinator 自己改判不印', t => {
  const dir = checkout(t, '# Gates\n');
  writeFileSync(join(dir, '.scratch/pilot/sessions.md'), `2026-11-21T09:00:00+08:00   session ${COORDINATOR}   pid 111   investing-7\n`);
  const resolvedLines = () => openRows(join(dir, '.scratch/pilot')).filter(line => line.startsWith('GATE_RESOLVED'));
  runAs(COORDINATOR, dir, 'open', ...OPEN);
  runAs(BOT, dir, 'resolve', 'G1', '--how', '選 A');
  assert.deepEqual(resolvedLines(), [`GATE_RESOLVED G1 by ${BOT} 選 A`]);
  assert.equal(run(dir, 'applied', 'G1').stdout, 'GATE_APPLIED G1\n');
  assert.deepEqual(resolvedLines(), []);
  // Operator 在別的分頁改判：沒有 session 時 resolver 是 ?。
  assert.equal(run(dir, 'resolve', 'G1', '--supersede', '--how', '改選 B').status, 0);
  assert.deepEqual(resolvedLines(), ['GATE_RESOLVED G1 by ? 改選 B']);
  // 前一個答案的 applied 在新答案之前，不算；套用新答案後 applied 不 STOP。
  assert.equal(run(dir, 'applied', 'G1').stdout, 'GATE_APPLIED G1\n');
  assert.deepEqual(resolvedLines(), []);
  assert.equal(run(dir, 'applied', 'G1').stdout, 'STOP G1 applied\n');
  runAs(BOT, dir, 'resolve', 'G1', '--supersede', '--how', '再改選 C');
  assert.deepEqual(resolvedLines(), [`GATE_RESOLVED G1 by ${BOT} 再改選 C`]);
  // coordinator 自己改判當場套用，不印（即使前一個答案還沒 applied）。
  runAs(COORDINATOR, dir, 'resolve', 'G1', '--supersede', '--how', '定案 D');
  assert.deepEqual(resolvedLines(), []);
});

// #741：限時 gate 的截止時間進 GATE_OPENED。
test('open --deadline <time>：段落多 deadline 欄，GATE_OPENED 行尾帶 deadline', t => {
  const dir = checkout(t, null);
  const result = run(dir, 'open', ...OPEN, '--deadline', '2026-11-24T00:00:00+08:00');
  assert.equal(result.status, 0, result.stderr);
  const deadline = new Date(Date.parse('2026-11-24T00:00:00+08:00'));
  const iso = gates(dir).match(/^- deadline：(\S+)$/m)?.[1];
  assert.equal(Date.parse(iso), deadline.getTime(), gates(dir));
  assert.match(iso, new RegExp(`^${TIME}$`));
  assert.equal(result.stdout, `GATE_OPENED G1 deadline ${iso}\n`);
  assert.match(gates(dir), new RegExp(`\\n- parked：batch 13 的 Stage\\n- deadline：${TIME}\\n- opened：${TIME}\\n$`));
});

// 下游專案同步時發現：Date.parse 收 `tomorrow 5`、解成 2001-05-01，probe 隨即印剩餘 0 分鐘；只收含時區的 ISO 8601。
test('open --deadline：含時區的 ISO 8601 各種寫法都收，寫進的 deadline 指向同一時刻', t => {
  for (const [text, iso] of [['2026-11-24T18:00+08:00', '2026-11-24T10:00:00.000Z'], ['2026-11-24T10:00:00Z', '2026-11-24T10:00:00.000Z'], ['2026-11-24T18:00:30.5+0800', '2026-11-24T10:00:30.000Z'], ['2028-02-29T00:00-05:00', '2028-02-29T05:00:00.000Z']]) {
    const dir = checkout(t);
    const result = run(dir, 'open', ...OPEN, '--deadline', text);
    assert.equal(result.status, 0, `${text}: ${result.stderr}`);
    const written = gates(dir).match(/^- deadline：(\S+)$/m)?.[1];
    assert.equal(new Date(Date.parse(written)).toISOString(), iso, text);
  }
});

// gates.md 的文字不能變成要執行的指令：--done-check 已移除，傳入時與其他未知旗標一樣 exit 2。
test('open：無效的 --deadline、重複旗標或已移除的 --done-check exit 2、gates.md 不變', t => {
  for (const bad of [['--deadline', '明天'], ['--deadline', '2026-13-40'], ['--deadline', 'tomorrow 5'], ['--deadline', '2026-11-24'], ['--deadline', '2026-11-24T18:00'],
    ['--deadline', '2026-02-30T10:00Z'], ['--deadline', '2026-11-24T24:00+08:00'], ['--deadline', 'Tue, 24 Nov 2026 18:00:00 GMT'], ['--done-check', 'true'], ['--deadline', '2026-11-24T00:00:00Z', '--deadline', '2026-11-25T00:00:00Z']]) {
    const dir = checkout(t);
    const result = run(dir, 'open', ...OPEN, ...bad);
    assert.equal(result.status, 2, bad.join(' '));
    assert.equal(result.stdout, '');
    assert.equal(gates(dir), GATES, bad.join(' '));
  }
});

// 回歸：舊版 probe 把開著的 gate 的 `- done-check：<指令>` 以 `sh -c` 執行，任意指令不經審查（#741 引入）。
test('probe：舊的 done-check 欄位不執行、不印 GATE_DONE_DETECTED，deadline 與其他欄位照常', t => {
  const dir = checkout(t, null);
  const marker = join(dir, 'done-check-ran');
  const text = ['# Gates', '',
    ['## G1 等 Operator', '- Issue：#20', '- question：q', '- options：A', '- default：A', '- parked：#20', `- done-check：touch ${marker}`, '- deadline：2026-11-24T00:00:00+08:00', '- opened：2026-11-23T20:00:00+08:00'].join('\n'), '',
  ].join('\n');
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(join(dir, '.scratch/pilot/gates.md'), text);
  const rows = openRows(join(dir, '.scratch/pilot'), { at: new Date('2026-11-23T22:30:00+08:00') });
  assert.equal(existsSync(marker), false, 'probe 執行了 gates.md 裡的 done-check 指令');
  assert.deepEqual(rows.filter(line => line.startsWith('GATE')), ['GATE G1 等 Operator', 'GATE_DEADLINE G1 90']);
  assert.equal(run(dir, 'list').stdout, 'GATE G1 等 Operator\n');
  assert.equal(existsSync(marker), false, 'pilot-gate list 執行了 done-check 指令');
});

test('probe：有 deadline 的開著的 gate 印 GATE_DEADLINE G<n> <剩餘整分鐘>，已過期印 0、已 resolved 不印', t => {
  const section = (id, fields) => [`## ${id} 限時`, '- Issue：#21', ...fields, '- opened：2026-11-23T20:00:00+08:00'].join('\n');
  const text = ['# Gates', '',
    section('G1', ['- deadline：2026-11-24T00:00:00+08:00']), '',
    section('G2', ['- deadline：2026-11-23T20:00:00+08:00']), '',
    `${section('G3', ['- deadline：2026-11-24T00:00:00+08:00'])}\n- resolved 2026-11-23T21:00:00+08:00 已跑`, '',
  ].join('\n');
  const dir = checkout(t, text);
  const rows = openRows(join(dir, '.scratch/pilot'), { at: new Date('2026-11-23T22:30:00+08:00') });
  assert.deepEqual(rows.filter(line => line.startsWith('GATE_DEADLINE')), ['GATE_DEADLINE G1 90', 'GATE_DEADLINE G2 0']);
});

test('沒帶 --deadline 的 gate：open 與 probe 輸出照舊，不多 GATE_DEADLINE', t => {
  const dir = checkout(t);
  assert.equal(run(dir, 'open', ...OPEN).stdout, 'GATE_OPENED G4\n');
  assert.deepEqual(openRows(join(dir, '.scratch/pilot')).filter(line => line.startsWith('GATE')), ['GATE G1 #10 要不要改 API', 'GATE G3 #12 手寫錯的 resolved', 'GATE_MALFORMED G3 - status：resolved 2026-10-30T22:10:00+08:00 人選 1', 'GATE G4 #13 衝突']);
});
