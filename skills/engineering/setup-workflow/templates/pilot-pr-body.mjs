#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// Push gate 第 1 步的 PR body：從 `current: merged <sha>` 的 batch checkpoint（PILOT-STORE.md 的 `.scratch/pilot/batch-<key>.md`）產生。
// 用法：node scripts/pilot-pr-body.mjs <checkout> [--out <file>] [--main <分支>]
//   每個 merged batch 一列（依 key 排序）：key（請求 batch 附分支名稱）、staged SHA、最後一個 `regression:` 行；
//   最後幾行是 `<sha> exit 0 sync-main …`（pilot-land.mjs sync-main 合入 origin/main 後追加的）時，驗的是它們之前那一行，
//   該列再接上最後一個 sync-main 行（#193）；
//   每個 done 的 Issue 成員一行 `Closes #<n>`（依號碼），有 `keep-open:` 行的（pilot-batch keep-open）改寫 `Refs #<n>`，合併時不會關掉它（#1053）；請求分支成員（Issue 欄 `-`）只列 batch。結尾是署名。
//   staged、dispatched、pushed、closed 的 batch 不列（pushed 已在 main 上）；moved 的成員不算。merged 而 SHA 已在 origin/<主分支>（預設 main）的也不列：Probe 還沒寫回的上一批再列一次，會提早關掉它保留的 Issue（#1053）。
// stdout：沒有 --out 時印 body；有 --out 時寫進檔案，印 `PR_BODY <file> batches <n> closes <m>`。
//   沒有 merged batch 印 `STOP no-merged-batch`；某個 batch 最後的 `regression:` 行（略過 sync-main 行）不是「它的 staged SHA 加 `exit 0`」、
//   或有 sync-main 行不是 `exit 0`，印 `STOP regression <key>`（不寫檔）。
// exit：0 成功；4 STOP；2 用法錯誤。
// 從主 checkout 的副本跑時交給 stage worktree 的同名腳本（lib/pilot-store.mjs 的 runInStageWorktree，#239、#275）。
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keepOpenLine, runInStageWorktree, storeDir, tableCells, usage } from './lib/pilot-store.mjs';

const USAGE = '用法：node scripts/pilot-pr-body.mjs <checkout> [--out <file>] [--main <分支>]';
const SIGNATURE = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';

const args = process.argv.slice(2);
runInStageWorktree(import.meta.url, args);
const [checkout] = args;
const options = {};
for (let i = 1; i < args.length; i += 2) {
  const name = new Map([['--out', 'out'], ['--main', 'main']]).get(args[i]);
  if (!name || name in options || !args[i + 1] || args[i + 1].startsWith('--')) usage(USAGE);
  options[name] = args[i + 1];
}
const { out, main = 'main' } = options;
if (!checkout || checkout.startsWith('--')) usage(USAGE);

function stop(cause) {
  console.log(`STOP ${cause}`);
  process.exit(4);
}

/** sync-main 追加的 regression 行：`<sha> exit <code> sync-main …`。 */
const SYNC_MAIN = /^\S+ exit \S+ sync-main\b/;

/**
 * batch checkpoint：merged 的 staged SHA（不是 merged 時為 undefined）、成員列、略過結尾 sync-main 行之後最後一個 regression 行的值，
 * 與結尾的 sync-main 行。
 */
function readBatch(text) {
  const sha = text.match(/^current:[ \t]*merged[ \t]+([0-9a-f]{7,40})\b/m)?.[1];
  const members = text.split('\n').filter(line => line.trim().startsWith('|')).map(line => tableCells(line.trim()))
    .filter(row => row.length >= 8 && /^(\d+|-)$/.test(row[0]))
    .map(([n, branch, , , , , state]) => ({ n, branch, state }));
  const lines = [...text.matchAll(/^regression:[ \t]*(.*)$/gm)].map(match => match[1].trim());
  let last = lines.length;
  while (last > 0 && SYNC_MAIN.test(lines[last - 1])) last--;
  return { text, sha, members, regression: lines[last - 1], synced: lines.slice(last) };
}

/** SHA 已在 origin/<主分支>；不是 git repo、沒有那個 ref 或 SHA 時 false（照舊列）。 */
const inMain = sha => spawnSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', sha, `refs/remotes/origin/${main}`], { stdio: 'ignore' }).status === 0;

const dir = storeDir(checkout);
let files = [];
try { files = readdirSync(dir); } catch { /* 沒有存檔目錄：當作沒有 batch */ }
const batches = files.filter(name => /^batch-.+\.md$/.test(name))
  .map(name => ({ key: name.slice('batch-'.length, -'.md'.length), ...readBatch(readFileSync(join(dir, name), 'utf8')) }))
  .filter(batch => batch.sha && !inMain(batch.sha))
  .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
if (!batches.length) stop('no-merged-batch');

const lines = [];
const closes = new Set();
const refs = new Set();
for (const { text, key, sha, members, regression, synced } of batches) {
  const [regSha, exit, code] = (regression ?? '').split(/\s+/);
  if (!/^[0-9a-f]{7,40}$/.test(regSha ?? '') || !(sha.startsWith(regSha) || regSha.startsWith(sha)) || exit !== 'exit' || code !== '0') stop(`regression ${key}`);
  if (synced.some(line => line.split(/\s+/)[2] !== '0')) stop(`regression ${key}`);
  const done = members.filter(member => member.state === 'done');
  const branches = done.filter(member => member.n === '-').map(member => member.branch);
  lines.push(`- batch ${key}${branches.length ? `（${branches.join('、')}）` : ''}：staged ${sha}，\`regression: ${regression}\`${synced.length ? `，\`regression: ${synced.at(-1)}\`` : ''}`);
  for (const member of done) if (member.n !== '-') (keepOpenLine(member.n).test(text) ? refs : closes).add(Number(member.n));
}
const closeLines = [...closes].sort((a, b) => a - b).map(n => `Closes #${n}`);
const refLines = [...refs].sort((a, b) => a - b).map(n => `Refs #${n}`);
const issueLines = [...closeLines, ...refLines];
const body = ['## Batches', '', ...lines, '', ...(issueLines.length ? [...issueLines, ''] : []), SIGNATURE, ''].join('\n');

if (out) {
  writeFileSync(out, body);
  console.log(`PR_BODY ${out} batches ${batches.length} closes ${closeLines.length}`);
} else process.stdout.write(body);
