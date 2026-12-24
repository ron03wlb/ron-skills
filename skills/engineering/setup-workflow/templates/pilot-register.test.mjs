// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
import './test/isolate-git-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noDesktop } from './test/no-desktop.mjs';
import { realTmpdir } from './test/real-tmpdir.mjs';

const SCRIPT = fileURLToPath(new URL('./pilot-register.mjs', import.meta.url));
const SESSION = '1d6719b0-c957-4d42-84bc-8474ba2fa7c7';
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d/.source;
const checkout = t => {
  const dir = mkdtempSync(join(realTmpdir(), 'pilot-register-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'AGENTS.md'), 'rules\n');
  return dir;
};
// HOME 預設指向 checkout 裡不存在的目錄、CLAUDE_CONFIG_DIR 清成空字串：真實 ~/.claude/sessions/ 與 Orca 的設定目錄不影響測試（#364、#787）。
const run = (dir, args = [], env = {}) => spawnSync('node', [SCRIPT, dir, ...args], { encoding: 'utf8',
  env: { ...process.env, HOME: join(dir, '.home'), CLAUDE_CONFIG_DIR: '', CLAUDE_PID: '553382', CLAUDE_CODE_SESSION_ID: SESSION, ...env } });
const store = (dir, name) => join(dir, '.scratch/pilot', name);
const read = (dir, name) => readFileSync(store(dir, name), 'utf8');
const ARGS = ['--name', 'demo-0c', '--loop', 'yes'];

test('第一次：寫 coordinator 的 pid 行、附加 sessions.md 的 start 行，印 REGISTERED 與 SESSION_APPENDED', t => {
  const dir = checkout(t);
  const result = run(dir, ARGS);
  assert.equal(result.status, 0, result.stderr);
  const [, since] = read(dir, 'coordinator').match(new RegExp(`^pid 553382   loop yes   since (${TIME})   name demo-0c\\n$`)) ?? [];
  assert.ok(since, read(dir, 'coordinator'));
  assert.equal(result.stdout, `REGISTERED pid 553382   since ${since}\nSESSION_APPENDED\n`);
  assert.match(read(dir, 'sessions.md'), new RegExp(`^${TIME}   session ${SESSION}   pid 553382   demo-0c\\n$`));
});

test('同一個 pid 再註冊：since 不變、loop 照新值、sessions.md 不再附加', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(store(dir, 'coordinator'), 'pid 553382   loop no   since 2026-10-30T20:43:33+08:00   name demo-0c\n');
  writeFileSync(store(dir, 'sessions.md'), `2026-10-30T20:43:33+08:00   session ${SESSION}   pid 553382   demo-0c\n`);
  const result = run(dir, ARGS);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'REGISTERED pid 553382   since 2026-10-30T20:43:33+08:00\n');
  assert.equal(read(dir, 'coordinator'), 'pid 553382   loop yes   since 2026-10-30T20:43:33+08:00   name demo-0c\n');
  assert.equal(read(dir, 'sessions.md').split('\n').filter(Boolean).length, 1);
});

test('不同 pid 或 handoff 行：since 重設成現在；舊格式的 start 行也算已附加', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(store(dir, 'coordinator'), 'handoff   from-session abc   from-pid 1   at 2026-10-30T20:00:00+08:00   reason x\n');
  writeFileSync(store(dir, 'sessions.md'), `2026-10-30T20:43:33+08:00  ${SESSION}  demo-0c  coordinator start\n`);
  const result = run(dir, ARGS);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(read(dir, 'coordinator'), /since 2026-10-30T20:00:00/);
  assert.ok(!result.stdout.includes('SESSION_APPENDED'));
});

test('最後以 pilot-sources --record 記錄傳入的來源', t => {
  const dir = checkout(t);
  const result = run(dir, [...ARGS, 'AGENTS.md']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\nSOURCE_CHANGED AGENTS\.md\nRECORDED 1\n$/);
  assert.ok(existsSync(store(dir, 'sources')));
  assert.match(run(dir, [...ARGS, 'AGENTS.md']).stdout, /\nRECORDED 1\n$/);
});

test('來源的條目改了：透傳 SOURCE_CHANGED 與縮排的條目行；重新記錄後不再印', t => {
  const dir = checkout(t);
  const pilot = join(dir, 'docs/agents/pilot.md');
  mkdirSync(join(dir, 'docs/agents'), { recursive: true });
  writeFileSync(pilot, '# Pilot\n\n- **Sessions.** 跑 register\n\n- **Handoff.** coordinator 手動附加 handoff 行\n');
  run(dir, [...ARGS, 'AGENTS.md', 'docs/agents/pilot.md']);
  writeFileSync(pilot, '# Pilot\n\n- **Sessions.** 跑 register\n\n- **Handoff.** pilot-handoff 已附加，coordinator 不再手動附加\n');
  assert.match(run(dir, [...ARGS, 'AGENTS.md', 'docs/agents/pilot.md']).stdout, /\nSOURCE_CHANGED docs\/agents\/pilot\.md\n {2}entry Handoff\nRECORDED 2\n$/);
  assert.match(run(dir, [...ARGS, 'AGENTS.md', 'docs/agents/pilot.md']).stdout, /^REGISTERED [^\n]*\nRECORDED 2\n$/);
});

// #240：adapter 新增來源時，coordinator 逐個抄位置參數會漏掉新拆出的來源。
test('--sources-file：清單檔的來源和位置參數合併記錄；記錄只有 6 個、清單列 10 個時印新加的 4 行 SOURCE_CHANGED', t => {
  const dir = checkout(t);
  const names = Array.from({ length: 10 }, (_, i) => `docs/s${i}.md`);
  mkdirSync(join(dir, 'docs'), { recursive: true });
  for (const name of names) writeFileSync(join(dir, name), `${name}\n`);
  assert.equal(run(dir, [...ARGS, ...names.slice(0, 6)]).status, 0);
  const list = join(dir, 'pilot-sources.txt');
  writeFileSync(list, `# pilot 的來源\n\n${names.join('\n')}\n`);
  const result = run(dir, [...ARGS, '--sources-file', list]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^REGISTERED [^\\n]*\\n${names.slice(6).map(name => `SOURCE_CHANGED ${name}\\n`).join('')}RECORDED 10\\n$`));
  assert.match(run(dir, [...ARGS, 'AGENTS.md', '--sources-file', list]).stdout, /\nSOURCE_CHANGED AGENTS\.md\nRECORDED 11\n$/);
});

test('--sources-file：相對路徑以 checkout 為準，~ 開頭展開成 $HOME', t => {
  const dir = checkout(t);
  const home = mkdtempSync(join(realTmpdir(), 'pilot-register-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'skill.md'), 'skill\n');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'docs/sources.txt'), 'AGENTS.md\n  # 縮排的註解也略過\n~/skill.md\n');
  const result = run(dir, [...ARGS, '--sources-file', 'docs/sources.txt'], { HOME: home });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\nSOURCE_CHANGED AGENTS\\.md\\nSOURCE_CHANGED ${join(home, 'skill.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nRECORDED 2\\n$`));
});

test('--sources-file 指的檔不存在：STOP sources-file <path>、exit 4、不寫 coordinator 與 sessions.md', t => {
  const dir = checkout(t);
  const result = run(dir, [...ARGS, 'AGENTS.md', '--sources-file', 'docs/missing.txt']);
  assert.equal(result.status, 4);
  assert.equal(result.stdout, 'STOP sources-file docs/missing.txt\n');
  assert.ok(!existsSync(store(dir, 'coordinator')));
  assert.ok(!existsSync(store(dir, 'sessions.md')));
});

test('已退役又缺清單檔：先判退役，只印 STOP retired', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(store(dir, 'sessions.md'), `2026-10-30T20:43:41+08:00   handoff from-session ${SESSION} → terminal term_1   reason 合入 2 批\n`);
  const result = run(dir, [...ARGS, '--sources-file', 'docs/missing.txt']);
  assert.equal(result.status, 4);
  assert.equal(result.stdout, 'STOP retired\n');
});

test('sessions.md 記著這個 session 交接出去：已退役，印 STOP retired、exit 4、不改 coordinator', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(store(dir, 'sessions.md'), `2026-10-30T20:43:41+08:00   handoff from-session ${SESSION} → terminal term_1   reason 合入 2 批\n`);
  const result = run(dir, ARGS);
  assert.equal(result.status, 4);
  assert.equal(result.stdout, 'STOP retired\n');
  assert.ok(!existsSync(store(dir, 'coordinator')));
});

// #592：Entry 一行判定，coordinator 不再自己讀 coordinator、sessions.md 與 kill -0。
test('--entry 且這個 session 已交接出去：只印 ENTRY retired → <terminal>、exit 4，什麼都不寫', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  const sessions = `2026-10-30T20:43:41+08:00   handoff from-session ${SESSION} → terminal term_c1f21a41   reason 合入 2 批\n`;
  writeFileSync(store(dir, 'sessions.md'), sessions);
  const result = run(dir, ['--entry', ...ARGS]);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, 'ENTRY retired → term_c1f21a41\n');
  assert.ok(!existsSync(store(dir, 'coordinator')));
  assert.equal(read(dir, 'sessions.md'), sessions);
});

test('--entry 且 coordinator 是別人、pid 還活著：只印 ENTRY yield <name> pid=<pid>、exit 4，什麼都不寫', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  // 測試程序自己就是活著的 pid。
  const coordinator = `pid ${process.pid}   loop yes   since 2026-10-30T20:43:33+08:00   name other-7f\n`;
  writeFileSync(store(dir, 'coordinator'), coordinator);
  const result = run(dir, ['--entry', ...ARGS]);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, `ENTRY yield other-7f pid=${process.pid}\n`);
  assert.equal(read(dir, 'coordinator'), coordinator);
  assert.ok(!existsSync(store(dir, 'sessions.md')));
  // 第一行永遠是 Entry 判定：缺清單檔也先判 yield。
  const missing = run(dir, ['--entry', ...ARGS, '--sources-file', 'docs/missing.txt']);
  assert.equal(missing.status, 4, missing.stderr);
  assert.equal(missing.stdout, `ENTRY yield other-7f pid=${process.pid}\n`);
});

test('--entry 且沒有 coordinator 檔，或自己就是現任：印 ENTRY coordinator 後照常登記', t => {
  const fresh = checkout(t);
  const first = run(fresh, ['--entry', ...ARGS]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, new RegExp(`^ENTRY coordinator\\nREGISTERED pid 553382   since ${TIME}\\nSESSION_APPENDED\\n$`));

  const self = checkout(t);
  mkdirSync(join(self, '.scratch/pilot'), { recursive: true });
  writeFileSync(store(self, 'coordinator'), 'pid 553382   loop yes   since 2026-10-30T20:43:33+08:00   name demo-0c\n');
  writeFileSync(store(self, 'sessions.md'), `2026-10-30T20:43:33+08:00   session ${SESSION}   pid 553382   demo-0c\n`);
  const again = run(self, ['--entry', ...ARGS]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, 'ENTRY coordinator\nREGISTERED pid 553382   since 2026-10-30T20:43:33+08:00\n');
});

test('--entry 且 coordinator 是別人、pid 已不在：印 ENTRY coordinator 後照常登記', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  const dead = spawnSync('node', ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(store(dir, 'coordinator'), `pid ${dead}   loop yes   since 2026-10-30T20:43:33+08:00   name other-7f\n`);
  const result = run(dir, ['--entry', ...ARGS]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^ENTRY coordinator\\nREGISTERED pid 553382   since ${TIME}\\nSESSION_APPENDED\\n$`));
  assert.match(read(dir, 'coordinator'), /^pid 553382   loop yes /);
});

test('缺 pid、session 或 loop 不是 yes/no：exit 2', t => {
  const dir = checkout(t);
  assert.equal(run(dir, ARGS, { CLAUDE_PID: '' }).status, 2);
  assert.equal(run(dir, ARGS, { CLAUDE_CODE_SESSION_ID: '' }).status, 2);
  assert.equal(run(dir, ['--name', 'x', '--loop', 'maybe']).status, 2);
  assert.ok(!existsSync(store(dir, 'coordinator')));
});

// #345：pilot-register 與別的寫入者（另一個 session 的 register、pilot-handoff）同時讀改寫 sessions.md、coordinator 時不能丟行。
const holdLock = file => writeFileSync(`${file}.lock`, `pid=${process.pid} at=2026-11-21T00:00:00.000Z test\n`);
const OTHER = '2026-11-21T10:00:00+08:00   session 65514abc-cac8-41b6-a870-996eec768045   pid 1234   other-0d\n';

test('sessions.md 被鎖住時等持鎖者寫完才讀，兩邊的 start 行都留著', async t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  writeFileSync(store(dir, 'sessions.md'), '');
  holdLock(store(dir, 'sessions.md'));
  const child = spawn('node', [SCRIPT, dir, ...ARGS], { stdio: 'ignore', env: { ...process.env, CLAUDE_PID: '553382', CLAUDE_CODE_SESSION_ID: SESSION } });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  await sleep(1000);
  assert.equal(child.exitCode, null, '持鎖期間 register 不該已結束');
  // 持鎖者以它開頭讀到的內容（空檔）加上自己那一行整檔寫回，再放鎖。
  writeFileSync(store(dir, 'sessions.md'), OTHER);
  rmSync(`${store(dir, 'sessions.md')}.lock`);
  const [code] = await exited;
  assert.equal(code, 0);
  assert.match(read(dir, 'sessions.md'), new RegExp(`^${OTHER.replace(/[+.]/g, "\\$&")}${TIME}   session ${SESSION}   pid 553382   demo-0c\\n$`));
  assert.equal(existsSync(`${store(dir, 'sessions.md')}.lock`), false);
});

test('coordinator 被活著的 pid 鎖住到逾時：印 CHECKPOINT_LOCKED、exit 3，什麼都沒寫', t => {
  const dir = checkout(t);
  mkdirSync(join(dir, '.scratch/pilot'), { recursive: true });
  holdLock(store(dir, 'coordinator'));
  const result = run(dir, ARGS, { PILOT_STORE_LOCK_TIMEOUT_MS: '300' });
  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout, `CHECKPOINT_LOCKED ${store(dir, 'coordinator')}.lock pid=${process.pid} at=2026-11-21T00:00:00.000Z test\n`);
  assert.equal(existsSync(store(dir, 'coordinator')), false);
  assert.equal(existsSync(store(dir, 'sessions.md')), false);
});

// #364：pid 變了、coordinator 仍傳舊 --name 時，coordinator 檔與 sessions.md 寫入舊名，別的 session SendMessage 找不到它。
const sessionFile = (dir, content) => {
  mkdirSync(join(dir, '.home/.claude/sessions'), { recursive: true });
  writeFileSync(join(dir, '.home/.claude/sessions/553382.json'), content);
};

test('~/.claude/sessions/<pid>.json 的 name 與 --name 不同：照常 REGISTERED，另印 NAME_CHECK <現名> registered <--name>、exit 0', t => {
  const dir = checkout(t);
  sessionFile(dir, JSON.stringify({ pid: 553382, sessionId: SESSION, name: 'demo-1f' }));
  const result = run(dir, ARGS);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^REGISTERED pid 553382   since \S+\nNAME_CHECK demo-1f registered demo-0c\nSESSION_APPENDED\n$/);
  assert.match(read(dir, 'coordinator'), /   name demo-0c\n$/);
});

test('name 相同、session 檔不存在、沒有 name 或不是 JSON：不印 NAME_CHECK', t => {
  for (const content of [JSON.stringify({ pid: 553382, name: 'demo-0c' }), undefined, JSON.stringify({ pid: 553382 }), 'not json']) {
    const dir = checkout(t);
    if (content !== undefined) sessionFile(dir, content);
    const result = run(dir, ARGS);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /NAME_CHECK/, String(content));
  }
});

// #782：省略 --name 時用 sessions 檔的 name 登記，coordinator 不必每輪 ListAgents；讀不到才 STOP name。
test('省略 --name、sessions 檔有 name：用檔內的 name 登記，不印 NAME_CHECK', t => {
  const dir = checkout(t);
  sessionFile(dir, JSON.stringify({ pid: 553382, sessionId: SESSION, name: 'demo-1f' }));
  const result = run(dir, ['--loop', 'yes']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^REGISTERED pid 553382   since \S+\nSESSION_APPENDED\n$/);
  assert.match(read(dir, 'coordinator'), /   name demo-1f\n$/);
  assert.match(read(dir, 'sessions.md'), /   pid 553382   demo-1f\n$/);
});

test('省略 --name、sessions 檔不存在、沒有 name 或不是 JSON：印 STOP name、exit 4，不寫 coordinator 與 sessions.md', t => {
  for (const content of [undefined, JSON.stringify({ pid: 553382 }), 'not json']) {
    const dir = checkout(t);
    if (content !== undefined) sessionFile(dir, content);
    for (const args of [['--loop', 'yes'], ['--entry', '--loop', 'yes']]) {
      const result = run(dir, args);
      assert.equal(result.status, 4, `${content} ${args}: ${result.stderr}`);
      assert.match(result.stdout, /^STOP name .*553382\.json.*--name <ListAgents 名稱>[^\n]*\n$/, String(content));
      assert.equal(existsSync(store(dir, 'coordinator')), false);
      assert.equal(existsSync(store(dir, 'sessions.md')), false);
    }
  }
});

// #787：Orca 開的 session 設了 CLAUDE_CONFIG_DIR，session 檔在 $CLAUDE_CONFIG_DIR/sessions/<pid>.json，~/.claude/sessions/ 下沒有。
const configSessionFile = (dir, content) => {
  mkdirSync(join(dir, '.config-dir/sessions'), { recursive: true });
  writeFileSync(join(dir, '.config-dir/sessions/553382.json'), content);
};
const withConfigDir = dir => ({ CLAUDE_CONFIG_DIR: join(dir, '.config-dir') });

test('CLAUDE_CONFIG_DIR 有設、省略 --name：用 $CLAUDE_CONFIG_DIR/sessions/<pid>.json 的 name 登記，不看 ~/.claude', t => {
  const dir = checkout(t);
  configSessionFile(dir, JSON.stringify({ pid: 553382, sessionId: SESSION, name: 'orca-2a' }));
  sessionFile(dir, JSON.stringify({ pid: 553382, sessionId: SESSION, name: 'home-9z' }));
  const result = run(dir, ['--loop', 'yes'], withConfigDir(dir));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^REGISTERED pid 553382   since \S+\nSESSION_APPENDED\n$/);
  assert.match(read(dir, 'coordinator'), /   name orca-2a\n$/);
});

test('CLAUDE_CONFIG_DIR 有設、檔內 name 與 --name 不同：印 NAME_CHECK <現名> registered <--name>、exit 0', t => {
  const dir = checkout(t);
  configSessionFile(dir, JSON.stringify({ pid: 553382, sessionId: SESSION, name: 'orca-2a' }));
  const result = run(dir, ARGS, withConfigDir(dir));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^REGISTERED pid 553382   since \S+\nNAME_CHECK orca-2a registered demo-0c\nSESSION_APPENDED\n$/);
});

test('CLAUDE_CONFIG_DIR 有設但該處沒檔：不退回 ~/.claude，印 STOP name <實際路徑>、exit 4、什麼都沒寫', t => {
  const dir = checkout(t);
  sessionFile(dir, JSON.stringify({ pid: 553382, sessionId: SESSION, name: 'home-9z' }));
  const result = run(dir, ['--loop', 'yes'], withConfigDir(dir));
  assert.equal(result.status, 4, result.stderr);
  assert.equal(result.stdout, `STOP name 讀不到 ${join(dir, '.config-dir/sessions/553382.json')} 的 name：改帶 --name <ListAgents 名稱> 重跑\n`);
  assert.equal(existsSync(store(dir, 'coordinator')), false);
  assert.equal(existsSync(store(dir, 'sessions.md')), false);
});

test('CLAUDE_CONFIG_DIR 沒設或空字串：讀 ~/.claude/sessions/<pid>.json', t => {
  for (const env of [{ CLAUDE_CONFIG_DIR: '' }, { CLAUDE_CONFIG_DIR: undefined }]) {
    const dir = checkout(t);
    sessionFile(dir, JSON.stringify({ pid: 553382, sessionId: SESSION, name: 'home-9z' }));
    const result = run(dir, ['--loop', 'yes'], env);
    assert.equal(result.status, 0, `${JSON.stringify(env)}: ${result.stderr}`);
    assert.match(read(dir, 'coordinator'), /   name home-9z\n$/);
  }
});

// #467（investing retro 1121g、1123d）：Entry 先讀主 checkout 上過期的 adapter，之後 probe 才印 ADAPTER_AHEAD，只好再讀一次新版。
// 登記時就比對 adapter ref：比主分支新的 adapter 檔寫到 .scratch/pilot/adapter/<檔名>，每檔印 ADAPTER_FILE <存檔路徑> <repo 內路徑>。
test('adapter ref 比主分支新：寫出 adapter ref 那份並印 ADAPTER_FILE；沒落後、不是 git repo 時不印', t => {
  const dir = checkout(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path, text) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };
  git('init', '-q', '-b', 'main');
  write('.gitignore', '.scratch/\n');
  write('docs/agents/issue-run.md', '# Adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n');
  write('docs/agents/pilot.md', '# Pilot\n\n- **Probe.** 舊版。\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  // 沒落後：只印登記的行。
  let result = run(dir, ARGS);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /ADAPTER_/);
  git('switch', '-q', '-c', 'pilot/integration');
  write('docs/agents/pilot.md', '# Pilot\n\n- **Probe.** 新版。\n');
  git('commit', '-qam', 'adapter');
  git('switch', '-q', 'main');
  result = run(dir, ARGS);
  assert.equal(result.status, 0, result.stderr);
  const saved = join(dir, '.scratch/pilot/adapter/pilot.md');
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('ADAPTER_')), [`ADAPTER_FILE ${saved} docs/agents/pilot.md`]);
  assert.equal(readFileSync(saved, 'utf8'), '# Pilot\n\n- **Probe.** 新版。\n');
  // 主分支用 --main 指定：主分支就是整合分支時沒有落後。
  result = run(dir, [...ARGS, '--main', 'pilot/integration']);
  assert.doesNotMatch(result.stdout, /ADAPTER_/);
});

// #1010：ADAPTER_FILE 只給路徑時，coordinator 用 grep、sed 把副本的長條目整行印出（約 24,000 tokens）；有摘要條目就附讀摘要的指令。
function summaryRepo(t, { tool = 'copy', budget = ['docs/agents/pilot.md'], next } = {}) {
  const parent = checkout(t);
  const dir = join(parent, "my repo's");
  const git = (...args) => {
    const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  mkdirSync(dir);
  git('init', '-q', '-b', 'main');
  write('.gitignore', '.scratch/\n');
  write('docs/agents/issue-run.md', '# Adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n');
  write('docs/agents/pilot.md', '# Pilot\n\n- **Probe.** 舊版。\n');
  write('scripts/adapter-size-budget.json', JSON.stringify(Object.fromEntries(budget.map(path => [path, 14000]))));
  if (tool === 'copy') cpSync(join(dirname(SCRIPT), 'adapter-line.mjs'), join(dir, 'scripts/adapter-line.mjs'));
  else if (tool) write('scripts/adapter-line.mjs', tool);
  git('add', '.');
  git('commit', '-qm', 'base');
  git('switch', '-q', '-c', 'pilot/integration');
  write('docs/agents/pilot.md', next ?? '# Pilot\n\n- **Probe.** 摘要：新摘要。新本文。\n\n- **Watch.** 沒有摘要。本文。\n\n- **Use `x` now.** Summary: short. Body.\n\n## 節 名\n\n摘要：節摘要。節本文。\n');
  git('commit', '-qam', 'adapter');
  git('switch', '-q', 'main');
  const result = run(dir, ARGS);
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split('\n').find(text => text.startsWith('ADAPTER_FILE '));
  return { dir, line, plain: `ADAPTER_FILE ${join(dir, '.scratch/pilot/adapter/pilot.md')} docs/agents/pilot.md` };
}

test('副本有摘要的條目：ADAPTER_FILE 行接 ` ｜ <指令>`，照原樣執行 exit 0、印的是副本每個有摘要條目的摘要（#1010）', t => {
  const { line, plain } = summaryRepo(t);
  assert.ok(line.startsWith(`${plain} ｜ `), line);
  assert.doesNotMatch(line, /Watch/);
  const ran = spawnSync(...noDesktop('sh', ['-c', line.slice(`${plain} ｜ `.length)]), { encoding: 'utf8', cwd: '/' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.split('\n').slice(0, -2).join('\n'), [
    '== .scratch/pilot/adapter/pilot.md:3', '- **Probe.** 摘要：新摘要。',
    '== .scratch/pilot/adapter/pilot.md:7', '- **Use `x` now.** Summary: short.',
    '== .scratch/pilot/adapter/pilot.md:9', '## 節 名', '摘要：節摘要。',
  ].join('\n'));
});

test('副本沒有摘要條目：ADAPTER_FILE 行不變', t => {
  const { line, plain } = summaryRepo(t, { next: '# Pilot\n\n- **Probe.** 新版。本文。\n' });
  assert.equal(line, plain);
});

test('主 checkout 的 adapter-line 讀不到副本（沒有這支、舊版、檔不在預算表）：不附跑不動或讀到舊檔的指令', t => {
  const old = "console.log('== docs/agents/pilot.md:3\\n- **Probe.** 舊版。');\n";
  for (const options of [{ tool: null }, { tool: old }, { budget: [] }]) {
    const { line, plain } = summaryRepo(t, options);
    assert.equal(line, plain, JSON.stringify(options));
  }
});

// #764（investing retro 1202a）：Entry 的第一次 Probe 用主 checkout 的舊版 pilot-probe，SCRIPT_AHEAD 由 probe 自己印，晚了一步。
// 登記時就印 probe、register 該改用的路徑；判斷同 pilot-probe 的 SCRIPT_AHEAD，其他腳本落後不管。
function staleRepo(t, { changed = ['scripts/pilot-probe.mjs'], stage = true, stageName = 'stage' } = {}) {
  const dir = checkout(t);
  const outside = mkdtempSync(join(realTmpdir(), 'pilot-register-stage-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path, text) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };
  git('init', '-q', '-b', 'main');
  write('.gitignore', '.scratch/\n');
  write('docs/agents/issue-run.md', '# Adapter\n\n## Pilot\n\n見 [pilot.md](pilot.md)。\n');
  write('docs/agents/pilot.md', '# Pilot\n\n- **Probe.** `scripts/pilot-watch.mjs`、`scripts/pilot-register.mjs`、`scripts/pilot-probe.mjs` 舊版。\n');
  for (const name of ['probe', 'register', 'watch']) write(`scripts/pilot-${name}.mjs`, '// old\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('switch', '-q', '-c', 'pilot/integration');
  write('docs/agents/pilot.md', '# Pilot\n\n- **Probe.** `scripts/pilot-watch.mjs`、`scripts/pilot-register.mjs`、`scripts/pilot-probe.mjs` 新版。\n');
  for (const path of changed) write(path, '// new\n');
  git('commit', '-qam', 'ahead');
  git('switch', '-q', 'main');
  const stagePath = join(outside, stageName);
  if (stage) git('worktree', 'add', '-q', stagePath, 'pilot/integration');
  return { dir, git, stagePath };
}
const useLines = stdout => stdout.split('\n').filter(line => /^(PROBE_USE|SCRIPT_AHEAD) /.test(line));

test('pilot-probe 落後且 stage worktree 有新版：在 ADAPTER_FILE 之後印一行 PROBE_USE，其他輸出不變；重跑照印', t => {
  const { dir, stagePath } = staleRepo(t, { changed: ['scripts/pilot-probe.mjs', 'scripts/pilot-watch.mjs'] });
  for (const extra of ['\nSESSION_APPENDED', '']) {
    const result = run(dir, ARGS);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^REGISTERED pid 553382   since ${TIME}${extra}\nADAPTER_FILE `));
    assert.deepEqual(result.stdout.trimEnd().split('\n').slice(-2), [
      `ADAPTER_FILE ${join(dir, '.scratch/pilot/adapter/pilot.md')} docs/agents/pilot.md`,
      `PROBE_USE node ${stagePath}/scripts/pilot-probe.mjs`]);
  }
});

test('只有 pilot-register 落後印它自己的路徑；兩者都落後時兩行、probe 在前', t => {
  const own = staleRepo(t, { changed: ['scripts/pilot-register.mjs'] });
  assert.deepEqual(useLines(run(own.dir, ARGS).stdout), [`PROBE_USE node ${own.stagePath}/scripts/pilot-register.mjs`]);
  const both = staleRepo(t, { changed: ['scripts/pilot-register.mjs', 'scripts/pilot-probe.mjs'] });
  assert.deepEqual(useLines(run(both.dir, ARGS).stdout), [
    `PROBE_USE node ${both.stagePath}/scripts/pilot-probe.mjs`, `PROBE_USE node ${both.stagePath}/scripts/pilot-register.mjs`]);
});

test('probe 與 register 沒落後（只有別的腳本或 adapter 落後）、或沒有 ADAPTER_AHEAD：不印 PROBE_USE 與 SCRIPT_AHEAD', t => {
  for (const changed of [['scripts/pilot-watch.mjs'], []]) {
    const { dir } = staleRepo(t, { changed });
    const result = run(dir, ARGS);
    assert.match(result.stdout, /\nADAPTER_FILE /);
    assert.deepEqual(useLines(result.stdout), []);
  }
  const { dir } = staleRepo(t);
  assert.deepEqual(useLines(run(dir, [...ARGS, '--main', 'pilot/integration']).stdout), []);
});

test('stage worktree 沒有該檔（或沒有 stage worktree）：印 SCRIPT_AHEAD sync-main；一份在 stage、一份不在時各印各的', t => {
  const none = staleRepo(t, { stage: false, changed: ['scripts/pilot-probe.mjs', 'scripts/pilot-watch.mjs'] });
  assert.deepEqual(useLines(run(none.dir, ARGS).stdout), ['SCRIPT_AHEAD sync-main scripts/pilot-probe.mjs']);
  const both = staleRepo(t, { changed: ['scripts/pilot-probe.mjs', 'scripts/pilot-register.mjs'] });
  rmSync(join(both.stagePath, 'scripts/pilot-probe.mjs'));
  assert.deepEqual(useLines(run(both.dir, ARGS).stdout), [
    `PROBE_USE node ${both.stagePath}/scripts/pilot-register.mjs`, 'SCRIPT_AHEAD sync-main scripts/pilot-probe.mjs']);
});

test('stage worktree 路徑含空格或 ` scripts/`：整段當路徑並加引號，印出的指令能直接跑', t => {
  for (const stageName of ['my stage', "it's scripts/pilot-register.mjs"]) {
    const { dir, stagePath } = staleRepo(t, { stageName });
    const lines = useLines(run(dir, ARGS).stdout);
    assert.deepEqual(lines, [`PROBE_USE node '${join(stagePath, 'scripts/pilot-probe.mjs').replaceAll("'", `'\\''`)}'`]);
    const ran = spawnSync(...noDesktop('sh', ['-c', lines[0].replace('PROBE_USE ', '')]), { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
  }
});

test('主 checkout 的路徑是 stage 路徑的前綴：仍指向 stage，只印落後的那一支', t => {
  const { dir, git, stagePath } = staleRepo(t);
  const stage = `${dir} scripts/pilot-register.mjs`;
  t.after(() => rmSync(`${dir} scripts`, { recursive: true, force: true }));
  mkdirSync(`${dir} scripts`);
  git('worktree', 'move', stagePath, stage);
  assert.deepEqual(useLines(run(dir, ARGS).stdout), [`PROBE_USE node '${stage}/scripts/pilot-probe.mjs'`]);
});

// consumer 以 localExceptions 保留舊版 probe 時，缺 export 不能讓登記失敗。
test('同目錄的 pilot-probe 沒有 stageWorktree：照常登記、exit 0，印 ADAPTER_CHECK_FAILED', t => {
  const { dir } = staleRepo(t);
  const copies = mkdtempSync(join(realTmpdir(), 'pilot-register-copies-'));
  t.after(() => rmSync(copies, { recursive: true, force: true }));
  cpSync(dirname(SCRIPT), copies, { recursive: true });
  const probe = join(copies, 'pilot-probe.mjs');
  writeFileSync(probe, readFileSync(probe, 'utf8').replace('export function stageWorktree', 'function stageWorktree'));
  const result = spawnSync('node', [join(copies, 'pilot-register.mjs'), dir, ...ARGS], { encoding: 'utf8',
    env: { ...process.env, HOME: join(dir, '.home'), CLAUDE_PID: '553382', CLAUDE_CODE_SESSION_ID: SESSION } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^REGISTERED [^]*\nADAPTER_FILE [^]*\nADAPTER_CHECK_FAILED [^\n]*stageWorktree[^\n]*\n$/);
});
