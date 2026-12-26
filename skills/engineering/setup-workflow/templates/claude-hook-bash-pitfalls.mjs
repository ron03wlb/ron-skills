#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// Claude Code Bash PreToolUse hook：擋下六種 agent 反覆踩、錯誤訊息又不指向原因的 Bash 寫法（#444、#428、#479、#571、#636、#1050）。
// 1. heredoc 分隔字沒加引號（#444）：`cat > f.md <<EOF` 的內文 bash 與 zsh 都照命令替換處理，內文裡 Markdown 的 `` `git cherry-pick 84554ca` ``
//    會被當命令執行，輸出換進檔案、命令本身也真的跑了（retro-418.md 的內文被吃掉三段）。分隔字有任何引號（`'EOF'`、`"EOF"`、`\EOF`、`E"OF"`）內文就不展開。
//    命中：`<<WORD`／`<<-WORD`（不是 `<<<` here-string，不在引號、註解或 `$(( … ))` 裡）的分隔字沒引號，且內文含沒跳脫的反引號或 `$(`。
//    內文只有 `$VAR` 不擋（刻意展開變數很常見）。同一指令多個 heredoc 各自判斷。
// 2. `gh issue view`／`gh pr view` 帶 `--comments` 卻沒有 `--json`（#428）：非 tty 下只印 metadata 與留言，沒有 title、labels、body，
//    agent 以為看完了 Issue，其實漏了正文。指令中任一個簡單指令符合就擋（引號裡的字不算）。
// 3. `bin/check` 接管線（`bin/check 2>&1 | tail -3`，#479）：exit code 是管線最後一個指令的，`tail` 一律 0；背景跑時輸出又可能是空的，
//    結果行與 exit 都拿不到，只好整條重跑（約 20 分鐘）。命中：簡單指令（去掉 `VAR=…` 與 env／time／nice／timeout <n>／bash／sh 前綴後）
//    是 `bin/check`（或 `…/bin/check`）且後面接 `|`／`|&`，整串指令沒有 `pipefail` 也沒有 `PIPESTATUS`。`||` 不算管線。
// 4. grep 文件後把每行截短（`grep -rn "a\|b" docs/agents GLOSSARY.md | cut -c1-160`，#571）：docs/agents 的條目是單行長條目，
//    命中的詞常在截斷處之後，印出來的那行看不到它，agent 誤判沒有殘留。命中：同一條管線裡 grep（egrep／fgrep／rg）的搜尋目標
//    有文件類路徑（`docs`、`…/docs/…`、`*.md`、`GLOSSARY`，或 `--include=*.md`），後面接 `cut -c`／`cut -b`、`head -c` 或 awk 的 `substr(`。
//    `cut -d… -f…`（欄位切）、`head -n`、grep 程式碼目錄都不擋。
//    沒有切掉任何命中詞就不擋（#1062：近一半是誤擋）：字面的 `grep … <檔案> | cut -c1-N` 由 hook 自己跑一次同樣的 grep，每一行的命中詞都在前 N 個 bytes 內就放行
//    （BSD 的 `cut -c` 數字元、GNU 數 bytes，取較短的）。拆不出來的（變數、沒加引號的萬用字元、`-A`／`-B`／`-C`、`-v`、`head -c`、`substr`、讀檔失敗、
//    太慢、前面有唯讀以外的指令，它可能改過那個檔）照擋。
// 5. `git commit` 的訊息主旨以 `#` 開頭（`#395 Push gate：…`，#636）：commit-msg 的 check-commit-message.mjs（與 git 的 strip cleanup）
//    把 `#` 開頭的行當註解刪掉，內文第一行頂上來當主旨，於是報 `COMMIT_MSG_SECOND_LINE`、提示加空行，指錯方向；
//    而且要等 pre-commit 跑完檢查子集才擋。這裡在 commit 之前就擋。命中：簡單指令（去掉 `VAR=…` 與前綴、git 的 `-C`／`-c` 等全域選項後）
//    是 `git commit`，訊息第一個非空行以 `#` 開頭：`-m`／`--message` 的值（含 `"$(cat <<'EOF' … EOF)"`）、`-F -` 時該指令的 heredoc、
//    `-F <檔>` 時讀該檔（相對路徑依 hook 輸入的 cwd 與 `git -C`；讀不到就放行）。只看主旨，內文行以 `#` 開頭不擋。
// 6. `run_in_background` 的 `bin/check` 後面以 `;` 或換行接別的指令（`bin/check > x.log 2>&1; echo "exit $?"; tail -4 x.log`，#1050）：
//    背景工作的 exit code 是最後一個指令的，沒過的檢查通知成 `completed (exit code 0)`，兩個 session 都照通知當成通過。
//    命中：後面還有別的指令，而且沒有還原 exit code，前面也沒有 `set -e`。`&&` 接的不擋：檢查沒過時不會跑，exit code 仍是檢查的。
//    算還原的只有：緊接著 `c=$?` 而後面有 `exit $c`、緊接著 `exit $?`、`|| exit 1`／`|| { …; exit 1; }`、`if bin/check` 之後有 `exit <非 0>`（exit 換成 return 也算）。
//    `$?` 只在緊接檢查時才是檢查的結果，隔了一個指令就不是。
// 命中時 exit 2，stderr 用繁體中文說明原因與改法；輸入不合法或不是 Bash 時 exit 0 不輸出。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { doubleQuoteEnd, isArithmetic, substitutionEnd } from './lib/shell-quote.mjs';

const BREAK = new Set([' ', '\t', ';', '|', '&', '(', ')', '<', '>', '\n']);
const SEPARATORS = new Set([';', '|', '&', '(', ')', '\n']);

/** 內文會被 bash 當命令替換執行：含沒跳脫的反引號或 `$(`。 */
const substitutes = body => /`|\$\(/.test(body.replace(/\\[\s\S]/g, ''));

/** 雙引號裡 shell 會改寫的內容：變數、命令替換、反引號、跳脫的 `"` 與反斜線。 */
const REWRITTEN = /[$`]|\\["\\\n]/;

/**
 * 掃描指令：每個 heredoc（分隔字、有沒有引號、內文）與每個簡單指令的字（引號已去掉）。
 * 簡單指令另帶 after（後面的分隔字）、targets（重導向目標）與 dynamic（有 shell 會改寫的字：變數、沒加引號的萬用字元或 `~`，字面不等於實際引數）。
 */
function scan(command) {
  const heredocs = [];
  const simple = [];
  let words = [];
  let word = '';
  let inWord = false;
  const pending = [];
  let target = false;
  /** 重導向的目標（`> f`、`2>&1` 的 `1`）不算指令的字。 */
  const endWord = () => { if (inWord) { if (target) { target = false; (words.targets ??= []).push(word); } else words.push(word); } word = ''; inWord = false; };
  const endCommand = (after = '') => {
    endWord();
    target = false;
    if (words.length) {
      if (after === '|') words.piped = true;
      words.after = after;
      simple.push(words);
    } else if (simple.at(-1)?.after === ')') simple.at(-1).after = after; // `(…);`：子 shell 後面的分隔字
    words = [];
  };
  let unsure = 0;
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (c === '\n') {
      endCommand(c);
      i++;
      while (pending.length) {
        const doc = pending.shift();
        const lines = [];
        while (i < command.length) {
          const next = command.indexOf('\n', i);
          const line = command.slice(i, next < 0 ? command.length : next);
          i = next < 0 ? command.length : next + 1;
          if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.tag) break;
          lines.push(line);
        }
        doc.body = lines.join('\n');
        heredocs.push(doc);
      }
      continue;
    }
    if (c === '\\') { word += command[i + 1] ?? ''; inWord = true; i += 2; continue; }
    if (c === "'") {
      let j = command.indexOf("'", i + 1);
      if (j < 0) j = command.length;
      word += command.slice(i + 1, j);
      inWord = true;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      const quoted = doubleQuoteEnd(command, i);
      word += command.slice(i + 1, quoted.end);
      inWord = true;
      if (REWRITTEN.test(command.slice(i + 1, quoted.end))) words.dynamic = true;
      for (const inner of quoted.commands) {
        const sub = scan(inner);
        heredocs.push(...sub.heredocs);
        simple.push(...sub.simple);
      }
      i = quoted.end + 1;
      continue;
    }
    if (c === '#' && !inWord) {
      const next = command.indexOf('\n', i);
      i = next < 0 ? command.length : next;
      continue;
    }
    // 不確定是算式就照子 shell 掃（#1112）；太多就不再找，維持線性。
    if (c === '$' && command.startsWith('$((', i) && unsure <= 100 && (isArithmetic(command, i + 3, substitutionEnd(command, i + 1)) || !(unsure += 1))) {
      const end = substitutionEnd(command, i);
      word += command.slice(i, end + 1);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      endWord();
      let j = i + 2;
      const strip = command[j] === '-';
      if (strip) j++;
      while (command[j] === ' ' || command[j] === '\t') j++;
      let tag = '';
      let quoted = false;
      while (j < command.length && !BREAK.has(command[j])) {
        const d = command[j];
        if (d === '\\') { quoted = true; tag += command[j + 1] ?? ''; j += 2; }
        else if (d === "'" || d === '"') {
          quoted = true;
          let k = command.indexOf(d, j + 1);
          if (k < 0) k = command.length;
          tag += command.slice(j + 1, k);
          j = k + 1;
        } else { tag += d; j++; }
      }
      // heredoc 也記在所屬的簡單指令上（`git commit -F -` 要讀它的內文）；內文讀到換行之後才填。
      if (tag) { const doc = { tag, quoted, strip, body: '' }; pending.push(doc); (words.heredocs ??= []).push(doc); }
      i = Math.max(j, i + 2);
      continue;
    }
    // `2>&1`、`<&3`、`&>` 是重導向，`&` 不是分隔字。
    // fd 數字（`2>`）與重導向目標都不算指令的字。
    if (c === '<' || c === '>') {
      if (inWord && /^\d+$/.test(word)) { word = ''; inWord = false; } else endWord();
      i += command[i + 1] === '&' || command[i + 1] === '>' ? 2 : 1;
      target = true;
      continue;
    }
    if (c === '&' && command[i + 1] === '>') { endWord(); i += 2; target = true; continue; }
    if ((c === '|' || c === '&') && command[i + 1] === c) { endCommand(c + c); i += 2; continue; }
    if (c === '|') { endCommand('|'); i += command[i + 1] === '&' ? 2 : 1; continue; }
    if (SEPARATORS.has(c)) { endCommand(c); i++; continue; }
    if (c === ' ' || c === '\t') { endWord(); i++; continue; }
    if (/[$`*?[{]/.test(c) || ('~='.includes(c) && !inWord)) words.dynamic = true;
    word += c;
    inWord = true;
    i++;
  }
  endCommand();
  return { heredocs, simple };
}

/** 指令裡分隔字沒加引號、內文含反引號或 `$(` 的 heredoc（依出現順序）。 */
export function unquotedHeredocs(command) {
  return scan(command).heredocs.filter(doc => !doc.quoted && substitutes(doc.body));
}

/** 指令裡帶 `--comments` 卻沒有 `--json` 的 `gh issue view`／`gh pr view`（回傳該簡單指令，字以空白相接）。 */
export function ghViewCommentsWithoutJson(command) {
  return scan(command).simple.filter(words => {
    const args = words.slice(words.findIndex(w => !/^\w+=/.test(w)));
    if (args[0] !== 'gh' || !['issue', 'pr'].includes(args[1]) || args[2] !== 'view') return false;
    return args.some(w => w === '--comments' || w === '-c') && !args.some(w => w === '--json' || w.startsWith('--json='));
  }).map(words => words.join(' '));
}

const WRAPPERS = new Set(['env', 'time', 'nice', 'timeout', 'bash', 'sh', 'command', 'exec']);
/** 前綴指令帶值的選項（`timeout -k 5`、`nice -n 5`、`timeout -s TERM`、`env -u X`）：值另成一個字時一起跳過。 */
const VALUED = new Set(['-k', '-s', '-n', '-u', '--kill-after', '--signal', '--adjustment', '--unset']);

/** 去掉 `VAR=…` 與前綴指令（含選項、timeout 的時限）後，真正執行的指令字的位置。 */
function commandIndex(words) {
  let i = 0;
  while (/^\w+=/.test(words[i] ?? '')) i++;
  while (WRAPPERS.has(words[i])) {
    const wrapper = words[i++];
    while (words[i]?.startsWith('-')) i += VALUED.has(words[i]) ? 2 : 1;
    if (wrapper === 'timeout' && /^\d/.test(words[i] ?? '')) i++;
    while (/^\w+=/.test(words[i] ?? '')) i++;
  }
  return i;
}

/** 接管線、又沒有 pipefail／PIPESTATUS 的 `bin/check`（回傳該簡單指令，字以空白相接）。 */
export function checkPiped(command) {
  if (/\bpipefail\b|\bPIPESTATUS\b/.test(command)) return [];
  return scan(command).simple.filter(words => {
    if (!words.piped) return false;
    return /(?:^|\/)bin\/check$/.test(words[commandIndex(words)] ?? '');
  }).map(words => words.join(' '));
}

const GREPS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
/** grep／rg 帶值、值另成一個字的選項（`-e PAT`、`-A 3`、`--include '*.md'`）。 */
const GREP_VALUED = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '-g', '-t', '-T', '--regexp', '--file', '--max-count',
  '--after-context', '--before-context', '--context', '--include', '--exclude', '--exclude-dir', '--glob', '--type']);
const DOC_PATH = /(?:^|\/)docs(?:\/|$)|\.md$|(?:^|\/)GLOSSARY/;

/** grep 的搜尋目標（或 `--include` glob）有文件類路徑。 */
function grepsDocs(args) {
  let pattern = false;
  for (let i = 1; i < args.length; i++) {
    const w = args[i];
    if (w === '--') return args.slice(i + (pattern ? 1 : 2)).some(a => DOC_PATH.test(a));
    if (/^--(?:include|glob)=/.test(w)) { if (/\.md\b/.test(w)) return true; continue; }
    if (w === '--include' || w === '--glob' || w === '-g') { if (/\.md\b/.test(args[i + 1] ?? '')) return true; i++; continue; }
    if (GREP_VALUED.has(w)) { if (w === '-e' || w === '-f' || w === '--regexp' || w === '--file') pattern = true; i++; continue; }
    if (/^-[ef]./.test(w) || /^--(?:regexp|file)=/.test(w)) { pattern = true; continue; }
    if (w.startsWith('-') && w !== '-') continue;
    if (!pattern) { pattern = true; continue; }
    if (DOC_PATH.test(w)) return true;
  }
  return false;
}

/** 把每行截短的指令：`cut -c`／`cut -b`、`head -c`、awk 程式裡有 `substr(`。 */
function truncates(args) {
  if (args[0] === 'cut') return args.some(w => /^-[cb]/.test(w) || /^--(?:characters|bytes)\b/.test(w));
  if (args[0] === 'head') return args.some(w => /^-c/.test(w) || /^--bytes\b/.test(w));
  if (/^[gm]?awk$/.test(args[0] ?? '')) return args.slice(1).some(w => /\bsubstr\s*\(/.test(w));
  return false;
}

/** 中間只挑行、不改行內容的指令：`head -20`、`tail -n 5`、`sort -u`。 */
const picksLines = args => /^(?:head|tail|sort)$/.test(args[0]) && !truncates(args);
/** 不改檔的指令（重導向另外看）；其他指令看不出會改什麼（`git pull`、`node x.mjs`），一律當成可能改過。 */
const READERS = new Set([...GREPS, 'cat', 'ls', 'head', 'tail', 'wc', 'echo', 'pwd', 'cd']);
const readsOnly = words => {
  const [name, sub] = words.slice(commandIndex(words));
  return name === undefined || READERS.has(name) || (name === 'git' && ['status', 'log', 'rev-parse'].includes(sub));
};
const GREP_TIMEOUT_MS = 1500;

/** `cut -c1-N` 的 N（`-c 1-N`、`-b1-N`、`-c-N` 也算）；其他形狀 null。 */
function cutWidth(args) {
  const match = /^cut (?:-[cb] ?|--(?:characters|bytes)[= ])1?-(\d+)$/.exec(args.join(' '));
  return match ? Number(match[1]) : null;
}

/** 簡單指令 at 執行時的目錄；前面的 cd 看不出目標、或可能在子 shell 裡時 null。 */
function dirAt(simple, at, command, cwd) {
  let dir = cwd;
  for (const words of simple.slice(0, at)) {
    if (words[0] !== 'cd') {
      if (words.some(word => /^(?:cd|pushd|popd)$/.test(word))) return null; // `{ cd x`、`command cd x`
      continue;
    }
    if (words.dynamic || words.length !== 2 || words[1] === '-' || command.includes('(')) return null;
    dir = resolve(dir, words[1]);
  }
  return dir;
}

/** 前面的指令可能改過 grep 要讀的檔：有唯讀以外的指令，或重導向的目標就是它（或上下層目錄）、看不出是哪裡。 */
function touched(simple, at, files, dir) {
  const overlaps = word => {
    const path = resolve(dir, word.replace(/^~(?=\/)/, homedir()));
    return files.some(file => file === path || file.startsWith(join(path, '/')) || path.startsWith(join(file, '/')));
  };
  return simple.slice(0, at).some(words => !readsOnly(words) || (words.targets ?? []).some(word => /[$`*?{]/.test(word) || overlaps(word)));
}

/**
 * 字面的 `grep … <檔案>` 照樣跑一次，看截到前 width 個 bytes 會不會切掉命中詞。
 * @returns {{safe: boolean, line?: string}} safe：每個命中詞都看得到；line 是第一個被切掉的 `檔名:行號`（看得出來時）
 */
function matchesVisible(args, width, cwd) {
  // 只收不影響「一行輸出對一個命中行」的選項
  for (let i = 1; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === '-e') i++;
    else if (args[i].startsWith('-') && !/^-[nHhrREFGiwxsI]+$/.test(args[i]) && !/^--include=/.test(args[i])) return { safe: false };
  }
  const env = { ...process.env, GREP_COLORS: 'mt=01;31:ms=01;31:mc=01;31:sl=:cx=:fn=:ln=:bn=:se=' };
  delete env.GREP_COLOR;
  delete env.GREP_OPTIONS;
  const grep = extra => spawnSync(args[0], [extra, ...args.slice(1)], { cwd, env, input: '', timeout: GREP_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
  const result = grep('--color=always');
  if (result.error || (result.status !== 0 && result.status !== 1)) return { safe: false };
  // latin1：一個字元一個 byte
  const cut = result.stdout.toString('latin1').split('\n').findIndex(line => {
    let length = 0; // 去掉色碼後的長度
    let matched = 0; // 最後一個命中詞的結尾
    let inside = false;
    for (const [part] of line.matchAll(/\x1b\[[\d;]*[mK]|\x1b|[^\x1b]+/g)) {
      if (part.length === 1 || part[0] !== '\x1b') length += part.length;
      else if (part === '\x1b[01;31m') inside = true;
      else if (/^\x1b\[0?m$/.test(part)) inside = false;
      if (inside) matched = length;
    }
    return length > width && (matched === 0 || matched > width);
  });
  if (cut < 0) return { safe: true };
  const named = grep('-nH').stdout?.toString('utf8').split('\n')[cut];
  return { safe: false, line: /^(.+?:\d+):/.exec(named ?? '')?.[1] };
}

/**
 * 同一條管線裡 grep 文件、後面又把每行截短（回傳 { command, line }：grep 那個簡單指令，字以空白相接；line 是看得出來時第一個被切掉的 `檔名:行號`）。
 * 字面的 `grep … | cut -c1-N` 而且沒有切掉任何命中詞時不算（#1062）。
 */
export function truncatedDocGrep(command, { cwd = process.cwd() } = {}) {
  const { simple } = scan(command);
  const hits = [];
  const visible = (at, rest) => {
    const args = simple[at];
    const cutter = rest.findIndex(truncates);
    const width = cutWidth(rest[cutter]);
    if (args.dynamic || simple[at + 1 + cutter].dynamic || !/^[ef]?grep$/.test(args[0]) || width === null) return { safe: false };
    if (!rest.slice(0, cutter).every(picksLines) || rest.slice(cutter + 1).some(truncates)) return { safe: false };
    const dir = dirAt(simple, at, command, cwd);
    if (dir === null || touched(simple, at, args.slice(1).map(word => resolve(dir, word)), dir)) return { safe: false };
    return matchesVisible(args, width, dir);
  };
  for (let start = 0; start < simple.length;) {
    let end = start;
    while (simple[end].piped && end + 1 < simple.length) end++;
    const pipeline = simple.slice(start, end + 1).map(words => words.slice(commandIndex(words)));
    pipeline.forEach((args, k) => {
      if (GREPS.has(args[0]) && grepsDocs(args) && pipeline.slice(k + 1).some(truncates)) {
        const { safe, line } = visible(start + k, pipeline.slice(k + 1));
        if (!safe) hits.push({ command: args.join(' '), line });
      }
    });
    start = end + 1;
  }
  return hits;
}

/** git 帶值、值另成一個字的全域選項（`git -C dir commit`）。 */
const GIT_VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
/** git commit 帶值的短選項：m、F 是訊息，c、C、t 取別的來源，值都可以黏著寫（`-qm msg`、`-Ffile`）。 */
const COMMIT_SHORT_VALUED = new Set(['m', 'F', 'c', 'C', 't']);
const COMMIT_LONG_VALUED = new Set(['--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date',
  '--fixup', '--squash', '--cleanup', '--trailer', '--pathspec-from-file']);

/** `"$(cat <<'EOF' … EOF)"` 形狀的 -m 值 → heredoc 內文；其他含命令替換的值無從得知，回傳 undefined。 */
function messageValue(value) {
  if (!/`|\$\(/.test(value)) return value;
  const match = /^\$\(\s*cat\s+<<-?\s*(['"]?)([\w-]+)\1\s*\n([\s\S]*?)\n\s*\2\s*\n?\s*\)\s*$/.exec(value);
  return match ? match[3] : undefined;
}

/** 訊息的第一個非空行（git 會去掉開頭空行）。 */
const subjectOf = message => String(message).split('\n').find(line => line.trim() !== '') ?? '';

/**
 * 主旨以 `#` 開頭的 `git commit`（回傳 { command, subject }，command 為該簡單指令、字以空白相接）。
 * @param {string} command
 * @param {{cwd?: string, readFile?: (path: string) => string}} [options] `-F <檔>` 的相對路徑依 cwd 解析；讀不到就放行
 */
export function hashSubjectCommits(command, { cwd = process.cwd(), readFile = path => readFileSync(path, 'utf8') } = {}) {
  const hits = [];
  for (const words of scan(command).simple) {
    let i = commandIndex(words);
    if (words[i] !== 'git') continue;
    let dir = cwd;
    for (i++; i < words.length && words[i].startsWith('-'); i++) {
      if (words[i] === '-C') dir = resolve(dir, words[i + 1] ?? '');
      if (GIT_VALUED.has(words[i])) i++;
    }
    if (words[i] !== 'commit') continue;
    /** 第一個訊息來源：{ kind: 'm', value } 或 { kind: 'F', value } */
    let source;
    for (i++; i < words.length && !source; i++) {
      const w = words[i];
      if (w === '--') break;
      const long = /^(--[\w-]+)(?:=([\s\S]*))?$/.exec(w);
      if (long) {
        const value = long[2] ?? (COMMIT_LONG_VALUED.has(long[1]) ? words[++i] : undefined);
        if (long[1] === '--message') source = { kind: 'm', value };
        else if (long[1] === '--file') source = { kind: 'F', value };
        continue;
      }
      if (!/^-[^-]/.test(w)) continue;
      for (let k = 1; k < w.length; k++) {
        if (!COMMIT_SHORT_VALUED.has(w[k])) continue;
        const value = k + 1 < w.length ? w.slice(k + 1) : words[++i];
        if (w[k] === 'm' || w[k] === 'F') source = { kind: w[k], value };
        break;
      }
    }
    if (source?.value === undefined) continue;
    let message;
    if (source.kind === 'm') message = messageValue(source.value);
    else if (source.value === '-') message = words.heredocs?.at(-1)?.body;
    else { try { message = readFile(resolve(dir, source.value)); } catch { message = undefined; } }
    if (message === undefined) continue;
    const subject = subjectOf(message);
    if (subject.startsWith('#')) hits.push({ command: words.join(' '), subject });
  }
  return hits;
}

/** 接在後面也不改變 exit code 的收尾字。 */
const CLOSERS = new Set(['fi', 'done', '}', 'esac']);

/** `set -e`、`set -euo pipefail`、`set -o errexit`。 */
const setsErrexit = words => words[0] === 'set' && (words.slice(1).some(word => /^-[a-zA-Z]*e/.test(word)) || words.includes('errexit'));

/** 指令前面的關鍵字（`{ bin/check`、`if ! bin/check`）。 */
const KEYWORDS = new Set(['{', '!', 'if', 'elif', 'while', 'until', 'then', 'else', 'do']);
const CONDITIONS = new Set(['if', 'elif', 'while', 'until']);

/** `exit <arg>`／`return <arg>` 的 arg；不是這種指令時 null。 */
function exitArg(words) {
  const args = words.slice(words.findIndex(word => !KEYWORDS.has(word)));
  return /^(?:exit|return)$/.test(args[0]) ? args[1] ?? '' : null;
}
const failsLater = later => later.some(words => /^(?:[1-9]|\$)/.test(exitArg(words) ?? ''));

/** 檢查（簡單指令 check）沒過時，後面的指令 later 有沒有讓整串以非 0 結束。 */
function restoresExit(check, later) {
  if (check.some(word => CONDITIONS.has(word))) return failsLater(later);
  // `check && … || exit 1`、`check || { …; exit 1; }`
  let at = 0;
  for (let after = check.after; after === '&&' || after === '||'; after = later[at++]?.after) {
    if (after !== '||') continue;
    if (/^[1-9]/.test(exitArg(later[at] ?? []) ?? '')) return true;
    if (later[at]?.[0] === '{' && failsLater(later.slice(at))) return true;
  }
  const next = later.findIndex(words => !CLOSERS.has(words[0]));
  if (next < 0) return false;
  if (exitArg(later[next]) === '$?') return true;
  const name = /^(\w+)=\$\?$/.exec(later[next].join(' '))?.[1];
  return name !== undefined && later.slice(next + 1).some(words => [`$${name}`, `\${${name}}`].includes(exitArg(words)));
}

/** 後面以 `;` 或換行接了別的指令、又沒有還原 exit code 的 `bin/check`（回傳該簡單指令，字以空白相接）；只對背景跑的指令有意義。 */
export function maskedBackgroundCheck(command) {
  const { simple } = scan(command);
  const isCheck = words => {
    const args = words.slice(words.findIndex(word => !KEYWORDS.has(word)));
    return /(?:^|\/)bin\/check$/.test(args[commandIndex(args)] ?? '');
  };
  return simple.filter((words, at) => {
    if (!isCheck(words) || simple.slice(0, at).some(setsErrexit)) return false;
    const later = simple.slice(at + 1);
    return later.some((next, i) => /[;\n]/.test(simple[at + i].after) && !CLOSERS.has(next[0])) && !restoresExit(words, later);
  }).map(words => words.join(' '));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }
  const command = input?.tool_input?.command;
  if (input?.tool_name && input.tool_name !== 'Bash') process.exit(0);
  if (typeof command !== 'string') process.exit(0);
  const heredocs = unquotedHeredocs(command);
  const views = ghViewCommentsWithoutJson(command);
  const piped = checkPiped(command);
  const where = typeof input.cwd === 'string' ? { cwd: input.cwd } : {};
  const truncated = truncatedDocGrep(command, where);
  const hashed = hashSubjectCommits(command, where);
  const masked = input.tool_input.run_in_background === true ? maskedBackgroundCheck(command) : [];
  if (!masked.length && !heredocs.length && !views.length && !piped.length && !truncated.length && !hashed.length) process.exit(0);
  const lines = [];
  if (heredocs.length) lines.push(
    `heredoc 的分隔字沒加引號（${heredocs.map(d => `<<${d.tag}`).join('、')}），內文又含反引號或 $(：bash 會把內文裡 Markdown 的行內碼當命令替換執行，`,
    '命令真的會跑、輸出換進內文，原本的文字不見（#444）。',
    "改用 <<'EOF'（分隔字加單引號，內文原樣不展開），或用 Write 工具寫檔，再用 --body-file 之類的參數讀它。",
  );
  if (views.length) lines.push(
    `\`${views[0]}\` 帶了 --comments 卻沒有 --json：非 tty 下只印 metadata 與留言，沒有 title、labels、body，會漏看正文（#428）。`,
    '改用 `gh issue view <n> --json number,title,body,labels,comments`（pr 同理，欄位換成 pr 有的）。',
  );
  if (piped.length) lines.push(
    `\`${piped[0]}\` 接了管線：exit code 是管線最後一個指令的（tail 一律 0），背景跑時輸出還可能是空的，結果行與 exit 都拿不到（#479）。`,
    '改成 `bin/check > <log> 2>&1; c=$?; tail -1 <log>; exit $c`，只讀 log 的最後一行；真要接管線先 `set -o pipefail`。',
  );
  if (masked.length) lines.push(
    `背景跑的 \`${masked[0]}\` 後面還接了別的指令：完成通知的 exit code 是最後一個指令的，檢查沒過也會寫成 exit code 0，看起來像通過（#1050）。`,
    '檢查後面什麼都不接最簡單：`bin/check > <log> 2>&1`，收到通知再讀 log；要接就緊接著存 exit code：`bin/check > <log> 2>&1; c=$?; tail -4 <log>; exit $c`。',
  );
  if (truncated.length) lines.push(
    `\`${truncated[0].command}\` 的結果接了截斷（cut -c／head -c／substr）：文件的條目是單行長條目，${truncated[0].line ? `${truncated[0].line} 的命中詞就在截斷處之後` : '命中的詞可能剛好在截斷處之後被切掉'}，看起來像沒有殘留（#571）。`,
    "改用 `node scripts/doc-excerpt.mjs '<regex>' <檔案或目錄>...`，它以命中處為中心截取前後文。",
    '它的目錄參數只搜 *.md：要查程式目錄就不要用它，改成拿掉截斷的 grep（`grep -l` 只列檔名，或把輸出導到檔案再讀）（#1016）。',
  );
  if (hashed.length) lines.push(
    `\`git commit\` 的訊息主旨以 # 開頭（\`${[...hashed[0].subject].slice(0, 40).join('')}\`）：commit-msg 檢查（與 git 的 strip cleanup）把 # 開頭的行當註解刪掉，`,
    '內文第一行頂上來當主旨，要等 pre-commit 跑完檢查子集才報 COMMIT_MSG_SECOND_LINE，提示的「加空行」也指錯方向（#636）。',
    '把 Issue 編號放在括號裡，例如 `Push gate（#395）：…`，主旨不要以 # 開頭。',
  );
  console.error(lines.join('\n'));
  process.exit(2);
}
