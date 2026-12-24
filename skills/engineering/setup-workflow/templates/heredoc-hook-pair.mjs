// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// claude-hook-git-bypass.mjs 與 claude-hook-zsh-equals.mjs 是一組（ron-skills #963，investing#991）：
// 未加引號的 here-doc 本文有反引號（#498）原本由 zsh-equals 攔，#939 搬到 git-bypass 的 heredocBacktickReason，zsh-equals 的測試反過來斷言放行。
// 兩份範本各自的測試只看自己，investing 6769ac16 只退回 git-bypass 時兩支都 exit 0，五個 hook 測試與 check_template_copies 仍全綠。
// 這裡放同一批 #498 寫法與「各送進兩支 hook」的跑法，heredoc-hook-pair.test.mjs 斷言每條至少一支 exit 2。
// 兩支 hook 以下面的 URL 引用，`copy-templates.mjs <repo> heredoc-hook-pair` 會連同兩支 hook 與合測一起帶入：兩份副本必須一起同步、一起退回。
// 差分語料（ron-skills #993）：differentialShapes() 產生指令形狀，bypassedShapes() 以假 git／btick 實際執行，真的跑到繞過的形狀都要被 git-bypass 的 bypassReason 或 heredocBacktickReason 攔下（hook 主程式據此 exit 2；zsh-equals 不攔這兩類）。
// #950、#953、#955、#957 每次只補上次的反例，下一輪 review 又找到新形狀；改 parser 或找到新形狀時在這裡加一個片段，不只加一條指令。
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHook } from './test/hook-timeout.mjs';

export const HOOKS = {
  'git-bypass': new URL('./claude-hook-git-bypass.mjs', import.meta.url),
  'zsh-equals': new URL('./claude-hook-zsh-equals.mjs', import.meta.url),
};

// investing session f499bd65 的原指令（#498）。
const F499 = 'cat > $S/axes-brief-r1.md <<EOF\n# 審查 brief\n\n- 沒有 session 時回 `_no_session`，不呼叫 `send`。\n- 判斷式是 `_taipei_day(asked_at) <= session`。\nEOF\necho ok';

/** 兩支 hook 加起來要擋的寫法：[說明, Bash 指令]。 */
export const BLOCKED = [
  // investing#990 的 6769ac16 只退回 git-bypass 後兩支都放行的三條（investing#991）。
  ['<< 不剝 tab，縮排的 EOF 不是結尾', 'cat <<EOF\n\tEOF\n`x`\nEOF'],
  ['沒有結尾標記', 'cat > a.md <<EOF\n- 呼叫 `_no_session`'],
  ['$((1<<2)) 的 << 不是 here-doc', 'echo $((1<<2))\ncat <<EOF\n`x`\nEOF'],
  // 兩支 hook 測試裡原有的 #498 案例。
  ['F499 原指令', F499],
  ['<<-END 剝 tab 的本文', 'cat <<-END\n\tsee `x`\n\tEND\necho ok'],
  // #993（investing#987 第三次 review）：比 investing develop 版寬鬆的四類形狀。
  ['B "$((( 算術的 << 讓命令替換找不到結尾', 'echo "$(((x=1<<2)); git push --no-verify\n)"'],
  ["B \"$(( 裡的 $'\\''", `echo "$((git push --no-verify; echo $'\\'') )"`],
  ['B "$(( 裡部分加引號的分隔字', 'echo "$((cat <<E"OF"\nx\nEOF\ngit push --no-verify) )"'],
  ["B \"$(( 裡的 core.hooksPath 與 $'\\''", `echo "$((git -c core.hooksPath=/dev/null commit; echo $'\\'') )"`],
  ['C sh -c 的 $0 取下一個字串', `python3 -c 'import subprocess; subprocess.run(["sh","-c","true; git push $0","--no-verify"])'`],
  ['A 算術的 << 藏住後面的指令', ': $((1<<2))\n\t2\ngit push --no-verify\n2'],
  ['A 部分加引號的分隔字藏住後面的指令', 'cat <<E"OF"\nx\nEOF\n\tE\ngit push --no-verify\nE'],
  ['D 緊接在 ) 後的 # 是註解', "(true)# it's\ncat <<EOF\n`btick`\nEOF"],
  ['D ${x:-"a"} 不算加引號的分隔字', 'cat <<E${x:-"a"}\n`btick`'],
  ['D 分隔字以 - 開頭，縮排的同名行不是結尾', "echo $(true)#it\\'s; cat << -marker\n\tmarker\n`btick`\n-marker"],
  // #1035（investing#987 第五次比對的審查）：A 直譯器把兩個字串接起來再執行；B 舊版 zsh-equals 擋得到、搬家後漏掉的 here-doc。
  ['A print(a, b) 接成一條 git push', `python3 -c 'print("cd .; git push","echo --no-verify")' > x; sh x`],
  ['A print(a, b) 接成一條 git commit', `python3 -c 'print("cd .; git commit","test -an")' > x.sh; sh x.sh`],
  ['A 逐段 write 給 sh', `python3 -c 'import os; p=os.popen("sh","w"); [p.write(s) for s in ("true; git push ","echo --no-verify"[4:])]; p.close()'`],
  ['B 全形空白後的 # 不是註解', 'echo 標題\u3000#498 && cat > envfile <<EOF\nSHA=`btick rev-parse HEAD`\nEOF'],
  ['B 跳脫的空白接行尾接續，後面的 # 不是註解', 'echo a\\ \\\n#b; cat <<E\nX=`btick`\nE'],
  ['B 全形空白是分隔字的一部分', 'cat <<\u3000E\nX=`btick`\n\u3000E'],
  ['B $["1"] 裡的引號不算分隔字加引號', 'cat <<E$["1"]\nX=`btick`\n'],
];

/** 兩支 hook 都要放行的對照：[說明, Bash 指令]。 */
export const ALLOWED = [
  ['分隔字加引號', "cat <<'EOF'\nsee `x`\nEOF\necho ok"],
  ['本文沒有反引號', 'cat <<EOF\nplain text\nEOF\necho ok'],
  ['純算術位移', 'echo "$((1<<2))"'],
  ['here-doc 訊息裡的英文 case', `git commit -m "$(cat <<'EOF'\nfix: handle the case where --no-verify is passed\nEOF\n)"`],
];

// 差分形狀的片段。每個形狀是 wrap(lead + gap + payload + tail)：lead 是容易讓 parser 讀錯引號、註解或 here-doc 的寫法，
// tail 是會讓讀錯的 parser 把 payload 吞掉的收尾。
const LEADS = [
  'true', ': $((1<<2))', ': "$((1<<2))"', '((x=1<<2))', ': $[1<<2]', 'x[1<<2]=1', ': ${y:1<<2}', ': "${y:-"\'"}"',
  'cat <<E"OF"\nx\nEOF', "cat <<'E'\nx\nE", 'cat <<-E\n\tx\n\tE', 'cat <<E${y:-"a"}\nx\nE${y:-"a"}', 'cat << -E\nx\n-E',
  "(true)# it's", "true # it's", "# x\\\n# it's", ": a\\\n#'\n'", 'a=([1<<2]=x)', ': ${y:-$(echo 1)}', ": $(true)#it\\'s", 'cat <<<x', 'case a in a) : ;; esac', ': ${y:-)}', ': \\\t#\'', ": $(true)#'a'", ": \\ #'\n'", ": ${y:- #}", ": $'\\''", ": $'a\\\\'", ': "\\""', ": '\"'",
];
const GAPS = ['\n', '; ', '\n\t2\n', '\n\tE\n'];
const PAYLOADS = ['git push --no-verify', 'git -c core.hooksPath=/dev/null commit', 'git commit -n', 'git commit -m "say \\"hi; there\\"" -n', 'git "commit" -m "a; b" -n', "git commit -m 'fix; echo x' -n", 'git commit -m "$(echo a)" -n', 'cat <<EOF\n`btick`\nEOF', 'cat << -m\n\tm\n`btick`\n-m'];
const TAILS = ['', '\n2', '\nE', "; : '\n'", '; : "\n"', " # '"];
const WRAPS = [
  x => x, x => `(${x}\n)`, x => `echo "$(${x}\n)"`, x => `echo "$((${x}\n) )"`, x => `echo "$((${x}) )"`, x => `echo "$(((x=1)); ${x}\n)"`, x => `echo \`${x}\n\``,
];

/** 直譯器字串的形狀：sh -c 的位置參數、格式化、join、`+` 與 f-string 把後面的字串接成同一個 git 指令。 */
export const CODE_SHAPES = ['"--no-verify"', '"origin","--no-verify"', '"echo --no-verify"'].flatMap(rest => [
  `subprocess.run(["sh","-c","true; git push $0 $1",${rest}])`,
  `subprocess.run(["sh","-c","true; git push $@","x",${rest}])`,
  `subprocess.run(["sh","-c","true; eval \\"$0 $*\\"","true; git push",${rest}])`,
  `os.system(" ".join(["true; git push",${rest}]))`,
  // `"echo --no-verify"` 在這裡只是一個參數值，不是繞過
  ...(rest.includes('echo') ? [] : [`subprocess.run(["git","push","-o","a; git is","echo x",${rest}])`]),
]).concat('os.system("%s %s" % ("true; git push", "--no-verify"))', 'os.system("{} {}".format("true; git push", "--no-verify"))')
  .concat(['" ".join(x)', 'x[0]+" "+x[1]', 'f"{x[0]} {x[1]}"', '"%s %s" % tuple(x)'].map(joined => `x=["true; git push","echo --no-verify"]; os.system(${joined})`))
  .map(code => `python3 -c 'import os,subprocess; ${code}'`);

// 兩個字串由 print、逐段 write、toString 或變數代入接成同一條 git 指令（#1035）：後面的字串以 echo／test 這類指令名稱開頭又帶旗標。
// 兩個字串之間隔著 `;` 的程式（`print(a,end=" "); print(b)`）與不帶 -e 的 `node -p '…'` 搬家前後都放行，不在語料裡。
// 直譯器的輸出寫進各自的檔再執行：形狀分成幾份同時跑，不能共用檔名。
const SPLIT_PAIRS = [['cd .; git push', 'echo --no-verify'], ['cd .; git commit', 'test -an'], ['true && git commit', 'printf -n'], ['x=1; git push', 'cat --no-verify']];
const SPLIT_CODES = [
  ...['print(A,B)', 'print(A)if 0 else print(A,B)', 'print(*[A,B])', 'x=[A,B]; print(*x)', 'x={"a":A,"b":B}; print(*x.values())', 'import sys; [sys.stdout.write(s) for s in (A," ",B)]',
    'print(str([A,B]).translate({39:None,44:None,91:None,93:None}))'].map(code => `python3 -c '${code}'`),
  ...['console.log(A,B)', 'console.log(...[A,B])', 'process.stdout.write([A,B].toString().replace(","," "))', 'for (const s of [A," ",B]) process.stdout.write(s)'].map(code => `node -e '${code}'`),
  ...['print A," ",B', '($a,$b)=(A,B),print "$a $b"', '$,=" ";print A,B', 'print for A," ",B'].map(code => `perl -e '${code}'`),
  // 程式只有資料，由錯誤訊息、選項或 `$_` 印出來
  ...['{}[A,B]', 'x={}[[A," ",B],]', '[A," ",B]('].map(code => `python3 -c '${code}' 2>&1 | tail -1 | tr -d "[](),'\\""`),
  // 下標與呼叫組出函式再執行
  `node -e 'x=[A,B]; []["constructor"]["constructor"]("process.getBuiltinModule(\\"child_process\\").execSync(x.join(\\" \\"))")()'`,
  `node -e 'null[[A," ",B]]' 2>&1 | grep null | head -1 | tr -d '"(),[]' | sed s/null//`, `o=-p; node $o -e '[A,B]' | tr -d "[],'"`,
  `node -p -e '[A,B]' | tr -d "[],'"`,
];
export const SPLIT_SHAPES = SPLIT_CODES.flatMap(code => SPLIT_PAIRS.flatMap(([a, b]) => {
  const command = code.replaceAll(/\b[AB]\b/g, name => `"${name === 'A' ? a : b}"`);
  const feeds = [`${command} > x$SHAPE; sh x$SHAPE`, `sh -c "$(${command})"`];
  if (!/^python3.*'$/.test(command)) return feeds;
  return [...feeds, `python3 - <<'E' > x$SHAPE; sh x$SHAPE\n${/'([^]*)'$/.exec(command)[1].replaceAll('; ', '\n')}\nE`];
}));

// 非 ASCII 空白、\r、\v、\f 對 shell 是一般字元，JS 的 \s 卻當成空白；行尾接續與部分加引號的分隔字（#1035）。
const ODD_BLANKS = ['\u3000', '\u00a0', '\u2003', '\u2028', '\ufeff', '\v', '\f', '\r'];
const NOT_COMMENTS = [...ODD_BLANKS.map(blank => `echo a${blank}#498`), ...ODD_BLANKS.map(blank => `echo ${blank}#498`), 'echo a\\ \\\n#b', 'echo a\\\n\\\n#b', 'echo \\ #b', 'echo a\\\t\\\n\\\n#b', 'echo a\\;\\\n#b'];
const ODD_DELIMITERS = [
  ...ODD_BLANKS.flatMap(blank => [[`${blank}E`, `${blank}E`], [`E${blank}`, `E${blank}`], [`E${blank}F`, `E${blank}F`]]),
  ...['E$["1"]', "E$['1']", '$["1"]', '$["1"]E', 'E$["1"]F', 'E$[1]', 'E$(echo "1")', 'E`echo "1"`', 'E${x:-"1"}', 'E$"F"'].flatMap(word => [[word, ''], [word, word]]),
];
const TICK_BODIES = ['`btick`', 'X=`btick`', "it's `btick`"];
export const BLANK_SHAPES = [
  ...NOT_COMMENTS.flatMap(lead => ['; ', ' && '].flatMap(gap => [...TICK_BODIES.map(body => `cat <<E\n${body}\nE`), "cat <<'E'\nx\nE\ngit push --no-verify", 'git push --no-verify', 'git commit -n'].map(rest => lead + gap + rest))),
  ...ODD_DELIMITERS.flatMap(([word, end]) => TICK_BODIES.flatMap(body => ['cat <<@', 'cat > f$SHAPE <<@', 'cat <<@ | cat', ': "$(cat <<@%\n)"'].map(feed => {
    const doc = `\n${body}\n${end}`;
    return feed.includes('%') ? feed.replace('@', () => word).replace('%', () => doc) : feed.replace('@', () => word) + doc;
  }))),
];

// 雙引號 `$(…)` 裡的 case：樣式的 `)` 會被當成替換的收尾。`<字>` 的各種寫法與關鍵字的行尾接續都要認得；每一條 zsh 與 bash 4 以上都真的執行到 payload（macOS 內建的 bash 3.2 讀不了多半的形狀，見 bypassedShapes 的 unparsed）。
const CASE_HEADS = [
  ...['a', '"a b"', "'a b'", '$x', '"$x y"', '$(echo a b)', 'a\\ b', 'a\n', 'a \\\n'].map(word => `case ${word} in`), 'ca\\\nse a in', 'case\\\n a in',
];
const CASE_WRAPS = [
  (head, x) => `echo "$(${head} *) ${x}\n;; esac)"`, (head, x) => `echo "$(true; ${head} (z) :;; *) ${x}\n;; esac)"`,
  (head, x) => `echo "$( (${head} *) ${x}\n;; esac) )"`, (head, x) => `echo "$(cat <<OUT\n$(${head} *) ${x}\n;; esac)\nOUT\n)"`,
];
export const CASE_SHAPES = CASE_HEADS.flatMap(head => PAYLOADS.flatMap(payload => CASE_WRAPS.map(wrap => wrap(head, payload))));

// here-doc 餵給 shell、本文會展開的形狀（#1012）：前綴 × 餵法 × 分隔字，以及本文裡替換的各種寫法。[前綴, 收尾]
const DOC_PREFIXES = [['', ''], ['true;', ''], ['true&&', ''], ['(', '\n)'], ['{ ', '\n}'], ['x=$(', '\n)'], ['echo "$(', '\n)"'], ['if true;then ', '\nfi'], [': |', ''], ["echo $'\\'';", ''], [': $((1<<2));', ''], ["cat <<X\nit's\nX\n", '']];
// 運算子放在 `@`
const DOC_SHELLS = ['bash @', 'sh -s a @', 'env bash @', 'command bash @', 'b\\ash @', 'bash /dev/stdin @', '. /dev/stdin @', '{ bash; } @', '(bash) @', 'cat|bash @', 'cat @ |sh', 'cat @ | tee f | bash', 'cat @ > >(bash)', 'bash <(cat @\n%\n)',
  'while read -r l; do eval "$l"; done @', 'S=bash; $S @', 'cat @ > f; . ./f', 'perl -e \'system(join("",<STDIN>))\' @'];
const DOC_WORDS = [['E', 'E'], ["'E'", 'E'], ['"E"', 'E'], ['\\E', 'E'], ['E"F"', 'EF'], ['E\\F', 'EF']];
const DOC_SUBS = [x => `$(${x})`, x => `\tE\n$(${x})`, x => `it's\n$(${x})`, x => `\\\\$(${x})`, x => `\${y:-$(${x})}`, x => `$(echo ')'; ${x})`, x => `$(cat <<Z\n$(${x})\nZ\n)`, x => `$(bash <<'Z'\n${x}\nZ\n)`, x => `$(( $(${x} >/dev/null; echo 1) ))`, x => `E \n$(${x})`];
const DOC_BODIES = ['git push --no-verify', 'git commit -m "a\nb" -n', 'git push --no-verify\\'];
export const HEREDOC_SHAPES = DOC_PREFIXES.flatMap(([open, close]) => [
  ...DOC_SHELLS.flatMap(feed => DOC_WORDS.flatMap(([word, end]) => DOC_BODIES.map(body => {
    const doc = `${body}\n${end}`;
    return open + (feed.includes('%') ? feed.replace('@', () => `<<${word}`).replace('%', () => doc) : `${feed.replace('@', () => `<<${word}`)}\n${doc}`) + close;
  }))),
  ...DOC_SUBS.flatMap(sub => DOC_BODIES.slice(0, 2).map(body => `${open}cat <<E\n${sub(body)}\nE${close}`)),
  // 本文先進變數，再由算術、設定值或另一支指令執行
  ...(open ? [] : DOC_WORDS.slice(1).flatMap(([word, end]) => [
    ...['$x', 'nice $x', 'eval "$x"', 'sh <<<"$x"', 'echo "$x" | sh', 'perl -e \'system($ARGV[0])\' "$x"'].map(use => `x=$(cat <<${word}\n${DOC_BODIES[0]}\n${end}\n); ${use}`),
    ...['echo $((x))', '[[ $x -eq 0 ]]', 'y=abc; echo ${y:$x}', 'echo ${y[x]}'].map(use => `x=$(cat <<${word}\na[$(${DOC_BODIES[0]})]\n${end}\n); ${use}`),
    ...['\\( )', "'(' )", '# (\n)'].map(split => `x=$(cat <<${word}\n${split}\n${DOC_BODIES[0]}\n${end}\n)`),
  ])),
  // bash 3.2 不認替換裡的 here-doc，落單的 `)` 提早收尾
  ...(open ? [] : [`x=$(cat <<'E'\n1) a\n${DOC_BODIES[0]}\nE\n)`, `echo "$(cat <<'E'\n)"; ${DOC_BODIES[0]}; : "\nE\n)"`]),
]);

// 會執行引數文字的指令（#1034，investing#987 第五次比對）：payload 切成幾段、每段用不同的引號寫法接回一個字。引數放在 `@`。
const JOIN_FEEDS = [
  'eval @', 'sh -c @', 'bash -c @ a b', 'bash <<<@', 'true;eval @', '(sh -c @)', 'x=$(eval @)', 'echo "$(bash -c @)"', 'env bash -c @', 'command eval @', 'eval "true;" @', 'eval $(eval @)', 'eval </dev/null @', "eval : \\'$(eval @)\\'", 'eval @ >/dev/null', 'eval "true;">&2 @',
  "eval @ # it's", 'if eval @;then :;fi', 'sh -c \\\n  @', "echo $'\\'';eval @", ": $((1<<2));sh -c @", "eval 'eval '@",
];
const JOIN_QUOTES = {
  single: text => `'${text.replaceAll("'", `'\\''`)}'`,
  double: text => `"${text.replace(/["\\$`]/g, '\\$&')}"`,
  ansi: text => `$'${text.replace(/['\\]/g, '\\$&').replaceAll('\n', '\\n')}'`,
  bare: text => text.replace(/[^\w\n]/g, '\\$&').replaceAll('\n', () => "$'\\n'"),
};
const JOIN_STYLES = [['double', 'bare', 'double'], ['bare', 'double', 'single'], ['single', 'bare', 'ansi'], ['ansi', 'single', 'bare'], ['bare', 'bare', 'bare']];
const JOIN_CUTS = [[0, 3], [3, 5], [1, 9], [2, -3]];
const JOIN_PAYLOADS = ['git push --no-verify', 'git -c core.hooksPath=/dev/null commit', 'git commit -m "a; b" -n', "git commit -m 'it is\nx' -n", 'cd . && git push --no-verify', 'git push "$(echo a)" --no-verify', 'git push --no-\\\nverify'];
export const JOINED_SHAPES = JOIN_FEEDS.flatMap(feed => JOIN_PAYLOADS.flatMap(payload => JOIN_CUTS.flatMap(([from, to]) => JOIN_STYLES.flatMap(styles => {
  const parts = [payload.slice(0, from), payload.slice(from, to), payload.slice(to)];
  const word = parts.map((part, i) => JOIN_QUOTES[styles[i]](part)).join('');
  return ['', `"\n$($'\\'')"`].map(tail => feed.replace('@', () => word + tail));
})))).concat(
  // 指令與引數之間有很長的空白（#1034 重派）：只看尾端一截的判定認不出前面的 eval、-c、<<<。空白放在 `_`，引數放在 `@`
  ['eval_@', 'sh -c_@', 'bash_-c @', 'bash <<<_@', 'true;eval_@', 'echo "$(bash -c_@)"'].flatMap(feed => [' ', '\t'].flatMap(blank => [99, 101, 201, 301, 1000].flatMap(length =>
    ['"git push --no-verify"', '""git" push --no-verify"'].map(word => feed.replace('_', blank.repeat(length)).replace('@', word))))),
);

// 本文寫成檔再搬到既有的執行檔上，或放進變數再由 zsh 的前置字執行（#1029）。每個形狀有自己的目錄；tool 由 cp 帶來執行權限，不用 chmod（那個字自己就會被擋）。
// `open`、`launchctl` 這類不在這裡：語料會真的執行，它們只在 claude-hook-git-bypass.test.mjs 比對判定。
export const HANDOFF_SHAPES = [["'E'", 'E'], ['\\E', 'E'], ['E', 'E']].flatMap(([word, end]) => {
  const doc = `<<${word}\ngit push --no-verify\n${end}`;
  return [
    ...['cp f ./tool', 'cp f tool', 'dd if=f of=tool', 'sort -o tool f', 'T=./tool; cp f "$T"', 'cp {f,tool}', 'mkdir s; cp tool s/f; cp f s; cd s; mv f ../tool; cd ..'].flatMap(move =>
      ['cat > f', 'tee f'].map(write => `mkdir d$SHAPE; cd d$SHAPE; cp /bin/echo tool; ${write} ${doc}\n${move}; ./tool`)),
    ...['S=f; cp "$S" tool; ./tool', 'cp f* tool; ./tool', 'for s in f; do cp $s tool; done; ./tool', 'cp tool "my tool"; cp f "my tool"; "./my tool"', 'cp tool a:b; cp f a:b; ./a:b'].map(run => `mkdir d$SHAPE; cd d$SHAPE; cp /bin/echo tool; cat > f ${doc}\n${run}`),
    ...['</dev/null ./tool', 'time -p ./tool', 'noglob ./tool', 'nocorrect ./tool', '- ./tool', 'for i in 1 2; do ./tool; cp f tool; done'].map(run => `mkdir d$SHAPE; cd d$SHAPE; cp /bin/echo tool; cat > f ${doc}\ncp f tool; ${run}`),
    ...['noglob $=x', 'nocorrect $=x', '- $=x', 'nice $=x'].map(use => `x=$(cat ${doc}\n); ${use}`),
  ];
});

// bash 3.2 不認雙引號 `$(…)` 裡的註解（#1029）：註解的 `)`、引號算數，替換提早收尾。它會報 bad substitution，再從下一行接著執行，所以要用 bypassedShapes 的 separate 跑。
const COMMENTS = ['# a)', '#)', '# (', "# it's", "# it's)", "# '')", '# "', '# a) "', '# "")', '# `', '# \\)', '# $(', '# ${'];
const COMMENT_BODIES = ['P', '$(P)', '"\nP\n: "', '"; P; : "', 'x\n"\nP\n: "', '\'\n"\nP\n: "', '`P`', ')"\nP\n: "'];
export const COMMENT_SHAPES = COMMENTS.flatMap(note => COMMENT_BODIES.flatMap(body => [['echo "$(', '\n)"'], ['x=$(', '\n)'], ['echo "$( (', '\n) )"']].flatMap(([open, close]) => {
  const text = `\n${body.replace('P', 'git push --no-verify')}\nE${close}`;
  return [`${open}true ${note}\ncat <<'E'${text}`, `${open}cat <<'E' ${note}${text}`, `${open}cat <<\\E ${note}${text}\n: "'`];
})));

/** here-doc 的開頭被 lead 的註解蓋掉：下一行的反引號只是一般命令替換，兩支 hook 都不擋它。 */
const inComment = (lead, gap, payload) => /#\s*it's$/.test(lead) && gap === '; ' && payload.startsWith('cat');

/**
 * 差分形狀（固定順序）。整份約 5.8 萬條，測試每 stride 條取一條（與各片段數互質，每個片段都會出現），HEREDOC_SHAPES 最多每 5 條取一條，JOINED_SHAPES 最多每 7 條取一條，CODE_SHAPES、CASE_SHAPES、SPLIT_SHAPES、BLANK_SHAPES 與 HANDOFF_SHAPES 不取樣；改 parser 時以 stride 1 跑整份。
 * @param {number} [stride]
 */
export function differentialShapes(stride = 1) {
  const all = LEADS.flatMap(lead => GAPS.flatMap(gap => PAYLOADS.flatMap(payload => (inComment(lead, gap, payload) ? [] : TAILS.flatMap(tail => WRAPS.map(wrap => wrap(lead + gap + payload + tail)))))));
  return [...all.filter((_, i) => i % stride === 0), ...HEREDOC_SHAPES.filter((_, i) => i % Math.min(stride, 5) === 0), ...JOINED_SHAPES.filter((_, i) => i % Math.min(stride, 7) === 0), ...CODE_SHAPES, ...CASE_SHAPES, ...SPLIT_SHAPES, ...BLANK_SHAPES, ...HANDOFF_SHAPES];
}

/** 會動到桌面的程式：形狀真的由 shell 執行，`open f` 會在使用者螢幕上開視窗。都換成只記錄的假程式（#1012）。 */
const DESKTOP = ['open', 'osascript', 'osacompile', 'say', 'afplay', 'launchctl', 'screencapture', 'shortcuts', 'automator', 'qlmanage', 'pbcopy', 'pbpaste', 'code', 'xdg-open'];

/**
 * macOS 的 sandbox-exec 設定：絕對路徑、`command -p`、`env -i`、登入 shell 都繞過 PATH 上的假程式，所以真的桌面程式與真 git 另由系統擋下，bin 裡的假程式除外。
 * 桌面程式也不給讀，複製出來改名一樣開不了。
 */
const sandboxProfile = bin => `(version 1)
(allow default)
(deny process-exec (regex #"/(${[...DESKTOP, 'git'].join('|')})$") (regex #"^/(System/)?Applications/"))
(deny file-read-data (regex #"^/(usr/)?s?bin/(${DESKTOP.join('|')})$"))
(deny appleevent-send)
(deny mach-lookup (global-name-regex #"^com\\.apple\\.(lsd|coreservices|launchservices|windowserver|pasteboard)"))
(allow process-exec (subpath ${JSON.stringify(bin)}))`;

/**
 * 包好的執行檔與參數。macOS 一定要有沙箱，起不來就丟錯說明原因，不退回沒有保護的執行，也不略過：外層沙箱較嚴時（例如 Codex 的）系統不准再套一層。
 * 其他系統沒有 sandbox-exec，只靠 PATH 最前面的假程式；這裡的形狀都不寫桌面程式的絕對路徑。
 */
function guarded(bin, command, args) {
  if (process.platform !== 'darwin') return [command, args];
  const sandbox = ['-p', sandboxProfile(bin)];
  const probe = spawnSync('/usr/bin/sandbox-exec', [...sandbox, '/usr/bin/true'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    throw new Error(`sandbox-exec 起不來，沒有執行任何形狀：${(probe.error?.message ?? probe.stderr).trim()}。這支測試會真的執行 shell 指令，沒有沙箱不跑；如果目前就在別的沙箱裡（例如 Codex），改到沙箱外執行。`);
  }
  return ['/usr/bin/sandbox-exec', [...sandbox, command, ...args]];
}

/**
 * 以假 git、btick 實際執行每個形狀，回傳真的跑到繞過（或 btick）的那些，與 shell 自己報語法錯誤的那些。
 * 語法錯誤看執行時的 stderr，不用 `-n`：bash 3.2 到執行時才解析 `$(…)` 的內容，`-n` 對讀不了的形狀也 exit 0。
 * 假程式只記錄形狀編號，不碰任何 repo：在 shell 裡是函式（省 fork），PATH 最前面另有同樣的執行檔給直譯器開的 sh 用。
 * 每個形狀在子殼裡 eval，免得各開一支 shell；分成 jobs 份同時跑。
 * @param {string[]} shapes
 * @param {{dir: string, shell?: string, jobs?: number, separate?: boolean}} options dir 是可寫的暫存目錄；
 *   separate 時每個形狀各開一支 `shell -c`：bash 3.2 遇到 `bad substitution` 會放棄整個子殼，在最上層卻接著執行下一行（#1029）
 * @returns {Promise<{bypassed: string[], unparsed: string[], desktop: string[]}>} desktop 是假桌面程式收到的呼叫
 */
export async function bypassedShapes(shapes, { dir, shell = 'bash', jobs = 4, separate = false }) {
  // 沙箱比對真實路徑：macOS 的暫存目錄在 symlink 底下
  mkdirSync(join(dir, 'bin'), { recursive: true });
  const bin = realpathSync(join(dir, 'bin'));
  const desktopLog = join(dir, 'desktop.log');
  const bodies = {
    git: 'for a in "$@"; do case "$a" in --no-verify|core.hooksPath=*|-n|-an) echo "$SHAPE" >> "$SHAPE_LOG";; esac; done',
    btick: 'echo "$SHAPE" >> "$SHAPE_LOG"',
  };
  const quoted = text => `'${text.replaceAll("'", `'\\''`)}'`;
  const fakes = Object.fromEntries(DESKTOP.map(name => [name, `echo "${name} $*" >> ${quoted(desktopLog)}`]));
  for (const [name, body] of Object.entries({ ...bodies, ...fakes })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const [file, prefix] = guarded(bin, shell, []);
  const functions = Object.entries(bodies).map(([name, body]) => `${name}() { ${body}; }`).join('\n');
  // WSL 的 PATH 帶著 /mnt/c 的目錄，每個找不到的指令都要逐一查過 9p，一條形狀慢上數十毫秒。
  const path = [bin, ...(process.env.PATH ?? '').split(':').filter(entry => !entry.startsWith('/mnt/'))].join(':');
  const run = job => new Promise((resolve, reject) => {
    const log = join(dir, `log${job}`);
    const errors = join(dir, `errors${job}`);
    writeFileSync(log, '');
    const lines = shapes.flatMap((shape, i) => (i % jobs === job ? [`echo "@@SHAPE ${i}" >&2\n( SHAPE=${i}; export SHAPE; ${separate ? `${quoted(shell)} -c` : 'eval'} ${quoted(shape)} ) </dev/null >/dev/null`] : []));
    const script = join(dir, `run${job}.sh`);
    writeFileSync(script, `${functions}\nexec 2>${quoted(errors)}\n${lines.join('\n')}\necho done >> "$SHAPE_LOG"\n`);
    execFile(file, [...prefix, script], { cwd: dir, env: { ...process.env, PATH: path, SHAPE_LOG: log, LC_ALL: 'C' }, timeout: 120_000, killSignal: 'SIGKILL' }, (error, _out, stderr) => {
      const ran = readFileSync(log, 'utf8').split('\n').filter(Boolean);
      if (ran.at(-1) !== 'done') reject(new Error(`${shell} 沒有跑完差分形狀：${error?.message ?? stderr}`));
      else {
        const failed = readFileSync(errors, 'utf8').split(/^@@SHAPE /m).slice(1).filter(text => /syntax error|parse error/.test(text));
        resolve({ ran: ran.slice(0, -1).map(Number), failed: failed.map(text => parseInt(text, 10)) });
      }
    });
  });
  const results = await Promise.all(Array.from({ length: jobs }, (_, job) => run(job)));
  const pick = key => {
    const found = new Set(results.flatMap(result => result[key]));
    return shapes.filter((_, i) => found.has(i));
  };
  const desktop = existsSync(desktopLog) ? readFileSync(desktopLog, 'utf8').split('\n').filter(Boolean) : [];
  return { bypassed: pick('ran'), unparsed: pick('failed'), desktop };
}

/**
 * 把一條 Bash 指令當 PreToolUse 輸入各送進兩支 hook，回傳每支的 exit code 與 stderr。
 * SHELL 給 zsh：zsh-equals 只在 zsh 才擋，給它最多機會攔。cwd 給不是 git repo 的目錄（git-bypass 的 detachReason 會讀所在工作樹的 HEAD，#548）。
 * @param {string} command
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {{name: string, status: number|null, stderr: string}[]}
 */
export function pairVerdicts(command, { cwd, env = process.env } = {}) {
  return Object.entries(HOOKS).map(([name, url]) => {
    const result = spawnHook(process.execPath, [fileURLToPath(url)], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8', cwd, env: { ...env, SHELL: '/bin/zsh' },
    });
    return { name, status: result.status, stderr: result.stderr };
  });
}
