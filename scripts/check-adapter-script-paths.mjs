#!/usr/bin/env node
// adapter 文件（docs/agents/*.md）裡的指令把腳本寫成裸檔名時，agent 會猜它在 scripts/ 下（#854）：`copy-templates.mjs` 其實在
// skills/engineering/setup-workflow/scripts/，三個 session 照條目跑 `node scripts/copy-templates.mjs` 得到 MODULE_NOT_FOUND，還把錯的路徑寫進派工 brief
// （retro-collect 1206a、1206b 照 pilot-retro-collect.md 的 **Retro collect.**，#843-2；coordinator 7f4f727d 照 pilot-conflict.md 的 **Fresh redispatch.**）。
// 支援子集（子集以外一律不報）：
//   1. 只看行內反引號片段（`…`、``…`` 這類，同一行內成對）；fenced code block（``` 或 ~~~ 圍起來的行）整段不看。
//   2. 片段是指令形式：去掉前後空白後，第一個詞（前面可先有一個 `node `）是裸的 `<名稱>.mjs` 或 `<名稱>.sh`
//      （名稱只含英數、`.`、`_`、`-`，不含 `/`；`<名稱>.mjs` 這種佔位寫法不算），後面還接著空白與引數。
//      只有檔名、沒有引數的片段是提到這支腳本，不是指令，不算。
//   3. repo 的 scripts/<檔名> 不存在才失敗；存在時猜 scripts/ 是對的，放行。
// 用法：node scripts/check-adapter-script-paths.mjs [<檔案>…]（不帶參數時掃本 repo 的 docs/agents/*.md，不含子目錄）
//   scripts/ 與實際路徑一律對本 repo（這支腳本的上一層）查，帶檔案參數時也一樣。
// stdout：每個命中一行 `CHECK_FAIL adapter-script-path <檔案>:<行> `<片段>` → <實際路徑>`，<實際路徑> 是 `git ls-files` 裡 basename 相同的路徑
//   （多個以「、」分隔，找不到時是 `repo 裡找不到 <檔名>`），最後一行是修正提示；沒有命中時一行 `adapter 指令路徑檢查通過（<n> 份）。`。
// exit：0 沒有命中、1 有命中、2 git ls-files 失敗。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FENCE = /^\s*(`{3,}|~{3,})/;
const COMMAND = /^(?:node\s+)?([A-Za-z0-9][A-Za-z0-9._-]*\.(?:mjs|sh))\s+\S/;

/** 一行裡的行內反引號片段內容；開頭的反引號串找不到等長的結尾時當成字面反引號。 */
export function codeSpans(line) {
  const spans = [];
  const ticks = /`+/g;
  for (let open = ticks.exec(line); open; open = ticks.exec(line)) {
    const close = new RegExp(`(?<!\`)\`{${open[0].length}}(?!\`)`, 'g');
    close.lastIndex = ticks.lastIndex;
    const end = close.exec(line);
    if (!end) continue;
    spans.push(line.slice(ticks.lastIndex, end.index));
    ticks.lastIndex = end.index + open[0].length;
  }
  return spans;
}

/** 指令形式的裸檔名片段：[{ line, span, name }]，line 從 1 起算；還沒查 scripts/ 是否存在。 */
export function bareCommands(text) {
  const hits = [];
  let fence = null;
  text.split('\n').forEach((content, index) => {
    const mark = FENCE.exec(content)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      return;
    }
    if (mark) { fence = mark; return; }
    for (const span of codeSpans(content)) {
      const name = COMMAND.exec(span.trim())?.[1];
      if (name) hits.push({ line: index + 1, span, name });
    }
  });
  return hits;
}

/** bareCommands 裡 exists(name) 為 false 的那些，各加上 paths（locate(name) 回傳的實際路徑陣列）。 */
export function missingScripts(text, { exists, locate }) {
  return bareCommands(text).filter(({ name }) => !exists(name)).map(hit => ({ ...hit, paths: locate(hit.name) }));
}

function main(args) {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
  const targets = args.length
    ? args.map(file => ({ file, label: file }))
    : readdirSync(join(repo, 'docs/agents')).filter(name => name.endsWith('.md')).sort().map(name => ({ file: join(repo, 'docs/agents', name), label: `docs/agents/${name}` }));
  let tracked = null;
  const locate = name => {
    if (!tracked) {
      const result = spawnSync('git', ['-C', repo, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (result.status !== 0) {
        process.stderr.write(result.stderr ?? '');
        process.exit(2);
      }
      tracked = result.stdout.split('\0').filter(Boolean);
    }
    return tracked.filter(path => basename(path) === name);
  };
  const exists = name => existsSync(join(repo, 'scripts', name));
  const lines = [];
  for (const { file, label } of targets) {
    for (const { line, span, name, paths } of missingScripts(readFileSync(file, 'utf8'), { exists, locate })) {
      lines.push(`CHECK_FAIL adapter-script-path ${label}:${line} \`${span}\` → ${paths.length ? paths.join('、') : `repo 裡找不到 ${name}`}`);
    }
  }
  if (!lines.length) {
    console.log(`adapter 指令路徑檢查通過（${targets.length} 份）。`);
    return 0;
  }
  for (const line of lines) console.log(line);
  console.log('修正：指令裡的腳本寫出從 repo 根起算的完整路徑（例：`node skills/engineering/setup-workflow/scripts/copy-templates.mjs …`）；只有 scripts/ 下的腳本可以只寫檔名。');
  return 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
