// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 測試 fixture 把腳本複製到暫存 repo 的 scripts/ 時，依 import 相依閉包複製，不手列檔名（#473：pilot-land.mjs 頂層多 import
// pilot-probe.mjs 後，只手列部分腳本的 tests/land-restamp.test.mjs 要到整條 bin/check 才報 `Cannot find module`；pilot-probe 加
// lib/merge-tree.mjs 時 pilot-probe.test.mjs、pilot-dispatch.test.mjs 的手列清單也各要補；#454-3 pilot-close.test.mjs 同）。
// 引用的解析不在這裡：和 copy-templates.mjs 的 references() 用同一份 lib/template-refs.mjs（#851），範圍是它的 SCRIPT_DEPS_SCOPE
// （靜態與動態 import、requires 宣告；也跟 `../`、也解析 `.js`；不追 fixtures 目錄、`.sh` 的內容與 `new URL` 的引數）。
// `join(here, '<檔名>')` 這類「旁邊有才用」的選用檔不追，要用時由呼叫端放進 names。
// 下一行的宣告讓 copy-templates 帶上共用模組：它只認 `./` 開頭的 import，本檔在 test/ 下、import 的是上層的 lib/。
// copy-templates: requires ../lib/template-refs.mjs
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { SCRIPT_DEPS_SCOPE, hasRefs, templateRefs } from '../lib/template-refs.mjs';

/** `names`（相對 `from` 的路徑）加上它們遞迴 import 的同目錄樹內檔案，依字母排序。 */
export function scriptClosure(from, names) {
  const seen = new Set();
  const visit = name => {
    const file = normalize(name);
    if (seen.has(file) || file.startsWith('..')) return;
    if (!existsSync(join(from, file))) throw new Error(`script-deps：${join(from, file)} 不存在`);
    seen.add(file);
    if (!hasRefs(file, SCRIPT_DEPS_SCOPE)) return;
    for (const { path } of templateRefs(file, readFileSync(join(from, file), 'utf8'), SCRIPT_DEPS_SCOPE).files) visit(path);
  };
  names.forEach(visit);
  return [...seen].sort();
}

/** 把 `names` 與其相依閉包從 `from` 複製到 `to`（保留子目錄），回傳複製的相對路徑。 */
export function copyScripts(from, to, names) {
  const files = scriptClosure(from, names);
  for (const file of files) {
    mkdirSync(dirname(join(to, file)), { recursive: true });
    copyFileSync(join(from, file), join(to, file));
  }
  return files;
}
