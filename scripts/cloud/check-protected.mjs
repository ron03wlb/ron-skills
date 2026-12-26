#!/usr/bin/env node
// 檢查保護清單有沒有漏掉 hook：.claude/settings*.json 掛的每個 hook、它在 repo 裡匯入或載入的檔（一路跟到底），都要在 .github/cloud-flow.json 的 protected_paths 裡。
// 漏掉時雲端工作改得到擋它的程式。symlink 的實際檔案也要在清單裡。用固定字串寫的相對路徑才看得到，執行時才組出來的看不到。
// 用法：node scripts/cloud/check-protected.mjs [<repo 根目錄，預設目前目錄>]
// stdout：都在清單裡印 `CLOUD_PROTECTED_OK <檔數>`、exit 0；否則每個檔一行 `CLOUD_UNPROTECTED <路徑>（<誰用到它>）`、exit 1。讀不到設定、settings 不是 JSON、hook 指到的檔不存在時 exit 2。
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, isProtected, parseConfig } from './lib/config.mjs';

const isFile = path => existsSync(path) && statSync(path).isFile();
const IMPORTS = [
  /\b(?:import|export)\b[^'"();]*?\bfrom\s*(['"])(\.[^'"]+)\1/g, /\bimport\s*\(?\s*(['"])(\.[^'"]+)\1/g, /\brequire\(\s*(['"])(\.[^'"]+)\1/g,
  /\bnew URL\(\s*(['"])(\.[^'"]+)\1\s*,\s*import\.meta\.url/g,
];
/** shell 的 `. "$dir/x.sh"`、`source ./x.sh`、`node "$dir/x.mjs"`：取最後的檔名部分，相對於腳本自己的目錄。 */
const SHELL = /(?:^|[\s;&|(])(?:\.|source|bash|sh|node|exec)\s+["']?(?:\$\{?\w+\}?\/|\$\([^)]*\)\/|\.\/)([\w./-]+)/gm;

/** path 直接用到的 repo 內檔案（絕對路徑）。 */
export function usedBy(path, root) {
  const text = readFileSync(path, 'utf8');
  const found = /\.(?:sh|bash|zsh)$/.test(path) || /^#!.*\b(?:ba|z)?sh\b/.test(text)
    ? [...text.matchAll(SHELL)].flatMap(([, name]) => [resolve(dirname(path), name), resolve(root, name)])
    : IMPORTS.flatMap(pattern => [...text.matchAll(pattern)].map(m => resolve(dirname(path), m[2])));
  return [...new Set(found)].filter(isFile);
}

/** settings 掛的 hook 指令裡，repo 內的檔案。`$CLAUDE_PROJECT_DIR/x` 與相對路徑都算；絕對路徑與家目錄的不是 repo 的檔。 */
export function hookFiles(root) {
  const dir = join(root, '.claude');
  const settings = existsSync(dir) ? readdirSync(dir).filter(name => /^settings.*\.json$/.test(name)) : [];
  return settings.flatMap(name => Object.values(JSON.parse(readFileSync(join(dir, name), 'utf8')).hooks ?? {}).flat().flatMap(({ hooks = [] }) => hooks)
    .flatMap(({ command = '' }) => [...command.replace(/\$\{?CLAUDE_PROJECT_DIR\}?\//g, './').matchAll(/(?:^|[\s"'])(\.?[\w-][\w./-]*\/[\w./-]+|\.\/[\w./-]+)/g)].map(([, path]) => resolve(root, path))));
}

/** 沒受保護的檔：[{ path, by }]；count 是看過的檔數，missing 是指令寫了而不存在的腳本。 */
export function unprotected(root, config) {
  const top = realpathSync(root);
  const queue = hookFiles(top).map(path => ({ path, by: 'settings' }));
  const missing = queue.filter(({ path }) => /\.\w+$/.test(path) && !isFile(path)).map(({ path }) => relative(top, path));
  const seen = new Set();
  const bad = [];
  while (queue.length) {
    const { path, by } = queue.shift();
    if (seen.has(path) || !isFile(path)) continue;
    seen.add(path);
    const name = relative(top, path);
    if (name.startsWith('..')) continue;
    if (!isProtected(name, config)) bad.push({ path: name, by });
    const real = realpathSync(path);
    if (real !== path) queue.push({ path: real, by: name });
    for (const used of usedBy(path, top)) queue.push({ path: used, by: name });
  }
  return { bad, count: seen.size, missing };
}

export function main(argv) {
  if (argv.length > 1) { console.error('用法：node scripts/cloud/check-protected.mjs [<repo 根目錄>]'); return 2; }
  const root = argv[0] ?? process.cwd();
  let result;
  try { result = unprotected(root, parseConfig(readFileSync(join(root, CONFIG_PATH), 'utf8')).config); } catch (error) { console.error(error.message); return 2; }
  if (result.missing.length) { console.error(`settings 掛的 hook 不存在：${result.missing.join('、')}`); return 2; }
  for (const { path, by } of result.bad) console.log(`CLOUD_UNPROTECTED ${path}（${by} 用到）：加進 ${CONFIG_PATH} 的 protected_paths`);
  if (!result.bad.length) console.log(`CLOUD_PROTECTED_OK ${result.count}`);
  return result.bad.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
