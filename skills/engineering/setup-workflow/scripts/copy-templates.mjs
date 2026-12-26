#!/usr/bin/env node
// /setup-workflow 的複製：把 setup-workflow 正本連同執行期相依與測試複製到目標 repo 的 scripts/，
// 並在 docs/agents/workflow-templates.json 記錄每個副本的正本路徑、ron-skills commit 與 sha256（體檢以此判斷分歧）。
// 用法：node copy-templates.mjs --help | -h：印用法（每個旗標一句）、exit 0、不寫任何檔。
//       node copy-templates.mjs <repo> [--dry-run | --status-only] [--no-tests] [--yes] <template>...（template 為 templates/ 下的檔名，可省略 .mjs；
//       .sh 正本保留執行權限，並帶上它以 "$(dirname "$0")/<檔名>" 呼叫的同目錄腳本；<名稱>.test.mjs 是它的測試）
//       相依的測試：明列範本帶入的相依程式副本（.mjs／.sh，fixtures/ 下的不算）在目標 repo 不是 SAME（COPY／UPDATE／DIFF）、正本旁又有
//       <相依>.test.mjs 時，那份測試照明列範本的測試同一套規則帶入（連它的相依與 fixtures；它帶入的相依同樣適用，走到不再增加）；
//       相依是 SAME、被 --exclude／localExceptions 排除、或帶 --no-tests 時不帶（#870：investing 明列三支範本，UPDATE 的四支相依
//       配著舊測試，node 測試紅了兩輪才補齊）。目標是 ron-skills 本身時只看清單已列的相依，帶入的測試照下面算進 SKIP_UNLISTED_DEPS。
//       node copy-templates.mjs <repo> --verify
//       node copy-templates.mjs <repo> --all [--dry-run | --status-only] [--no-tests] [--yes] [--staged]：整批刷新（#549，investing #616 的同步每一步都靠臨時拼湊）：
//       名稱取自清單 `copies` 裡的程式副本（.mjs／.sh，測試與 fixtures 由明列正本照常帶入），扣掉 `localExceptions` 與 --exclude，不能再明列名稱；
//       複製完接著跑 --verify（--dry-run 不跑）。`copies` 仍列著被排除的檔時先印 `UNLIST <副本路徑>`，並把它從清單的 `copies` 拿掉（--dry-run 只印）。
//       清單列的副本、正本已從來源刪掉時（來源的 git 歷史有刪除它的 commit）印 `RETIRED <副本路徑> (<commit 前 8 碼>)`，從 `copies` 拿掉、檔案留著（--dry-run 只印）：
//       整批刷新後別的副本已不用它，沒有自己的程式引用就 `git rm`。歷史裡沒有刪除紀錄（來源太舊、淺 clone）時照舊 exit 2。
//       --verify 遇到同樣的重疊印 `EXCEPTION_LISTED <副本路徑>`（不再印 MISMATCH／NO_ORIGIN，exit 1）；actionable：跑 `--all`，或手動把它從 `copies` 移除。
//       --exclude <路徑>（可重複；templates/ 下的檔或目錄，可帶 scripts/ 前綴）：目標 repo 有自己版本的檔，不複製、不記清單、不追它的相依，
//       既有檔與清單項目不動（spay2 的 scripts/test/fake-orca.mjs 與 scripts/test/fixtures/orca/），每個被排除的檔印一行 `EXCLUDE <副本路徑>`。
//       目標 repo 固定的本地例外寫在清單的 `localExceptions`（路徑字串陣列，格式同 --exclude），每次複製自動排除，不必記得帶 --exclude
//       （retro spay2 1bb1d94c#1(a)：忘了帶就連 --yes 一起蓋掉 fake-orca）；不是字串陣列時 exit 2。
//       --staged：正本已 `git add`、還沒 commit 時用（本 repo 的副本要和正本同一個 commit，bin/check 才過）：工作樹與 index 不同才擋，
//       COPY／UPDATE／DIFF 的副本在清單記現在的 HEAD；SAME 且清單 sha256 一致的項目整筆不動（#436：連帶的相依副本只改 commit，清單多出無關 diff、和同批 worker 衝突），
//       但它記的 commit 已不是正本 repo HEAD（合併中含 MERGE_HEAD）的祖先時改記 HEAD（#998：wip 被 squash；commit 物件已不在也算）；正本 repo 是淺 clone 時查不出來，不動。
//       --register：只在目標是 ron-skills 本身時可用（其他目標 exit 2），把明列但清單沒有的範本登記進清單（template、commit、sha256 由腳本算）再照常複製，
//       每個登記的檔先印一行 `REGISTER <副本路徑>`；只登記明列的檔，它帶入的未登記相依照樣不複製（合計印一行 `SKIP_UNLISTED_DEPS <n>`），要一起登記就也明列（#420）。
// 輸出每檔一行 `COPY|SAME|UPDATE|DIFF|SOURCE_OLDER <副本路徑>`（UPDATE、DIFF 後接 unified diff，--staged 的 UPDATE 不接：diff 已在 git diff --cached；
//   UPDATE 是 sha256 與清單記錄一致、沒手改過的舊副本，直接覆寫），其下視情況多一行：
//   `MODE <副本路徑> <舊>→<新>`：既有副本的權限位元（八進位，例如 755→644）和正本不同，複製時改成正本的（#526：
//     scripts/check-node-version.mjs 手建時是 755、正本 644，重拷才在 diff 冒出 mode change）。正本權限才對就照常複製；副本該可執行時改正本的權限。
//   `ALSO_TESTED tests/<名稱>.test.mjs`：目標 repo 另有測副本的測試（不是 SAME 才印）；改範本時它和正本旁的測試都要跑（#454：只跑正本旁的那份，bin/check 才紅）。
// 明列的範本在 setup-workflow SKILL.md Templates 表那列的 brings 漏了它的相依時，stderr 每項一行 `SKILL_BRINGS_MISSING <範本> <相依>`
//   （tests/skill-brings.test.mjs 同一套比對；只警告，exit code 不變）。actionable：把相依補進該列括號，或改掉範本的引用（#631）。
//   `ALSO_CHANGED <副本路徑> (<commit 前 8 碼>)`：這次 UPDATE 的副本，自清單記的 commit 以來改它正本的 commit，同時也改了清單裡另一支副本的正本，
//     而那支副本不在這次的計畫裡（沒明列也沒被帶入）、沒被排除、也還落後（UPDATE／DIFF）：印在觸發它的 UPDATE 那幾行之後、diff 之前，
//     每個（副本, commit）只印一次；只提示，不複製、不動清單。清單記的 commit 正本 repo 不認得時略過不印。
//   --status-only：隱含 --dry-run（不寫檔、不寫清單），輸出與 --dry-run 相同但 UPDATE、DIFF 與鏡像 UPDATE 後都不接 unified diff；最後一行仍是 PLANNED <n>。
//   `LOCAL_EXPORT_MISSING <副本路徑> <本地檔> <名稱>`：計畫裡的 .mjs 副本具名 import（含 `export { … } from`）了被 localExceptions／--exclude 排除的 .mjs，
//     而目標 repo 那份本地檔沒有這個匯出（或檔案不存在）：副本一載入就 SyntaxError。actionable：先在本地檔補上這個匯出（對照正本同名檔）。
//     印在狀態行之後、最後一行之前，--dry-run 也印；只提示，照常複製、exit code 不變。`import * as`、預設 import、動態 import 不查；註解與字串裡的 import 不算；
//     本地檔 `export *` 轉出讀不到的模組時無法判定、不印（spay2 retro 06a30398#1：重抄的 pilot-retro-due.mjs 要 SPINNER、測試要 fakeOrcaPrelude，
//     兩支本地例外都沒有，COPIED 22 沒有任何提示）。
// 最後一行：
//   PLANNED <n>（--dry-run、--status-only）、COPIED <n>、CONFIRM_OVERWRITE <路徑...>（exit 3：既有檔內容不同且與清單記錄不一致，人確認後加 --yes 重跑；不是明列的範本時路徑緊接來源，例如 `scripts/b.mjs（a、c 的相依）`）、
//   VERIFIED <n>（--verify 全部一致；有 MISMATCH／MISSING／NO_ORIGIN／EXCEPTION_LISTED 或沒有清單時 exit 1；--all 複製後也印，不一致時 exit 1）。
// 來源 checkout 有 upstream 且落後（`git rev-list --count HEAD..@{u}` > 0，只看上次 fetch）時，複製前 stderr 印
//   `SOURCE_BEHIND <n> <upstream> → git -C <來源> merge --ff-only <upstream>`（actionable：照箭頭快轉後重跑）、exit 1、不寫任何檔；
//   與 spay2 check-template-copies.mjs --against-source 的同名行一致（#568）。--dry-run、--status-only 印同一行但照常印計畫、exit code 不變（#1063：
//   同步從預覽開始，落後的來源要在讀差異之前就看到）。沒有 upstream、--verify 不查。
// `SOURCE_OLDER <副本路徑> <commit 前 8 碼>`（取代 UPDATE，不接 diff）：副本沒手改過，但清單記的 commit 接在來源 HEAD 之後，或已在來源的 upstream、HEAD 還沒有：來源比副本舊，
//   不是副本沒同步（#1063）。actionable：來源換到含那個 commit 的版本再跑。複製時有這一行就 stderr 印原因、exit 1、不寫任何檔（--yes 也不寫）；--dry-run 照常印計畫。
//   查不到那個 commit、沒有 ref 含它（被 squash 或 rebase 掉的）、來源是淺 clone、目標是 ron-skills 本身時不猜方向，維持 UPDATE。
// --verify 另查每個登記的 .mjs／.sh 副本（fixtures/ 下的不算）前三行有沒有來源行（ORIGIN），沒有印 `NO_ORIGIN <副本路徑>`：
//   正本檔頭都帶它，讓 consumer 不必查清單就知道檔案是副本（investing#529）；ron-skills 的 tests/template-copies.test.mjs 檢查每支正本都有。參數或旗標錯誤、正本不存在或有未提交改動時 exit 2。
// `正本不存在：templates/<檔>` 是相依時接 `（templates/<引用檔>:<行>）`（retro spay2 ff00a288#1(b)：只寫缺的檔名，要自己 grep 是誰引用的）；
//   actionable：改掉該行的引用，或在範本加 `// copy-templates: requires` 宣告真正的相依。
// 目標 repo 就是 ron-skills 本身（目標裡有 skills/engineering/setup-workflow/scripts/copy-templates.mjs）時，只處理清單已列的副本，
//   其餘每檔印 `SKIP_UNLISTED <templates/ 下的檔名>（新範本：明列它並加 --register 登記）`、不複製也不記清單；只有明列的檔逐檔印，命令列沒明列、只是被帶入的未登記相依合計印一行 `SKIP_UNLISTED_DEPS <n>（帶入的未登記相依；要登記就明列它們並加 --register）`，不逐檔列出（#755：36 行相依淹沒真正的結果）（retro spay2 ff00a288#4：recopy 為 ron-skills
//   沒追蹤的範本建了 scripts/claude-hook-git-bypass.mjs 與清單項，要手動 rm 還原）。是這次新增的範本就加 --register 重跑（#420）；不是就不用動手。
//   ron-skills 本身另同步 tests/helpers/ 下的正本鏡像（MIRRORS：test/fake-orca.mjs、test/real-tmpdir.mjs、test/fixtures/orca/**；不記清單，
//   tests/fake-orca.test.mjs 守一致）：每次都比對，不同的印 `COPY|UPDATE <鏡像路徑>` 並覆寫（鏡像不手改，沒有 DIFF；--staged 照樣不接 diff），
//   SAME 不印，算進 PLANNED／COPIED（#429：鏡像要手動 cp，real-tmpdir.mjs 已靜默分歧）。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitEnv } from '../templates/git-env.mjs';
import { maskSource } from '../templates/check-shadowed-imports.mjs';
import { COPY_SCOPE, hasRefs, templateRefs } from '../templates/lib/template-refs.mjs';

const TEMPLATES = fileURLToPath(new URL('../templates/', import.meta.url));
const MANIFEST = 'docs/agents/workflow-templates.json';

/** 每支程式正本檔頭第一段的來源行（`//` 或 `#` 註解）；`--verify` 認這段字。 */
const ORIGIN = '由 setup-workflow 範本同步，勿在此改';
/** 要帶來源行的檔：.mjs／.sh，fixtures/ 下的資料不算。 */
const needsOrigin = path => /\.(mjs|sh)$/.test(path) && !/(^|\/)fixtures\//.test(path);
/** 前三行有來源行。 */
const hasOrigin = text => text.split('\n', 3).some(line => line.includes(ORIGIN));

const fail = message => { console.error(`copy-templates: ${message}`); process.exit(2); };
/** 等 stdout 送完才結束：stdout 是管道時寫不進去的部分排在行程內的佇列，直接 process.exit 會丟掉；macOS 的管道緩衝小，
 *  `--dry-run` 印完整份 diff 後的結果行因此遺失（#855）。 */
const exit = code => new Promise(resolve => process.stdout.write('', resolve)).then(() => process.exit(code));
const excludes = [];
const args = process.argv.slice(2).filter((arg, i, all) => {
  if (all[i - 1] === '--exclude') return false;
  if (arg !== '--exclude') return true;
  if (!all[i + 1] || all[i + 1].startsWith('--')) fail('--exclude 要接路徑');
  excludes.push(all[i + 1]);
  return false;
});
/** 排除路徑一律以 templates/ 為根：去掉 ./ 與 scripts/ 前綴及結尾的 /。 */
const templatePath = path => path.replace(/^(\.\/)?(scripts\/)?/, '').replace(/\/+$/, '');
/** 每個排除路徑 → 來源（`--exclude` 或清單的 `localExceptions`），排除明列的正本時報錯用。 */
const exclusions = new Map();
const excluded = file => [...exclusions.keys()].find(path => file === path || file.startsWith(`${path}/`));
/** --help／-h：用法，每個旗標一句。 */
const USAGE = `用法：copy-templates.mjs <repo> [旗標]... <template>... | <repo> --all [旗標]... | <repo> --verify | --help
  --dry-run              只列出計畫（COPY／UPDATE／DIFF 等狀態與 diff），不寫任何檔、不寫清單，最後一行 PLANNED <n>。
  --status-only          和 --dry-run 一樣不寫檔，但 UPDATE、DIFF 後不接 unified diff，只看狀態行。兩者在來源落後 upstream 時只在 stderr 提醒 SOURCE_BEHIND；
                         SOURCE_OLDER 是副本比來源新（複製時會停下，不寫檔）。
  --no-tests             不帶入正本旁的測試與測試相依。
  --yes                  既有檔內容不同且與清單不一致（DIFF）時直接覆蓋，不停在 CONFIRM_OVERWRITE。
  --staged               正本已 git add、還沒 commit 時用：以 index 為準，清單記現在的 HEAD。
  --verify               只核對清單與副本（MISSING／MISMATCH／NO_ORIGIN／EXCEPTION_LISTED），全部一致印 VERIFIED。
  --all                  整批刷新：名稱取自清單 copies 裡的程式副本，不能再明列名稱。
  --register             目標是 ron-skills 本身時，把明列但清單沒有的範本登記進清單。
  --exclude <路徑>       目標 repo 有自己版本的檔（templates/ 下的檔或目錄），不複製、不記清單，可重複。
  --help, -h             印這份用法，exit 0。`;
if (args.some(arg => arg === '--help' || arg === '-h')) { console.log(USAGE); await exit(0); }
const flags = new Set(args.filter(arg => arg.startsWith('--')));
// --status-only 只是少印 diff 的 --dry-run：所有查 --dry-run 的地方（不寫檔、SOURCE_BEHIND 只提醒、不擋未提交正本）一併生效。
if (flags.has('--status-only')) flags.add('--dry-run');
const [repoArg, ...names] = args.filter(arg => !arg.startsWith('--'));
const unknown = [...flags].filter(flag => !['--dry-run', '--status-only', '--no-tests', '--yes', '--verify', '--staged', '--all', '--register'].includes(flag));
if (unknown.length) fail(`不認得的旗標：${unknown.join(' ')}`);
if (!repoArg) fail('用法：copy-templates.mjs <repo> [--dry-run] [--status-only] [--no-tests] [--yes] [--staged] [--register] [--exclude <路徑>]... <template>... | <repo> --all [--dry-run] [--status-only] [--no-tests] [--yes] [--staged] [--exclude <路徑>]... | <repo> --verify | --help');
if (flags.has('--all') && (names.length || flags.has('--verify'))) fail('--all 的名稱取自清單，不能再明列正本或加 --verify');
if (flags.has('--all') && flags.has('--register')) fail('--register 只登記明列的新範本，不能和 --all 一起用');
const repo = resolve(repoArg);

const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const manifestPath = join(repo, MANIFEST);
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : { source: 'ron03wlb/ron-skills', copies: {} };
const { localExceptions = [] } = manifest;
if (!Array.isArray(localExceptions) || localExceptions.some(path => typeof path !== 'string' || !path)) fail(`${MANIFEST} 的 localExceptions 要是路徑字串陣列`);
for (const path of localExceptions) exclusions.set(templatePath(path), `${MANIFEST} 的 localExceptions`);
for (const path of excludes) exclusions.set(templatePath(path), '--exclude');

/** 清單 copies 的副本路徑 → templates/ 下的檔名。 */
const fromCopy = path => path.replace(/^scripts\//, '');
/** 清單 copies 裡被 localExceptions／--exclude 排除的副本（#549：留在 copies 會讓 --verify 印 NO_ORIGIN）。 */
const listedExceptions = () => Object.keys(manifest.copies ?? {}).filter(path => excluded(fromCopy(path)));

/** 逐筆核對清單與副本，印 MISSING／MISMATCH／NO_ORIGIN／EXCEPTION_LISTED，全部一致時印 VERIFIED；回傳不一致的筆數。 */
function verify() {
  let bad = 0;
  const overlap = new Set(listedExceptions());
  for (const [path, entry] of Object.entries(manifest.copies)) {
    if (overlap.has(path)) { console.log(`EXCEPTION_LISTED ${path}`); bad++; continue; }
    const file = join(repo, path);
    if (!existsSync(file)) { console.log(`MISSING ${path}`); bad++; continue; }
    if (sha256(file) !== entry.sha256) { console.log(`MISMATCH ${path}`); bad++; }
    if (needsOrigin(path) && !hasOrigin(readFileSync(file, 'utf8'))) { console.log(`NO_ORIGIN ${path}`); bad++; }
  }
  if (overlap.size) console.error(`copy-templates: ${MANIFEST} 的 copies 仍列著 localExceptions／--exclude 排除的檔；跑 --all 會移除，或手動從 copies 拿掉`);
  if (!bad) console.log(`VERIFIED ${Object.keys(manifest.copies).length}`);
  return bad;
}

if (flags.has('--verify')) {
  if (!existsSync(manifestPath)) { console.log(`MISSING ${MANIFEST}`); await exit(1); }
  await exit(verify() ? 1 : 0);
}
if (flags.has('--all')) {
  if (!existsSync(manifestPath)) fail(`--all 要有 ${MANIFEST}`);
  const unlist = listedExceptions();
  for (const path of unlist) {
    console.log(`UNLIST ${path}`);
    if (!flags.has('--dry-run')) delete manifest.copies[path];
  }
  names.push(...Object.keys(manifest.copies).map(fromCopy).filter(file => /\.(mjs|sh)$/.test(file) && !file.endsWith('.test.mjs') && !/(^|\/)fixtures\//.test(file) && !excluded(file)));
}
if (!names.length && !flags.has('--all') || flags.has('--all') && !Object.keys(manifest.copies).length) fail(flags.has('--all') ? `${MANIFEST} 的 copies 沒有程式副本` : '沒有指定正本');

// 對正本 repo 的 git 查詢：從下游 repo 的 git hook 呼叫時，繼承的 GIT_DIR／GIT_WORK_TREE／GIT_INDEX_FILE 指向下游，
// 清單 commit 會查成空字串、未提交檢查看不到正本、ALSO_CHANGED 查到下游歷史（#924）。templates/git-env.mjs 剝掉 GIT_*，
// 只在呼叫端就是正本 repo（ron-skills 自己的 pre-commit）時帶回絕對化的 GIT_INDEX_FILE：--staged 要讀這次 commit 的 index（#929）。
const sourceEnv = gitEnv(TEMPLATES);
const sourceRoot = spawnSync('git', ['-C', TEMPLATES, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env: sourceEnv }).stdout.trim();
const git = (...rest) => spawnSync('git', ['-C', TEMPLATES, ...rest], { encoding: 'utf8', env: sourceEnv });
const sourceGit = (...rest) => spawnSync('git', ['-C', sourceRoot, ...rest], { encoding: 'utf8', env: sourceEnv });

// 清單還列著、正本已刪掉的副本：從清單拿掉，不讓一個退役的檔擋住整批（使用端 2026-12-26 回報：#1088 刪了 hook-floor/ 兩個檔）。檔案不刪：目標可能自己還在用。
if (flags.has('--all')) {
  for (const path of Object.keys(manifest.copies)) {
    const file = fromCopy(path);
    if (existsSync(join(TEMPLATES, file))) continue;
    const deleted = git('log', '-1', '--no-renames', '--diff-filter=D', '--format=%H', '--', join(TEMPLATES, file)).stdout.trim();
    if (!deleted) continue;
    console.log(`RETIRED ${path} (${deleted.slice(0, 8)})`);
    delete manifest.copies[path];
    if (names.includes(file)) names.splice(names.indexOf(file), 1);
  }
}

// 來源 checkout 落後 upstream（只看上次 fetch）時不複製：舊版範本會進下游，下游的 --against-source 也比對舊版（#568，spay2 retro 0b324fb8#2）。
// --dry-run 不寫檔，只提醒、不擋（#1063）。
{
  const upstream = sourceGit('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
  const behind = upstream.status === 0 ? Number(sourceGit('rev-list', '--count', 'HEAD..@{u}').stdout.trim()) : 0;
  if (behind > 0) {
    const ref = upstream.stdout.trim();
    console.error(`SOURCE_BEHIND ${behind} ${ref} → git -C ${sourceRoot} merge --ff-only ${ref}`);
    if (!flags.has('--dry-run')) process.exit(1);
  }
}

const isDir = path => existsSync(join(TEMPLATES, path)) && statSync(join(TEMPLATES, path)).isDirectory();
/** 目標是 ron-skills 本身（含其他 worktree）：本 repo 只追蹤清單已列的副本（retro spay2 ff00a288#4）。 */
const selfTarget = existsSync(join(repo, relative(sourceRoot, fileURLToPath(import.meta.url))));
if (flags.has('--register') && !selfTarget) fail('--register 只在目標是 ron-skills 本身時可用（其他 repo 一律照帶入的範本記清單）');
/** ron-skills 本身 tests/helpers/ 下的正本鏡像：templates/ 下的檔或目錄 → 鏡像路徑（#429）。 */
const MIRRORS = [['test/fake-orca.mjs', 'tests/helpers/fake-orca.mjs'], ['test/real-tmpdir.mjs', 'tests/helpers/real-tmpdir.mjs'], ['test/fixtures/orca', 'tests/helpers/fixtures/orca']];
/** text 中 index 所在的行號（1 起）。 */
const lineAt = (text, index) => text.slice(0, index).split('\n').length;
/**
 * 檔案引用的檔，以及它讀取的整個 fixtures 目錄裡的每個檔：[{ path, at }]，at 是 `<引用檔>:<行>`，正本不存在時印出。
 * 「文字 → 引用」的規則在 ../templates/lib/template-refs.mjs（pilot-probe.mjs、test/script-deps.mjs 共用同一份，#851）；
 * 和正本一樣讀這個 checkout 的工作樹（--staged 也是：先擋掉工作樹與 index 不同的正本）。這裡只讀檔、列 fixtures 目錄、換算行號。
 */
function references(file) {
  const text = readFileSync(join(TEMPLATES, file), 'utf8');
  const at = index => `${file}:${lineAt(text, index)}`;
  const { files, dirs } = templateRefs(file, text);
  const refs = files.map(({ path, index }) => ({ path, at: at(index) }));
  for (const [base, index] of new Map(dirs.map(({ path, index }) => [path, index]))) {
    refs.push(...readdirSync(join(TEMPLATES, base), { recursive: true }).map(name => join(base, String(name))).filter(path => !isDir(path)).map(path => ({ path, at: at(index) })));
  }
  return refs;
}

/** 每個要複製的檔 → 帶入它的明列範本（同一個相依可能被多個範本帶入）。 */
const broughtBy = new Map();
const skipped = new Set();
const visit = (file, root, at) => {
  if (broughtBy.get(file)?.has(root)) return;
  if (excluded(file)) { skipped.add(file); return; }
  if (!existsSync(join(TEMPLATES, file)) || isDir(file)) fail(`正本不存在：templates/${file}${at ? `（templates/${at}）` : ''}`);
  if (!broughtBy.has(file)) broughtBy.set(file, new Set());
  broughtBy.get(file).add(root);
  if (hasRefs(file)) references(file).forEach(({ path, at: from }) => visit(path, root, from));
};
const named = new Set();
for (const name of names) {
  const file = /\.(mjs|sh)$/.test(name) ? name : `${name}.mjs`;
  if (excluded(file)) fail(`${exclusions.get(excluded(file))} 排除了明列的正本：${file}`);
  named.add(file);
  visit(file, file);
  const testFile = file.replace(/\.(mjs|sh)$/, '.test.mjs');
  if (!flags.has('--no-tests') && existsSync(join(TEMPLATES, testFile))) visit(testFile, file);
}

const listed = file => Boolean(manifest.copies[join('scripts', file)]);
/** 副本相對正本的狀態：COPY（還沒有）、SAME、UPDATE（sha256 與清單記錄一致、沒手改過的舊副本）、DIFF。 */
const stateOf = file => {
  const dest = join('scripts', file);
  const current = existsSync(join(repo, dest)) && sha256(join(repo, dest));
  return !current ? 'COPY' : current === sha256(join(TEMPLATES, file)) ? 'SAME' : current === manifest.copies[dest]?.sha256 ? 'UPDATE' : 'DIFF';
};
// 相依的測試（#870）：這次會改到的相依副本（不是 SAME）連正本旁的測試一起帶，否則目標 repo 是新相依配舊測試。
// 測試自己帶入的相依同一套規則，走到不再增加為止；目標是 ron-skills 本身時，清單沒列的相依不複製，也就不帶它的測試。
if (!flags.has('--no-tests')) {
  const pairs = () => [...broughtBy.values()].reduce((sum, roots) => sum + roots.size, 0);
  for (let before = -1; before !== pairs();) {
    before = pairs();
    for (const [file, roots] of [...broughtBy]) {
      const testFile = file.replace(/\.(mjs|sh)$/, '.test.mjs');
      if (named.has(file) || file.endsWith('.test.mjs') || !needsOrigin(file) || !existsSync(join(TEMPLATES, testFile))) continue;
      if ((selfTarget && !listed(file)) || stateOf(file) === 'SAME') continue;
      for (const root of [...roots]) visit(testFile, root);
    }
  }
}

// SKILL_BRINGS_MISSING（輸出契約見檔頭）只警告、不改 exit code：副本本身沒錯，缺的是 ron-skills 的文件，
// consumer 的複製不該被它擋；ron-skills 的 commit 仍由那支測試擋。相依照 --no-tests 算、不看 --exclude／localExceptions，與那支測試一致。
const SKILL_MD = join(TEMPLATES, '../SKILL.md');
const BRINGS = fileURLToPath(new URL('./skill-brings.mjs', import.meta.url));
if (existsSync(SKILL_MD) && existsSync(BRINGS)) {
  const { bringsMissing, bringsRows, templatesTable } = await import(BRINGS);
  const closures = new Map();
  /** templates/ 下的檔 → 它不含測試的完整相依（含自己）；非腳本檔或不存在的檔只回傳自己。 */
  const closure = name => {
    if (!hasRefs(name) || !existsSync(join(TEMPLATES, name))) return [name];
    if (!closures.has(name)) {
      const seen = new Set();
      const walk = file => {
        if (seen.has(file) || !existsSync(join(TEMPLATES, file)) || isDir(file)) return;
        seen.add(file);
        if (hasRefs(file)) references(file).forEach(({ path }) => walk(path));
      };
      walk(name);
      closures.set(name, [...seen]);
    }
    return closures.get(name);
  };
  const missing = bringsMissing(bringsRows(templatesTable(readFileSync(SKILL_MD, 'utf8'))).filter(({ template }) => named.has(template)), closure);
  for (const line of missing) console.error(line);
  if (missing.length) console.error(`copy-templates: ${relative(sourceRoot, SKILL_MD)} 的 Templates 表漏了上面的相依：補進該範本那列的括號 (brings …)，或改掉範本的引用；不補，ron-skills 的 tests/skill-brings.test.mjs 會擋 commit`);
}
const origin = file => (named.has(file) ? '' : `（${[...broughtBy.get(file)].map(root => root.replace(/\.mjs$/, '')).join('、')} 的相依）`);

const registered =flags.has('--register') ? [...named].filter(file => !listed(file)).sort() : [];
const unlisted = selfTarget ? [...broughtBy.keys()].filter(file => !listed(file) && !registered.includes(file)).sort() : [];
/** 正本有沒提交（--staged：沒暫存）的改動就 exit 2。 */
const checkClean = template => {
  const status = git('status', '--porcelain', '--', join(sourceRoot, template)).stdout;
  // --dry-run 不寫清單，正本改動中也能預覽；pre-commit 的測試才不會和改正本的 commit 互卡。
  if (flags.has('--staged')) {
    if (status.startsWith('??') || (status && status[1] !== ' ')) fail(`正本有未暫存改動：${template}（--staged 以 index 的內容為準，先 git add）`);
  } else if (!flags.has('--dry-run') && status.trim()) fail(`正本有未提交改動：${template}（先 commit，記錄的 commit 才對得上內容；副本要同一個 commit 時先 git add 再加 --staged）`);
};
/** 清單記的 commit 比來源 HEAD 新（SOURCE_OLDER，輸出契約見檔頭）；看不出方向時 false。 */
const shallowSource = sourceGit('rev-parse', '--is-shallow-repository').stdout.trim() !== 'false';
const sourceOlder = commit => !selfTarget && !shallowSource && /^[0-9a-f]{7,64}$/.test(commit ?? '')
  && sourceGit('merge-base', '--is-ancestor', commit, 'HEAD').status === 1
  // 只是有某個 ref 含著它不算：squash 合入後沒刪的分支也含著，那時來源其實比較新
  && (sourceGit('merge-base', '--is-ancestor', 'HEAD', commit).status === 0 || sourceGit('merge-base', '--is-ancestor', commit, '@{u}').status === 0);
const plan = [...broughtBy.keys()].filter(file => !unlisted.includes(file)).sort().map(file => {
  const template = relative(sourceRoot, join(TEMPLATES, file));
  checkClean(template);
  const dest = join('scripts', file);
  const state = stateOf(file);
  return { file, template, dest, target: join(repo, dest), state: state === 'UPDATE' && sourceOlder(manifest.copies[dest].commit) ? 'SOURCE_OLDER' : state };
});
/** 鏡像只列內容不同的檔（SAME 不印、不寫）；正本改動照樣要先提交或暫存。 */
const mirrors = !selfTarget ? [] : MIRRORS.filter(([from]) => existsSync(join(TEMPLATES, from))).flatMap(([from, to]) => (isDir(from)
  ? readdirSync(join(TEMPLATES, from), { recursive: true }).map(String).filter(name => !isDir(join(from, name))).sort().map(name => [join(from, name), join(to, name)])
  : [[from, to]])).flatMap(([file, dest]) => {
  const target = join(repo, dest);
  const current = existsSync(target) && sha256(target);
  if (current === sha256(join(TEMPLATES, file))) return [];
  checkClean(relative(sourceRoot, join(TEMPLATES, file)));
  return [{ file, dest, target, state: current ? 'UPDATE' : 'COPY' }];
});

/** `{ a, b as c }` 的內容 → [[來源名, 對外名]]。 */
const specifiers = list => list.split(',').map(part => part.trim().split(/\s+as\s+/)).filter(([name]) => name).map(([name, alias = name]) => [name, alias]);
/**
 * templates/ 下的檔的具名 import 與 `export { … } from`：[{ path, names }]。引用了哪個檔由共用的 templateRefs 決定，這裡只從同一句讀大括號裡的名稱：
 * 註解與字串先遮掉（長度不變），引號前要是 `import|export … { … } from`，引號裡要正是那個引用（templateRefs 的其他引用種類不符就略過）。
 */
function namedImports(file) {
  const source = readFileSync(join(TEMPLATES, file), 'utf8');
  const masked = maskSource(source);
  return templateRefs(file, source, { ...COPY_SCOPE, parent: true }).files.flatMap(({ path, index }) => {
    const quote = index + masked.slice(index).search(/['"]/);
    const head = quote < index ? '' : masked.slice(0, quote).trimEnd();
    const open = head.lastIndexOf('{');
    const close = head.lastIndexOf('}');
    if (open < 0 || head.slice(close + 1).trim() !== 'from' || !/(?<![\w$.])(?:import|export)\b[\w$\s,]*$/.test(head.slice(0, open))) return [];
    if (join(dirname(file), source.slice(quote + 1, source.indexOf(source[quote], quote + 1))) !== path) return [];
    return [{ path, names: specifiers(head.slice(open + 1, close)).map(([name]) => name) }];
  });
}
/** `export const` 之後的宣告清單 → 名稱：頂層逗號分隔的每一項（含解構），到頂層的 `;` 或換行接行首程式碼為止。 */
function declaredNames(masked, start) {
  const items = [];
  let depth = 0;
  let from = start;
  let i = start;
  for (; i < masked.length; i++) {
    const char = masked[i];
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth--;
    else if (depth === 0 && char === ',') { items.push(masked.slice(from, i)); from = i + 1; }
    else if (depth === 0 && (char === ';' || (char === '\n' && /\S/.test(masked[i + 1] ?? '') && !/,\s*$/.test(masked.slice(start, i))))) break;
  }
  items.push(masked.slice(from, i));
  return items.flatMap(item => {
    const pattern = item.match(/^\s*([{[][\s\S]*[}\]])\s*=/);
    // 解構時取每個識別字（多收屬性名或預設值只會少報，不會誤報）。
    return pattern ? pattern[1].match(/[\w$]+/g) ?? [] : item.match(/^\s*([\w$]+)/)?.slice(1) ?? [];
  });
}
/** 目標 repo 的 .mjs（scripts/ 下的路徑）的匯出名稱；檔案不存在時是空集合，`export *` 轉出讀不到的模組時回傳 null（無法判定）。 */
function exportNames(file, seen = new Set()) {
  if (seen.has(file)) return new Set();
  seen.add(file);
  // 這次會寫入的檔看正本（複製後的內容），其餘看目標 repo 現有的檔。
  const path = plan.some(entry => entry.file === file) ? join(TEMPLATES, file) : join(repo, 'scripts', file);
  if (!existsSync(path)) return seen.size > 1 ? null : new Set();
  const source = readFileSync(path, 'utf8');
  const masked = maskSource(source);
  const names = new Set();
  for (const match of masked.matchAll(/(?<![\w$.])export\s+(?:async\s+)?(?:function\s*\*?|class)\s*([\w$]+)/g)) names.add(match[1]);
  for (const match of masked.matchAll(/(?<![\w$.])export\s+(?:const|let|var)\b/g)) declaredNames(masked, match.index + match[0].length).forEach(name => names.add(name));
  for (const match of masked.matchAll(/(?<![\w$.])export\s*\{([^}]*)\}/g)) specifiers(match[1]).forEach(([, name]) => names.add(name));
  if (/(?<![\w$.])export\s+default\b/.test(masked)) names.add('default');
  for (const match of masked.matchAll(/(?<![\w$.])export\s*\*\s*(?:as\s+([\w$]+)\s*)?from\s*(['"])/g)) {
    if (match[1]) { names.add(match[1]); continue; }
    const start = match.index + match[0].length;
    const from = source.slice(start, source.indexOf(match[2], start));
    const inner = /^\.\.?\/.*\.mjs$/.test(from) ? exportNames(join(dirname(file), from), seen) : null;
    if (!inner) return null;
    inner.forEach(name => names.add(name));
  }
  return names;
}
/** LOCAL_EXPORT_MISSING 的輸出行（契約見檔頭）。 */
function localExportMissing(entries) {
  const lines = new Set();
  for (const { file, dest } of entries.filter(({ file }) => file.endsWith('.mjs'))) {
    for (const { path: local, names } of namedImports(file)) {
      if (!local.endsWith('.mjs') || !excluded(local)) continue;
      const exported = exportNames(local);
      if (exported) names.filter(name => !exported.has(name)).forEach(name => lines.add(`LOCAL_EXPORT_MISSING ${dest} ${join('scripts', local)} ${name}`));
    }
  }
  return lines;
}

/** 權限位元的八進位字串（例如 755）。 */
const modeOf = path => (statSync(path).mode & 0o777).toString(8);
for (const file of [...skipped].sort()) console.log(`EXCLUDE ${join('scripts', file)}`);
for (const file of unlisted.filter(file => named.has(file))) console.log(`SKIP_UNLISTED ${file}（新範本：明列它並加 --register 登記）`);
const unlistedDeps = unlisted.filter(file => !named.has(file)).length;
if (unlistedDeps) console.log(`SKIP_UNLISTED_DEPS ${unlistedDeps}（帶入的未登記相依；要登記就明列它們並加 --register）`);
for (const file of registered) console.log(`REGISTER ${join('scripts', file)}`);
const diffs = [];
const showDiff = !flags.has('--status-only');
const planned = new Set(plan.map(({ dest }) => dest));
const alsoPrinted = new Set();
/** UPDATE 的副本：自清單記的 commit 以來改它正本的 commit，連帶改到清單裡其他落後副本的正本時，每個（副本, commit）印一行 ALSO_CHANGED（#924）。 */
const alsoChanged = dest => {
  const { template, commit } = manifest.copies[dest] ?? {};
  if (!template || !commit) return;
  // --full-history：預設的歷史簡化在 merge 時只沿一側走，另一側同時改了兩支正本的 commit 會被略過。
  const log = sourceGit('log', '--full-history', '--format=%H', `${commit}..HEAD`, '--', template);
  if (log.status !== 0) return;
  for (const hash of log.stdout.split('\n').filter(Boolean)) {
    // -c：merge commit 也列出解衝突時改的檔（不加時 diff-tree 對 merge 什麼都不印）。
    const changed = new Set(sourceGit('diff-tree', '-c', '--no-commit-id', '--name-only', '--root', '-r', hash).stdout.split('\n'));
    // --full-history 也列出明列正本只照抄某一側的 merge：這種 merge 沒改它，不算「同一個 commit 一起改」。
    if (!changed.has(template)) continue;
    for (const [other, entry] of Object.entries(manifest.copies ?? {})) {
      if (other === dest || planned.has(other) || !changed.has(entry.template) || excluded(fromCopy(other)) || alsoPrinted.has(`${other} ${hash}`)) continue;
      // 正本已在來源刪掉或換成目錄、或目標那條路徑是目錄的副本不算落後（stateOf 讀不了）。
      if (!existsSync(join(TEMPLATES, fromCopy(other))) || isDir(fromCopy(other)) || (existsSync(join(repo, other)) && statSync(join(repo, other)).isDirectory()) || !['UPDATE', 'DIFF'].includes(stateOf(fromCopy(other)))) continue;
      alsoPrinted.add(`${other} ${hash}`);
      console.log(`ALSO_CHANGED ${other} (${hash.slice(0, 8)})`);
    }
  }
};
for (const { file, dest, target, state } of plan) {
  console.log(state === 'SOURCE_OLDER' ? `${state} ${dest} ${manifest.copies[dest].commit.slice(0, 8)}` : `${state} ${dest}`);
  if (state === 'SOURCE_OLDER') continue;
  if (state !== 'COPY' && modeOf(target) !== modeOf(join(TEMPLATES, file))) console.log(`MODE ${dest} ${modeOf(target)}→${modeOf(join(TEMPLATES, file))}`);
  const alsoTested = join('tests', file.replace(/\.(mjs|sh)$/, '.test.mjs'));
  if (state !== 'SAME' && !file.endsWith('.test.mjs') && /\.(mjs|sh)$/.test(file) && existsSync(join(repo, alsoTested))) console.log(`ALSO_TESTED ${alsoTested}`);
  if (state === 'UPDATE') alsoChanged(dest);
  if (state === 'DIFF') diffs.push(`${dest}${origin(file)}`);
  // --staged 的 UPDATE 不印 diff：內容就是剛暫存的正本改動，已在 git diff --cached（#454 第 2 項）。
  if (showDiff && (state === 'DIFF' || (state === 'UPDATE' && !flags.has('--staged')))) {
    process.stdout.write(spawnSync('git', ['diff', '--no-index', '--', target, join(TEMPLATES, file)], { encoding: 'utf8' }).stdout);
  }
}
for (const { file, dest, target, state } of mirrors) {
  console.log(`${state} ${dest}`);
  if (showDiff && state === 'UPDATE' && !flags.has('--staged')) process.stdout.write(spawnSync('git', ['diff', '--no-index', '--', target, join(TEMPLATES, file)], { encoding: 'utf8' }).stdout);
}
for (const line of localExportMissing(plan)) console.log(line);
if (flags.has('--dry-run')) { console.log(`PLANNED ${plan.length + mirrors.length}`); await exit(0); }
const older = plan.filter(({ state }) => state === 'SOURCE_OLDER').length;
if (older) {
  console.error(`copy-templates: ${older} 個副本比來源 ${sourceRoot} 的 HEAD 新（上面的 SOURCE_OLDER），沒有複製任何檔；把來源換到含那些 commit 的版本再跑`);
  await exit(1);
}
if (diffs.length && !flags.has('--yes')) { console.log(`CONFIRM_OVERWRITE ${diffs.join(' ')}`); await exit(3); }

for (const { file, target } of [...plan, ...mirrors]) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(join(TEMPLATES, file)));
  chmodSync(target, statSync(join(TEMPLATES, file)).mode & 0o777);
}
/** 清單記的 commit（正本 repo 的歷史）已不是 HEAD 的祖先；合併中 MERGE_HEAD 的祖先也算祖先。淺 clone 缺歷史，查不出來就當沒過時。 */
const staleStamp = commit => !['HEAD', 'MERGE_HEAD'].some(head => sourceGit('merge-base', '--is-ancestor', commit, head).status === 0)
  && sourceGit('rev-parse', '--is-shallow-repository').stdout.trim() === 'false';
for (const { file, template, dest, target, state } of plan) {
  const entry = manifest.copies[dest];
  // #436：--staged 的 HEAD 只記給這次真的改到內容的副本；SAME 且清單沒過時（含 commit 仍是祖先，#998）的項目原樣保留。
  if (flags.has('--staged') && state === 'SAME' && entry?.template === template && entry.sha256 === sha256(target) && !staleStamp(entry.commit)) continue;
  const commit = (flags.has('--staged') ? git('rev-parse', 'HEAD') : git('log', '-1', '--format=%H', '--', join(TEMPLATES, file))).stdout.trim();
  manifest.copies[dest] = { template, commit, sha256: sha256(target) };
}
manifest.copies = Object.fromEntries(Object.entries(manifest.copies).sort(([a], [b]) => a.localeCompare(b)));
mkdirSync(dirname(manifestPath), { recursive: true });
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`COPIED ${plan.length + mirrors.length}`);
if (flags.has('--all') && verify()) await exit(1);
