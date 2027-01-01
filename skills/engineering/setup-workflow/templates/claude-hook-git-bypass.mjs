#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// Claude Code PreToolUse hook（Bash）：拒絕繞過 git hook 的指令，例如 `git -c core.hooksPath=/dev/null commit`、`--no-verify`、`-n` commit。
// 整合分支的 reference-transaction guard 與 pre-push gate 都靠 git hook；繞過即失去保護。
// 另攔以 shell `&` 背景化的長等待指令（`--long-wait` 指定）：前景 Bash 裡的 `&` 工作結束時不會觸發 task notification，
// 必須改用 Bash tool 的 run_in_background。與 git 無關，但 settings.json 只有使用者能改，沿用這支既有的 Bash PreToolUse hook。
// 另攔要整份讀的指令（`--whole-output` 指定）以管線接 grep／head／tail／cut：過濾會丟掉縮排明細行，cut 會截掉長行尾端的指令
// （文字規則寫了仍再犯，依「prose rules become scripts」改由 hook 擋，與背景化長等待指令同為拒絕）。
// 拒絕訊息要說明改成單獨一個 Bash 呼叫執行：只拿掉管線仍會與其他指令串在同一呼叫而再被拒或逾時（retro spay2 5014f17f#1、91b73b4b#1）。
// 另攔長跑 gate（`--exit-gate` 指定）以管線接 grep／head／tail／cut：Bash 回報的 exit code 是管線最後一支的，gate 失敗也通知 exit 0
// （retro spay2 b949589b#1：`check-contracts.sh | tail -15` 與 `fix-land.mjs … | tail -12` 都假綠，靠讀輸出才發現）。同一指令有 pipefail 時 exit code 正確，不攔；同一支 script 只印資料的形式（EXIT_GATE_READ_ONLY）不攔。
//   前面加 `time`、`command`、`nice`、`env X=1`、`timeout 60` 照樣算執行（retro spay2 78c47587#1），`--long-wait`、`--whole-output`、`--background-only` 相同（見 WRAPPER）。
//   拒絕訊息直接印出可重送的整行改寫（exitGateRewrite，spay2 #1171、retro 7f7996ad#3：同一 session 被拒 4 次、每次手打 log 路徑）：
//   頂層那段改成 `<gate…> > <log> 2>&1; rc=$?; <過濾…> < <log>`，log 放 session scratchpad（scratchpadDir），有串接時包成 `{ …; (exit $rc); }`；
//   頂層找不到時（迴圈、`$(…)`、`bash -c`、here-doc、註解）維持泛用改法訊息。
// 另攔 `<指令> | tail …; echo … $?`（內建規則，見 pipeStatusReason；spay2 #1171、retro e8432b34#3：`validate-site.mjs 2>&1 | tail -2; echo "site $?"`
//   印 `site 0`，實際 exit 1）：管線最後是 head／tail／cut、下一段讀 `$?`；訊息印出把 `$?` 換成 `${PIPESTATUS[0]}`（zsh `${pipestatus[1]}`）的整行。
// 另攔 pilot-handoff.mjs 與其他指令串接（`;`、`&&`、`||`、換行）：內建規則，不需要旗標，見 chainedHandoff。
//   第一個參數是 `--review`／`--review-done`（唯讀列清單、記回顧點，不交接）的段落不算交接，可與其他指令串接（retro spay2 687eb996#4、a1d68426#4）。
// 另攔要背景執行的指令（`--background-only` 指定）在前景執行：`tool_input.run_in_background` 不是 true 就拒絕（retro spay2 1677d177#1：前景 batch-land.mjs 擋住 session 10 分鐘）。
// `--long-wait` 的 spec 所在 pipeline（以 `;`、`&&`、`||`、換行切段，不以 `|` 切）以單一 `&` 結尾也攔（retro spay2 b0225c1b#1：`… 2>&1 | head -0 &`）。
// `--long-wait` 的 spec 前面串了其他指令（`&&`、`;`、`||`、換行；前面只有 `cd` 或變數指派不算）也拒絕，訊息「長等待指令（watcher）單獨一個背景呼叫」；
//   actionable：先跑前面的指令，再以 run_in_background 單獨執行 watcher（retro spay2 e320267d#5：task notification 的摘要是整串的描述，看不出哪個 worker 交件）。
// 任一拒絕時，指令含 here-doc（`<<`）或寫檔重導（`>`、`>>`、`2>`、`&>`；`2>&1`、`>&2`、`>/dev/null` 不算）就在訊息後加一行
//   「本指令中的寫檔也未執行；寫檔另開一個呼叫。」：不另外 actionable，照拒絕訊息改法重送時把寫檔拆成另一個呼叫（retro spay2 e9234021#4）。
// 任一拒絕時，被拒的是串接指令（`;`、`&&`、`||`、換行切出兩段以上，`cd`／變數指派不算）就再加一行
//   「被拒的整個 Bash 呼叫都沒有執行（含串在一起的其他指令與寫檔），改寫後全部重送。」：不另外 actionable，重送時別只重送被點名的那段
//   （retro spay2 b20cba58#3：`followups.mjs add … | tail` 與另一個 `tail` 串在一起被拒，之後沒有重送，followups 記錄與另一段都沒執行）。
//   串接中有一段帶 `--reason-file <路徑>` 時再加「先用 Write 寫 reason 檔，再單獨執行 `<script> --reason-file <路徑>`。」
//   （retro spay2 3eccd274#4：heredoc 寫 reason 檔再串 pilot-handoff.mjs 被拒，試錯一次才改成 Write ＋單獨呼叫）。
// 前景執行偵測（runs）也認 `node --test a.test.mjs b.test.mjs` 這類 node 選項與前面的其他測試檔：`--background-only verify-unit.test.mjs`
//   才攔得到 `node --test scripts/verify-unit.test.mjs | head`（retro spay2 31d564a6#2：實測 228 秒，超過前景 120 秒被移到背景，管線緩衝讓輸出檔一直是空的）。
// `--long-wait` 的 spec 所在段落帶 `--once` 時不算長等待（不等待、印一次就結束），`&` 背景化與串接都不攔；同一呼叫裡其他沒帶 `--once` 的
//   長等待段落照攔（retro spay2 a5403bfb#1：`pilot-status.mjs --drain; batch-watch.mjs --once <handle>` 被誤擋，tick 本來就要求 `--once` 唯讀探查）。
// `--long-wait` 只認執行該 script 的段落（node［不含 `--check`／`-c`／`--help`／`--version`］、bash／sh 或直接執行，可帶路徑）：`node --check <spec>`、
//   grep 參數與直譯器 here-doc 字串裡的字樣不算（retro spay2 1112b followups 617，retro 1116a：`node --check scripts/x.mjs && node --check scripts/batch-watch.mjs`
//   被當成 watcher 前面串了其他指令而誤擋）。
// 「執行該 script」的判定（runs）各規則共用：`--background-only`、`--exit-gate` 與 pilot-handoff.mjs 串接也不認 `node --check`／`-c`／`--help`／`--version`，
//   路徑前綴不含 `=`（`F=scripts/x.mjs` 是變數指派，不是執行），變數指派的值不以 `(` 開頭（`ARGS=(--long-wait x.mjs …)` 是陣列）
//   （retro spay2 db0c0090#2：子代理回報「指令字面含檔名就被擋」，重現兩筆原指令後真正原因是 `node --check scripts/batch-land.mjs`、
//   `node --check pilot-handoff.mjs && echo ok` 與 `F="scripts/batch-la""nd.mjs"`；1119b 的 `--long-wait` 實例是 `node -e` 字串內以動態 import 載入 batch-watch 的指令，
//   直譯器 -e 內 `import(`／`require(` 的括號被當成段落開頭；heredoc 內文與 `sed -i … <path>` 原本就不算）。
// `--long-wait` 只看 shell `&` 與串接，攔不到前景呼叫；兩者互不取代，`--exit-gate` 也獨立判定，同一支 script 可以同時帶。
// 另攔 `grep -o` 的 pattern 有兩個以上 `.\{0,<n>\}`／`.{0,<n>}`／`[^.]\{0,<n>\}` 且第二大的 n ≥ 40（前後文各取 n 字）：內建規則，不需要旗標，見 wideGrepReason。
//   Claude Code 的 grep 是 ugrep，兩段寬範圍重複常報 `exceeds complexity limits`、exit 2（隨資料而變；單邊 1000 可，`-P` 不受影響）。訊息「grep -o 的 pattern 前後都有 `.{0,n}`」；actionable：專案有 `scripts/doc-excerpt.mjs`（以 $CLAUDE_PROJECT_DIR 判斷）時
//   改用 `node scripts/doc-excerpt.mjs '<詞>' <檔案>…`，否則改用 Python（retro spay2 bdabcbed#1：#295 後同一錯又踩兩次，doc-excerpt.mjs 沒人導過去）。
// 另攔 `git grep` 的 pattern 以寬範圍開頭（`.{0,<n>}X`，n ≥ 40；不論有沒有 `-o`）：見 slowGitGrepReason。git 的 regex 引擎不報錯但極慢，
//   docs/agents 上 20 秒跑不完，一支曾吃約 11 核超過 6 分鐘；`-P` 同樣式 0.12 秒（retro spay2 11e23c08#1、3750d946）。
//   訊息「git grep 的 pattern 以 `.{0,n}` 開頭」；actionable：改用 `git grep -P`，或同上的 doc-excerpt.mjs／Python。
// 另攔 `while`／`until` 迴圈裡的 `pgrep -f`（內建規則，見 selfMatchLoopReason）：訊息「while／until 迴圈裡的 `pgrep -f` 會比對到執行這個迴圈的 shell 本身」；
//   actionable：改用 run_in_background 的完成通知，或取 pid 後 `while kill -0 <pid>`（retro spay2 1a01bf03#1：#961 worker 卡 2 小時）。
// 另攔讓 HEAD 離開分支的 `git checkout <rev>`（不帶路徑，含 `git checkout <rev> --` 後面沒有路徑）與 `git switch --detach`／`-d`、`git checkout --detach`（內建規則，見 detachReason）：
//   訊息「會讓 HEAD 離開分支（detached HEAD）」；actionable：讀舊版用 `git show <rev>:<path>`（retro spay2 db00b6a5#1：worktree 內 `git checkout -q 7da0a2eae -- 2>/dev/null`
//   想讀舊檔，HEAD 離開任務分支）；暫存 clone 用 `git switch -c <tmp> <rev>`（spay2 retro c31287e9#1：scratchpad 內 clone 的 `git checkout --detach` 被擋，只加訊息、不放寬規則）。不分主 checkout 或 worktree：主 checkout 的 claude-hook-main-checkout.mjs 放行 `checkout … --` 與非本機分支的 rev，兩邊都會踩到。
//   唯一的例外是 `--detach`／`-d <本機分支>` 在本來就 detached HEAD 的工作樹上（#548：investing 的 collector-develop 以 `git checkout --detach develop` 刷新）：只有這時呼叫 git 查工作樹（見 detachedOnBranch）。
//   前段只能是 `git fetch`（可接 `| tail`／`| head`）或 `cd` 到 cwd 本身（#848）；其他前段照擋，訊息說明只能單獨一個呼叫或只接在 `git fetch` 之後。
//   不帶 `--detach` 的 `git checkout <rev>` 不呼叫 git，`<rev>` 以字面判斷：7–40 位十六進位、含 `~`／`^`／`@{`（`@{-N}` 同 `-`，不算）、`HEAD` 開頭帶後綴，或 `origin/`、`refs/remotes/`、`refs/tags/` 開頭；
//   分支名稱、`-`、建分支（`-b`／`-B`／`--orphan`）與帶路徑的 `git checkout <rev> -- <path>`、`git checkout <rev> <path>` 放行。
// 另攔分隔字沒加引號的 here-doc（`<<EOF`、`<<-EOF`）本文含沒跳脫的反引號（內建規則，見 heredocBacktickReason）：訊息「here-doc 分隔字沒加引號（<<EOF），本文的反引號會被 shell 當成命令替換執行：<該行>」；
//   actionable：分隔字改加引號（<<'EOF'；`<<-EOF` 的提示保留 `-`，#939），變數改由環境變數或 argv 傳入；真的要命令替換改寫 `$(…)`（retro spay2 8fe6c812#1：`python3 - <<EOF` 貼的 note 66411 路徑與 hash 全空）。
//   `<<'EOF'`／`<<"EOF"`／`<<\EOF`、本文只有 `$(…)` 或 `\``、引號與註解裡的 `<<EOF` 不攔。
//   不另外認算術（#955 退回 #939 起的算術特例）：`$((1<<2))`、`((a<<2))` 的 `<<2` 也當成分隔字 2 的 here-doc。
//   搬家前 zsh-equals 的判定另外留著當底，兩邊任一擋下就擋（#1035，見 floorBacktick）：新讀法比它鬆的地方每次比對都再找到一批。
// 讀法不確定時（算術或 `${…}` 裡的 `<<`／`#`、緊接在 `)` 或 `字\⏎` 後的 `#`、分隔字含 `$`、跨行或含引號、反引號、反斜線、`#` 的 `"$((`、不成對的引號、沒有結尾標記的 here-doc、
//   反引號替換裡的跳脫、`#`、`<<` 或不成對引號、`${…}` 裡提早出現的 `}` 或 `)`、反引號或另一層引號、雙引號 `$(…)` 裡可能是關鍵字的 `case`）改看原文（#993，investing#987 第三次 review）：
//   原文有 `--no-verify`、改寫 `core.hooksPath` 或 `commit -n` 就拒絕（UNCERTAIN_SHAPE），here-doc 反引號同樣逐一看原文的 `<<`；不管它在不在引號裡，寧可多攔。
//   差分測試在 heredoc-hook-pair.test.mjs：真的執行到繞過的形狀都要 exit 2。
// 另攔證明不了 here-doc 本文是資料的指令（內建規則，見 unprovenHeredoc 與 UNPROVEN_HEREDOC；#1012，investing#987 第四次比對：`true;bash <<\E`、
//   沒加引號本文的 `$(…)` 都被當成資料丟掉）：原文有繞過字樣時，以只認得小文法的 readStrictly 重讀整條指令，讀不懂、或本文可能流進不明的指令就擋。
//   actionable：文字用 Write 寫進檔案，或把寫檔和執行拆成兩個呼叫。先寫成檔案、下一個呼叫才執行的不在範圍。
//   同一個呼叫裡把寫好的檔搬到別的名稱再執行，或把檔案、變數交給不認得的程式（`open f.command`、`launchctl load`、zsh 的 `noglob $=x`），一樣擋（#1029，見 handsOver；
//   直譯器執行剛寫的檔、交出 .md／.txt／.json 說明檔不算）；
//   替換裡有含括號或引號的註解也擋：bash 3.2 照樣數它們。
// 會執行引數文字的指令（`eval`、`sh -c`、`<<<`、ssh、直譯器 -c）的引數由幾段引號與裸字接成時，照 shell 接起來再比對整個字（見 joinedArguments；#1034，investing#987 第五次比對：
//   `eval ""git" push --no-verify"` 只有緊接在 `eval ` 後的那段引號被當成指令）；`eval`、ssh 的引數本來就以空白接起來執行，所以全部一起看。
// 另攔雙引號內跨行的 `$((` 讀成算術與命令替換時收尾引號不同（內建規則，見 doubleQuoted 與 AMBIGUOUS_QUOTE；#957，investing#987：
//   `echo "$((echo '"'⏎) )"; git push --no-verify; : '⏎'` 照文字讀法在 `'"'` 收尾，後面的單引號吞掉 `--no-verify`）：hook 判斷不了哪些指令會執行，整個拒絕，
//   訊息「雙引號內跨行的 `$((` 可讀成算術或命令替換…」；actionable：命令替換改寫成 `$( (`，算術寫成一行或先存進變數。
// `--background-only` 另有內建項目 BUILTIN_BACKGROUND_ONLY（`orca-session-send.mjs --when-idle`，retro spay2 1a01bf03#8），訊息同 `--background-only`。
// 另攔 `sed` 經 symlink 讀 Claude Code 的 tool-results 存檔（內建規則，見 symlinkedSedReason；retro spay2 a8ac7c86#1：Orca profile 的設定目錄
//   `projects` 是 symlink，`f=<…/projects/<專案>/<session>/tool-results/x.txt>; sed -n '/### C2:/,/### C19:/p' $f | cut -c1-700` 停在權限提示 11.5 小時，auto 模式也沒有自動放行）：
//   某個 sed 段落的檔案運算元是 tool-results 存檔路徑（字面，或同一指令內 `var=<路徑>` 之後的 `$var`／`${var}`／`"$var"`）、該路徑的 realpath 與字面不同、
//   且 script 不是純行號列印（`-n` 加 `<N>p`／`<N>,<M>p`）才攔。訊息「sed 經 symlink 讀 tool-results 存檔」；actionable：改用 Read 工具帶 offset／limit、`grep -n`，或 `awk '/起/,/迄/'`。
//   純行號列印的 sed、讀 stdin 的 sed（沒有檔案運算元）、其他指令讀該路徑、sed 讀其他路徑、路徑不存在或沒有經 symlink 都放行（實測 Claude Code 不會問）。
// 用法：node scripts/claude-hook-git-bypass.mjs [--long-wait <spec>]… [--whole-output <spec>]… [--exit-gate <script 名稱>]… [--background-only <spec>]…
//   spec 是「script 名稱[ 旗標]」，例如 `watch.mjs` 或 `queue.mjs --wait`：帶旗標時同段指令要有該旗標才算。不帶時只攔 git 繞過。
// stdin 是 hook JSON（tool_input.command、tool_input.run_in_background）；命中時 exit 2，stderr 交回 agent；其他情況 exit 0 不輸出。
// 底線（hook-floor/）：這裡的判定放行後，主程式再跑一次凍結的舊版 hook，舊版會擋的照樣擋；所以改這裡的判定只會影響「多擋」，不會少擋。
//   不要改 hook-floor/ 的檔（原因與核對方式見 hook-floor/run.mjs）。各 export 只是新版判定，整支 hook 的結果要以行程的 exit code 為準。
// copy-templates: requires hook-floor/run.mjs hook-floor/git-bypass.mjs
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { doubleQuoteEnd } from './lib/shell-quote.mjs';

// 引號內會被執行的情形：shell 的 -c、eval、ssh、watch；另一支直譯器的 -c／-e；管線或 here-string 餵給 shell。
const SHELL_NAME = String.raw`(?:ba|z|da|k|fi)?sh`;
const FEEDS_SHELL = new RegExp(String.raw`^[^;\n]*?\|&?\s*(?:sudo\s+)?(?:\S*\/)?${SHELL_NAME}\b`);
const PIPE_TO_SHELL = new RegExp(String.raw`\|&?\s*(?:sudo\s+)?(?:\S*\/)?${SHELL_NAME}\b`, 'g');
const LINE_OR_LIST_END = /[;\n]/g;
const HEREDOC_SHELL = new RegExp(String.raw`(?:^|[\s/])${SHELL_NAME}(?:\s+-\S*)*\s*<<`);
const SSH_WORD = /(?:^|[\s/])ssh\s/g;
const INTERPRETER = /python|node|perl|ruby/;
const HEREDOC_CODE = /(?:^|[\s/])(?:python[\d.]*|node|perl|ruby)(?:\s+-\S*)*\s*<</;
const SHELL_WORD = new RegExp(`^${SHELL_NAME}$`);
const RUNNER_WORD = new RegExp(`^(?:${SHELL_NAME}|su|flock|script)$`);
const CODE_WORD = /^(?:python|node|perl|ruby)$/;
const REMOTE_WORD = /^(?:ssh|watch|parallel)$/;
/** SHELL_WORD、RUNNER_WORD、CODE_WORD 任一個；多數的字都不是，先問這一條（#1037）。 */
const NAMED_WORD = new RegExp([SHELL_WORD, RUNNER_WORD, CODE_WORD].map(({ source }) => source).join('|'));
const NO_NAMES = Object.freeze({ shell: false, runner: false, code: false });

// 逐字元的分類查表，不逐字元跑 regex：長指令的時間大半花在這裡（#1037）。
const charTable = pattern => Uint8Array.from({ length: 128 }, (_, code) => Number(pattern.test(String.fromCharCode(code))));
const BLANK_CHARS = charTable(/\s/);
const WORD_CHARS = charTable(/\w/);
/** commandView 裡除了照抄什麼都不做的字元。`=` 不算：它後面的字要看是不是會執行的引數。 */
const PLAIN_CHARS = charTable(/[\w.,/:+%@~^*?!>-]/);
/** text[i] 起一串 PLAIN_CHARS 的結尾；獨立成函式，寫在 commandView 的迴圈裡時 V8 會反覆退回未最佳化的程式。 */
function plainEnd(text, i) {
  let end = i;
  for (let code = text.charCodeAt(end); code < 128 && PLAIN_CHARS[code]; code = text.charCodeAt(end)) end++;
  return end;
}
/** 同 `/\s/`（含全形空白這類非 ASCII 的）。 */
const isBlank = code => (code < 128 ? BLANK_CHARS[code] === 1 : /\s/.test(String.fromCharCode(code)));
/**
 * 目前段落讀到這裡，接著的引數會不會被執行。逐字累積固定大小的狀態，不留段落文字：每個 `-e`／`-c` 後都重掃整段是平方級（#993、#1034），
 * 只留一截又會在切點落進長空白時認不出 `eval`、`-c`（#1034 重派）。判定等於拿整段文字比對：
 *   shell：`eval` 或 ssh 這類在前，或同一行有 shell 名稱、結尾是 `-c`（可和別的字母併寫）或 `<<<`；code：同一行有直譯器名稱、結尾是 -c／-e／--eval（可接 `=`）。
 */
export function segmentTracker() {
  // names：這一行出現過的指令名稱；beforeBlank：最後一個空白之前的 names（那個空白可能就是換行）；flagNames：目前的旗標之前的。
  let names;
  let beforeBlank;
  let flagNames;
  // lead：空白或 `/` 之後連續的 \w（名稱最長 8 字，多的不留；python 後的數字也不留）；bare：這個字到目前為止只有 lead。
  let lead;
  let bare;
  // flag：空白之後的旗標，`-` 加最後一個字母，或 `--eval` 的開頭；不是旗標為空字串。
  let flag;
  let blank;
  let angles;
  // 結尾是哪一種會執行引數的寫法；接著的空白不影響。
  let remote;
  let evals;
  let dashC;
  let hereString;
  let code;
  /** 回到段落開頭。 */
  const reset = () => {
    names = beforeBlank = flagNames = NO_NAMES;
    lead = flag = '';
    bare = true;
    blank = remote = evals = dashC = hereString = code = false;
    angles = 0;
  };
  reset();
  const closeLead = () => {
    if (NAMED_WORD.test(lead)) names = { shell: names.shell || SHELL_WORD.test(lead), runner: names.runner || RUNNER_WORD.test(lead), code: names.code || CODE_WORD.test(lead) };
    lead = '';
  };
  const nextFlag = c => {
    if (c === '-') return blank ? '-' : flag === '-' ? '--' : '';
    if (flag === '') return '';
    if (flag.startsWith('--')) return '--eval'.startsWith(flag + c) ? flag + c : '';
    return /[a-zA-Z]/.test(c) ? `-${c}` : '';
  };
  const step = (c, unit) => {
    if (isBlank(unit)) {
      if (bare && lead) {
        remote ||= REMOTE_WORD.test(lead);
        evals ||= lead === 'eval';
      }
      if (lead) closeLead();
      beforeBlank = names;
      if (c === '\n') names = NO_NAMES;
      bare = true;
      flag = '';
      angles = 0;
      blank = true;
      return;
    }
    if (c === '/') {
      if (lead) closeLead();
      bare = true;
    } else if (bare && unit < 128 && WORD_CHARS[unit]) {
      if (lead.length <= 8 && !(lead === 'python' && /\d/.test(c))) lead += c;
    } else {
      if (lead) closeLead();
      bare = false;
    }
    if (blank) flagNames = beforeBlank;
    flag = nextFlag(c);
    blank = false;
    angles = c === '<' ? angles + 1 : 0;
    evals = false;
    dashC = flag === '-c' && flagNames.runner;
    hereString = angles >= 3 && names.shell;
    code = c === '=' ? code : (flag === '-c' || flag === '-e' || flag === '--eval') && flagNames.code;
  };
  return {
    add(text) { for (let i = 0; i < text.length; i++) step(text[i], text.charCodeAt(i)); },
    reset,
    /** `eval`、ssh 這類指令把之後的引數全部以空白接起來執行；其他寫法只執行接著的那一個字。 */
    runsAll: () => remote || evals,
    runsShell: () => remote || evals || dashC || hereString,
    runsCode: () => code,
  };
}
/** heredocWord 的結果 → heredocEnd 要的 { word, strip }：只有 `<<-` 剝結尾標記行首的 tab（#939）。 */
const heredocOf = ({ delimiter, strip }) => ({ word: delimiter, strip });

/**
 * 這次掃描有沒有讀法不確定、而且因此藏住文字的地方（#993）。逐一修正 parser 的讀法在 #950、#953、#955、#957 都漏了下一個形狀，
 * 所以讀不準時不猜：立這個旗標，bypassReason 與 heredocBacktickReason 改以原文另外比對一次（見 rawBypass、rawBacktick），分不開就擋。
 */
const uncertain = { found: false };

/**
 * closingParen 這次掃描還能走的步數。記住結果後一般指令是線性的；here-doc 分隔字還沒換行的位置記不住，刻意堆疊時仍是平方級，
 * 而 hook 逾時等於放行。用完就丟例外，主程式的 catch 以 exit 2 拒絕（同 #959）。
 */
const MAX_STEPS = 3_000_000;
const budget = { steps: MAX_STEPS };

/**
 * 這次掃描遇過看字面分不出是不是註解的 `#`：`)` 之後（`(a)#` 是註解，`<(a)#`、`x=(a)#` 是字的一部分，zsh 又不同），
 * 以及全形空白、NBSP、跳脫空白之後（JS 的 \s 與 shell 的空白不同）；或含跳脫撇號的 `$'a\'b'`。讀錯就會藏住同一行後面的指令或弄錯引號的範圍，
 * 所以遇到時整條的引號都不可信：bypassReason 以 mentionsAnywhere 看原文，有繞過的字樣就擋；只有 runsNoText 證明字串不會被執行才放行。
 */
const murky = { found: false };

/** 這條指令是不是只有單獨一支直譯器（見 loneInterpreter）。 */
const lone = { found: false };

let scanned = null;

/** 掃描開頭：換了指令就把旗標歸零、清掉記住的結果；同一個指令接著用，旗標也留著（記住的結果不會再立一次旗標）。 */
function resetScan(command) {
  if (command === scanned) return;
  scanned = command;
  uncertain.found = false;
  quoteAmbiguity.found = false;
  murky.found = false;
  lone.found = loneInterpreter(command);
  memos.clear();
  budget.steps = MAX_STEPS;
}

/** text[at] 前面有奇數個反斜線。 */
function escaped(text, at) {
  let k = at;
  while (text[k - 1] === '\\') k--;
  return (at - k) % 2 === 1;
}

/** shell 的空白只有空白、tab 與換行；JS 的 \s 還含全形空白、NBSP、\r 等，shell 把它們當一般字元（#1035：`標題　#498` 的 # 不是註解）。 */
const SHELL_BLANK = /[ \t\n]/;

/** text[i] 是 `#` → 是不是註解開頭：在字的開頭才是，跳脫過的空白、分隔符是字的一部分。
 *  `\⏎#` 也算：前一行是註解時反斜線不接續；接在字後面時（`a\⏎#b`）其實不是註解，由 noteComment 標成不確定。 */
const startsComment = (text, i) => {
  if (i === 0) return true;
  const before = text[i - 1];
  const comment = /[ \t\n;&|()]/.test(before) && (before === '\n' || !escaped(text, i - 1));
  if (before === ')' || comment !== /[\s;&|(]/.test(before)) murky.found = true;
  return comment;
};

/**
 * 追蹤目前是不是在還沒收尾的 `((`、`${`、`$[`、下標 `[` 裡：那裡的 `<<` 是位移、`#` 不是註解。
 * 只用來標示不確定（uncertain），不改變讀法：四輪想在這裡認出算術的修正都被繞過（#939、#950、#953、#955）。
 */
function nesting() {
  let depth = 0;
  let arithmetic = -1;
  const braces = []; // 各層 `${` 開頭時的括號層數
  let bracket = 0;
  return {
    feed(text, i) {
      const c = text[i];
      if (c === '(') {
        if (arithmetic < 0 && (text[i + 1] === '(' || text[i - 1] === '(')) arithmetic = depth;
        depth++;
      } else if (c === ')') {
        // `${x:-)}` 的 `)` 是文字，closingParen 卻當成收尾
        if (braces.length && depth <= braces.at(-1)) uncertain.found = true;
        if (depth > 0) depth--;
        if (depth <= arithmetic) arithmetic = -1;
      } else if (c === '{' && text[i - 1] === '$') braces.push(depth);
      else if (c === '}' && braces.length) {
        // `${x:-$(echo })}` 的第一個 `}` 不是收尾，之後的層數不可靠
        if (depth > braces.at(-1)) uncertain.found = true;
        else braces.pop();
      } else if (c === '`' && braces.length) uncertain.found = true;
      else if (c === '[') bracket++;
      else if (c === ']' && bracket > 0) bracket--;
    },
    inside: () => arithmetic >= 0 || braces.length > 0 || bracket > 0,
  };
}

/** text[i] 在行尾接續之後，而且接續之前不是字的邊界：`#` 其實接在上一行的字後面（跳脫的空白也是字的一部分，接續可以連續好幾行，#1035）。 */
function joinsWord(text, i) {
  let k = i;
  while (text[k - 1] === '\n' && escaped(text, k - 1)) k -= 2;
  return k < i && k > 0 && !(SHELL_BLANK.test(text[k - 1]) && !escaped(text, k - 1));
}

/** 註解藏住這一行其餘的文字；`)` 後的 `#` 可能是 `$(x)#y` 這種字的一部分，`\⏎` 後的可能接著上一行的字，和 `${…}`、算術裡的 `#` 一樣不確定。 */
function noteComment(text, i, inside) {
  if (inside || text[i - 1] === ')' || joinsWord(text, i)) uncertain.found = true;
}

/**
 * 反引號替換的內容（開頭之後到下一個沒跳脫的反引號）：shell 先以反引號切出內容、去一層跳脫才讀引號與註解，這裡卻和外層一起讀。
 * 內容有跳脫、`#`、`<<` 或不成對的引號時兩種讀法可能不同，標成不確定。回傳收尾反引號的位置；沒有收尾時為文字長度。
 */
function noteBackticks(text, start) {
  let end = start + 1;
  while (end < text.length && text[end] !== '`') end += text[end] === '\\' ? 2 : 1;
  const sub = text.slice(start + 1, end);
  if (/[\\#]|<</.test(sub) || sub.split("'").length % 2 === 0 || sub.split('"').length % 2 === 0) uncertain.found = true;
  return end;
}

const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
const ANSI_ESCAPE = /\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/g;

/** `$'…'` 的內容解開跳脫。 */
const decodeAnsi = text => text.replace(ANSI_ESCAPE, (_, hex, u4, u8, octal, other) => {
  const code = octal ? parseInt(octal, 8) : parseInt(hex ?? u4 ?? u8, 16);
  if (other === undefined) return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  return ANSI_ESCAPES[other] ?? other;
});

/** text[start] 是 `$'` → 同 singleQuoted，反斜線跳脫下一字（`$'\''` 是一個撇號，#993）；不成對為 null。 */
function ansiQuoted(text, start) {
  let end = start + 2;
  while (end < text.length && text[end] !== "'") end += text[end] === '\\' ? 2 : 1;
  if (end >= text.length) return null;
  if (text.slice(start + 2, end).includes("\\'")) murky.found = true;
  return { literal: decodeAnsi(text.slice(start + 2, end)), subs: [], end: end + 1 };
}

/** text[i] 開始一個引號字串（`'…'`、`"…"`、`$'…'`、`$"…"`）→ 讀出它的函式結果；不是引號為 undefined，不成對為 null。 */
function quotedAt(text, i) {
  const c = text[i];
  if (c === "'") return singleQuoted(text, i);
  if (c === '"') return doubleQuoted(text, i);
  if (c !== '$') return undefined;
  if (text[i + 1] === "'") return ansiQuoted(text, i);
  return text[i + 1] === '"' ? doubleQuoted(text, i + 1) : undefined;
}

/** text[start] 是單引號開頭 → 結束位置與內容；不成對為 null。 */
function singleQuoted(text, start) {
  const end = text.indexOf("'", start + 1);
  return end < 0 ? null : { literal: text.slice(start + 1, end), subs: [], end: end + 1 };
}

/** text[start] 是雙引號開頭 → 結束位置、內容（去掉跳脫）與其中會執行的 `$(…)`、反引號；不成對為 null。
 *  `$((…))` 也走 `$(` 分支，整段進 subs，寧可多攔（#955：#939 起的算術特例三輪修正後仍能 `--no-verify` 繞過，整個退回）。
 *  closingParen 不認算術：`$((1<<E` 的 `<<E`、`$(( 1 #))` 的 `#` 會一路吞到換行之後，把收尾引號後面的指令當成 here-doc 本文或註解
 *  （investing#987 的五條反例）。所以 `$((` 開頭的替換跨行或找不到結尾時兩種讀法都留：命令替換讀法的內容照樣進 subs，
 *  另外把 `$((` 當文字繼續掃這個雙引號，結尾是之後第一個收尾引號；範圍內再出現的 `$((` 已在 subs 裡，只當文字（巢狀才不會各掃一遍）。
 *  命令替換讀法有結尾時，它之後的收尾引號要和文字讀法的同一個（#957：`"$((echo '"'⏎) )"` 的文字讀法在 `'"'` 收尾，
 *  後面的 `'` 開出單引號吞掉 `git push --no-verify`）。不同時當成不成對（回 null），並記在 quoteAmbiguity，bypassReason 據此整個拒絕：
 *  兩種讀法之後的文字各自比對都可能漏（原文比對被換行切開、`"git"` 不比對），hook 判斷不了哪些指令會執行。
 *  命令替換讀法找不到結尾（`"$(( 1 #))"`）只剩文字讀法，它的內容不會進 subs（#993：`"$(((x=1<<2)); git push --no-verify⏎)"`），
 *  所以內容不只是單純算式時都標成不確定（uncertain），由原文比對補上。 */
function doubleQuoted(text, start) {
  const quoted = memoized(text, 'quote', start + 1, quotedFrom);
  // 記住的結果不會再走 closingParen，所以在這裡看；讀不完整的（null、AMBIGUOUS）沒有這一欄，也可能找過。
  if (quoted?.parens !== false) pass.parens = true;
  if (quoted !== AMBIGUOUS) return quoted;
  quoteAmbiguity.found = true;
  return null;
}

/** quotedFrom 的結果：跨行 `$((` 的兩種讀法收尾引號不同。 */
const AMBIGUOUS = Object.freeze({});

/** 這次 bypassReason 掃描中是否遇過 AMBIGUOUS；bypassReason 開頭歸零。 */
const quoteAmbiguity = { found: false };

/** 從 text[from] 起掃到雙引號收尾（doubleQuoted 的本體；開頭引號在 from 之前）。 */
function quotedFrom(text, from) {
  let literal = '';
  const subs = [];
  let arithmeticUntil = -1;
  // 還沒收尾的 `${`：裡面的引號另起一層（`"${x:-"'"}"`），這裡只看到第一個 `"` 就收尾。
  let brace = 0;
  // 兩種讀法都留的 `$((` 在命令替換讀法下的 `)` 之後一格。文字讀法剛好掃到這格時，之後兩種讀法的掃法相同，收尾引號必然一樣；
  // 在這格之前收尾或跳過它（範圍內的 `$(`、反引號、反斜線越過結尾）就是不一致。不另外遞迴掃命令替換讀法之後的部分：
  // 依序的跨行 `$((` 各遞迴一次是平方級，3000 個就 stack overflow（#957 review 第 1 輪）。
  let checkpoint = -1;
  for (let i = from; i < text.length;) {
    if (i === checkpoint) checkpoint = -1;
    else if (checkpoint >= 0 && i > checkpoint) return AMBIGUOUS;
    if (text[i] === '"') {
      if (brace > 0) uncertain.found = true;
      return checkpoint < 0 ? { literal, subs, end: i + 1, parens: literal.includes('$(') } : AMBIGUOUS;
    }
    if (text[i] === '\\') {
      literal += /["\\$`]/.test(text[i + 1] ?? '') ? text[i + 1] : text.slice(i, i + 2);
      i += 2;
    } else if (text.startsWith('$((', i) && i < arithmeticUntil) {
      literal += '$((';
      i += 3;
    } else if (text.startsWith('$(', i)) {
      const before = uncertain.found;
      const end = closingParen(text, i + 2);
      // 同一行、沒有引號、註解與 `${…)` 的 `$((…))`：括號對應沒有別的讀法，內容又整段進 subs，沒有藏住東西。
      if (text[i + 2] === '(') uncertain.found = before || end < 0 || /['"`\\#\n]|\$\{[^{}]*\)/.test(text.slice(i, end + 1));
      // `case x in x)` 的 `)` 會被當成收尾，後面的指令就成了雙引號裡的文字。
      if (!uncertain.found && end >= 0 && memos.get(text).cases?.some(at => at > i && at < end)) uncertain.found = true;
      if (text[i + 2] === '(' && (end < 0 || text.slice(i, end).includes('\n'))) {
        if (end >= 0) {
          subs.push(text.slice(i + 2, end));
          checkpoint = end + 1;
        }
        arithmeticUntil = end < 0 ? text.length : end;
        literal += '$((';
        i += 3;
        continue;
      }
      if (end < 0) return null;
      subs.push(text.slice(i + 2, end));
      literal += text.slice(i, end + 1);
      i = end + 1;
    } else if (text[i] === '`') {
      const end = noteBackticks(text, i);
      if (end >= text.length) return null;
      subs.push(text.slice(i + 1, end));
      literal += text.slice(i, end + 1);
      i = end + 1;
    } else {
      if (text[i] === '{' && text[i - 1] === '$') brace++;
      else if (text[i] === '}' && brace > 0) brace--;
      literal += text[i++];
    }
  }
  return null;
}

/** doubleQuoted 與 closingParen 依 (text, 種類, 起點) 記住結果：兩者只依 text 與起點而定。
 *  closingParen 掃進後面的雙引號、雙引號又為 `$((` 呼叫 closingParen，同一個起點不記住會被各層重掃，每多一行 `"$(( 1 #))"` 耗時翻倍（#957）。
 *  依 text 分開記（命令替換的內容會另外遞迴掃），超過 MEMO_TEXTS 份整份清掉重來。 */
function memoized(text, kind, start, compute) {
  let memo = memos.get(text);
  if (!memo) {
    if (memos.size >= MEMO_TEXTS && !bodyScans.depth) memos.clear();
    memos.set(text, memo = new Map());
  }
  // 鍵是數字：起點乘 2，雙引號（'quote'）加 1。
  const key = start * 2 + (kind === 'quote');
  let result = memo.get(key);
  if (result === undefined) memo.set(key, result = compute(text, start));
  return result;
}

const memos = new Map();
const MEMO_TEXTS = 64;
/** 正在掃描 here-doc 本文的層數（expandsCase）：外層的掃描還沒結束，這時不清 memos。 */
const bodyScans = { depth: 0 };

/**
 * here-doc 開頭那行（可能含引號內的換行）把 here-doc 餵給 ssh，同 `/(?:^|[\s/])ssh\s[^\n]*<</`。
 * 那條 regex 從每個 ssh 各掃到行尾，很多 ssh 時是平方級（#1038）：同一行第一個 ssh 之後沒有 `<<`，後面的 ssh 也不會有，直接跳到行尾。
 */
function feedsSsh(head) {
  let marker = 0;
  SSH_WORD.lastIndex = 0;
  while (SSH_WORD.test(head)) {
    const at = SSH_WORD.lastIndex;
    if (marker < at) marker = head.indexOf('<<', at);
    if (marker < 0) return false;
    const newline = head.indexOf('\n', at);
    if (newline < 0 || marker < newline) return true;
    // 退回去的 4 個字：`ssh\s` 的 \s 可以就是這個換行；at - 1 是上一個 \s，可以同時是下一個 ssh 前面的空白
    SSH_WORD.lastIndex = Math.max(newline - 4, at - 1);
  }
  return false;
}

/**
 * heredocEnd 切出的範圍（本文加結尾標記行）去掉最後一行，同 `replace(/[^\n]*\n?$/, '')`。
 * 那條 regex 沒有開頭錨點，會從長行的每個位置各掃到行尾：本文是一行很長的文字時是平方級，超過 hook 逾時等於放行（#1038）。
 */
function withoutLastLine(text) {
  const end = text.endsWith('\n') ? text.length - 1 : text.length;
  // end 為 0 時不能問 lastIndexOf('\n', -1)：負的起點當成 0，會找到那個結尾換行
  return end ? text.slice(0, text.lastIndexOf('\n', end - 1) + 1) : '';
}

/** 換行之後的 here-doc 內容（delimiters 是 heredocOf 的 { word, strip }，依出現順序）：回傳結束標記那行之後的位置；找不到標記為 -1。
 *  `<<` 的結尾標記要整行相符，只有 `<<-` 先剝行首 tab（bash、zsh 都是；#939：`<<EOF` 被 `<TAB>EOF` 提前結束）。 */
function heredocEnd(text, lineStart, delimiters) {
  let at = lineStart;
  for (const { word, strip } of delimiters) {
    for (;;) {
      if (at >= text.length) return -1;
      const newline = text.indexOf('\n', at);
      const line = text.slice(at, newline < 0 ? text.length : newline);
      at = newline < 0 ? text.length : newline + 1;
      if ((strip ? line.replace(/^\t+/, '') : line) === word) break;
    }
  }
  return at;
}

/** text[start] 在 `$(` 之後 → 對應 `)` 的位置（略過引號、註解與 here-doc）；找不到為 -1。
 *  不另外認算術（#955）：`$((1<<2))` 的 `<<2` 也當 here-doc、`#` 也當註解；雙引號內的 `$((` 怎麼補見 doubleQuoted。 */
function closingParen(text, start) {
  pass.parens = true;
  return memoized(text, 'paren', start, parenFrom);
}

/** 可能是關鍵字的 `case`（字母之間可有行尾接續）；前一個字元由呼叫端看。 */
const CASE_WORD = /c(?:\\\n)*a(?:\\\n)*s(?:\\\n)*e(?=\s|\\\n)/y;

/** text[i] 是不是可能是關鍵字的 `case`。呼叫端已略過引號、註解與 here-doc 本文，commit 訊息裡的英文單字不會走到這裡（#993）；
 *  沒加引號的參數（`echo in case x`）和關鍵字分不開，一律算。 */
function startsCase(text, i) {
  CASE_WORD.lastIndex = i;
  return /[\s;&|()`]/.test(text[i - 1] ?? ' ') && CASE_WORD.test(text);
}

/**
 * 沒加引號的 here-doc 本文照樣執行 `$(…)`：本文裡會展開的 `$(` 之內有沒有可能是關鍵字的 `case`。跳脫的 `\$(` 不展開，引號裡的 case 不算（同 startsCase）。
 * 本文先去掉行尾接續（`$\⏎(`），各 shell 對註解行尾的接續讀法不同，所以沒去掉的也看一次。
 */
function bodyHasCase(body) {
  if (!/\$(?:\\\n)*\(/.test(body) || !/c(?:\\\n)*a(?:\\\n)*s(?:\\\n)*e/.test(body)) return false;
  const joined = body.replace(/\\[\s\S]/g, pair => (pair === '\\\n' ? '' : pair));
  return expandsCase(joined) || (joined !== body && expandsCase(body));
}

/** bodyHasCase 的本體：掃描另一份文字，不動外層的 uncertain，也不清掉外層還在用的 memo。 */
function expandsCase(body) {
  const before = uncertain.found;
  bodyScans.depth++;
  try {
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '\\') i++;
      else if (body.startsWith('$(', i)) {
        const end = closingParen(body, i + 2);
        // 找不到結尾時讀法不可靠，看其餘原文
        if (end < 0) return /\bcase\s/.test(body.slice(i));
        if (memos.get(body).cases.length) return true;
        i = end;
      }
    }
    return false;
  } finally {
    bodyScans.depth--;
    uncertain.found = before;
  }
}

/** closingParen 的本體。順路記住經過的每個 `(` 的結尾，以及找不到結尾時各位置之後最多能再收幾層（failures）：
 *  下一次掃到同一個位置、層數更深時必然也找不到，不必再掃到底（`"$((" ` 重複是平方級，#993）。 */
function parenFrom(text, start) {
  const memo = memos.get(text);
  const failures = memo.failures ??= new Map();
  const cases = memo.cases ??= []; // 可能是關鍵字的 `case` 的位置，quotedFrom 用
  const visited = [];
  const opens = [];
  const nest = nesting();
  let depth = 1;
  let ticked = false;
  let delimiters = [];
  // 走到 at（層數 depth）之後最多再收 drop 層就到底了。
  const fail = (drop = 0) => {
    let low = depth - drop;
    for (let k = visited.length - 2; k >= 0; k -= 2) {
      low = Math.min(low, visited[k + 1]);
      failures.set(visited[k], visited[k + 1] - low);
    }
    for (const open of opens) if (open >= 0) memo.set((open + 1) * 2, -1);
    return -1;
  };
  for (let i = start; i < text.length;) {
    if (--budget.steps < 0) throw new RangeError('命令替換的掃描步數超過上限');
    if (!delimiters.length) {
      const drop = failures.get(i);
      if (drop !== undefined && depth > drop) return fail(drop);
      visited.push(i, depth);
    }
    const c = text[i];
    const quoted = quotedAt(text, i);
    if (c === '\\') i += 2;
    else if (quoted === null) return fail();
    else if (quoted) i = quoted.end;
    else if (text.startsWith('$$', i)) i += 2;
    else if (c === '#' && startsComment(text, i)) {
      noteComment(text, i, nest.inside());
      const newline = text.indexOf('\n', i);
      if (newline < 0) return fail();
      i = newline;
    } else if (text.startsWith('<<<', i)) i += 3;
    else if (text.startsWith('<<', i)) {
      const word = heredocWord(text, i);
      if (word) delimiters.push({ ...heredocOf(word), suspect: word.suspect || nest.inside(), bare: word.bare });
      i = word ? word.end : i + 2;
    } else if (c === '\n' && delimiters.length) {
      if (delimiters.some(({ suspect }) => suspect)) uncertain.found = true;
      i++;
      // 逐份找結尾：同一行可以有多份 here-doc，只有沒加引號的那幾份本文會展開。
      for (const delimiter of delimiters) {
        const body = i;
        i = heredocEnd(text, body, [delimiter]);
        if (i < 0) return fail();
        if (delimiter.bare && bodyHasCase(text.slice(body, i))) cases.push(body);
      }
      delimiters = [];
    } else {
      nest.feed(text, i);
      if (c === 'c' && startsCase(text, i)) cases.push(i);
      if (c === '`') {
        if (!ticked) noteBackticks(text, i);
        ticked = !ticked;
      }
      if (c === '(') {
        opens.push(delimiters.length ? -1 : i);
        depth++;
      }
      if (c === ')') {
        if (--depth === 0) return i;
        const open = opens.pop();
        if (open >= 0) memo.set((open + 1) * 2, i);
      }
      i++;
    }
  }
  return fail();
}

/**
 * 直譯器程式碼接成一行再比對：BYPASS 的 -n／--no-verify 只看 shell 的同一行（#339），直譯器裡的換行不分隔指令，
 * argv 串列與字串裡的多行訊息都會跨行（`subprocess.run([⏎'git', 'commit',⏎'-n'])`、`os.system('''git commit -m 'a⏎b' -n''')`，#339 PR review）。
 * 接成一行後，只有字串開頭（引號後）或 shell 分隔符（`;`、`&`、`|`、`$(` 後）的 git 才是指令，其餘改成 `git_` 不比對：
 * 函式名 `git(root, "show", …)`、字串裡敘述 hook 訊息的「以 git commit -n 繞過」不是指令，接成一行後卻會和別處的 commit、-n 湊成繞過（#564）。
 * scoped（只給 -n／--no-verify 兩條用，core.hooksPath 兩條看未收窄的）：字串裡 shell 分隔符後的 git 指令不延伸到後面自成指令的字串，`["echo hi && git status", "echo --no-verify"]`
 * 不會湊成 `git … --no-verify`（#972）；整個呼叫只有一支直譯器、程式又都是資料時才收窄（見 loneInterpreter、onlyData，#1035）。字串開頭的 git（`'git'` argv 元素、`"git status"`）照舊跨字串比對。認得的字串只有 `'…'`、`"…"`、`` `…` ``、
 * `'''…'''`、`"""…"""`（反斜線跳脫下一字），不認註解與 `${…}` 巢狀；不成對時不切。切只會少攔，認不得的寫法維持原本的攔法。
 */
const codeView = (code, scoped = false) => {
  let text = code.replace(/\n/g, ' ');
  if (scoped) text = scopeGitStrings(text);
  return text.replace(/\bgit\b/g, (word, at, view) => (/(?:['"`]|[;&|]\s*|\$\()$/.test(view.slice(Math.max(0, at - 8), at)) ? word : 'git_'));
};

const STRING_OPEN = /'''|"""|['"`]/y;
/**
 * 字串裡 shell 分隔符（`;`、`&`、`|`）後的 git 指令（後面還有字）：切在下一個自成指令的字串之前（換行，見 OWN_COMMAND）。分隔符本來就在比對文字裡，
 * 更早的 git 比對到它就停，所以切點只截斷這個字串裡的 git；字串開頭或 `$(` 後的 git 不切，免得截斷
 * `['git', 'commit', '-m', 'git is cool', '--no-verify']` 這種從前面 argv 元素起的指令（#972 review）。
 * 重導的 `>&`、`>|`、`<&` 不算分隔符：REDIRECT 會拿掉它們，留下的切點就成了新的分隔。
 * 切點是換行：-n／--no-verify 兩條只看同一行。core.hooksPath 兩條不看收窄的視圖（bypassReason）：切點插入的換行會讓 REDIRECT 提早停下（#972 review）。
 */
const GIT_IN_STRING = /(?:;|(?<![<>])[&|])\s*git\b\s*\S/;
/**
 * 收尾引號後（可先接幾個 `)`、`]`、`}` 收尾，tuple、dict 尾端的字串）接這些或已到結尾才切：字串到此結束；
 * 相鄰字串、`+`、`.` 會串成同一個值，不切（`f('… git commit') + ' --no-verify'` 也不切）；join 的參數也不切（#972 review）。
 */
const STRING_DONE = /^(?:\s*[)\]}])*\s*(?:[,\]};]|$)/;
/**
 * 後面的字串自己是一條指令（指令名稱接參數）才切在它前面（#993）：`["sh", "-c", "true; git push $0", "--no-verify"]` 的下一個字串是同一個 git 的參數，
 * 和 `["echo hi && git status", "echo --no-verify"]` 只差在這裡。清單以外的一律不切（照舊擋）。
 */
const OWN_COMMAND = /^\s*(?:echo|printf|cd|cat|ls|grep|rg|sed|awk|head|tail|true|false|test|export|bash|sh|zsh|python3?|node|npm|make|rm|cp|mv|mkdir|touch|curl)\s+\S/;
/** 字串裡有會代入別的值的位置（位置參數、變數、`%s`、`{}`）：後面的字串可能代進這個 git 指令，不切。 */
const TAKES_VALUES = /\$[\w@*#{]|%[-\d.]*[sdrq(]|\{[\w!:]*\}/;
/** 程式碼任一處有 shell 位置參數（`sh -c 'eval "$0 $1"' …`）：哪個字串接到哪裡看不出來，整份不切。 */
const POSITIONAL = /\$\{?[\d@*]/;
/**
 * 字串以外的程式碼（字串換成 `""`）只有資料：數字、常數、括號、逗號、冒號與單純的指派。只有這時才切（#1035）。
 * 原本反過來列出會把值接起來的寫法（`+`、join、format…），`print(a, b)`、逐段 `write`、`.toString()`、perl 的 `"$a$b"` 都不在裡面。
 * 有呼叫、下標、屬性、運算子、註解，或字串前面有別的字（`print "a","b"`、`f"…"`），就看不出字串會不會接起來，照 #972 之前跨字串比對。
 */
const ASSIGNMENT = /\b(?:(?:const|let|var)\s+)?[A-Za-z_]\w*\s*=(?!=)/g;
const CONSTANT = /\b(?:\d+|true|false|null|True|False|None)\b/g;
/** 值後面接 `[`、`(`：下標或呼叫。node 只靠它們就能執行字串（`[]["constructor"]["constructor"]("…")()`，#1035 review）。 */
const APPLIES = /["0\])}]\s*[[(]/;
const onlyData = outside => {
  const rest = outside.replace(ASSIGNMENT, ';').replace(CONSTANT, '0');
  return /^[\s"0[\](){},:;]*$/.test(rest) && !APPLIES.test(rest);
};
/**
 * 整個 Bash 呼叫只有一支直譯器：`python3 -c '…'`、`node -e '…'` 或 `python3 - <<'EOF'`，沒有別的選項、重導、管線與指令。
 * 只有資料的程式也會經錯誤訊息（`{}["a","b"]` 的 KeyError）、`node -p`、`perl -MO=Deparse` 或 shell 的 `$_` 把字串印出來再執行；
 * 出口列不完，所以反過來只認沒有出口的寫法（#1035 review）。
 */
function loneInterpreter(command) {
  const text = command.trim();
  const [head, , tag] = /^(?:uv run )?(?:python[\d.]*|node|perl|ruby) +(?:-[ce] +'|(- *)?<<'(\w+)'\n)/.exec(text) ?? [];
  if (!head) return false;
  // 收尾引號或第一個結尾標記之後不能再有東西
  if (!tag) return text.indexOf("'", head.length) === text.length - 1;
  return text.indexOf(`\n${tag}\n`, head.length - 1) < 0 && text.endsWith(`\n${tag}`);
}
/** 字串裡代入變數：樣板字串的 `${x}`、ruby 的 `#{x}`、perl 的 `"@x"`。 */
const INTERPOLATES = /[$#]\{|(?:^|\s)@\w/;
/** 字串開頭就是 git：可能是 argv 的第一個元素，後面的字串都是它的參數，不切。 */
const STARTS_GIT = /^\s*git\b/;

function scopeGitStrings(text) {
  if (!lone.found || POSITIONAL.test(text)) return text;
  // armed：前面有一個 git 指令已在它的字串裡結束，下一個自成指令的字串之前可以切。
  let armed = false;
  let blocked = false;
  let outside = '';
  // 切點是 text 的位置，由小到大，最後依序接一次。不邊掃邊組字串再回頭讀它：
  // 每個切點重切整份文字、或對 `+=` 組出的字串取索引，都會讓長度×切點次數的成本落到 16,000 個字串的 heredoc 上而逾時（#972 review）。
  const cuts = [];
  for (let i = 0; i < text.length;) {
    STRING_OPEN.lastIndex = i;
    const quote = STRING_OPEN.exec(text)?.[0];
    if (!quote) {
      outside += text[i++];
      continue;
    }
    let j = i + quote.length;
    while (j < text.length && !text.startsWith(quote, j)) j += text[j] === '\\' ? 2 : 1;
    if (j >= text.length) return text;
    const end = j + quote.length;
    const body = text.slice(i + quote.length, j);
    outside += '""';
    if (INTERPOLATES.test(body)) return text;
    if (STARTS_GIT.test(body)) blocked = true;
    if (armed && !blocked && OWN_COMMAND.test(body)) {
      cuts.push(i);
      armed = false;
    }
    if (GIT_IN_STRING.test(body)) armed = !TAKES_VALUES.test(body) && STRING_DONE.test(text.slice(end));
    i = end;
  }
  if (!onlyData(outside)) return text;
  let view = '';
  let from = 0;
  for (const at of cuts) {
    view += `${text.slice(from, at)} \n `;
    from = at;
  }
  return view + text.slice(from);
}

/** 位置 → 從那裡到第一個 `;`、換行之前有沒有接到 shell 的管線（同 FEEDS_SHELL）；位置只能往前，找過的不重掃。 */
function pipeFinder(command) {
  let pipe = -1;
  let stop = -1;
  const next = (pattern, from) => {
    pattern.lastIndex = from;
    return pattern.exec(command)?.index ?? Infinity;
  };
  return from => {
    if (pipe < from) pipe = next(PIPE_TO_SHELL, from);
    if (pipe === Infinity) return false;
    if (stop < from) stop = next(LINE_OR_LIST_END, from);
    return pipe < stop;
  };
}

/**
 * 一趟 commandView 裡有沒有遇到會讓別種參數的結果不同的東西；都沒有時，另外幾趟必然得到同一份文字，不必重讀（#1037）。
 *   subs：引號內的替換或反引號（inlineSubs 只影響它們）；ran：另外比對的執行引數或直譯器 here-doc（codeIsData 只影響它們）；
 *   parens：找過 `$(` 的結尾（步數用掉多少看記住的結果還在不在，不能只重算）；steps：執行引數用掉的步數，略過的那趟照扣，步數上限才會在同一條指令用完。
 */
const pass = { subs: false, ran: false, parens: false, steps: 0 };
const spend = steps => { if ((budget.steps -= steps) < 0) throw new RangeError('引數的掃描步數超過上限'); };

/** inlineSubs 為 false 的視圖不把雙引號內的替換插回原位；內容收在這裡，由 bypassReason 另外比對。 */
const detachedSubs = [];

/** 直譯器 -c／-e 的程式碼在比對用文字裡的樣子。 */
const inlineCodeView = (code, scoped) => codeView(code, scoped).replace(/\b(?:import|require)\s*\(/g, 'import ').replace(/['"`]/g, ' ');

/**
 * command[start] 起會被執行的引數，照 shell 去掉引號與跳脫接成文字（#1034：`eval ""git" push --no-verify"` 的後半段原本當成資料）。
 * all 為 true 時一路讀到這個簡單指令結束，字之間留一個空白；否則只讀一個字。裡面的 `$(…)`、反引號由呼叫端的掃描另外看；這裡只照抄最內層的，還有替換的寫成 `$()`：每層都照抄，每多一層就多看一倍，8 層就逾時。
 * 重導的目標不是引數：換成 `>_`，免得目標裡的分隔符切斷指令。
 * 引號沒有收尾時把剩下的原文接上去：寧可多攔。
 * @returns {{text: string, end: number, whole: boolean}} whole：整段只是一個引號字串，或沒有引號、跳脫與替換（原本的掃描已經看得到）
 */
function joinedArguments(command, start, all) {
  let text = '';
  let pieces = 0;
  let quotes = 0;
  let braces = 0;
  let i = start;
  const nested = sub => /\$\(|`/.test(sub);
  const rest = () => ({ text: text + command.slice(i), end: command.length, whole: false });
  const skipTarget = (at, from) => {
    const { end } = joinedArguments(command, from, false);
    // 前面緊貼別的字時補空白，REDIRECT 才拿得掉；`2>` 的數字是重導的一部分，不隔開。
    text += /(?:^|\s)\d+$/.test(command.slice(Math.max(start, at - 20), at)) ? '>_' : ' >_';
    pieces++;
    return end;
  };
  while (i < command.length) {
    const c = command[i];
    const quoted = quotedAt(command, i);
    if (quoted === null) return rest();
    if (quoted) {
      let from = 0;
      for (const sub of quoted.subs) {
        const at = quoted.literal.indexOf(sub, from);
        if (at < 0 || !nested(sub)) continue;
        // 去掉 `$(`、`)` 或前後的反引號
        const open = quoted.literal[at - 1] === '`' ? at - 1 : at - 2;
        text += `${quoted.literal.slice(from, open)}$()`;
        from = at + sub.length + 1;
      }
      text += quoted.literal.slice(from);
      pieces++;
      quotes++;
      i = quoted.end;
    } else if (c === '\\') {
      if (command[i + 1] !== '\n') text += command[i + 1] ?? '';
      pieces++;
      i += 2;
    } else if (command.startsWith('$$', i)) {
      text += '$$';
      i += 2;
    } else if (command.startsWith('$(', i) || c === '`') {
      const close = c === '`' ? noteBackticks(command, i) : closingParen(command, i + 2);
      // 沒有收尾：整個引數不會執行，內容也由呼叫端看。
      if (close < 0 || close >= command.length) return { text: `${text}$()`, end: command.length, whole: false };
      text += nested(command.slice(i + (c === '`' ? 1 : 2), close)) ? '$()' : command.slice(i, close + 1);
      pieces++;
      i = close + 1;
    } else if (/[ \t]/.test(c) && !braces) {
      if (!all && (text || quotes)) break;
      text += all ? ' ' : '';
      i++;
    } else if (all && /[<>]/.test(c) && (!command.startsWith('<<', i) || command.startsWith('<<<', i))) {
      const [operator] = /^[<>]+[&|]?/.exec(command.slice(i, i + 4));
      i = skipTarget(i, i + operator.length);
    } else if (all && command.startsWith('&>', i)) {
      i = skipTarget(i, i + 2);
    } else if (/[;&|()<>\n]/.test(c) || (c === '#' && startsComment(command, i))) break;
    else {
      if (c === '{' && command[i - 1] === '$') braces++;
      else if (c === '}' && braces) braces--;
      text += c;
      i++;
    }
  }
  const raw = command.slice(start, i);
  return { text, end: i, whole: pieces === 0 || (pieces === 1 && /^(?:\$?"|\$?')/.test(raw) && quotedAt(command, start)?.end === i) };
}

/** 一段引號內容在比對用文字裡的樣子：segment 是引號前同一段的判定（segmentTracker），feedsShell() 是後面有沒有接到 shell。會被執行的展開比對；git 的參數（單一個字、core.hooksPath 設定）去引號；其他文字換成 `""`。 */
function quotedView({ literal, subs }, segment, feedsShell, codeIsData, inlineSubs, scoped) {
  if (/^\s*core\.hooks/i.test(literal)) return literal;
  if (segment.runsShell() || feedsShell()) return ` ; ${commandView(literal, codeIsData, inlineSubs, scoped)} ; `;
  // `import(…)`／`require(…)` 載入模組、不執行它的 CLI：去掉括號，免得 `(` 被當成段落開頭（retro spay2 db0c0090#2：
  // `node -e` 字串內以動態 import 載入 batch-watch 被當成執行 watcher）；`os.system('x.mjs | tail')` 照常比對。
  if (segment.runsCode()) return ` ; ${inlineCodeView(literal, scoped)} ; `;
  if (subs.length) pass.subs = true;
  if (!inlineSubs) detachedSubs.push(...subs);
  const ran = inlineSubs ? subs.map(sub => ` ; ${commandView(sub, codeIsData, true, scoped)} ; `).join('') : '';
  return (/^[\w./=:@%+,-]+$/.test(literal) ? literal : '""') + ran;
}

/**
 * 比對用的指令文字：成對引號內的文字換掉（`--prompt '… git commit --no-verify …'` 只是字串），註解拿掉，
 * 不是餵給 shell 或直譯器的 here-doc 內容拿掉（commit message、寫檔的內容）；會被執行的引號內容（`bash -c '…'`、雙引號內的 `$(…)`）照常比對。
 * 引號不成對時其餘原樣比對：寧可多攔。
 * codeIsData：直譯器的 here-doc 內容也拿掉。git 繞過要看它（`os.system('cd x && git …')`）；gate 的判定不看：
 * 那是另一種語言，字串不是指令（retro spay2 86eda4c4#3：`s="['node x.mjs … | tail']"` 整行原樣比對，`s="['node ` 還被當成環境變數指派）。
 * 直譯器的 -c／-e 內容照常比對（`python3 -c "os.system('x.mjs | tail')"` 是一行寫完的真實呼叫，PR #314 的 review）。
 * scoped：直譯器程式碼裡字串內的 git 指令收在該字串（見 codeView），只給 -n／--no-verify 兩條用（#972）。
 */
function commandView(command, codeIsData = false, inlineSubs = true, scoped = false) {
  // 整段是一個單純的字：下面的迴圈只會照抄。引數接起來大多是這樣，省下每次的準備（#1037）。
  if (plainEnd(command, 0) === command.length) return command;
  let out = '';
  // 目前段落讀到這裡，接著的引數會不會被執行。
  const segment = segmentTracker();
  let line = 0;
  let delimiters = [];
  let ticked = false;
  const nest = nesting();
  const feeds = pipeFinder(command);
  // 會被執行的引數接起來的文字（joinedArguments）：另外比對、接在最後，原本的掃描不變，只會多攔（#1034）。
  // gate 類判定（codeIsData）不看。joinedUntil 之前的字已經讀過，巢狀的 eval 由接起來的文字處理；
  // 引數裡的替換由外層先執行，不受接起來之後的引號影響（`eval echo \'$(…)\'`），所以進到替換（newSegment）就重新開始看。
  let joined = '';
  let joinedUntil = 0;
  const noteArguments = at => {
    const shell = segment.runsShell();
    if (!shell && !segment.runsCode()) return;
    const { text: ran, end, whole } = joinedArguments(command, at, segment.runsAll());
    // 和 closingParen 共用步數上限：巢狀的 eval 每層都重讀後面的字，刻意堆疊時拒絕，不會拖到逾時。
    spend(end - at);
    pass.steps += end - at;
    joinedUntil = shell ? end : joinedUntil;
    if (whole) return;
    pass.ran = true;
    joined += `\n;\n${shell ? commandView(ran, false, inlineSubs, scoped) : inlineCodeView(ran, scoped)}`;
  };
  const add = text => { out += text; segment.add(text); };
  const newSegment = () => { segment.reset(); joinedUntil = 0; };
  /** 前一個字元是空白、`<` 或 `=`：這裡可能是引數的開頭。 */
  const startsWord = i => i > 0 && (command[i - 1] === '<' || command[i - 1] === '=' || isBlank(command.charCodeAt(i - 1)));
  // 不寫成 `for (let i …)`：迴圈裡有閉包時每一輪各有一份 i，V8 會反覆退回未最佳化的程式（#1037）。
  let i = 0;
  while (i < command.length) {
    // 一串只要照抄的字元一次處理：只有第一個可能是引數的開頭（PLAIN_CHARS 不含 startsWord 看的字元）。
    const next = plainEnd(command, i);
    if (next > i) {
      if (!codeIsData && i >= joinedUntil && startsWord(i)) noteArguments(i);
      add(command.slice(i, next));
      i = next;
      continue;
    }
    const c = command[i];
    if (c === ' ') {
      add(c);
      i++;
      continue;
    }
    const quoted = quotedAt(command, i);
    if (!codeIsData && i >= joinedUntil && (quoted !== undefined || startsWord(i)) && !isBlank(command.charCodeAt(i)) && (!command.startsWith('<<', i) || command.startsWith('<<<', i))) noteArguments(i);
    if (c === '\\') {
      add(command.slice(i, i + 2));
      i += 2;
    } else if (command.startsWith('$$', i)) {
      add('$$');
      i += 2;
    } else if (quoted !== undefined) {
      if (!quoted) {
        uncertain.found = true;
        return out + command.slice(i) + joined;
      }
      add(quotedView(quoted, segment, () => feeds(quoted.end), codeIsData, inlineSubs, scoped));
      i = quoted.end;
    } else if (c === '#' && startsComment(command, i)) {
      noteComment(command, i, nest.inside());
      const newline = command.indexOf('\n', i);
      i = newline < 0 ? command.length : newline;
    } else if (command.startsWith('<<<', i)) {
      add('<<<');
      i += 3;
    } else if (command.startsWith('<<', i)) {
      const word = heredocWord(command, i);
      if (word) delimiters.push({ ...heredocOf(word), suspect: word.suspect || nest.inside() });
      const next = word ? word.end : i + 2;
      add(command.slice(i, next));
      i = next;
    } else if (c === '\n' && delimiters.length) {
      if (delimiters.some(({ suspect }) => suspect)) uncertain.found = true;
      const end = heredocEnd(command, i + 1, delimiters);
      // 沒有結尾標記：其餘原樣比對，引號內的分隔符會切斷旗標，另看原文。
      if (end < 0) {
        uncertain.found = true;
        return out + command.slice(i) + joined;
      }
      const lineEnd = command.indexOf('\n', i);
      const head = command.slice(line, lineEnd);
      // 餵給 shell 的內文再跑一次 commandView：其中引號內的換行也要收掉（#339 PR review：`bash <<'E'` 內多行訊息的 commit -n）。
      const body = withoutLastLine(command.slice(i + 1, end));
      if (HEREDOC_SHELL.test(head) || feedsSsh(head) || FEEDS_SHELL.test(head)) out += `\n${commandView(body, codeIsData, inlineSubs, scoped)}\n`;
      else if (HEREDOC_CODE.test(head)) {
        pass.ran = true;
        out += codeIsData ? '\n' : `\n${codeView(body, scoped)}\n`;
      } else out += '\n';
      delimiters = [];
      i = end;
      line = end;
      newSegment();
    } else if (c === '`') {
      pass.subs = true;
      nest.feed(command, i);
      if (!ticked) noteBackticks(command, i);
      ticked = !ticked;
      add(inlineSubs ? ' ; ' : ' ');
      i++;
      if (inlineSubs) newSegment();
    } else {
      nest.feed(command, i);
      add(c);
      i++;
      if (c === '\n') line = i;
      if (c === ';' || c === '|' || c === '\n' || c === '(' || (c === '&' && !/[<>]/.test(command[i - 2] ?? '') && command[i] !== '>')) newSegment();
    }
  }
  return out + joined;
}

// 只比對 git 指令本身（前面是行首、空白或 shell 分隔符）；比對的是 commandView 的結果，字串、grep 與唯讀查詢不攔（讀法不確定時另由 rawBypass 看原文，字串也攔）。
// 每條都是「git 之後依序出現某些字」，取最早的 git、commit 往後找就夠；寫成一條 `git[^;&|]*…` 的 regex 會從每個 git 重掃，
// 接起來的引數裡重複的 `git config` 20 KB 就逾時（#1034）。各函式收到的是沒有 `;`、`&`、`|` 的一段。
const GIT_WORD = /(?:^|[\s(])git\b/;
/** text 裡第一個 pattern 之後的文字；沒有為空字串。 */
const after = (text, pattern) => {
  const found = pattern.exec(text);
  return found ? text.slice(found.index + found[0].length) : '';
};
const setsHooksPath = part => /\s-c\s*["']?core\.hooks[Pp]ath=/.test(after(part, GIT_WORD));
/** `git config … core.hooksPath <值>`，最後一個 --get 之類的唯讀旗標之後還要有 config。 */
const configuresHooksPath = part => {
  const rest = after(part, GIT_WORD);
  const readOnly = [...rest.matchAll(/\s--(?:get|get-all|list|unset)\b/g)].at(-1);
  return /\score\.hooks[Pp]ath\s+\S/.test(after(rest.slice(readOnly ? readOnly.index + 1 : 0), /\sconfig\b/));
};
/** 每一行，接上下一行開頭的字：旗標前的空白可以就是換行。 */
const lines = part => part.split('\n').map((line, i, all) => (i + 1 < all.length ? `${line}\n${/^\S*/.exec(all[i + 1])[0]}` : line));
const skipsVerify = part => lines(part).some(line => /\s--no-verify\b/.test(after(line, GIT_WORD)));
/** `commit` 這個 subcommand。`<rev>^{commit}` 也算；確定是修訂語法的由 peeled 先換掉。 */
const COMMIT_WORD = /\bcommit(?![-\w])/;
const commitsWithDashN = part => lines(part).some(line => {
  const flags = after(after(line, GIT_WORD), COMMIT_WORD).matchAll(/\s-([a-zA-Z]+)(?=[\s()<>]|$)/g);
  return [...flags].some(([, letters]) => letters.includes('n'));
});
// 每條繞過一定含有的字樣（第四欄）：整份文字沒有就不切段，段落沒有就不比對（#1037）。
const HOOKS_PATH = /core\.hooks[Pp]ath/;
const NO_VERIFY = /--no-verify/;
const N_FLAG = /\s-[a-zA-Z]*n/;
const BYPASS = [
  [setsHooksPath, '改寫 core.hooksPath', false, HOOKS_PATH],
  [configuresHooksPath, '改寫 core.hooksPath', false, HOOKS_PATH],
  // 這兩條只看同一行：換行後是另一個指令（#339：`git commit-tree …` 換行接 `zsh -n g` 被當成 `git commit -n`）；
  // -n 那條的 subcommand 要剛好是 commit，commit-tree、commit-graph 不算；--no-verify 照舊不限 subcommand（`git push --no-verify` 繞過 pre-push gate）。行尾反斜線接續在 bypassReason 先接成一行（CONTINUATION）。
  // core.hooksPath 兩條不在 #339 範圍，仍可跨行（寧可多攔）。
  // 第三欄 true：這兩條看收窄的視圖（直譯器字串裡的 git 指令不跨到下一個字串，#972）；core.hooksPath 兩條看未收窄的（同 #972 之前）。
  [skipsVerify, '--no-verify', true, NO_VERIFY],
  [commitsWithDashN, 'git commit -n', true, N_FLAG],
];
const matches = ([bypasses, , , needs], view) => needs.test(view) && view.split(/[;&|]/).some(part => needs.test(part) && bypasses(part));

// 行尾反斜線接續：shell 當成同一個指令，比對前接成一行，`git commit -m x \<換行> -n` 才不會因為 BYPASS 只看同一行而漏攔。
const CONTINUATION = /\\\n/g;

// shell 重導（`>`、`>>`、`2>`、`&>`、`>&2`、`<` 及其目標）：`git config core.hooksPath >/dev/null` 是唯讀查詢，
// 不去掉的話 `>/dev/null` 會被當成設定值（retro spay2 0cd3fdeb#3）。要在指令開頭或空白、分隔符之後才算，
// `core.hooksPath=/x>y` 這種黏在值上的不動；`<<`、`<<<` 不算。
const REDIRECT = /(?<![^\s;&|(])(?:\d+|&)?(?:>>?|<(?!<))[&|]?\s*[^\s;&|()<>]*/g;

/** 比對用的視圖（commandView）裡看得到的繞過方式；沒有為 null。 */
function viewReason(command) {
  // 兩份視圖：替換內容插回原位（抓 `$(…)` 裡的 git），以及不插（雙引號內的 `$(…)`、反引號不切斷外層指令，
  // `git commit -m "$(cat <<'EOF' … EOF⏎)" --no-verify` 的旗標才和 git 同段；#339 之前與之後都放行，#412 的繞過語料找到）。
  // core.hooksPath 兩條看未收窄的視圖：收窄插入的換行會讓 REDIRECT 提早停下，留下的字被當成設定值（#972 review）。
  // 收窄只影響直譯器程式碼：指令裡沒有直譯器時兩種視圖相同，不重算。
  const interpreted = INTERPRETER.test(command);
  // 不插的那份把替換的內容接在後面、以 `;` 隔開比對（同樣不插），替換裡的 `git commit -m "$(…)" -n` 才不會被內層替換切斷（#993 review）。
  const views = (inlineSubs, scoped) => {
    if (inlineSubs) return commandView(command, false, true, scoped);
    detachedSubs.length = 0;
    let all = commandView(command, false, false, scoped);
    while (detachedSubs.length) all += `\n;\n${commandView(detachedSubs.pop(), false, false, scoped)}`;
    return all;
  };
  // 第一趟（插回原位、未收窄）與它遇到的東西：其餘幾趟的參數影響不到這條指令時沿用它的視圖（見 pass，#1037）。收窄只在 lone 時有作用（scopeGitStrings）。
  let first = null;
  const repeats = (inlineSubs, scoped) => first !== null && !first.parens && (inlineSubs || !first.subs) && !(scoped && lone.found);
  // 已經比對過的視圖，依 scoped 分開記。
  const checked = [];
  for (const inlineSubs of [true, false]) {
    let view;
    for (const scoped of [false, true]) {
      if (interpreted || !scoped) {
        if (repeats(inlineSubs, scoped)) {
          spend(first.steps);
          view = first.view;
        } else {
          if (!first) Object.assign(pass, { subs: false, ran: false, parens: false, steps: 0 });
          const seen = views(inlineSubs, scoped);
          // shell 直接接起來，`--no-\⏎verify` 是一個旗標（#1034）；換成空白的那份是原本的寬鬆讀法，照舊擋。
          view = [...new Set([' ', ''].map(joint => seen.replace(CONTINUATION, joint)))].map(text => text.replace(REDIRECT, ' '));
          if (!first) {
            first = { ...pass, view };
            if (command === scanned && !pass.ran && !pass.parens) Object.assign(gateViewOf, { command, view: seen });
          }
        }
      }
      if (checked[Number(scoped)] === view) continue;
      checked[Number(scoped)] = view;
      for (const rule of BYPASS) if (rule[2] === scoped && view.some(text => matches(rule, text))) return rule[1];
    }
  }
  return null;
}

/** 只讀資料、印資料，沒有任何選項會執行程式的指令（sort、rg、sed 有，不列）。 */
const PRINTS = ['cat', 'head', 'tail', 'wc', 'grep', 'cut', 'tr'];

/**
 * 「整條指令都是單純查詢」的文法，見 peeled。只收看得懂的字，沒列的字元（反斜線、反引號、`$(`、`#`、萬用字元、單獨的 `&`…）一律不符。
 * 每個字元只有一種讀法，不會回溯爆炸。
 */
const PLAIN_COMMAND = (() => {
  const literal = String.raw`(?:[\w./:@%+=,~^-]|\^\{\w*\}|'[^']*'|"[^"$\`\\]*")+`;
  const variable = String.raw`\$(?:[A-Za-z]\w*(?![\w[])|\{[A-Za-z]\w*\})`; // 不含 `$_`：它是上一條指令的最後一個字
  const word = String.raw`(?:[\w./:@%+=,~^-]|\^\{\w*\}|${variable}|'[^']*'|"(?:[^"$\`\\]|${variable})*")+`;
  const args = String.raw`(?:[ \t]+(?:2>&1|[12]?>[ \t]?/dev/null|${word})(?=[\s;&|]|$))*`;
  const git = String.raw`git(?:[ \t]+(?:--no-pager|-C[ \t]+${literal}))*[ \t]+(?:rev-parse|rev-list|cat-file|merge-base|name-rev|describe|ls-tree|show-ref|log|show)`;
  const step = String.raw`(?:${git}|cd|pwd|ls|echo|true|${PRINTS.join('|')})(?=[\s;&|]|$)${args}`;
  return new RegExp(String.raw`^\s*${step}(?:[ \t]*(?:&&|\|\|?|;|\n)\s*${step})*[ \t]*;?\s*$`);
})();

/**
 * 把修訂語法 `<rev>^{commit}` 換成同義的 `^{}`，`git rev-parse --verify 'HEAD^{commit}' -n` 才不會湊成 `commit -n`（retro spay2 78c47587#3）。
 * 只看 `^{` 與 `}` 分不出來：`git ${x#^{commit} -n`、`printf 'git ^{commit} -n' | tr -d '^{}' | sh` 執行的是 commit -n。
 * 所以反過來：整條指令都是列在 PLAIN_COMMAND 的唯讀 git 查詢與只處理文字的指令，沒有指派、替換、here-doc、寫檔，才換；其餘原樣，`commit` 照算。
 * git 的 `--output`（可縮寫）會寫檔，不算查詢。真的 `git commit` 不在清單裡，換掉也不影響它的判定。
 */
function peeled(command) {
  if (!command.includes('^{commit}') || command.length > 4000) return command;
  if (/--ou/.test(command.replace(/["']/g, '')) || !PLAIN_COMMAND.test(command)) return command;
  return command.replaceAll('^{commit}', '^{}');
}

/**
 * @param {string} command Bash tool 的完整指令
 * @returns {string|null} 命中的繞過方式；未命中為 null
 */
export function bypassReason(command) {
  command = peeled(command);
  resetScan(command);
  const seen = viewReason(command);
  if (seen) return seen;
  if (quoteAmbiguity.found) return AMBIGUOUS_QUOTE;
  if (murky.found && mentionsAnywhere(command) && !runsNoText(command)) return UNCERTAIN_SHAPE;
  if (uncertain.found && rawBypass(command)) return UNCERTAIN_SHAPE;
  return unprovenHeredoc(command) ? UNPROVEN_HEREDOC : null;
}

/** bypassReason 的結果：讀法不確定（uncertain），而原文有繞過 git hook 的字樣，訊息另寫。 */
export const UNCERTAIN_SHAPE = '讀法不明的 shell 形狀裡有繞過 git hook 的字樣';

// 段落以這些指令開頭時，裡面的 -n 是它自己的旗標。
const OWN_DASH_N = /^\s*(?:\S*\/)?(?:head|tail|sed|grep|egrep|rg|sort|echo|cat|nl|xargs|zsh|bash|sh|ssh|sudo|journalctl|git\s+(?:log|show|branch|tag|diff|status|fetch|push|merge|rebase|clean|add|rm|mv)\b)/;
const DASH_N = /\s-[a-zA-Z]*n[a-zA-Z]*(?![-\w=])/;
/**
 * 這一段有引號時，-n 也算它自己的指令（其他條件見 rawBypass）。只列 grep：sed、echo 能把引號裡的 -n 寫進腳本或交給 commit
 * （`sed -i "s/$/ -n/" x.sh`、`echo "-m x -n" | xargs git commit`），rg 有 --pre；有 `>` 的段落也不算。
 */
const GREP_DASH_N = /^\s*e?grep\s[^>]*$/;
/** 重新定義指令名稱的寫法：`grep() { git commit $@; }` 之後的 grep 不是 grep。 */
const REDEFINES = /\(\s*\)|\b(?:function|alias)\b/;

/**
 * 原文裡有沒有繞過的字樣，不管它在引號、註解還是 here-doc 裡：只在讀法不確定時用，寧可多攔。
 * 引號與跳脫拿掉再比對（`"git" push '--no-verify'`）；-n 太常見，`git … commit` 之後的段落若是別的指令（OWN_DASH_N）就不算。
 * 分隔符可能在引號裡（`commit -m "a; head x" -n`），那樣旗標所在的段落一定含收尾引號，所以段落要完全沒有引號才能這樣放過；
 * 或者 commit 那段起到這段之前都沒有引號（分隔符不可能在 commit 之後才開的引號裡），這段是 GREP_DASH_N、沒有 commit 字樣，
 * 前一段不以 `>` 結尾（`commit >& grep -n -m "x"` 的 grep 是檔名），整條沒有 REDEFINES
 * （retro spay2 7ae22cca#1：`git commit -q -F <檔>` 換行 `bash x.sh` 換行 `grep -n "a" f.md`，旁邊有 here-doc 時整個呼叫被擋）。
 * 只掃一遍，不寫 `git[\s\S]*…` 這種從每個 git 重掃的 regex。
 */
function rawBypass(command) {
  const unquote = part => part.replace(/\$?["']|\\/g, '');
  const text = command.replace(CONTINUATION, '').replace(/\\[;&|()`]/g, '_');
  const bare = unquote(text);
  const git = bare.search(/\bgit\b/);
  if (git < 0) return false;
  if (/--no-verify\b|core\.hookspath\s*=/i.test(bare.slice(git))) return true;
  // 下面兩種段落一定含有的字樣；bare 只比段落多了分隔符，整份沒有就沒有任何一段會有（#1037）。
  if (!N_FLAG.test(bare) && !/core\.hookspath/i.test(bare)) return false;
  let started = false;
  let commit = false;
  let quoted = false;
  let last = '';
  const redefines = REDEFINES.test(command);
  for (const part of text.split(/[;&|()\n`]/)) {
    const segment = unquote(part);
    started ||= /\bgit\b/.test(segment);
    if (!started) continue;
    const hooks = segment.search(/\score\.hookspath[ \t]+[^\s<>]/i);
    if (hooks >= 0 && /\bconfig\b/.test(segment.slice(0, hooks))) return true;
    const at = segment.search(COMMIT_WORD);
    const quotes = /["']/.test(part);
    const own = quotes ? commit && !quoted && !redefines && at < 0 && !/>\s*$/.test(last) && GREP_DASH_N.test(part) : OWN_DASH_N.test(segment);
    if ((commit || at >= 0) && !own && DASH_N.test(commit ? segment : segment.slice(at))) return true;
    commit ||= at >= 0;
    quoted ||= commit && quotes;
    last = part;
  }
  return false;
}

/**
 * 原文裡 `git` 之後有沒有繞過的字樣，不切段、也不問 -n 是誰的旗標：比 rawBypass 寬，只在 murky 時用。`$'…'` 的 `\n` 不解開會黏在旗標後面，所以也看解開跳脫的那份。
 * rawBypass 會把 `xargs git commit -n`、`sh -c git\ commit\ -n` 的 -n 當成 xargs、sh 自己的（OWN_DASH_N）。
 */
function mentionsAnywhere(command) {
  return [command.replace(CONTINUATION, ''), command.replace(CONTINUATION, ' '), decodeAnsi(command)].some(text => {
    const bare = after(text.replace(/\$?["']|\\/g, ''), /\bgit\b/);
    return /--no-verify\b|core\.hookspath/i.test(bare) || /(?<![\w-])-[a-zA-Z]*n/.test(after(bare, /\bcommit(?![-\w])/));
  });
}

/** 第一個引號、跳脫、展開之前的 `(true)# 註解`：確定是子殼與註解，readStrictly 不收，先換成裡面的指令。 */
const SUBSHELL_COMMENT = /^((?:[^'"`\\#<$()]*\n)?[ \t]*)\(([\w \t]*)\)#.*/;

/** 整條只有印字、換目錄、讀資料的指令（PLAIN、PRINTS）與幾個 git 子命令，沒有展開、寫檔、here-doc，也沒有會執行文字的字：引號裡的字樣不可能被執行。讀不懂就是 false（read.unsafe 只說 here-doc 本文，不看）。 */
function runsNoText(command) {
  const read = readStrictly(command.replace(SUBSHELL_COMMENT, '$1$2'));
  if (!read || read.heredocs || /[$>]/.test(read.outline) || EXECUTES.test(read.outline)) return false;
  return read.outline.split(';\n').every(line => {
    const [name = ''] = line.trim().split(' ');
    // 其他子命令可能執行選項裡的文字（`difftool -x`、`push --receive-pack`）
    return /^git (?:commit|status|log|show|diff|add|rev-parse)(?: |$)/.test(line.trim()) || PLAIN.has(name) || PRINTS.includes(name);
  });
}

/** bypassReason 的結果：指令有 here-doc 又有繞過 git hook 的字樣，而且證明不了 here-doc 本文是資料，訊息另寫。 */
export const UNPROVEN_HEREDOC = 'here-doc 旁有繞過 git hook 的字樣，證明不了本文不會執行';

/**
 * 最後一道（#1012）：commandView 認不出餵給誰的 here-doc 會丟掉本文，等於「認不出來就當資料」；#953、#955、#957、#993 逐條補寫法，每次都漏下一個。
 * 這裡反過來：原文有繞過字樣時，只有 readStrictly 整條讀得懂、而且證明每份 here-doc 本文都是資料，才放行；讀不懂就擋。
 * 本文經過變數、檔案才執行的寫法仍靠 EXECUTES 與 READS_DATA 判斷，不是完整證明：那裡漏的寫法，對照的舊版一樣放行。
 * 只加擋、不放行：其他判定都已跑過。直譯器的本文以 codeView 比對；去掉本文之後的指令再看一次視圖，免得視圖把本文的範圍讀錯。
 * 實測 9.3 萬條真實指令多擋 87 條，幾乎都是開發 hook 時把繞過寫法寫進腳本、同一個呼叫就執行；#1029 在 10.2 萬條裡再多擋 39 條，幾乎都是寫檔後把變數交給不認得的程式。
 */
function unprovenHeredoc(command) {
  if (!mentionsBypass(command)) return false;
  const read = readStrictly(command);
  if (!read) return true;
  if (viewBypass(read.outline.replace(REDIRECT, ' '))) return true;
  if (!read.heredocs) return false;
  if (read.unsafe || EXECUTES.test(read.outline)) return true;
  if (read.codes.some(body => [false, true].some(scoped => viewBypass(codeView(body, scoped).replace(REDIRECT, ' '), scoped)))) return true;
  // 去掉本文的指令是另一份文字：看完把讀法旗標放回去，heredocBacktickReason 還要用。
  const flags = [uncertain.found, quoteAmbiguity.found];
  const seen = viewReason(read.rest);
  [uncertain.found, quoteAmbiguity.found] = flags;
  return seen !== null;
}

/**
 * 原文有沒有繞過的字樣，不管在哪裡。引號、跳脫拿掉，反引號當分隔符（`eval "…\\`git push --no-verify\\`"`）；
 * 行尾反斜線在加引號的 here-doc 裡不接續，所以接起來與隔開各看一次。
 */
function mentionsBypass(command) {
  if (!/git/.test(command.replace(/["'\\\n]/g, ''))) return false;
  const seen = text => rawBypass(text) || viewBypass(text);
  return (command.includes('\\\n') ? ['', ' '] : ['']).some(joint => {
    const text = command.replace(CONTINUATION, joint);
    const flat = text.replace(/\$?["']|\\/g, '').replace(/`/g, ';');
    return seen(text) || (flat !== text && seen(flat));
  });
}

/** 比對用文字命中 BYPASS；scoped 有給時只看第三欄相同的那幾條（同 bypassReason）。 */
const viewBypass = (view, scoped) => BYPASS.some(rule => (scoped === undefined || rule[2] === scoped) && matches(rule, view));

/** 會把文字當指令執行、或改變指令名稱意義的字：指令裡（here-doc 本文以外）有任何一個，就證明不了本文是資料。 */
const EXECUTES = /(?:^|[^\w.-])(?:(?:ba|z|da|a|k|mk|pdk|c|tc|fi|r|y|o|p)?sh|eval|source|exec|command|builtin|env|sudo|doas|su|xargs|ssh|parallel|watch|script|flock|coproc|alias|busybox|nohup|trap|expect|function|setopt|enable|hash|BASH_ENV|ENV|let|mapfile|readarray|PS4|SHELL|BASH|chmod|install|nice|ionice|timeout|stdbuf|setsid|caffeinate|rebase|bisect|submodule|filter-branch)(?![\w.-])|\/time(?![\w.-])|alias\.|\s-(?:exec|ok)(?:dir)?\s|(?:EDITOR|PAGER|COMMAND|ASKPASS)=|\.(?:editor|pager|sshcommand|fsmonitor|askpass|helper|cmd|command|program|textconv|clean|smudge|process|driver)=|(?:^|[\s;&|({])\.[ \t]/im;
/** 讀 stdin 而不執行它的指令；sed 的 `-f -`、awk 會執行程式文字，不列。 */
const READS_DATA = new Set(['cat', 'tee', 'head', 'tail', 'grep', 'egrep', 'rg', 'wc', 'sort', 'uniq', 'tr', 'cut', 'jq', 'diff', 'cmp', 'shasum', 'sha256sum', 'gh', 'glab', 'pbcopy']);
const GIT_READS_DATA = /^git(?: -C \S+)? (?:commit|tag|notes|hash-object|apply|interpret-trailers|stripspace)(?: |$)/;
const STRICT_INTERPRETER = /^(?:\S*\/)?(?:python[\d.]*|node|perl|ruby)$/;
/** 直譯器自帶程式碼（`perl -e '…'`）：stdin 由那段程式處理，可能拿去執行。 */
const INLINE_CODE = /^(?:-[a-zA-Z]*[cepn]|--eval|--print)(?:=|$)/;
/** 只印字、換目錄的指令：見 readStrictly 的 odd。`[[`、`printf -v`、git 都可能執行變數的內容，不列。 */
const PLAIN = new Set(['', ':', 'true', 'false', 'echo', 'cd', 'pwd', 'ls', 'mkdir', 'date']);
/**
 * 拿到本文寫成的檔、或裝著本文的變數，也不會把內容當指令執行的程式（#1029；git、直譯器與 uv 另見 mayRun）。
 * 不在這裡的（`open`、`arch`、zsh 的 `noglob`、下一個還沒想到的）一律當成會執行。
 */
const KEEPS_DATA = new Set([...PLAIN, ...READS_DATA, 'sed', 'printf', 'test', '[', '[[', 'rm', 'cp', 'mv', 'ln', 'dd', 'rsync', 'touch', 'stat', 'file', 'basename', 'dirname', 'realpath', 'find',
  'for', 'in', 'done', 'fi', '}', ')', 'read', 'export', 'local', 'unset', 'set', 'exit', 'return', 'shift', 'sleep', 'wait', 'kill']);
/** 會把檔案搬到、寫到別的名稱的程式（`git mv` 另算）；sed 的 `w` 不算。 */
const MOVES = new Set(['tee', 'sort', 'cp', 'mv', 'ln', 'dd', 'rsync']);
/** 不必提到那個檔就可能執行它的程式：由副檔名、標籤或排程決定執行什麼。 */
const LAUNCHES = new Set(['open', 'xdg-open', 'osascript', 'launchctl', 'automator', 'shortcuts', 'crontab', 'at', 'batch']);
const STRICT_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '!', 'time']);
/** `<<` 後的分隔字：只收 `\w.-` 組成、可以部分加引號的字。 */
const STRICT_DELIMITER = /<<(-?)[ \t]*((?:[\w.-]|'[\w.-]+'|"[\w.-]+"|\\[\w.-])+)(?=[\s;&|<>)]|$)/y;
/** `${…}` 只收單純的名稱接一般字元（值裡可以再有 `$(…)`、`${…}`）；`${x@P}`、`${(e)x}`、巢狀引號都不收。 */
const STRICT_PARAMETER = /\$\{[#!]?(?:\w+|[@*#?])(?=[:#%/+=?[}-])/y;
/** 只含數字、名稱與運算子的單行算術：各 shell 切出的範圍相同。名稱的值會再求值，見 readBody 的 evaluates。 */
const STRICT_ARITHMETIC = /\$\(\([\w \t+*/%<>=&|!?:,-]*\)\)/y;
/** `$'…'` 只收不含十六進位、八進位跳脫的寫法。 */
const STRICT_ANSI = /\$'((?:[^'\\]|\\[\\'"abefnrtv])*)'/y;

/**
 * 小文法的 shell 讀法：只認得單純的字、引號、`$(…)`、`${名稱…}`、註解、清單與 here-doc，遇到其他寫法回 null（#1012）。不猜，所以不必和各 shell 的邊角一致。
 * @returns {{heredocs: number, unsafe: boolean, codes: string[], outline: string, rest: string}|null}
 *   unsafe 是本文可能流進不明的指令；codes 是餵給直譯器的本文；outline 是本文以外的字（字裡的空白與分隔符換成 `_`）；rest 是去掉 here-doc 的指令
 */
function readStrictly(command) {
  const text = command;
  const refuse = () => { throw new StrictRefusal(); };
  const stick = (pattern, at) => {
    pattern.lastIndex = at;
    return pattern.exec(text) ?? refuse();
  };
  const bodies = [];
  const codes = [];
  const cuts = [];
  let outline = '';
  let pending = [];
  let fedToInterpreter = false;
  let unsafe = false;
  let heredocs = 0;
  // 用了別的 parser 容易讀錯的寫法（部分加引號的分隔字、`$'\''`、`$((1<<2))`）：本文可能經變數、檔案或設定值繞一圈才執行，
  // 所以只收單純印出或寫出本文的指令，而且不能有任何替換。
  let odd = false;
  let expands = false;
  // 目前在幾層 `$(…)` 裡、其中有沒有不在雙引號裡的：bash 3.2 不認替換裡的 here-doc，只數括號與引號（見 bash3Splits）。
  let within = { depth: 0, bare: false };
  let skewed = false;
  // 本文進了變數或參數，而且有直譯器自帶程式碼：`perl -e 'system($ARGV[0])' "$x"`
  let captured = false;
  let inlineCode = false;
  let evaluates = false;
  let nestedBodies = 0;
  const names = [];
  const targets = new Set();
  // 本文以外的每段簡單指令，見 handsOver
  const commands = [];
  // 替換裡有含括號或引號的註解：bash 3.2 不認雙引號 `$(…)` 裡的註解，照樣數它們（#1029）
  let countedComment = false;

  /** 一段簡單指令的字 → 'data'、'code' 或 null。 */
  const consumer = words => {
    let at = 0;
    while (STRICT_KEYWORDS.has(words[at]) || /^\w+=/.test(words[at] ?? '')) at++;
    const name = words[at] ?? '';
    if (READS_DATA.has(name) || (name === 'sed' && !words.some(word => /^-\w*f|^--file/.test(word))) || GIT_READS_DATA.test(words.slice(at).join(' '))) return 'data';
    if (words.some(word => INLINE_CODE.test(word)) && words.some(word => STRICT_INTERPRETER.test(word))) return null;
    if (STRICT_INTERPRETER.test(name) || (name === 'uv' && words[at + 1] === 'run' && STRICT_INTERPRETER.test(words.slice(at + 2).find(word => !word.startsWith('-')) ?? ''))) return 'code';
    return null;
  };

  /** 雙引號字串，回傳收尾之後的位置與它在 outline 的樣子。 */
  const doubleQuote = start => {
    let value = '';
    for (let i = start + 1; i < text.length;) {
      const c = text[i];
      if (c === '"') return { end: i + 1, value };
      if (c === '`') refuse();
      if (c === '\\') { value += text[i + 1] ?? ''; i += 2; }
      else if (c === '$' && '({'.includes(text[i + 1] ?? ' ')) { i = expansion(i, true); value += '$'; }
      else { value += c; i++; }
    }
    return refuse();
  };

  /** `$(…)` 或 `${…}`，回傳結尾之後的位置；quoted 是在雙引號裡。 */
  const expansion = (start, quoted = false) => {
    expands = true;
    if (text.startsWith('((', start + 1)) {
      const [all] = stick(STRICT_ARITHMETIC, start);
      if (all.includes('<<')) odd = true;
      return start + all.length;
    }
    if (text[start + 1] === '(') {
      const outer = within;
      within = { depth: within.depth + 1, bare: within.bare || !quoted };
      const close = list(start + 2, true);
      within = outer;
      return close;
    }
    const [opening] = stick(STRICT_PARAMETER, start);
    if (/^\$\{(?:SHELL|BASH)$/.test(opening)) unsafe = true;
    for (let i = start + opening.length; i < text.length;) {
      const c = text[i];
      if (c === '}') return i + 1;
      if (c === '$' && '({'.includes(text[i + 1] ?? ' ')) i = expansion(i, quoted);
      else if (/["'`\\(){<>\n]/.test(c) || (c === '$' && text[i + 1] === '[')) refuse();
      else i++;
    }
    return refuse();
  };

  /** 沒加引號的本文：`$(…)` 會執行，照指令讀，字收進 outline；反引號、算術與行尾接續不收。 */
  const expandBody = (from, end) => {
    for (let i = from; i < end;) {
      const c = text[i];
      if (c === '`' || (c === '\\' && text[i + 1] === '\n') || (c === '$' && text[i + 1] === '[')) refuse();
      if (c === '$' && '({'.includes(text[i + 1] ?? ' ')) {
        const close = expansion(i);
        if (close > end) refuse();
        i = close;
      } else i += c === '\\' ? 2 : 1;
    }
  };

  /**
   * bash 3.2（macOS 的 /bin/bash）讀 `$(…)` 時把 here-doc 本文當一般文字：落單的 `)` 提早收尾，之後的本文成了指令（在雙引號裡則是其中的替換，或再遇到 `"`）。
   * 哪些括號算數要看跳脫、引號與註解，不模擬：有這些字又有 `)` 就當成會提早收尾。
   * 引號不成對時從這裡起全部錯開，記在 skewed：其餘文字有繞過字樣就不放行。
   */
  const bash3Splits = body => {
    const close = body.indexOf(')');
    // 不含括號的雙引號字串不影響括號
    const mixed = /["'`\\#]/.test(body.replace(/"[^"'`\\#()]*"/g, ''));
    if (["'", '"', '`'].some(quote => body.split(quote).length % 2 === 0)) {
      if (within.bare) return true;
      skewed = true;
    }
    if (close < 0) return false;
    // 在雙引號裡：收尾之後還是字串，要有 `"` 才跳得出去，但替換照樣執行
    if (!within.bare && !/["`]|\$\(/.test(body.slice(close))) return false;
    if (mixed) return true;
    let depth = 0;
    for (const c of body) {
      if (c === '(') depth++;
      else if (c === ')' && --depth < 0) return true;
    }
    return false;
  };

  /** 從 from 起的 here-doc 本文：回傳結尾標記那行的換行位置（或文字結尾）。 */
  const readBody = (from, { word, strip, bare, kind }) => {
    for (let at = from; at <= text.length;) {
      const newline = text.indexOf('\n', at);
      const end = newline < 0 ? text.length : newline;
      const line = text.slice(at, end);
      if ((strip ? line.replace(/^\t+/, '') : line) === word) {
        const body = text.slice(from, at);
        if (bare) {
          // 每一層都要把本文從頭掃到自己的結尾：層數不設上限就是平方級
          if (++nestedBodies > 8) refuse();
          expandBody(from, at);
          nestedBodies--;
        }
        if (within.depth && bash3Splits(body)) refuse();
        // 變數值拿去算術求值（`$((x))`、`[[ x -eq 0 ]]`、`${y:x}`、`test -v`）時，bash 會執行下標裡的替換：本文有這種字就不讓它進變數
        const subscript = body.indexOf('[');
        evaluates ||= !bare && subscript >= 0 && /\$\(|`/.test(body.slice(subscript));
        if (within.depth) captured = true;
        bodies.push(body);
        if (kind === 'code') codes.push(body);
        cuts.push([from, end]);
        return end;
      }
      // 各 shell 對「差一點就是結尾標記」的行讀法不同（`E)`、縮排的 `E`）。
      const near = line.trim();
      if (near.startsWith(word) && !/[\w.-]/.test(near[word.length] ?? ' ')) refuse();
      if (newline < 0) break;
      at = newline + 1;
    }
    return refuse();
  };

  /** 一串指令；nested 時讀到對應的 `)`，回傳它之後的位置，否則讀到文字結尾。 */
  const list = (start, nested) => {
    let shown = '';
    let words = [];
    let operands = []; // words 去掉重導的目標
    let aimed = false; // 後面的字是重導的目標
    let word = null; // null：不在字裡
    let piped = false;
    let depth = 0;
    let redirected = false;
    let tee = false; // 後面的字是 tee 寫的檔
    let i = start;
    const flush = () => {
      if (word !== null) {
        words.push(word);
        if (!aimed) operands.push(word);
        aimed = false;
        if (redirected || tee) targets.add(basename(word));
        tee ||= word === 'tee';
        redirected = false;
        // 字串裡的 here-doc：交給 eval、`bash -c` 時照樣執行
        if (word.replace(/\\\n|["'\\]/g, '').includes('<<')) heredocs++;
        shown += ` ${word.replace(/[\s;&|()<>`]/g, '_')}`;
        word = null;
      }
    };
    const finish = () => {
      flush();
      if (operands.length) {
        const at = operands.findIndex(item => !STRICT_KEYWORDS.has(item) && !/^\w+=/.test(item));
        commands.push({ name: operands[at] ?? '', args: at < 0 ? operands : operands.slice(at + 1) });
        // 指令前的指派自成一段
        if (at > 0) commands.push({ name: '', args: operands.slice(0, at) });
      }
      operands = [];
      if (words.length) {
        let at = 0;
        while (STRICT_KEYWORDS.has(words[at]) || /^\w+=/.test(words[at] ?? '')) at++;
        const name = words[at] ?? '';
        // case 的樣式有單獨的 `)`；指令名稱由展開或萬用字元決定時，看不出會執行什麼。
        if (name === 'case') refuse();
        if (/[$*?~{]/.test(name) || (name.includes('[') && !/^\[\[?$/.test(name))) unsafe = true;
        names.push(name);
        inlineCode ||= name === 'awk' || (STRICT_INTERPRETER.test(name) && words.some(item => INLINE_CODE.test(item)));
      }
      if (piped) {
        // 複合指令裡後面的指令也讀同一個 stdin
        const kind = STRICT_KEYWORDS.has(words[0]) ? null : consumer(words);
        if (!kind) unsafe = true;
        if (kind === 'code') fedToInterpreter = true;
      }
      outline += `${shown} ;\n`;
      shown = '';
      tee = false;
      words = [];
      piped = false;
    };
    while (i < text.length) {
      const c = text[i];
      const from = i;
      const before = pending.length;
      if (c === ' ' || c === '\t') { flush(); i++; }
      else if (c === '\n') {
        finish();
        const queue = pending;
        pending = [];
        for (const heredoc of queue) i = readBody(i + 1, heredoc);
        if (!queue.length) i++;
      } else if (c === '\\') {
        if (text[i + 1] === '\n') { if (before || word !== null || !/[ \t]/.test(text[i + 2] ?? '') && !/[ \t]/.test(text[i - 1] ?? '')) refuse(); }
        else word = (word ?? '') + (text[i + 1] ?? refuse());
        i += 2;
      } else if (c === "'") {
        const end = text.indexOf("'", i + 1);
        if (end < 0) refuse();
        word = (word ?? '') + text.slice(i + 1, end);
        i = end + 1;
      } else if (c === '"') {
        const { end, value } = doubleQuote(i);
        word = (word ?? '') + value;
        i = end;
      } else if (c === '`') refuse();
      else if (c === '$') {
        if (text[i + 1] === "'") {
          const [all, value] = stick(STRICT_ANSI, i);
          if (value.includes('\\')) odd = true;
          word = (word ?? '') + value;
          i += all.length;
          continue;
        }
        if (/["[]/.test(text[i + 1] ?? '')) refuse();
        word = `${word ?? ''}$`;
        i = '({'.includes(text[i + 1] ?? ' ') ? expansion(i) : i + 1;
      } else if (c === '#' && word === null) {
        if (!/[ \t\n]/.test(text[i - 1] ?? ' ')) refuse();
        const newline = text.indexOf('\n', i);
        const end = newline < 0 ? text.length : newline;
        countedComment ||= within.depth > 0 && /[()'"`]/.test(text.slice(i, end));
        i = end;
      } else if (text.startsWith('<<<', i)) { flush(); i += 3; }
      else if (text.startsWith('<<', i)) {
        if (/[\d}&]/.test(text[i - 1] ?? '')) refuse();
        flush();
        // consumer 每次都從頭看這一段的字，同一行太多份就不讀
        if (pending.length >= 8) refuse();
        const match = stick(STRICT_DELIMITER, i);
        const kind = consumer(words);
        if (!kind) unsafe = true;
        if (!/^(?:'[^']*'|"[^"]*"|[^'"\\]*)$/.test(match[2])) odd = true;
        pending.push({ word: match[2].replace(/['"\\]/g, ''), strip: match[1] === '-', bare: !/['"\\]/.test(match[2]), kind });
        cuts.push([i, i + match[0].length]);
        i += match[0].length;
      } else if (c === '<' || c === '>') {
        if (/^\d+$/.test(word ?? '')) word = null; // `2>` 的 2
        flush();
        i++;
        if (text[i] === '(') {
          // process substitution 可能把本文接到任何指令
          const outer = within;
          unsafe = true;
          within = { depth: within.depth + 1, bare: true };
          i = list(i + 1, true);
          within = outer;
          word = '$';
          continue;
        }
        if (c === '>' && text[i] === '!') refuse(); // zsh 的 `>!`
        redirected = c === '>' || text[i] === '>';
        aimed = true;
        if (/[>&|]/.test(text[i] ?? '')) i++;
        shown += ` ${c}`;
        if (text[i] === '(') refuse();
      } else if (c === '|') {
        const or = text[i + 1] === '|';
        finish();
        piped = !or;
        i += or || text[i + 1] === '&' ? 2 : 1;
      } else if (c === ';' || c === '&') {
        if (c === '&' && text[i + 1] === '>') { flush(); i++; continue; }
        if (c === ';' && /[;&|]/.test(text[i + 1] ?? '')) refuse();
        finish();
        i += text[i + 1] === c ? 2 : 1;
      } else if (c === '(') {
        // 只收段落開頭的子殼：函式定義、陣列、glob 修飾都不收
        if (word !== null || words.some(item => !STRICT_KEYWORDS.has(item)) || text[i + 1] === '(') refuse();
        if (piped) unsafe = true;
        piped = false;
        words = [];
        depth++;
        i++;
      } else if (c === ')') {
        finish();
        i++;
        if (depth > 0) { depth--; words = [')']; }
        else if (nested) {
          if (pending.length) refuse();
          return i;
        } else refuse();
      } else {
        if (c === '#' && /[\s;&|(]/.test(text[i - 1])) odd = true;
        word = (word ?? '') + c;
        i++;
      }
      // here-doc 的本文從下一個真正的換行開始；字或替換跨行時各 shell 不一定一致
      if (before && c !== '\n' && text.slice(from, i).includes('\n')) refuse();
    }
    if (nested || depth) refuse();
    finish();
    if (pending.length) refuse();
    return i;
  };

  try {
    list(0, false);
  } catch (error) {
    // 巢狀太深也是讀不懂
    if (error instanceof StrictRefusal || error instanceof RangeError) return null;
    throw error;
  }
  const inVariable = captured || names.includes('read');
  if (captured && inlineCode) unsafe = true;
  if (evaluates && inVariable) unsafe = true;
  if (odd && (expands || names.some(name => !PLAIN.has(name) && !READS_DATA.has(name)))) unsafe = true;
  if (names.some(name => targets.has(basename(name)) || (targets.size && /^g?make$/.test(basename(name))))) unsafe = true;
  if (countedComment || handsOver(commands, targets, inVariable)) unsafe = true;
  let rest = '';
  let at = 0;
  for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    if (from < at) continue; // 在已去掉的本文裡
    rest += text.slice(at, from);
    at = to;
  }
  rest += text.slice(at);
  if (skewed && mentionsBypass(rest)) unsafe = true;
  return { heredocs: heredocs + bodies.length, unsafe, codes: fedToInterpreter ? bodies : codes, outline, rest };
}

class StrictRefusal extends Error {}

/** 一個字裡可能是檔名的部分，只留最後一層；整個字的檔名（`my tool`、`a:b`）也算：`of=./tool`、`{f,tool}`、程式碼裡的 `exec('./f')` 都拆得出來。 */
const fileNames = word => [word, ...word.split(/[\s=,:{}'"()]+/)].map(part => basename(part)).filter(Boolean);
/** 說明文件：交給不認得的程式時當成資料，例如 `issue-create.py body.md`（真實指令裡最常見的寫法）。 */
const DOCUMENT = /\.(?:md|txt|json)$/;
/** 展開或萬用字元：看不出是哪個檔、什麼內容。 */
const EXPANDS = /[$*?[~]/;

/**
 * 這段指令可能當成指令執行的那幾個引數；不認得的程式是全部。
 * 直譯器執行剛寫的檔照舊放行：本文是那支直譯器的程式，不是 shell 指令（#1012 不在範圍）；自帶程式碼（`node -e`）的可以再去執行它，不算。
 */
function mayRun(name, args, inVariable) {
  if (KEEPS_DATA.has(basename(name))) return [];
  if (name === 'git') {
    // `git $x`：變數決定子指令與旗標
    const at = args.findIndex((word, i) => !word.startsWith('-') && !/^-[cC]$/.test(args[i - 1] ?? ''));
    return inVariable && args[at]?.startsWith('$') ? [args[at]] : [];
  }
  const inline = args.some(word => INLINE_CODE.test(word));
  if (STRICT_INTERPRETER.test(name) && !inline) return [];
  // `uv run --project x python p.py`：直譯器或 .py 之前的字才可能是 uv 要執行的程式
  const script = name === 'uv' && !inline ? args.findIndex(word => STRICT_INTERPRETER.test(word) || word.endsWith('.py')) : -1;
  return script < 0 ? args : args.slice(0, script);
}

/**
 * 本文寫成的檔或裝著本文的變數，會不會交到執行它的程式手上（#1029）。原本只看寫入目標有沒有直接當成指令名稱，搬走或交給別的程式就看不出來。
 * 反過來判斷：搬檔的指令碰到那個檔，其他引數也當成那個檔（`cp f ./tool`）；拿它當指令名稱，或交給不認得的程式，就當成會執行。
 * @param {{name: string, args: string[]}[]} commands 不含重導目標；指派（`T=./tool`）是沒有名稱的一段
 * @param {Set<string>} targets 重導與 tee 寫的檔名
 * @param {boolean} inVariable 本文可能在變數裡：這時帶 `$` 的字不論寫成什麼都可能是本文；不在變數裡時只看檔名那段，`$S/x.mjs` 看得出不是剛寫的檔
 */
function handsOver(commands, targets, inVariable) {
  if (commands.some(({ name }) => LAUNCHES.has(basename(name)))) return true;
  const holds = new Set([...targets].flatMap(fileNames));
  const touches = word => fileNames(word).some(file => holds.has(file));
  // 檔名看不出來（`cp f "$T"`、`cp f ./to*`、`cat > "$S"`）：之後以路徑執行的任何檔都可能是它
  const hidden = word => !word.endsWith('/') && EXPANDS.test(basename(word));
  let lost = [...targets].some(hidden);
  // 第二趟給迴圈：先執行、後面才搬過去的
  for (let pass = 0; pass < 2; pass++) {
    for (const { name, args } of commands) {
      const moves = MOVES.has(basename(name)) || (name === 'git' && args.includes('mv'));
      if (!moves || !holds.size || !(lost || args.some(word => hidden(word) || touches(word)))) continue;
      for (const word of args) {
        if (word.endsWith('/')) continue; // 搬進目錄，檔名不變
        lost ||= hidden(word);
        for (const file of fileNames(word)) holds.add(file);
      }
    }
  }
  return commands.some(({ name, args }) => {
    if (holds.has(basename(name))) return true;
    const words = mayRun(name, args, inVariable);
    return (lost && name.includes('/') && !/^\/(?:usr\/)?s?bin\//.test(name)) || words.some(word => !(DOCUMENT.test(word) && !(inVariable && word.includes('$')))
      && (EXPANDS.test(inVariable ? word : basename(word)) || touches(word) || (lost && word.includes('/'))));
  });
}

/** bypassReason 的結果：雙引號內跨行的 `$((` 兩種讀法收尾引號不同（見 doubleQuoted），訊息另寫。 */
export const AMBIGUOUS_QUOTE = '雙引號內跨行的 $(( 讀法不明';

/** gate 類判定（exit-gate、串接交接、background-only）用的比對文字：見 commandView 的 codeIsData。 */
const gateView = command => {
  if (gateViewOf.command !== command) Object.assign(gateViewOf, { command, view: commandView(command, true) });
  return gateViewOf.view;
};
/** 最近一次 gateView：主程式的幾條判定都問同一個指令。 */
const gateViewOf = { command: null, view: '' };

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** spec「script 名稱[ 旗標]」→ regex 片段：名稱本身，帶旗標時接同段指令內（不跨 `;`、`&`、`|`、換行）的 `\s<旗標>`。 */
function specPattern(spec) {
  const [script, flag] = spec.trim().split(/\s+/);
  return escape(script) + (flag ? String.raw`[^;&|\n]*\s${escape(flag)}(?![\w-])` : '');
}

// 長等待指令之後、同一段指令內（不跨 `;`、`||`、換行）出現單獨的 `&`：排除 `&&`、`2>&1`／`>&`、`&>`、`|&`。
// 若 `&&` 串起的整串最後以 `&` 結尾，整串都在背景，一樣攔。單一 `|` 不切段：`<spec> 2>&1 | head -0 &` 是整條 pipeline 在背景
// （retro spay2 b0225c1b#1：原本 `|` 也切段，watcher 經 `| head -0 &` 在背景跑、不觸發 task notification，hook 放行）。
// 帶 `--once` 的段落只印一次就結束，不是長等待（retro spay2 a5403bfb#1）。
const ONCE = /\s--once(?![\w-])/;
// 從 spec 開頭到第一個 `;`、`&`、`|`、換行為止（`>&`、`&>` 的 `&` 屬於重導，不切）：執行該 watcher 的那一段。
const SEGMENT = /^(?:[^;&|\n]|(?<=[<>])&|&(?=>))*/;
const backgrounded = specs => new RegExp(`(${specs.map(specPattern).join('|')})(?:[^;|\\n]|(?<!\\|)\\|(?!\\|))*?(?<![&>|<])&(?![&>])`);

/**
 * @param {string} command Bash tool 的完整指令
 * @param {string[]} specs 長等待指令的 spec
 * @returns {string|null} 以 `&` 背景化的長等待指令 spec；未命中為 null
 */
export function backgroundJobReason(command, specs = []) {
  if (!specs.length) return null;
  // 只看執行該 watcher 的那一段（切在 `;`、`&`、`|`、換行，`2>&1` 等重導不切）帶不帶 `--once`：
  // `watch --pilot && watch --once x &` 的 `--pilot` 段照攔（retro spay2 a5403bfb#1，codex review P2）。
  // 每個 spec 出現處各自從該處比對，前一段因 `--once` 略過時，後面同一串的其他 watcher 仍會被檢查。
  const view = gateView(command);
  const sticky = new RegExp(backgrounded(specs).source, 'y');
  // 只從「執行該 script」的位置比對（見 runsWait）：`node --check`、grep 參數裡的字樣不算（retro spay2 1112b followups 617，retro 1116a）。
  const names = specs.map(spec => spec.trim().split(/\s+/)[0]);
  for (const start of view.matchAll(new RegExp(names.map(runsWait).join('|'), 'g'))) {
    // 比對結果以 script 名稱結尾；從名稱處開始比對背景化（同 specPattern 的起點）。
    sticky.lastIndex = start.index + start[0].length - [...names].sort((a, b) => b.length - a.length).find(name => start[0].endsWith(name)).length;
    const match = sticky.exec(view);
    if (match && !ONCE.test(SEGMENT.exec(match[0])[0])) return specs.find(spec => new RegExp(`^${specPattern(spec)}`).test(match[1]));
  }
  return null;
}

// 指令之後、同一段指令內（不跨 `;`、`&&`／`&`、換行；`2>&1` 等重導向不算）以 `|`（或 `|&`）接 grep／egrep／rg／head／tail／cut（可帶路徑，
// 中間可經 tee 等其他管線）。指令前同段出現引號（例如 `grep "status.mjs --probe | grep" docs`）視為字串，不攔。
const FILTER = String.raw`\|&?\s*(?:\S*\/)?(?:e?grep|rg|head|tail|cut)\b`;
const FILTER_NAME = /(e?grep|rg|head|tail|cut)\b/;
// script 要被實際執行才算（見 runs，比對 gateView；retro spay2 db0c0090#2：原本段落內任何位置出現 spec 字樣都算，`P=scripts/x.mjs --probe | head` 也攔）。
const filtered = spec => {
  const [script, flag] = spec.trim().split(/\s+/);
  return new RegExp(runs(script) + (flag ? String.raw`[^;&|\n]*\s${escape(flag)}(?![\w-])` : '')
    + String.raw`(?:[^;&|\n]|(?<=[<>])&|\|(?!${FILTER}))*?(?<filter>${FILTER})`);
};

/**
 * @param {string} command Bash tool 的完整指令
 * @param {string[]} specs 要整份讀的指令 spec
 * @returns {string|null} 過濾輸出的指令名稱（grep／head／tail／cut…）；未命中為 null
 */
export function probeFilterReason(command, specs = []) {
  return filteredOutput(command, specs)?.filter ?? null;
}

/** 被過濾的 spec 與過濾指令名稱；未命中為 null。 */
function filteredOutput(command, specs) {
  const view = specs.length ? gateView(command) : '';
  for (const spec of specs) {
    const filter = filtered(spec).exec(view)?.groups.filter;
    if (filter) return { spec, filter: FILTER_NAME.exec(filter)[1] };
  }
  return null;
}

// `node --check`／`-c`（只檢查語法）、`--help`、`--version` 不執行 script（retro spay2 1112b followups 617，retro 1116a：
// `node --check scripts/x.mjs && node --check scripts/batch-watch.mjs` 被當成 watcher 前面串了其他指令而誤擋；
// retro spay2 db0c0090#2：`node --check scripts/batch-land.mjs` 被當成前景執行 batch-land.mjs）。
const NODE_OPTION = String.raw`(?!(?:-c|--check|-h|--help|-v|--version)(?![^\s;&|]))-[^\s;&|]+`;
/** 長等待（`--long-wait`）的 script 被 node 執行（或直接、經 bash／sh 執行）的段落：同 runs。 */
const runsWait = script => runs(script);

/**
 * 執行後面那條指令、結束碼照傳的前綴與它的選項（retro spay2 78c47587#1：`time bash scripts/check-contracts.sh --static 2>&1 | tail -6` 被放行）。可帶路徑。
 * `env` 後的 `X=1` 由 runs 的指派處理，這裡只收加引號而被遮成 `""` 的。`command -v x.mjs` 只查路徑，不算執行，所以 command 只收 `-p` 與 `--`。
 * 每個選項只有一種讀法（要接值的不會又當成不接值的），重複多次也不會指數回溯。
 */
const VALUE = String.raw`[^\s;&|()]+`;
const options = withValue => String.raw`(?:\s+(?:-(?:${withValue})\s+${VALUE}|-(?!(?:${withValue})\s)[^\s;&|()]*))*`;
const WRAPPER = String.raw`(?:[\w./-]*\/)?(?:time${options('[fo]|-format|-output')}|command(?:\s+(?:-p|--))*|nice${options('n|-adjustment')}`
  + String.raw`|env${options('[uC]|-unset|-chdir')}(?:\s+"")*|timeout${options('[ks]|-kill-after|-signal')}\s+(?!-)${VALUE})`;

/**
 * 「這一段指令在執行 script」的 regex 片段：段落開頭，可接 shell 關鍵字（`do`、`then`、`{` 等，retro spay2 6d21b9cc#3：for 迴圈內的管線原本看不到）、
 * 環境變數與 node／bash／sh，可帶路徑。`(?<!\\)`：沒加引號的 `grep a\|x.mjs f` 裡，`\|` 也不是分隔。
 * 執行後面指令的前綴（WRAPPER：`time`、`command`、`nice`、`env`、`timeout`）略過，四個旗標共用（retro spay2 78c47587#1）。
 * 不執行 script 的 node 旗標（NODE_OPTION）、變數指派的值（路徑前綴不含 `=`）與陣列指派（`X=(…`）不算（retro spay2 db0c0090#2）。
 * 路徑前綴不含未跳脫的 `(`、`)`（沒加引號的路徑裡它們是 shell 語法；`\(`、`\)` 照算，#955 review 第 1 輪）：
 * 含的話每個 `(` 起點都往後吃到結尾再回溯，巢狀 `$((` 是 n²（#955）。
 */
const runs = script => String.raw`(?:^|(?<!\\)[;&|\n(])\s*(?:(?:do|then|else|elif|if|while|until|\{|!|\w+=(?!\()\S*|${WRAPPER})\s+)*(?:node(?:\s+${NODE_OPTION})*(?:\s+[^\s;&|"'<>-][^\s;&|"'<>]*\.test\.m?js)*\s+|(?:bash|sh)\s+)?(?:(?:\\[()]|[^\s;&|"'=()])*\/)?${escape(script)}(?![\w.-])`;

// 只印資料、不是 gate 的形式：script 之後的參數符合就不算 exit gate（retro spay2 4a22bbe7#3：`followups.mjs list | cut`、`issue-create.mjs --template | head`
// 被拒，理由是「gate 失敗也顯示成功」，但它們不是 gate，整段多指令 Bash 卻要重送）。寫死在這裡而不是新增旗標：hook 的參數在 settings.json，只有使用者能改。
// 寫入形式要繼續攔，所以比對開頭：issue-create.mjs 只把第一個參數的 `--template` 當成印骨架。
// `--help`／`-h` 也只印用法（retro spay2 2dc186b1#4：`issue-create.mjs --help 2>&1 | head -5` 被拒，`--template … | head -60` 放行）；
// 只列確認過會先處理 `--help` 的 script，不一律放行：不認得 `--help` 的 gate 可能照常整個跑完。
// retro spay2 05f4385f#3：`update-issue-body.mjs --help 2>&1 | head -15` 被拒；它把 `--help` 當 iid、印 USAGE 後 exit 2，不寫入。
// 同樣確認過：fix-land.mjs（任一參數 `--help`／`-h` 先印 USAGE、exit 0）、check-contracts.sh（不是 `--static` 的參數都印用法、exit 2）。
const HELP_ONLY = /^\s+(?:--help|-h)(?![\w-])/;
// followups.mjs 不帶參數只印用法（exit 2、不寫入）也放行（retro spay2 2df91b24#3：`node scripts/followups.mjs 2>&1 | head -20` 查用法被拒，整個呼叫重送）。
const EXIT_GATE_READ_ONLY = {
  'followups.mjs': /^(?:\s+(?:list|--help|-h)(?![\w-])|(?:\s+\d?>&\d)*\s*$)/,
  'issue-create.mjs': /^\s+(?:--template|--help|-h)(?![\w-])/,
  'update-issue-body.mjs': HELP_ONLY,
  'fix-land.mjs': HELP_ONLY,
  'check-contracts.sh': HELP_ONLY,
};

const COMPOUND_CLOSERS = new Map([['for', 'done'], ['select', 'done'], ['while', 'done'], ['until', 'done'], ['if', 'fi'], ['case', 'esac'], ['{', '}']]);
// 後面還是指令開頭的關鍵字。
const KEEPS_COMMAND = new Set(['do', 'then', 'else', 'elif', '!', 'time']);
// 管線之前的文字，同 exitGateReason：不跨 `;`、`&`、換行與 `||`，`2>&1` 等重導向不算，可經過 tee 等其他管線。
const UNTIL_FILTER = String.raw`(?:[^;&|\n]|(?<=[<>])&|(?!${FILTER})\|(?!\|))*`;
const PIPED_TO_FILTER = new RegExp(`^${UNTIL_FILTER}?(?<filter>${FILTER})`);
// UNTIL_FILTER 一定停下的位置：`;` 與換行（`&`、`||` 另有例外，不在這裡算）。
const STATEMENT_END = /[;\n]/g;

/**
 * 管線接在整個迴圈或群組之後（`for …; done | tail`、`{ gate; } | tail`、`( gate ) | tail`，followups 394）：回傳各複合指令的內文與過濾指令。
 * 關鍵字要在指令開頭才算（`followups.mjs done | tail` 的 done 是參數）；`$(…)` 不算，它的 exit code 本來就不會回報。
 */
function pipedCompounds(view) {
  const found = [];
  const open = [];
  let atCommand = true;
  // 前一個字是指令開頭的 `time`：它的選項 `-p`、`--` 之後還是指令開頭（`time -p { gate; } | tail`，retro spay2 1224d review）。
  let timed = false;
  // end 之後第一個 `|` 與第一個 `;`、換行的位置：end 只往前，過了才從 end 起重找，整段合計各掃一遍。
  let pipe = 0;
  let stop = 0;
  const close = (start, end) => {
    const { bodyStart, substitution } = open.pop();
    if (substitution) return;
    if (pipe >= 0 && pipe < end) pipe = view.indexOf('|', end);
    if (stop < end) {
      STATEMENT_END.lastIndex = end;
      stop = STATEMENT_END.exec(view)?.index ?? view.length;
    }
    // 同一段後面沒有 `|` 就接不到過濾指令，不必試 PIPED_TO_FILTER（#955：巢狀 `$((` 的每個 `)` 各從自己掃到結尾是 n²）。
    if (pipe < 0 || pipe > stop) return;
    const filter = PIPED_TO_FILTER.exec(view.slice(end))?.groups.filter;
    if (filter) found.push({ body: view.slice(bodyStart, start), filter });
  };
  for (const { 0: token, index } of view.matchAll(/\n|[;&|()]|[^\s;&|()]+/g)) {
    const end = index + token.length;
    if (timed && (token === '-p' || token === '--')) continue;
    timed = atCommand && token === 'time';
    if (token === '(') {
      open.push({ closer: ')', bodyStart: end, substitution: /[$<>]/.test(view[index - 1] ?? '') });
      atCommand = true;
    } else if (token === ')') {
      if (open.at(-1)?.closer === ')') close(index, end);
      atCommand = false;
    } else if (/^[\n;&|]$/.test(token)) atCommand = true;
    else if (atCommand) {
      if (COMPOUND_CLOSERS.has(token)) open.push({ closer: COMPOUND_CLOSERS.get(token), bodyStart: end });
      else if (open.at(-1)?.closer === token) { close(index, end); atCommand = false; }
      else if (!KEEPS_COMMAND.has(token)) atCommand = false;
    }
  }
  return found;
}

/** 這段指令裡有不是唯讀形式的 script 執行。 */
function runsGate(body, script) {
  const pattern = new RegExp(runs(script) + `(?<args>${UNTIL_FILTER})`, 'g');
  for (const { groups: { args } } of body.matchAll(pattern)) {
    if (args.includes('|') || !EXIT_GATE_READ_ONLY[script]?.test(args)) return true;
  }
  return false;
}

/**
 * script 要被實際執行才算（見 runs）；`cat x.mjs | head`、`git log -- x.mjs | head`、引號內的字樣不算。
 * 比對 gateView 的結果：`grep -E 'a|x.mjs|b' | grep -v grep`、`grep "a\\|x.mjs" f | cut` 的 `|` 在引號內，不是分隔（retro spay2 4799d53c#6、1d552915#3）；`bash -c '…'` 內的照常比對。
 * @param {string} command Bash tool 的完整指令
 * @param {string[]} scripts 長跑 gate 的 script 名稱
 * @returns {{ script: string, filter: string }|null} 被接管線的 gate 與過濾指令名稱；未命中為 null
 */
export function exitGateReason(command, scripts = []) {
  const view = gateView(command);
  if (/\bpipefail\b/.test(view)) return null;
  for (const script of scripts) {
    const pattern = new RegExp(runs(script) + String.raw`(?<args>(?:[^;&|\n]|(?<=[<>])&|\|(?!${FILTER}))*?)(?<filter>${FILTER})`, 'g');
    // 逐一看：前面的唯讀形式不掩蓋同一條指令後面真正的 gate。
    for (const { groups: { args, filter } } of view.matchAll(pattern)) {
      // args 來自 commandView（引號內已遮蔽），裡面的 `|` 是真的管線，後面可能接真的 gate（`list | xargs … done | tail`），不算唯讀。
      if (args.includes('|') || !EXIT_GATE_READ_ONLY[script]?.test(args)) return { script, filter: FILTER_NAME.exec(filter)[1] };
    }
  }
  for (const { body, filter } of pipedCompounds(view)) {
    const script = scripts.find(name => runsGate(body, name));
    if (script) return { script, filter: FILTER_NAME.exec(filter)[1] };
  }
  return null;
}

/**
 * 頂層切段（spay2 #1171 的改寫用）：各段 { start, end, sep, pipes }，sep 是段後的分隔（`;`、換行、`&&`、`||`、`&`，最後一段為空字串），
 * pipes 是段內頂層管線（`|`、`|&`）的位置。引號、跳脫、`$(…)`／`(…)`、反引號內不切。
 * 有 here-doc、註解、`;;` 或引號不成對時回傳 null：原位改寫不安全，交給泛用訊息。
 */
function topLevel(command) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let pipes = [];
  const cut = (end, sep, next) => { parts.push({ start, end, sep, pipes }); start = next; pipes = []; };
  for (let i = 0; i < command.length;) {
    const c = command[i];
    if (c === '\\') { i += 2; continue; }
    if (c === "'" || c === '"') {
      const quoted = (c === "'" ? singleQuoted : doubleQuoted)(command, i);
      if (!quoted) return null;
      i = quoted.end;
      continue;
    }
    if (c === '`') {
      const end = command.indexOf('`', i + 1);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if (c === '#' && /[\s;&|(]/.test(command[i - 1] ?? ' ')) return null;
    if (command.startsWith('<<<', i)) { i += 3; continue; }
    if (command.startsWith('<<', i)) return null;
    if (c === '(' || c === ')') { depth += c === '(' ? 1 : -1; i++; continue; }
    if (depth > 0) { i++; continue; }
    if (command.startsWith('&&', i) || command.startsWith('||', i)) { cut(i, c + c, i + 2); i += 2; }
    else if (c === '|') { pipes.push(i); i += command[i + 1] === '&' ? 2 : 1; }
    else if (c === '&' && !/[<>]/.test(command[i - 1] ?? '') && command[i + 1] !== '>') { cut(i, '&', i + 1); i++; }
    else if (c === ';') {
      if (command[i + 1] === ';') return null;
      cut(i, ';', i + 1);
      i++;
    } else if (c === '\n') { cut(i, '\n', i + 1); i++; }
    else i++;
  }
  cut(command.length, '', command.length);
  return depth === 0 ? parts : null;
}

// 複合指令的開頭或結尾：段落從這些字開始時不改寫（`for …; do gate | tail; done` 的內文不是獨立的一段）。
const COMPOUND_WORD = /^(?:time(?:\s+(?:-p|--))*\s+)*(?:for|select|while|until|if|case|do|then|else|elif|done|fi|esac|function|\{|\}|!)(?![\w-])/;
const FILTER_STAGE = /^\|&?\s*(?:\S*\/)?(?:e?grep|rg|head|tail|cut)\b/;
// 管線第一支指令的結束碼：bash 是 `${PIPESTATUS[0]}`，zsh 是 `${pipestatus[1]}`（bash 的寫法在 zsh 展開成空字串，ron-skills #238、#301）。
const firstStatus = (env = process.env) => (/(?:^|\/)zsh$/.test(env.SHELL ?? '') ? '${pipestatus[1]}' : '${PIPESTATUS[0]}');
const shellWord = text => (/^[\w./:@%+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

/**
 * `--exit-gate` 被拒的指令改寫成可直接重送的一整行（spay2 #1171，retro 7f7996ad#3：同一 session 被拒 4 次、每次手打 log 路徑）：
 * 頂層那段 `<gate…> | <過濾…>` 改成 `<gate…> > <log> 2>&1; rc=$?; <過濾…> < <log>`；整個呼叫只有這一段（後面只剩 `;`）時接 `; exit $rc`，
 * 有串接或以 `&` 背景化時換成 `{ …; (exit $rc); }` 保留 `&&`／`||` 的語意（平鋪的 `A || gate | tail` 在 A 成功時會讀到舊 log）。
 * gate 與過濾之間還有其他管線（`gate | tee x | rg`）時 rc 取管線第一支的結束碼（firstStatus：bash `${PIPESTATUS[0]}`、zsh `${pipestatus[1]}`）。gate 要在該段第一個指令、且不是唯讀形式（runsGate）。
 * @param {string} command Bash tool 的完整指令
 * @param {string} script 被拒的 gate（exitGateReason 的 script）
 * @param {string} logDir log 目錄（scratchpadDir）
 * @param {Record<string, string|undefined>} env 環境變數（看 SHELL）
 * @returns {string|null} 改寫後的整個指令；頂層找不到（迴圈、群組、`$(…)`、`bash -c`、here-doc、註解）時為 null
 */
export function exitGateRewrite(command, script, logDir, env = process.env) {
  const parts = topLevel(command);
  if (!parts) return null;
  const real = parts.filter(part => command.slice(part.start, part.end).trim());
  for (const part of real) {
    const k = part.pipes.findIndex(at => FILTER_STAGE.test(command.slice(at, part.end)));
    if (k < 0) continue;
    const first = command.slice(part.start, part.pipes[0] ?? part.end).trim();
    if (COMPOUND_WORD.test(first) || !runsGate(gateView(first), script)) continue;
    const log = shellWord(`${logDir.replace(/\/+$/, '')}/${script.replace(/\.[^.]+$/, '')}.log`);
    const pre = command.slice(part.start, part.pipes[k]).trim().replace(/\s+2>&1$/, '');
    const filterStart = part.pipes[k] + (command[part.pipes[k] + 1] === '&' ? 2 : 1);
    const filter = command.slice(filterStart, part.pipes[k + 1] ?? part.end).trim();
    const rest = part.pipes[k + 1] === undefined ? '' : ` ${command.slice(part.pipes[k + 1], part.end).trim()}`;
    const body = `${pre} > ${log} 2>&1; rc=${k > 0 ? firstStatus(env) : '$?'}; ${filter} < ${log}${rest}`;
    // 平鋪只在整個呼叫就這一段、後面只剩 `;` 或空白時：尾端 `&` 要留在群組後（#1171 review r1：平鋪會變前景、exit 結束 shell）。
    if (real.length === 1 && /^[;\s]*$/.test(command.slice(part.end))) return `${body}; exit $rc`;
    const text = command.slice(part.start, part.end);
    const from = part.start + text.length - text.trimStart().length;
    const to = part.start + text.trimEnd().length;
    return `${command.slice(0, from)}{ ${body}; (exit $rc); }${command.slice(to)}`;
  }
  return null;
}

/**
 * `<指令> | tail …; echo … $?`（spay2 #1171，retro e8432b34#3：`validate-site.mjs 2>&1 | tail -2; echo "site $?"` 印 `site 0`，實際 exit 1）：
 * 頂層一段管線最後是 head／tail／cut（結束碼幾乎都是 0；grep／rg 的結束碼本身有意義，`grep -q x; echo $?` 不算），
 * 以 `;` 或換行接下一段，下一段讀了不在單引號內的 `$?`；整個指令有 pipefail 時不算。改寫把那個 `$?` 換成 firstStatus（bash `${PIPESTATUS[0]}`、zsh `${pipestatus[1]}`）。
 * 只看頂層（topLevel），here-doc、註解等解析不了的指令放行。
 * @param {string} command Bash tool 的完整指令
 * @param {Record<string, string|undefined>} env 環境變數（看 SHELL）
 * @returns {{ filter: string, rewrite: string }|null} 管線最後的過濾指令與改寫後的整個指令；未命中為 null
 */
export function pipeStatusReason(command, env = process.env) {
  if (/\bpipefail\b/.test(command)) return null;
  const parts = topLevel(command);
  if (!parts) return null;
  for (const [i, part] of parts.entries()) {
    const last = part.pipes.at(-1);
    if (last === undefined || !/^[;\n]$/.test(part.sep) || !parts[i + 1]) continue;
    const filter = /^\|&?\s*(?:\S*\/)?(head|tail|cut)\b/.exec(command.slice(last, part.end))?.[1];
    if (!filter) continue;
    const at = statusRead(command, parts[i + 1].start, parts[i + 1].end);
    if (at >= 0) return { filter, rewrite: `${command.slice(0, at)}${firstStatus(env)}${command.slice(at + 2)}` };
  }
  return null;
}

/** command[from, to) 內第一個不在單引號內、沒有跳脫的 `$?` 的位置；沒有為 -1。 */
function statusRead(command, from, to) {
  for (let i = from; i < to; i++) {
    if (command[i] === '\\') i++;
    else if (command[i] === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (command.startsWith('$?', i)) return i;
  }
  return -1;
}

/**
 * 改寫用的 log 目錄：Claude Code 的 session scratchpad（`${CLAUDE_CODE_TMPDIR:-/tmp}/claude-<uid>/<專案目錄名>/<session_id>/scratchpad`，
 * 專案目錄名取 hook 輸入 transcript_path 的上一層）；欄位缺、平台沒有 uid 或目錄不存在時退回系統暫存目錄。
 * @param {{ session_id?: unknown, transcript_path?: unknown }} input hook 輸入 JSON
 * @param {Record<string, string|undefined>} env 環境變數
 * @returns {string} 目錄路徑
 */
export function scratchpadDir(input, env = process.env) {
  const { session_id: id, transcript_path: transcript } = input ?? {};
  if (typeof id === 'string' && /^[\w-]+$/.test(id) && typeof transcript === 'string' && process.getuid) {
    const dir = join(env.CLAUDE_CODE_TMPDIR || '/tmp', `claude-${process.getuid()}`, basename(dirname(transcript)), id, 'scratchpad');
    if (existsSync(dir)) return dir;
  }
  return tmpdir();
}

// 內建的 `--background-only`（不需要旗標；hook 的參數在 settings.json，只有使用者能改）：
// `orca-session-send.mjs --when-idle` 等到 worker 閒置才送，前景呼叫會把 session 擋到上限（retro spay2 1a01bf03#8：前景跑滿 300 秒才被移到背景）。
export const BUILTIN_BACKGROUND_ONLY = ['orca-session-send.mjs --when-idle'];

/**
 * 要背景執行的指令在前景執行。script 要被實際執行才算（見 runs），註解、字串與直譯器 here-doc 的內容不算。
 * @param {string} command Bash tool 的完整指令
 * @param {string[]} specs 要背景執行的 spec（「script 名稱[ 旗標]」）
 * @param {unknown} runInBackground hook 收到的 tool_input.run_in_background：Bash tool 沒帶背景時可能沒有這個欄位，只有 true 算背景
 * @returns {string|null} 命中的 spec；未命中為 null
 */
export function foregroundReason(command, specs = [], runInBackground = false) {
  if (runInBackground === true || !specs.length) return null;
  const view = gateView(command);
  return specs.find(spec => {
    const [script, flag] = spec.trim().split(/\s+/);
    return new RegExp(runs(script) + (flag ? String.raw`[^;&|\n]*\s${escape(flag)}(?![\w-])` : '')).test(view);
  }) ?? null;
}

/**
 * 串接的指令裡有 pilot-handoff.mjs（retro spay2 f5d852cf#7：drain、diff 與交接串成一個 Bash 呼叫，結果印出時已交接，交接內容漏了它）。
 * 交接前要讀完其他指令的結果，所以另一段指令就算串接；`cd` 與單純的變數指派沒有結果要讀，不算。管線不是串接。
 * pilot-handoff.mjs 是 setup-workflow 自己的正本，規則內建，不必多帶旗標。
 * 第一個參數是 `--review`／`--review-done` 時只列或記回顧點、不交接，不算（retro spay2 687eb996#4、a1d68426#4：`pilot-handoff.mjs --review; echo ===; …` 被拒、多重送一次）。
 * @param {string} command Bash tool 的完整指令
 * @returns {boolean} 要拒絕時為 true
 */
export function chainedHandoff(command) {
  const parts = statements(command);
  const handoff = new RegExp(runs('pilot-handoff.mjs') + String.raw`(?!\s+--review(?:-done)?(?![\w-]))`);
  return parts.some(text => handoff.test(text)) && parts.filter(text => !SETUP_ONLY.test(text)).length > 1;
}

/** 切成各段指令（`;`、`&&`、`||`、單一 `&`、換行；管線不切），去掉空段。 */
const statements = command => gateView(command).split(/(?<!\\)(?:[;\n]|&&|\|\||(?<![<>&])&(?![>&]))/).map(text => text.trim()).filter(Boolean);
// 沒有結果要讀的段落：`cd` 與單純的變數指派。
const SETUP_ONLY = /^(?:cd(?:\s|$)|\w+=\S*$)/;

/**
 * 長等待指令（`--long-wait`）前面串了其他指令（retro spay2 e320267d#5：`pilot-decision.mjs … && batch-watch.mjs --pilot --exit-on-finish`
 * 當成一個背景呼叫，task notification 的摘要是整串的描述，讀起來不像 worker 交件，每次都要另外 tail 輸出才知道是誰）。
 * 前面只有 `cd` 或變數指派不算；後面接的指令、管線不算。spec 要被實際執行才算（見 runs）。
 * @param {string} command Bash tool 的完整指令
 * @param {string[]} specs 長等待指令的 spec
 * @returns {string|null} 被串接的 spec；未命中為 null
 */
export function chainedLongWaitReason(command, specs = []) {
  if (!specs.length) return null;
  const parts = statements(command);
  for (const [i, text] of parts.entries()) {
    const spec = specs.find(item => {
      const [script, flag] = item.trim().split(/\s+/);
      return new RegExp(runsWait(script) + (flag ? String.raw`[^;&|\n]*\s${escape(flag)}(?![\w-])` : '')).test(text);
    });
    if (spec && !ONCE.test(text) && parts.slice(0, i).some(before => !SETUP_ONLY.test(before))) return spec;
  }
  return null;
}

// 寫檔：here-doc（`<<`，不含 `<<<`）或寫到檔案的重導（`>`、`>>`、`2>`、`&>`）；`2>&1`、`>&2` 與寫到 /dev/null 不算。比對 commandView（引號內遮蔽）。
const WRITES_FILE = /(?:^|[^<])<<(?!<)|(?<![<>=\w])(?:\d+|&)?>>?(?!&)\s*(?!\/dev\/null(?![\w./-]))[^\s;&|<>()]/;

/**
 * 被拒的指令整個都沒執行，裡面的寫檔也是（retro spay2 e9234021#4：heredoc 寫檔＋`issue-create.mjs … | tail` 被拒，之後 `ls` 才發現檔案不存在）。
 * @param {string} command Bash tool 的完整指令
 * @returns {boolean} 指令含寫檔時為 true
 */
export function writesFile(command) {
  return WRITES_FILE.test(commandView(command, true));
}

/**
 * 被拒的指令是串接（兩段以上不是 `cd`／變數指派的指令）時補的說明：整個呼叫都沒執行；有一段帶 `--reason-file` 時指明先 Write 再單獨執行。
 * @param {string} command Bash tool 的完整指令
 * @returns {string} 要附在拒絕訊息後的文字；不是串接時為空字串
 */
export function chainedNote(command) {
  const parts = statements(command).filter(text => !SETUP_ONLY.test(text));
  if (parts.length < 2) return '';
  let note = '被拒的整個 Bash 呼叫都沒有執行（含串在一起的其他指令與寫檔），改寫後全部重送。\n';
  for (const text of parts) {
    const match = /(?:^|\s)(?:[^\s;&|"']*\/)?([\w.-]+\.m?js)\b[^;&|\n]*?\s--reason-file[=\s]\s*([^\s;&|<>()]+)/.exec(text);
    if (match) {
      note += `先用 Write 寫 reason 檔，再單獨執行 \`${match[1]} --reason-file ${match[2]}\`（前面可以有 \`cd\`）。\n`;
      break;
    }
  }
  return note;
}

// grep 前後文的範圍重複：`.` 或字元類（`[^.]`）接 `\{0,120\}`（BRE）或 `{0,120}`（ERE），取上限。固定次數 `.\{120\}x.\{200\}` 不算：
// 對 ~/.claude/projects 全部 Bash 呼叫試跑，固定次數的 grep -o 幾十次都沒報錯。
const REPEAT = /(?:\.|\[\^?\]?[^\]]*\])\\?\{\d*,(\d+)\\?\}/g;
// 第二大的上限到這個值才攔：ugrep 的判定隨資料而變（同一 docs/agents/issue-pilot.md：20／900 可，40／40 比對 `STOP` 時 exit 2），
// 20 以下實測都跑得動；誤攔的代價只是改用 doc-excerpt.mjs。
const WIDE_MIN = 40;
const upperBounds = text => [...text.matchAll(REPEAT)].map(([, high]) => Number(high));
// 指令開頭可略過的關鍵字。
const LEADING_WORD = /^(?:do|then|else|elif|if|while|until|\{|!|time)$/;
// 短選項中接參數的字母：之後的字是參數（`-A3`、`-efoo`），不再當選項看。
const SHORT_WITH_ARG = /[efmABCdD]/;

/** simpleCommands 的結果，記住最近一條指令的：主程式有五條判定都問同一條，沒有一條會改動結果（#1037）。 */
const simpleCommandsOf = { command: null, commands: [] };
const simpleCommands = command => {
  if (simpleCommandsOf.command !== command) Object.assign(simpleCommandsOf, { command, commands: splitCommands(command) });
  return simpleCommandsOf.commands;
};

/** 原始指令切成各段簡單指令的字（處理引號、跳脫、註解與 here-doc 內容；`$(…)` 不展開，當成字的一部分）。 */
function splitCommands(command) {
  const commands = [];
  let words = [];
  let word = null;
  let delimiters = [];
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < command.length;) {
    const c = command[i];
    if (c === '\\') {
      if (command[i + 1] !== '\n') word = (word ?? '') + (command[i + 1] ?? '');
      i += 2;
    } else if (c === "'" || c === '"') {
      const quoted = (c === "'" ? singleQuoted : doubleQuoted)(command, i);
      if (!quoted) { word = (word ?? '') + command.slice(i + 1); break; }
      word = (word ?? '') + quoted.literal;
      i = quoted.end;
    } else if (c === '#' && word === null) {
      const newline = command.indexOf('\n', i);
      i = newline < 0 ? command.length : newline;
    } else if (command.startsWith('<<', i) && !command.startsWith('<<<', i)) {
      endWord();
      const heredoc = heredocWord(command, i);
      if (heredoc) delimiters.push(heredocOf(heredoc));
      i = heredoc ? heredoc.end : i + 2;
    } else if (c === '\n') {
      endCommand();
      i = delimiters.length ? heredocEnd(command, i + 1, delimiters) : i + 1;
      delimiters = [];
      if (i < 0) break;
    } else if (/[;&|()]/.test(c)) {
      // `2>&1`、`>&2`、`&>` 的 `&` 屬於重導，不切段
      if (c === '&' && (/[<>]/.test(command[i - 1] ?? '') || command[i + 1] === '>')) word = (word ?? '') + c;
      else endCommand();
      i++;
    } else if (/\s/.test(c)) {
      endWord();
      i++;
    } else {
      word = (word ?? '') + c;
      i++;
    }
  }
  endCommand();
  return commands;
}

/**
 * `grep -o` 的 pattern 有兩個以上寬範圍重複（retro spay2 bdabcbed#1：
 * `grep -n -o '.\{0,120\}\(STOP_INTEGRATED\|MERGED_OPEN\).\{0,120\}' docs/agents/*.md` → ugrep `exceeds complexity limits`、exit 2）。
 * 只看以 grep／egrep／ugrep 開頭的段落（`command grep`、帶路徑的 grep 是 GNU grep，不攔）；`-P` 走 PCRE 不受影響，不攔；
 * 沒有 `-o` 或只有一個重複（單邊前後文）時 ugrep 跑得動，不攔。
 * `git grep` 不是 ugrep，另見 slowGitGrepReason。
 * @param {string} command Bash tool 的完整指令
 * @returns {boolean} 要拒絕時為 true
 */
export function wideGrepReason(command) {
  for (const words of simpleCommands(command)) {
    let at = 0;
    while (at < words.length && (LEADING_WORD.test(words[at]) || /^\w+=/.test(words[at]))) at++;
    if (!/^(?:e|u)?grep$/.test(words[at] ?? '')) continue;
    let only = false;
    let perl = false;
    let wide = false;
    let options = true;
    for (const arg of words.slice(at + 1)) {
      if (options && arg === '--') { options = false; continue; }
      if (options && arg.startsWith('--')) {
        if (arg === '--only-matching') only = true;
        if (arg === '--perl-regexp') perl = true;
        if (!arg.startsWith('--regexp=')) continue;
      } else if (options && /^-[^-]/.test(arg)) {
        const letters = arg.slice(1).split(SHORT_WITH_ARG)[0];
        if (letters.includes('o')) only = true;
        if (letters.includes('P')) perl = true;
      }
      if ((upperBounds(arg).sort((a, b) => b - a)[1] ?? 0) >= WIDE_MIN) wide = true;
    }
    if (only && wide && !perl) return true;
  }
  return false;
}

// pattern（或其中一個分支、群組）開頭的範圍重複，ERE 寫 `{0,120}`、BRE 寫 `\{0,120\}`；BRE 的分支與群組也要跳脫。
const LEADING_REPEAT = {
  E: /(?:^|[|(])(?:\.|\[\^?\]?[^\]]*\])\{\d*,(\d+)\}/g,
  G: /(?:^|\\[|(])(?:\.|\[\^?\]?[^\]]*\])\\\{\d*,(\d+)\\\}/g,
};
const GREP_TYPE = { '--extended-regexp': 'E', '--basic-regexp': 'G', '--fixed-strings': 'F', '--perl-regexp': 'P' };

/**
 * `git [全域選項] grep` 的 pattern 以寬範圍開頭（retro spay2 11e23c08#1、3750d946）：git 的 regex 引擎從每個位置重試，吃滿 CPU 數分鐘。
 * 實測（git 2.43，spay2 docs/agents）：`.{0,110}X.{0,130}`、`.{0,110}X` 逾時，`X.{0,130}` 0.08 秒、`-P` 0.12 秒；與 `-o` 無關。
 * 只看開頭上限 ≥ WIDE_MIN 者；`-P`、`-F` 不攔，pattern 種類以最後一個旗標為準，`--` 之後是路徑、不看。
 * @param {string} command Bash tool 的完整指令
 * @returns {boolean} 要拒絕時為 true
 */
export function slowGitGrepReason(command) {
  for (const words of simpleCommands(command)) {
    let at = 0;
    while (at < words.length && (LEADING_WORD.test(words[at]) || /^\w+=/.test(words[at]))) at++;
    if (!/^(?:\S*\/)?git$/.test(words[at] ?? '')) continue;
    for (at++; words[at]?.startsWith('-');) at += GIT_GLOBAL_WITH_ARG.has(words[at]) ? 2 : 1;
    if (words[at] !== 'grep') continue;
    const rest = words.slice(at + 1);
    const args = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
    let type = 'G';
    for (const arg of args) {
      if (arg.startsWith('--')) type = GREP_TYPE[arg] ?? type;
      else if (arg.startsWith('-')) type = arg.slice(1).split(SHORT_WITH_ARG)[0].match(/[EGFP]/g)?.at(-1) ?? type;
    }
    const pattern = LEADING_REPEAT[type];
    if (pattern && args.some(arg => [...arg.replace(/^-\w*e(?=.)/, '').matchAll(pattern)].some(([, high]) => Number(high) >= WIDE_MIN))) return true;
  }
  return false;
}

// pgrep 帶 -f（可與其他短選項合寫，例 `-af`）或 --full。
const PGREP_FULL = /(?:^|[\s(`!])pgrep(?:\s+-[^\s]*)*?\s+(?:-[a-zA-Z]*f[a-zA-Z]*|--full)(?![\w-])/;
const LOOP_OPENERS = new Set(['while', 'until', 'for', 'select']);

/**
 * `while`／`until` 迴圈（條件或內文）裡的 `pgrep -f`：pattern 也出現在執行這個迴圈的 shell 自己的命令列，pgrep 永遠找得到它，迴圈不會結束
 * （retro spay2 1a01bf03#1：`until ! pgrep -f "impacted-tests.mjs c1e9348e3" >/dev/null; do sleep 30; done` 讓 #961 的 worker 卡 2 小時，
 * 真正的程序早已結束，只剩 Claude 的 `bash -c` 自己相符）。迴圈外單獨的 `pgrep -af foo` 只查一次，不攔；`for` 迴圈不攔。
 * @param {string} command Bash tool 的完整指令
 * @returns {boolean} 要拒絕時為 true
 */
export function selfMatchLoopReason(command) {
  const loops = [];
  for (const words of simpleCommands(command)) {
    let at = 0;
    for (; at < words.length; at++) {
      const word = words[at];
      if (LOOP_OPENERS.has(word)) loops.push(word);
      else if (word === 'done') loops.pop();
      else if (!LEADING_WORD.test(word)) break;
    }
    const inWait = loops.some(word => word === 'while' || word === 'until');
    if (inWait && PGREP_FULL.test(words.join(' '))) return true;
  }
  return false;
}

// git 的全域選項中接下一個字當參數的。
const GIT_GLOBAL_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
// 字面上就是 commit 而不是本機分支的 rev。
const DETACHING_REV = /^(?:[0-9a-f]{7,40}|HEAD[~^@].*|origin\/.+|refs\/(?:remotes|tags)\/.+|.*(?:[~^]|@\{(?!-)).*)$/;
// shell 重導的字（`2>/dev/null`、`>`、`&>`）：不是 git 的參數；只有運算子時下一個字是目標。
const REDIRECT_WORD = /^(?:\d+|&)?(?:>>?|<)(?:&?\S*)$/;

/** 一段簡單指令的字去掉重導（`2>/dev/null`、`> out`、`< in`）：只有運算子的字連同下一個字（目標）一起去掉。 */
function withoutRedirects(raw) {
  const words = [];
  for (let i = 0; i < raw.length; i++) {
    if (!REDIRECT_WORD.test(raw[i])) words.push(raw[i]);
    else if (/[<>]$/.test(raw[i])) i++;
  }
  return words;
}

/**
 * 讓 HEAD 離開分支的 git 指令（retro spay2 db00b6a5#1：worktree 內 `git checkout -q 7da0a2eae -- 2>/dev/null` 想讀舊檔，HEAD 離開任務分支）。
 * `git switch --detach`／`-d`、`git checkout --detach` 一律算；`git checkout` 不帶路徑（沒有 `--` 而只有一個位置參數，或 `--` 後面沒有東西）
 * 且 rev 字面上是 commit（DETACHING_REV）時算。分支名稱、`-`、建分支、帶路徑的形式放行。引號內文字不算（simpleCommands）。
 * 例外（#548）：`--detach`／`-d` 只帶一個 rev、工作樹本來就是 detached HEAD、rev 是本機分支時放行：HEAD 本來就不在分支上
 * （investing 的 collector-develop 以 `git checkout --detach develop` 刷新）。查詢以 cwd 為工作目錄、原樣帶指令的 `-C` 序列，路徑語意（符號連結、`..`）交給 git。
 * 只放行查得到的情形，其餘照擋：指令帶 `-C` 以外的 git 全域選項（`--git-dir`、`--work-tree`、`-c`…）或 `VAR=` 前綴、
 * 同一指令前段有安全前段以外的指令（`cd` 到別處、`git switch main` 等會改變目錄或 HEAD）、git 查不到狀態。
 * 安全前段（#848）：`git fetch`、接在 fetch 之後只帶選項與數字的 `tail`／`head`（`2>&1 | tail -2`）、路徑以 `/` 或 `.` 開頭、不帶展開字元且解析後就是 cwd 的 `cd <path>`。
 * @param {string} command Bash tool 的完整指令
 * @param {string} [cwd] 指令執行的目錄（hook 輸入的 cwd）
 * @returns {string|null} 命中的指令摘要；未命中為 null
 */
export function detachReason(command, cwd = process.cwd()) {
  return detachFinding(command, cwd)?.summary ?? null;
}

// fetch 輸出的過濾段：`tail`／`head` 只帶選項與數字（不讀檔）。
const OUTPUT_FILTER = words => /^(?:tail|head)$/.test(words[0]) && words.slice(1).every(arg => /^(?:-[nc]?\d*|\d+)$/.test(arg));

/**
 * detachReason 的判定；prefix 為 true 表示 `--detach`／`-d` 前有無法判定為安全的前段（拒絕訊息據此說明，#848）。
 * @param {string} command Bash tool 的完整指令
 * @param {string} cwd 指令執行的目錄
 * @returns {{summary: string, prefix: boolean}|null}
 */
function detachFinding(command, cwd) {
  // 前段只有安全前段時，執行到這一段時的目錄與 HEAD 仍是現在查得到的。
  let priorSafe = true;
  let afterFetch = false;
  for (const raw of simpleCommands(command)) {
    const words = withoutRedirects(raw);
    let at = 0;
    let assigns = false;
    for (; at < words.length && (LEADING_WORD.test(words[at]) || /^\w+=/.test(words[at])); at++) if (/^\w+=/.test(words[at])) assigns = true;
    const prior = priorSafe;
    const fetched = afterFetch;
    priorSafe = false;
    afterFetch = false;
    const head = words.slice(at);
    // 只認 `/` 或 `.` 開頭、不帶展開字元（`` ` ``、`$`、glob）的路徑：開頭的 `~` 由 bash 展開、其他相對路徑受 CDPATH 影響，
    // 字面解析不代表實際目錄（#848 review）。
    if (!assigns && head.length === 2 && head[0] === 'cd' && /^[/.]/.test(head[1]) && !/[`$*?[]/.test(head[1])
      && resolve(cwd, head[1]) === resolve(cwd)) priorSafe = prior;
    if (!assigns && fetched && OUTPUT_FILTER(head)) priorSafe = afterFetch = prior;
    if (!/^(?:\S*\/)?git$/.test(words[at] ?? '')) continue;
    at++;
    const chdirs = [];
    let onlyChdir = !assigns;
    while (at < words.length && words[at].startsWith('-')) {
      if (words[at] === '-C' && words[at + 1] !== undefined) chdirs.push('-C', words[at + 1]);
      else onlyChdir = false;
      at += GIT_GLOBAL_WITH_ARG.has(words[at]) ? 2 : 1;
    }
    const [sub, ...rest] = words.slice(at);
    if (sub === 'fetch') priorSafe = afterFetch = prior;
    const detachedToBranch = () => prior && onlyChdir && detachedOnBranch(cwd, chdirs, rest);
    if (sub === 'switch' && rest.some(arg => arg === '--detach' || arg === '-d')) {
      if (detachedToBranch()) continue;
      return { summary: `git switch ${rest.includes('-d') ? '-d' : '--detach'}`, prefix: !prior };
    }
    if (sub !== 'checkout') continue;
    if (rest.includes('--detach')) {
      if (detachedToBranch()) continue;
      return { summary: 'git checkout --detach', prefix: !prior };
    }
    if (rest.some(arg => ['-b', '-B', '--orphan'].includes(arg) || arg.startsWith('--pathspec-from-file'))) continue;
    const dash = rest.indexOf('--');
    const before = (dash < 0 ? rest : rest.slice(0, dash)).filter(arg => !arg.startsWith('-'));
    const after = dash < 0 ? [] : rest.slice(dash + 1);
    if (before.length !== 1 || after.length) continue;
    if (DETACHING_REV.test(before[0])) return { summary: `git checkout ${before[0]}${dash < 0 ? '' : ' --'}`, prefix: false };
  }
  return null;
}

/**
 * `git <checkout|switch> --detach <rev>` 不會讓 HEAD 離開分支：工作樹已是 detached HEAD（`symbolic-ref -q HEAD` exit 1），
 * 且唯一的位置參數 rev 是本機分支（#548）。git 失敗（不是 repo、目錄不存在等）一律算否。
 * @param {string} cwd 指令執行的目錄
 * @param {string[]} chdirs 指令原樣的 `-C <path>` 序列，由 git 自己依序解析
 * @param {string[]} rest 子指令之後的參數
 * @returns {boolean}
 */
function detachedOnBranch(cwd, chdirs, rest) {
  if (rest.includes('--')) return false;
  const revs = rest.filter(arg => !arg.startsWith('-'));
  if (revs.length !== 1) return false;
  const git = (...args) => spawnSync('git', [...chdirs, ...args], { cwd, stdio: 'ignore' }).status;
  return git('symbolic-ref', '-q', 'HEAD') === 1 && git('show-ref', '--verify', '--quiet', `refs/heads/${revs[0]}`) === 0;
}

// Claude Code 存過長工具輸出的檔：`<設定目錄>/projects/<專案目錄>/<session id>/tool-results/<檔>`。
const TOOL_RESULT_PATH = /(?:^|\/)projects\/[^/]+\/[^/]+\/tool-results\/[^/]+$/;
// 純行號列印的 sed script：`<N>p` 或 `<N>,<M>p`。
const LINE_PRINT = /^\d+(?:,\d+)?p$/;
// 變數指派前可以有的宣告字。
const DECLARES = /^(?:export|local|readonly)$/;
/** 字裡的 `$var`／`${var}` 換成同一指令內先前指派的值；沒指派過的原樣留著。 */
const expandVars = (word, vars) => word.replace(/\$(?:\{(\w+)\}|(\w+))/g, (text, braced, bare) => vars.get(braced ?? bare) ?? text);

/**
 * sed 的參數拆成 script 與檔案運算元。選項可以出現在任何位置（GNU sed），`--` 之後都是位置參數；
 * 沒有 `-e`／`-f` 時第一個位置參數是 script，其餘是檔案。
 * @param {string[]} args sed 之後的字（已去掉引號與重導）
 * @returns {{ files: string[], linePrint: boolean }} linePrint：選項只有 `-n`／`--quiet`／`--silent`，且唯一的 script 是純行號列印
 */
function sedOperands(args) {
  const scripts = [];
  const positional = [];
  let quiet = false;
  let onlyQuiet = true;
  let explicit = false;
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === '--') options = false;
    else if (options && arg.startsWith('--')) {
      if (arg === '--quiet' || arg === '--silent') { quiet = true; continue; }
      onlyQuiet = false;
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      // 接值的長選項：值沒有用 `=` 黏著時是下一個字。
      if (!['--expression', '--file', '--line-length'].includes(name)) continue;
      const value = equals < 0 ? args[++i] ?? '' : arg.slice(equals + 1);
      if (name === '--expression') scripts.push(value);
      if (name !== '--line-length') explicit = true;
    } else if (options && /^-./.test(arg)) {
      for (let k = 1; k < arg.length; k++) {
        const letter = arg[k];
        if (letter === 'n') { quiet = true; continue; }
        onlyQuiet = false;
        // `-i` 的備份後綴黏在同一個字；`-e`／`-f`／`-l` 的值是同一個字的其餘部分或下一個字。
        if (letter === 'i') break;
        if (!'efl'.includes(letter)) continue;
        const value = arg.slice(k + 1) || (args[++i] ?? '');
        if (letter === 'e') scripts.push(value);
        if (letter !== 'l') explicit = true;
        break;
      }
    } else positional.push(arg);
  }
  if (!explicit && positional.length) scripts.push(positional.shift());
  return { files: positional, linePrint: quiet && onlyQuiet && !explicit && scripts.length === 1 && LINE_PRINT.test(scripts[0]) };
}

/**
 * `sed` 經 symlink 讀 Claude Code 的 tool-results 存檔，且 script 不是純行號列印（retro spay2 a8ac7c86#1：設定目錄的 `projects` 是 symlink 時，
 * `f=<tool-results 路徑>; sed -n '/### C2:/,/### C19:/p' $f | cut -c1-700` 停在權限提示 11.5 小時，auto 模式也沒有自動放行）。
 * 三個條件都成立才算：sed 段落（simpleCommands：以 `|`、`;`、`&&`、`||`、換行分段）有檔案運算元是 tool-results 存檔路徑
 * （字面，或同一指令內先前 `var=<路徑>` 指派後的 `$var`／`${var}`／`"$var"`）；該路徑存在且 realpath 與字面不同；script 不是 `-n` 加 `<N>p`／`<N>,<M>p`。
 * 實測不會問的寫法不算：純行號列印、sed 讀 stdin（管線後段，沒有檔案運算元）、grep／awk／cat 讀同一路徑、sed 讀其他路徑、設定目錄沒有 symlink。
 * 引號內的字樣（`echo '… sed …'`）與註解不算（simpleCommands）；單引號內的 `$var` 也會被展開，只會多攔一個名字帶 `$` 的檔。
 * @param {string} command Bash tool 的完整指令
 * @param {string} [cwd] 指令執行的目錄（相對路徑以它為準）
 * @returns {string|null} 命中的 tool-results 路徑（指令裡的寫法展開變數後）；未命中為 null
 */
export function symlinkedSedReason(command, cwd = process.cwd()) {
  const vars = new Map();
  for (const raw of simpleCommands(command)) {
    const words = withoutRedirects(raw);
    let at = 0;
    // 這段指令裡的指派由左到右生效；只有指派（含 export／local／readonly）的指令才留到後面的指令，
    // `f=<路徑> true` 這種指令前綴的暫時指派只對該指令生效，不留（Codex 審查 1208c）。
    const assigned = new Map(vars);
    for (; at < words.length; at++) {
      const assign = /^(\w+)=([\s\S]*)$/.exec(words[at]);
      if (assign) assigned.set(assign[1], expandVars(assign[2], assigned));
      else if (!LEADING_WORD.test(words[at]) && !DECLARES.test(words[at])) break;
    }
    if (at === words.length) for (const [name, value] of assigned) vars.set(name, value);
    if (!/^(?:\S*\/)?sed$/.test(words[at] ?? '')) continue;
    const { files, linePrint } = sedOperands(words.slice(at + 1));
    if (linePrint) continue;
    for (const file of files) {
      const path = expandVars(file, vars);
      if (TOOL_RESULT_PATH.test(path) && viaSymlink(path, cwd)) return path;
    }
  }
  return null;
}

/**
 * 路徑存在，且其中有一層是 symlink（realpath 與去掉 `.`／`..` 後的字面不同）；不存在或讀不到算否。
 * 用 realpathSync.native：JS 版會先以字面消去 `..`，`missing/../<存在的路徑>` 明明讀不到也會算成存在（Codex 審查 1208c）。
 */
function viaSymlink(path, cwd) {
  const literal = isAbsolute(path) ? path : `${cwd}/${path}`;
  try {
    return realpathSync.native(literal) !== resolve(literal);
  } catch {
    return false;
  }
}

// here-doc 運算子與分隔字：`'EOF'`／`"EOF"`／`\EOF` 是加引號的（本文原樣），只有裸字 `EOF` 的本文會展開 `$`、反引號。
/** text[i] 是 `<<` → here-doc 的分隔字：整個 shell 字去掉引號後的文字，任一片段加引號或反斜線就算加引號（`<<E"OF"` 的分隔字是加引號的 `EOF`，#941）；
 *  字裡有 `$`、反引號或行尾接續時各 shell 認的結尾標記不同，suspect 為 true；`$`、反引號之後才出現的引號可能在展開裡（`E$["1"]`），不算加引號（#1035）。沒有分隔字（`<<` 後直接是空白以外的分隔符或結尾）或引號不成對為 null；`<<''` 有分隔字，是加引號的空字串。 */
function heredocWord(text, i) {
  const strip = text[i + 2] === '-';
  let at = i + (strip ? 3 : 2);
  while (text[at] === ' ' || text[at] === '\t') at++;
  let delimiter = '';
  let quoted = false;
  let suspect = false;
  let expands = false;
  while (at < text.length && !/[ \t\n;&|<>()]/.test(text[at])) {
    const c = text[at];
    if (c === '$' || c === '`') suspect = expands = true;
    if (c === '$' && text[at + 1] === '{') {
      // `${x:-"a"}` 裡的引號不算分隔字加引號（bash 照樣展開本文，#993）；找不到 `}` 時當一般字元。
      const close = text.indexOf('}', at);
      const next = close < 0 ? at + 1 : close + 1;
      delimiter += text.slice(at, next);
      at = next;
    } else if (c === "'" || c === '"') {
      const close = text.indexOf(c, at + 1);
      if (close < 0) return null;
      delimiter += text.slice(at + 1, close);
      quoted ||= !expands;
      at = close + 1;
    } else if (text.startsWith('\\\n', at)) {
      // 行尾接續不屬於這個字，也不算加引號
      suspect = true;
      at += 2;
    } else if (c === '\\') {
      delimiter += text[at + 1] ?? '';
      quoted ||= !expands;
      at += 2;
    } else delimiter += text[at++];
  }
  return delimiter || quoted ? { delimiter, bare: !quoted, strip, suspect, end: at } : null;
}

/** 未加引號 here-doc 本文中第一個沒跳脫的反引號所在行；沒有為 null（`\`` 在本文是字面反引號）。 */
function bareBacktickLine(body) {
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') i++;
    else if (body[i] === '`') {
      const start = body.lastIndexOf('\n', i) + 1;
      const end = body.indexOf('\n', i);
      return body.slice(start, end < 0 ? body.length : end).trim();
    }
  }
  return null;
}

/**
 * 分隔字沒加引號的 here-doc（`<<EOF`、`<<-EOF`）本文含沒跳脫的反引號（retro spay2 8fe6c812#1：`python3 - <<EOF` 為了代入 `$S` 不加引號，
 * 本文 Markdown 的 `` `sql/V4/upgrade-agent-device.sql` `` 被 shell 當成命令替換執行，issue-note.mjs 貼出 hash 與路徑全空的 ARTIFACT_PREPARED note 66411）。
 * 讀法確定時，引號、註解內的 `<<` 與加引號的分隔字不算（不確定時見 rawBacktick）；雙引號內 `$(…)` 裡的 here-doc 也看（`git commit -m "$(cat <<EOF … EOF⏎)"`）。
 * `$(…)` 不算：要命令替換的人寫 `$(…)`，反引號在本文幾乎都是 Markdown。
 * @param {string} command Bash tool 的完整指令
 * @returns {{delimiter: string, line: string, op: string}|null} 命中的分隔字、含反引號的那行與運算子（`<<` 或 `<<-`，改法提示要照抄）；未命中為 null
 */
export function heredocBacktickReason(command) {
  resetScan(command);
  // 沒有 `<<` 就沒有 here-doc。雙引號裡有替換時照舊掃：那會用到步數上限與遞迴深度。
  if (!command.includes('<<') && !(command.includes('"') && /\$\(|`/.test(command))) return null;
  return backtickBody(command) ?? (uncertain.found || quoteAmbiguity.found ? rawBacktick(command) : null) ?? floorBacktick(command);
}

const FLOOR_DELIMITER = /<<(-?)\s*((?:[\w.-]|'[\w.-]*'|"[\w.-]*"|\\[\w.-])+)/y;
const FLOOR_BACKTICK = /(?:^|[^\\])(?:\\\\)*`/;

/**
 * 保底：#939 搬家前 zsh-equals 的 `backtickHeredocs` 原樣留著（結果同 heredocBacktickReason），上面的新讀法沒擋時再問它一次（#1035）。
 * 它會擋、shell 又真的執行的寫法就不會因為搬家而放行，不必逐條補。代價是它的誤擋也留著（`<<<` 當成 here-doc、分隔字只讀到認得的字元為止），
 * 實測 11 萬條真實指令一條都沒有多擋。讀法照抄，不要在這裡修；要修讀法改 backtickBody。
 * @param {string} command
 * @param {boolean} [nested] 雙引號內的替換
 */
function floorBacktick(command, nested = false) {
  if (!command.includes('<<') || !command.includes('`')) return null;
  if ((budget.steps -= nested ? command.length : 0) < 0) throw new RangeError('here-doc 保底判定的步數超過上限');
  let pending = [];
  let wordStart = true;
  let depth = 0; // [[ … ]] 或 (( … )) 的層數
  for (let i = 0; i < command.length;) {
    const c = command[i];
    if (c === '\n') {
      i++;
      wordStart = true;
      for (const { tag, strip, quoted } of pending) {
        let hit = null;
        while (i < command.length) {
          const next = command.indexOf('\n', i);
          const line = command.slice(i, next < 0 ? command.length : next);
          i = next < 0 ? command.length : next + 1;
          if ((strip ? line.replace(/^\t+/, '') : line) === tag) break;
          if (!quoted && FLOOR_BACKTICK.test(line)) hit ??= line.trim();
        }
        if (hit !== null) return { delimiter: tag, line: hit, op: strip ? '<<-' : '<<' };
      }
      pending = [];
    } else if (c === '\\') {
      wordStart = false;
      i += 2;
    } else if (c === "'") {
      const close = command.indexOf("'", i + 1);
      wordStart = false;
      i = close < 0 ? command.length : close + 1;
    } else if (c === '"') {
      const { end, commands } = doubleQuoteEnd(command, i);
      for (const inner of commands) {
        const found = floorBacktick(inner, true);
        if (found) return found;
      }
      wordStart = false;
      i = end + 1;
    } else if (c === '#' && wordStart) {
      const newline = command.indexOf('\n', i);
      i = newline < 0 ? command.length : newline;
    } else if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      wordStart = true;
      FLOOR_DELIMITER.lastIndex = i;
      const match = FLOOR_DELIMITER.exec(command);
      const tag = match?.[2].replace(/['"\\]/g, '');
      if (tag) pending.push({ tag, strip: match[1] === '-', quoted: /['"\\]/.test(match[2]) });
      i += tag ? match[0].length : 2;
    } else if (wordStart && /^(?:\[\[|\$?\(\()/.test(command.slice(i, i + 3))) {
      depth++;
      i += c === '$' ? 3 : 2;
    } else if (depth > 0 && (command.startsWith(']]', i) || command.startsWith('))', i))) {
      depth--;
      wordStart = true;
      i += 2;
    } else {
      wordStart = /[ \t;|&()<>]/.test(c);
      i++;
    }
  }
  return null;
}

/**
 * 讀法不確定時不管引號、註解與前一個 here-doc，逐一看原文每個 `<<`（結果同 heredocBacktickReason）。
 * 算術的 `<<` 沒有結尾標記行，不算；真的漏寫結尾標記的由 backtickBody 攔，這裡略過還在 `((`、`[`、`${` 裡、同一行之後就收尾的。
 */
function rawBacktick(command) {
  // 各行文字 → 行首位置（由小到大）；第一次問到才建，每個 `<<` 二分搜尋，不逐行重掃。
  // `<<-` 另用一張去掉行首 tab 的表：分隔字可以 `-` 開頭（`<< -m`），同一張表加前綴分不開（#993）。
  const exact = new Map();
  const stripped = new Map();
  let at = 0;
  for (const line of command.split('\n')) {
    for (const [lines, key] of [[exact, line], [stripped, line.replace(/^\t+/, '')]]) {
      if (!lines.has(key)) lines.set(key, []);
      lines.get(key).push(at);
    }
    at += line.length + 1;
  }
  const ticks = [];
  for (let i = 0; i < command.length; i++) {
    if (command[i] === '\\') i++;
    else if (command[i] === '`') ticks.push(i);
  }
  const after = (sorted, from) => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle] < from) low = middle + 1;
      else high = middle;
    }
    return sorted[low];
  };
  let nest = nesting();
  let fed = 0;
  for (const { index } of command.matchAll(/(?<!<)<<(?!<)/g)) {
    for (; fed < index; fed++) {
      if (command[fed] === '\n') nest = nesting();
      else nest.feed(command, fed);
    }
    const word = heredocWord(command, index);
    const newline = word?.bare ? command.indexOf('\n', word.end) : -1;
    if (newline < 0) continue;
    const end = after((word.strip ? stripped : exact).get(word.delimiter) ?? [], newline + 1);
    if (end === undefined && nest.inside() && /[)\]}]/.test(command.slice(word.end, newline))) continue;
    const tick = after(ticks, newline + 1);
    if (tick === undefined || tick >= (end ?? command.length)) continue;
    const from = command.lastIndexOf('\n', tick) + 1;
    const to = command.indexOf('\n', tick);
    return { delimiter: word.delimiter, line: command.slice(from, to < 0 ? command.length : to).trim(), op: word.strip ? '<<-' : '<<' };
  }
  return null;
}

/** heredocBacktickReason 的本體（雙引號內的命令替換遞迴掃）。 */
function backtickBody(command) {
  let pending = [];
  let ticked = false;
  const nest = nesting();
  for (let i = 0; i < command.length;) {
    const c = command[i];
    const quoted = quotedAt(command, i);
    if (c === '\\' || command.startsWith('$$', i)) i += 2;
    else if (quoted !== undefined) {
      // here-doc 那行的引號不成對（`cat <<EOF it's`）：行尾之前的字略過，here-doc 照記，本文照掃（#939）；前面沒有 here-doc 時照舊放行。
      if (!quoted) {
        uncertain.found = true;
        const newline = pending.length ? command.indexOf('\n', i) : -1;
        if (newline < 0) return null;
        i = newline;
        continue;
      }
      for (const sub of quoted.subs) {
        const found = backtickBody(sub);
        if (found) return found;
      }
      i = quoted.end;
    } else if (c === '#' && startsComment(command, i)) {
      noteComment(command, i, nest.inside());
      const newline = command.indexOf('\n', i);
      i = newline < 0 ? command.length : newline;
    } else if (command.startsWith('<<<', i)) i += 3;
    else if (command.startsWith('<<', i)) {
      const word = heredocWord(command, i);
      if (word) pending.push({ ...word, suspect: word.suspect || nest.inside() });
      i = word ? word.end : i + 2;
    } else if (c === '\n' && pending.length) {
      let at = i + 1;
      if (pending.some(({ suspect }) => suspect)) uncertain.found = true;
      for (const { delimiter, bare, strip } of pending) {
        const end = heredocEnd(command, at, [{ word: delimiter, strip }]);
        // 找不到結尾標記：shell 把剩下的文字都當這個 here-doc 的本文（後面的 here-doc 本文為空），照樣掃，寧可攔（#941）。
        const body = end < 0 ? command.slice(at) : withoutLastLine(command.slice(at, end));
        const line = bare ? bareBacktickLine(body) : null;
        if (line !== null) return { delimiter, line, op: strip ? '<<-' : '<<' };
        if (end < 0) return null;
        at = end;
      }
      pending = [];
      i = at;
    } else {
      nest.feed(command, i);
      if (c === '`') {
        if (!ticked) noteBackticks(command, i);
        ticked = !ticked;
      }
      i++;
    }
  }
  return null;
}

/** argv 中所有 `<flag> <value>` 的 value；緊接的是另一個旗標時不算值。 */
const values = (args, flag) => args.flatMap((arg, i) => (arg === flag && args[i + 1] && !args[i + 1].startsWith('--') ? [args[i + 1]] : []));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let command = '';
  let runInBackground;
  let hookInput;
  let raw;
  try {
    raw = readFileSync(0, 'utf8');
    hookInput = JSON.parse(raw);
    command = hookInput?.tool_input?.command ?? '';
    runInBackground = hookInput?.tool_input?.run_in_background;
    if (typeof command !== 'string') throw new TypeError('command 不是字串');
  } catch (err) {
    process.stderr.write(`拒絕：hook 讀不懂輸入（${err?.name ?? 'Error'}），判斷不了要執行什麼。\n`);
    process.exit(2);
  }
  // 分析丟例外（遞迴 parser 遇到極深的巢狀引號會 RangeError）時，行程會 exit 1；Claude Code 只在 exit 2 才拒絕，exit 1 等於放行。
  // 所以分析的任何例外都改成拒絕（#959）。deny 的 process.exit(2) 不是例外，照舊結束。
  try {
    // 所有拒絕共用：指令含寫檔時補一句，寫檔也沒有執行（retro spay2 e9234021#4）。
    const deny = message => {
      process.stderr.write(message + (writesFile(command) ? '本指令中的寫檔也未執行；寫檔另開一個呼叫。\n' : '') + chainedNote(command));
      process.exit(2);
    };
    const reason = bypassReason(command);
    if (reason === AMBIGUOUS_QUOTE) {
      deny('拒絕：雙引號內跨行的 `$((` 可讀成算術或命令替換，兩種讀法的收尾引號不同，hook 判斷不了哪些指令會執行（#957）。'
        + '命令替換改寫成 `$( (`（中間加空白），算術寫成一行或先存進變數。\n');
    }
    if (reason === UNCERTAIN_SHAPE) {
      deny('拒絕：指令含 hook 讀法不確定的 shell 形狀（`((`／`${…}` 裡的 `<<` 或 `#`、`)` 後的 `#`、跨行或帶引號的 `"$((`、不成對或巢狀的引號與反引號），'
        + '同一個指令又有 `--no-verify`、`core.hooksPath` 或 `commit -n` 的字樣，判斷不了會不會執行（#993）。'
        + '真的要執行 git 時拿掉繞過的旗標；只是文字時用 Write 寫進檔案（commit 訊息用 `git commit -F <檔>`），或把那段 shell 形狀拆到另一個呼叫。\n');
    }
    if (reason === UNPROVEN_HEREDOC) {
      deny('拒絕：指令裡有 `--no-verify`、`core.hooksPath` 或 `commit -n` 的字樣，而 hook 證明不了那段文字（多半在 here-doc 本文）不會被執行（#1012）。'
        + '真的要執行 git 時拿掉繞過的旗標；只是文字時用 Write 寫進檔案（commit 訊息用 `git commit -F <檔>`），'
        + '並把寫檔和 `bash`、`eval`、`open` 這類會執行它的指令，或拿到那個檔、變數的其他程式，拆成兩個呼叫。\n');
    }
    if (reason) {
      deny(`拒絕：指令以 ${reason} 繞過 git hook。整合分支 guard 與 push gate 都在 hook 內；照常執行 git，讓 hook 跑完。hook 失敗時修正原因或回報使用者。\n`);
    }
    const backtick = heredocBacktickReason(command);
    if (backtick) {
      const { delimiter, op } = backtick;
      deny(`拒絕：here-doc 分隔字沒加引號（${op}${delimiter}），本文的反引號會被 shell 當成命令替換執行：${backtick.line}\n`
        + `分隔字改加引號（${op}'${delimiter}'），本文要用的 shell 變數改由環境變數或 argv 傳入（例：\`python3 - "$S" ${op}'${delimiter}'\` 讀 sys.argv[1]，或 \`export S\` 後讀 os.environ）；`
        + '真的要命令替換時改寫成 `$(…)`，字面反引號寫成 `\\``。\n');
    }
    const slowGitGrep = slowGitGrepReason(command);
    if (slowGitGrep || wideGrepReason(command)) {
      const excerpt = existsSync(join(process.env.CLAUDE_PROJECT_DIR || '.', 'scripts', 'doc-excerpt.mjs'));
      deny((slowGitGrep ? '拒絕：git grep 的 pattern 以 `.{0,n}` 開頭，git 的 regex 引擎會吃滿 CPU 數分鐘。改用 `git grep -P`（同樣式不到 1 秒），或'
        : '拒絕：grep -o 的 pattern 前後都有 `.{0,n}`，Claude Code 的 grep（ugrep）會報 `exceeds complexity limits`、exit 2。')
        + (excerpt ? "改用 `node scripts/doc-excerpt.mjs '<詞>' <檔案>…`（前後各取 60 字，`--width <n>` 調整）。\n"
          : '改用 Python 讀檔，以 `re.finditer` 取比對處前後的字。\n'));
    }
    const detach = detachFinding(command, hookInput?.cwd || process.cwd());
    if (detach) {
      deny(`拒絕：\`${detach.summary}\` 會讓 HEAD 離開分支（detached HEAD），之後的 commit 不在任務分支上。`
        + (detach.prefix ? '在本來就 detached 的工作樹上切到本機分支時，`git checkout --detach` 只能單獨一個呼叫或只接在 `git fetch` 之後'
          + '（前面可以有 `cd` 到目前目錄，fetch 可接 `| tail -N`／`| head -N`）：其他前段可能改變目錄或 HEAD，hook 無法判定；把前段拆到另一個呼叫。' : '')
        + '只要讀舊版內容用 `git show <rev>:<path>`'
        + '（整棵樹用 `git archive <rev> | tar -x -C <暫存目錄>`）；要把檔案還原成舊版用 `git checkout <rev> -- <path>`（帶路徑，HEAD 不動）。'
        + '暫存 clone 用 `git switch -c <tmp> <rev>`。\n');
    }
    if (selfMatchLoopReason(command)) {
      deny('拒絕：while／until 迴圈裡的 `pgrep -f` 會比對到執行這個迴圈的 shell 本身（它的命令列含同一段 pattern），迴圈永遠不會結束。'
        + '等自己啟動的長指令：改用 Bash tool 的 run_in_background: true，等完成通知；等既有程序：先取 pid，改用 `while kill -0 <pid> 2>/dev/null; do sleep 30; done`。\n');
    }
    if (symlinkedSedReason(command, hookInput?.cwd || process.cwd())) {
      deny('拒絕：sed 經 symlink 讀 tool-results 存檔，script 又不是純行號列印（`sed -n \'<N>,<M>p\'`）時，Claude Code 會停在權限提示，auto 模式也不會自動放行，分頁卡到有人回答為止。'
        + "改用 Read 工具帶 offset／limit；或先 `grep -n '<字樣>' <檔>` 找行號，再 `sed -n '<N>,<M>p' <檔>`；或 `awk '/起/,/迄/' <檔>`。\n");
    }
    const args = process.argv.slice(2);
    const job = backgroundJobReason(command, values(args, '--long-wait'));
    if (job) {
      deny(`拒絕：以 shell \`&\` 在前景 Bash 背景化 ${job}，結束時不會觸發 task notification。去掉 \`&\`，改用 Bash tool 的 run_in_background: true 執行同一指令。\n`);
    }
    const chainedWait = chainedLongWaitReason(command, values(args, '--long-wait'));
    if (chainedWait) {
      deny(`拒絕：${chainedWait} 前面串了其他指令（\`&&\`／\`;\`）。長等待指令（watcher）單獨一個背景呼叫：task notification 的摘要是整個呼叫的描述，串在一起就看不出是哪個 worker 交件。先跑前面的指令，再以 Bash tool 的 run_in_background: true 單獨執行 ${chainedWait}（前面可以有 \`cd\` 或變數指派）。\n`);
    }
    const found = filteredOutput(command, values(args, '--whole-output'));
    if (found) {
      const { spec, filter } = found;
      deny(`拒絕：${spec} 的輸出以 ${filter} 過濾。這個輸出要整份讀：底下的縮排明細行會被濾掉，下一輪誤判為沒變。拿掉管線，把這個指令單獨放在一個 Bash 呼叫執行（不與其他讀檔或指令以 \`;\`／\`&&\` 串接，前面可有 \`cd\`；可能較久時設較長 timeout）。\n`);
    }
    const gate = exitGateReason(command, values(args, '--exit-gate'));
    if (gate) {
      const rewrite = exitGateRewrite(command, gate.script, scratchpadDir(hookInput));
      deny(`拒絕：${gate.script} 接 ${gate.filter}，回報的 exit code 是 ${gate.filter} 的，gate 失敗也顯示成功。`
        + (rewrite ? `\n改成以下這行重送（輸出寫進 scratchpad 的 log，回報的是 gate 的 exit code）：\n${rewrite}\n`
          : '改成 `<指令> > <log> 2>&1; rc=$?; tail -n 20 <log>; exit $rc`。\n'));
    }
    const status = pipeStatusReason(command);
    if (status) {
      deny(`拒絕：管線最後一段是 ${status.filter}，之後讀的 \`$?\` 是 ${status.filter} 的結束碼（幾乎都是 0），不是前面指令的。`
        + `\n改成以下這行重送（\`$?\` 換成管線第一支的結束碼；也可以先寫進 log：\`<指令> > <log> 2>&1; rc=$?; tail <log>\`）：\n${status.rewrite}\n`);
    }
    const foreground = foregroundReason(command, [...values(args, '--background-only'), ...BUILTIN_BACKGROUND_ONLY], runInBackground);
    if (foreground) {
      deny(`拒絕：${foreground} 在前景執行，會把這個 session 擋到它結束（最多 600 秒），期間 worker 的結果都不會被處理。改用 Bash tool 的 run_in_background: true 執行同一指令，結束時會收到通知；要過濾輸出時先寫進 log（\`> <log> 2>&1\`），通知後再 grep／tail（背景的管線輸出有緩衝，提早讀是空的）。\n`);
    }
    if (chainedHandoff(command)) {
      deny('拒絕：pilot-handoff.mjs 與其他指令串在同一個 Bash 呼叫，前面的結果印出時已經交接，交接內容會漏掉它。先跑其他指令、讀完結果，再單獨執行 pilot-handoff.mjs（前面可以有 `cd` 或變數指派）。\n');
    }
  } catch (err) {
    process.stderr.write(`拒絕：指令形狀超出 hook 能解析的範圍（${err?.name ?? 'Error'}）；拆成較短的指令或改寫巢狀引號後重送。（#959）\n`);
    process.exit(2);
  }
  // 底線：放行之前一定要跑到這裡；上面不可以有 process.exit(0)。
  try {
    const { runFloor } = await import('./hook-floor/run.mjs');
    runFloor(new URL('./hook-floor/git-bypass.mjs', import.meta.url), raw);
  } catch (err) {
    process.stderr.write(`拒絕：底線判定載入失敗（${err?.code ?? err?.name ?? 'Error'}），以 copy-templates.mjs 重新複製這支 hook，連同 hook-floor/ 一起帶入。\n`);
    process.exit(2);
  }
}
