#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 讓一串指令脫離呼叫它的 session 跑完（#1055）：coordinator 以 run_in_background 跑的 `bin/check && node scripts/land.mjs …` 在交接時外層 shell 被收掉（exit 144），
// 裡面的檢查跑完了，後面的 land 卻沒人接著跑。pilot-land.mjs 自己會脫離，不必經過這支。
// 用法：node scripts/run-detached.mjs --name <名稱> [--dir <目錄>] -- <指令> [<參數>…]（要串接就用 `-- sh -c '<一串指令>'`）
//   在目前目錄跑，立刻返回；名稱只收英數字與 . _ -；輸出檔是 <目錄>/run-<名稱>.out（預設 <主 checkout>/.scratch/pilot，接手的 session 從那裡讀），重跑同名的會覆寫；同目錄的 run-<名稱>.pid 記著它的 pid。
//   同名的上一次還在跑時不啟動。要等它：`node scripts/pilot-watch.mjs --pid <pid> --out <輸出檔>`；要停它：`kill -- -<pid>`（它是自己程序群組的 leader）。
// stdout：`DETACHED <名稱> pid=<pid> out=<輸出檔>`，或 `STOP running <名稱> pid=<pid>`。指令結束後輸出檔最後一行是 `EXIT <code>`（被訊號結束時 `EXIT <訊號名稱>`）；沒有這一行而 pid 已不在，就是被中斷。
// exit：0 已啟動；4 STOP；2 用法錯誤；1 起不來（stderr 寫原因）。
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = "用法：node scripts/run-detached.mjs --name <名稱> [--dir <目錄>] -- <指令> [<參數>…]";
const self = fileURLToPath(import.meta.url);

/** pid 還活著，而且命令列是這支腳本跑 `out` 的工作行程（pid 可能已被別的程式重用）。 */
function running(pid, out) {
  const result = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.includes(`--worker ${out}`);
}

const args = process.argv.slice(2);
if (args[0] === '--worker') {
  const [, out, command, ...rest] = args;
  const fd = openSync(out, 'a');
  const child = spawn(command, rest, { stdio: ['ignore', fd, fd] });
  const finish = line => { appendFileSync(out, `${line}\n`); process.exit(0); };
  child.on('error', error => finish(`${error.message}\nEXIT 127`));
  child.on('close', (code, signal) => {
    // 指令最後的輸出沒有換行時，EXIT 仍要自成一行。
    const text = readFileSync(out);
    finish(`${text.length && text.at(-1) !== 10 ? '\n' : ''}EXIT ${code ?? signal}`);
  });
} else {
  const split = args.indexOf('--');
  const options = {};
  let bad = split < 0 || split === args.length - 1;
  for (let i = 0; i < split; i += 2) {
    const name = new Map([['--name', 'name'], ['--dir', 'dir']]).get(args[i]);
    if (!name || name in options || i + 1 >= split) bad = true;
    else options[name] = args[i + 1];
  }
  if (bad || !/^[\w.-]+$/.test(options.name ?? '')) {
    console.error(USAGE);
    process.exit(2);
  }
  let { dir } = options;
  if (!dir) {
    const list = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
    if (list.status !== 0) {
      console.error(`run-detached: 找不到主 checkout，用 --dir 指定輸出目錄（${(list.stderr ?? '').trim()}）`);
      process.exit(1);
    }
    dir = join(list.stdout.split('\n')[0].replace(/^worktree /, ''), '.scratch/pilot');
  }
  const out = join(resolve(dir), `run-${options.name}.out`);
  const pidFile = `${out.slice(0, -'.out'.length)}.pid`;
  mkdirSync(resolve(dir), { recursive: true });
  let last = '';
  try { last = readFileSync(pidFile, 'utf8').trim(); } catch { /* 沒跑過 */ }
  if (/^\d+$/.test(last) && running(last, out)) {
    console.log(`STOP running ${options.name} pid=${last}`);
    process.exit(4);
  }
  writeFileSync(out, '');
  const err = openSync(out, 'a');
  // detached：新 session、新程序群組；這支返回後父行程也換掉，收掉呼叫端的程序樹或群組都碰不到它。
  const child = spawn(process.execPath, [self, '--worker', out, ...args.slice(split + 1)], { detached: true, stdio: ['ignore', err, err] });
  closeSync(err);
  child.on('error', error => {
    console.error(`run-detached: ${error.message}`);
    process.exit(1);
  });
  child.on('spawn', () => {
    writeFileSync(pidFile, `${child.pid}\n`);
    child.unref();
    console.log(`DETACHED ${options.name} pid=${child.pid} out=${out}`);
  });
}
