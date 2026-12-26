// 從一條 shell 指令找出它會寫入、搬移或刪除的路徑，以及 git commit／push。給 claude-hook-protected.mjs 用。
// 只看得懂常見寫法：引號、重導向、heredoc、變數、for、cd、子 shell、sh -c、xargs、find、直譯器的行內程式。不執行任何東西。
// 只讀的指令不算寫入；看不懂目標時寧可多報。引號不完整時丟 SyntaxError，由呼叫端退回較粗的判斷。
import { basename, resolve } from 'node:path';

/** 路徑裡不知道內容的一段。 */
export const ANY = '\u0001';
const MAX_DEPTH = 6;

// ── 切詞 ──
// 詞是一串片段：{ text }、{ name, fallback }（變數）、{ code }（指令替換）。
const OPERATORS = ['<<<', '&>>', '<<', '<>', '<&', '>>', '>|', '>!', '>&', '&>', '&&', '||', ';;', '|&', '<', '>', '|', '&', ';', '(', ')', '\n'];
const REDIRECTS = new Set(['<<<', '<<', '<>', '<&', '<', '>>', '>|', '>!', '>&', '&>', '&>>', '>']);
const textOf = word => word.map(part => part.text ?? '').join('');

function tokenize(source) {
  const tokens = [];
  const heredocs = [];
  let i = 0;
  let word = null;
  let unsure = false;
  const unclosed = () => { throw new SyntaxError('引號或括號沒有結束'); };
  const add = part => { word ??= []; const last = word.at(-1); if (part.text !== undefined && last?.text !== undefined) last.text += part.text; else word.push({ ...part }); };
  const flush = () => { if (word) tokens.push({ word }); word = null; };

  /** i 停在 << 之後：讀結束字。 */
  function delimiter() {
    const m = source.slice(i).match(/^(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|<>()'"\\])+)/);
    if (!m) unclosed();
    i += m[0].length;
    return { end: m[2].replace(/['"\\]/g, ''), strip: m[1] === '-', literal: /['"\\]/.test(m[2]) };
  }
  /** i 停在 heredoc 內文第一行；讀到結束字那行之後。 */
  function bodyUntil({ end, strip }) {
    const body = [];
    while (i < source.length) {
      const stop = source.indexOf('\n', i);
      const line = source.slice(i, stop < 0 ? source.length : stop);
      i = stop < 0 ? source.length : stop + 1;
      if ((strip ? line.replace(/^\t+/, '') : line) === end) break;
      body.push(line);
    }
    return body.join('\n');
  }
  /** i 停在開頭括號之後；回傳到對應右括號之前的內容。 */
  function balanced(open, close) {
    const from = i;
    const docs = [];
    for (let depth = 1; i < source.length; i += 1) {
      const c = source[i];
      if (c === '\\') i += 1;
      else if (open === '(' && c === '#' && /\s/.test(source[i - 1])) { while (i + 1 < source.length && source[i + 1] !== '\n') i += 1; }
      else if (open === '(' && source.startsWith('<<', i) && source[i + 2] !== '<') {
        // heredoc 的內文可以有單獨的引號與括號，整段跳過。
        i += 2;
        docs.push(delimiter());
        i -= 1;
      } else if (c === '\n' && docs.length) { i += 1; for (const doc of docs.splice(0)) bodyUntil(doc); i -= 1; }
      else if (c === "'") { i = source.indexOf("'", i + 1); if (i < 0) unclosed(); }
      else if (c === '"') { for (i += 1; source[i] !== '"'; i += 1) { if (i >= source.length) unclosed(); if (source[i] === '\\') i += 1; else if (source.startsWith('$(', i)) { i += 2; balanced('(', ')'); i -= 1; } } }
      else if (c === open) depth += 1;
      else if (c === close && (depth -= 1) === 0) { i += 1; return source.slice(from, i - 1); }
    }
    return unclosed();
  }
  /**
   * from 是 `((` 之後；確定是算式就把 i 移到 `))` 之後並回傳 true，否則 i 不動、照子 shell 解析（#1112）。
   * 括號藏在引號、跳脫、註解裡時 zsh 會當子 shell 執行，`((a); b)` 本來就是子 shell。
   */
  function arithmetic(from) {
    if (unsure) return false;
    const start = i;
    i = from;
    const inner = balanced('(', ')');
    if (source[i] === ')' && !/['"`\\\n]|(?:^|\s)#|\$\{[^{}]*[()]/.test(inner)) { i += 1; return true; }
    unsure = true; // 後面都不再試，維持線性；多解析一段算式只會多看到沒受保護的檔名
    i = start;
    return false;
  }
  /** i 停在 $ 或反引號；認得就讀完並回傳片段。 */
  function expansion() {
    if (source[i] === '`') {
      const from = i += 1;
      while (source[i] !== '`') { if (i >= source.length) unclosed(); i += source[i] === '\\' ? 2 : 1; }
      i += 1;
      return { code: source.slice(from, i - 1).replaceAll('\\`', '`') };
    }
    if (source.startsWith('$((', i)) {
      if (arithmetic(i + 3)) return { text: '0' };
      i += 2;
      add({ code: balanced('(', ')'), silent: true });
      return { text: '0' };
    }
    if (source.startsWith('$(', i)) { i += 2; return { code: balanced('(', ')') }; }
    if (source.startsWith('${', i)) {
      i += 2;
      const inner = balanced('{', '}');
      const m = inner.match(/^[!#]?(\w+|[@*#?])(?:\[[^\]]*\])?(?::?[-=+](.*))?/s);
      return { name: m?.[1] ?? '?', fallback: m?.[2] };
    }
    const m = source.slice(i, i + 200).match(/^\$(\w+|[@*#?$!-])/);
    if (!m) return null;
    i += m[0].length;
    return { name: m[1] };
  }
  /** 雙引號內或 heredoc 內文，讀到 end 為止。 */
  function interpolated(end) {
    for (; source[i] !== end; ) {
      if (i >= source.length) unclosed();
      if (source[i] === '\\' && /[$`"\\\n]/.test(source[i + 1] ?? '')) { if (source[i + 1] !== '\n') add({ text: source[i + 1] }); i += 2; continue; }
      const part = source[i] === '$' || source[i] === '`' ? expansion() : null;
      if (part) add(part); else { add({ text: source[i] }); i += 1; }
    }
    i += 1;
  }
  function readHeredocs() {
    for (const { token, ...doc } of heredocs.splice(0)) Object.assign(token, { body: bodyUntil(doc), literal: doc.literal });
  }

  while (i < source.length) {
    const c = source[i];
    if (c === '\\') { if (source[i + 1] !== '\n') add({ text: source[i + 1] ?? '' }); i += 2; continue; }
    if (c === "'") { const end = source.indexOf("'", i + 1); if (end < 0) unclosed(); add({ text: source.slice(i + 1, end) }); i = end + 1; continue; }
    if (c === '"') { i += 1; add({ text: '' }); interpolated('"'); continue; }
    if (source.startsWith("$'", i)) {
      let text = '';
      for (i += 2; source[i] !== "'"; i += 1) { if (i >= source.length) unclosed(); if (source[i] === '\\') { i += 1; text += { n: '\n', t: '\t' }[source[i]] ?? source[i]; } else text += source[i]; }
      i += 1; add({ text }); continue;
    }
    if (c === '$' || c === '`') { const part = expansion(); if (part) add(part); else { add({ text: c }); i += 1; } continue; }
    if (c === '#' && !word) { while (i < source.length && source[i] !== '\n') i += 1; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { flush(); i += 1; continue; }
    if (/[<>]/.test(c) && source[i + 1] === '(') { i += 2; add({ text: '/dev/fd/0' }); add({ code: balanced('(', ')'), silent: true }); continue; }
    if (source.startsWith('((', i) && !word && !tokens.at(-1)?.word && arithmetic(i + 2)) continue;
    const op = OPERATORS.find(item => source.startsWith(item, i));
    if (!op) { add({ text: c }); i += 1; continue; }
    // `2>`、`{fd}>`：緊貼著的檔案代號不是參數。
    if (REDIRECTS.has(op) && word && /^(?:\d+|\{\w+\})$/.test(textOf(word))) word = null;
    flush();
    i += op.length;
    const token = { op };
    tokens.push(token);
    if (op === '<<') heredocs.push({ token, ...delimiter() });
    else if (op === '\n') readHeredocs();
  }
  flush();
  return tokens;
}

// ── 指令的分類 ──
const RESERVED = new Set(['if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'esac', 'function', 'coproc', 'noglob']);
/** 後面接真正指令的前綴；值是會多吃一個參數的旗標。 */
const PREFIXES = { sudo: /^-[ugphCDRrT]$/, doas: /^-[uC]$/, env: /^-[uCS]$/, nohup: null, time: /^-[fo]$/, timeout: /^-[ks]$/, command: null, builtin: null, exec: /^-a$/, nice: /^-n$/, ionice: /^-[cnp]$/, stdbuf: /^-[ioe]$/, setsid: null, caffeinate: /^-[tw]$/, busybox: null, npx: /^-[pc]$/ };
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const INTERPRETERS = /^(?:python[\d.]*|node|nodejs|deno|bun|perl[\d.]*|ruby[\d.]*|php|osascript|tsx|ts-node)$/;
/** 參數裡的每個路徑都會被改。 */
const WRITE_ALL = new Set(['tee', 'sponge', 'rm', 'touch', 'truncate', 'chmod', 'chown', 'chgrp', 'shred', 'unlink', 'patch', 'ed', 'ex', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'zstd', 'black', 'isort', 'rustfmt', 'dos2unix', 'unix2dos', 'setfacl', 'trash', 'srm', 'mkfifo', 'fallocate']);
/** 最後一個參數（或 -t 的值）才是目的地。 */
const COPIES = new Set(['cp', 'gcp', 'install', 'rsync', 'scp', 'ditto', 'ln', 'link', 'mv', 'gmv', 'rename']);
const COPY_VALUE_FLAG = /^(?:-[mogS]|--(?:mode|owner|group|suffix|exclude|include|filter|rsh|files-from))$/;
/** 這些指令的 -o 不是輸出檔。 */
const NOT_OUTPUT = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ls', 'ps', 'ssh', 'set', 'setopt', 'find', 'test', '[', '[[', 'mount', 'jq', 'du', 'df', 'cut', 'diff', 'git', 'echo', 'printf', 'cat', 'scp', 'od', 'id', 'last']);
const INPLACE = { sed: /^-(?!-)[a-zA-Z]*i|^--in-place/, gsed: /^-(?!-)[a-zA-Z]*i|^--in-place/, perl: /^-(?!-)[a-zA-Z0]*i/, ruby: /^-(?!-)[a-zA-Z0]*i/, yq: /^-i|^--inplace/, 'clang-format': /^-i/, autopep8: /^-i|^--in-place/, gofmt: /^-w/, shfmt: /^-w/, prettier: /^(?:-w|--write)$/, deno: /^fmt$/ };
const GIT_WRITES = new Set(['apply', 'checkout', 'restore', 'rm', 'mv', 'update-index', 'checkout-index', 'merge-file', 'mergetool']);
const CODE_SHELLS = /\bsystem\b|subprocess|popen|shell script|\bexec|spawn|child_process|`/i;
/** 程式碼裡會寫檔的跡象；單純印到畫面的先拿掉。 */
const PRINTS = /\b(?:process\.|sys\.)?(?:stdout|stderr)(?:\.buffer)?\.write/g;
const CODE_WRITES = /write|\bopen\w*\(.*?,\s*(?:mode\s*=\s*)?['"][rbt]*[wax+]|['"]\s*\+?>|unlink|rename|\bos\.(?:replace|remove|system|exec|spawn|popen|link|chmod|truncate|mkfifo)|\bremove(?:Sync|_file|dirs)?\(|\brm(?:Sync|tree|_rf|_f|_r)?\(|\brm\s|shutil|FileUtils|copyFile|cpSync|copy_file|\bcp\(|truncate|appendFile|append_text|chmod|touch|symlink|link(?:Sync|_to)?\(|File\.(?:delete|open\([^)]*['"][wa])|child_process|execSync|execFile|spawn|subprocess|\bsystem\b|popen|`[^`]*\s>|inplace|\$\^I|put_contents|\bcp\s|\bmv\s|\btee\s|sed\s+-i/is;

/**
 * 回傳 { writes: [{ path, dir, tree }], git: [{ action, dir, adds }] }。path 可能含 ANY 與 glob；dir 是當時的目錄，不知道時是 null；
 * tree 表示整個資料夾都受影響；root 表示目標剛好是整個 repo 時不算（刪掉一個 worktree、對整個 repo 跑格式化），由 commit 的差異檢查。top(dir) 是 repo 根；read(path) 讀腳本內容，在 repo 裡時回 null，讀不到時回 undefined。
 */
export function shellWrites(command, { cwd, env = {}, read = () => undefined, isDir = () => false, top = () => undefined }) {
  const writes = [];
  const git = [];
  const vars = new Map();
  /** 這條指令自己寫出來的檔案內容（`cat > /tmp/x.py <<EOF`），接著執行它時用。 */
  const created = new Map();
  /** 不知道目標時的候選：整條指令出現過的參數。 */
  const mentioned = new Set();
  /** 由 read 之類讀進來的變數名稱。 */
  const fed = new Set();
  let adds = false;

  function run(source, startDir, depth) {
    if (depth > MAX_DEPTH) throw new SyntaxError('巢狀太深');
    const tokens = tokenize(source);
    let dir = startDir;
    let previous = startDir;
    const stack = [];
    let simple = { words: [], redirects: [] };
    let upstream = null;

    /** 一個詞可能的值。 */
    function values(word, seen = 0) {
      let results = [''];
      for (const part of word) {
        let options;
        if (part.text !== undefined) options = [part.text];
        else if (part.silent) options = [''];
        else if (part.code !== undefined) options = codeValues(part.code);
        else {
          const known = vars.get(part.name) ?? (part.name === 'PWD' && dir ? [dir] : env[part.name] !== undefined && /^[A-Za-z_]\w*$/.test(part.name) ? [env[part.name]] : undefined);
          options = [...(known ?? []), ...(part.fallback ? [part.fallback] : [])];
          // 參數、read 與 xargs 的值來自同一條指令的別處；其他沒設過的變數完全不知道。
          if (!options.length) options = fed.has(part.name) || /^(?:\d+|[@*]|\u0000)$/.test(part.name) ? [...(results.some(value => value.includes('/')) ? [] : mentioned), ANY] : [ANY];
        }
        results = results.flatMap(head => options.map(tail => head + tail)).slice(0, 400);
      }
      return [...new Set(results.flatMap(value => (seen ? [value] : braces(value))))];
    }
    /** 指令替換的輸出：mktemp 是暫存檔，git rev-parse 是 repo 根，其他用它的參數當候選。 */
    function codeValues(code) {
      if (/^\s*mktemp\b/.test(code)) return ['/tmp/mktemp'];
      if (/^\s*pwd\s*$/.test(code)) return [dir ?? ANY];
      if (/^\s*git\s+rev-parse\s+--show-toplevel\s*$/.test(code)) return [(dir && top(dir)) ?? ANY];
      return [...code.split(/[\s'"`;&|<>()]+/).filter(Boolean), ANY];
    }
    /** 只有一種可能時的值；不確定時是 ANY。 */
    const sure = word => { const all = values(word); return all.length === 1 ? all[0] : ANY; };
    const one = word => values(word)[0] ?? '';
    /** 當成程式碼再解析的字：解不開的變數與指令替換照原文留著。 */
    const raw = word => word.map(part => part.text ?? (part.code !== undefined ? `$(${part.code})` : vars.get(part.name)?.[0] ?? env[part.name] ?? (part.name === '\u0000' ? '$@' : `\${${part.name}}`))).join('');
    const write = (word, options = {}) => {
      const paths = typeof word === 'string' ? [word] : values(word);
      // 候選是從別的指令的參數猜的：`$(ls .github)` 的 .github 代表它底下的檔案。
      const guess = paths.some(path => path.includes(ANY)) ? { tree: true, root: true } : {};
      for (const path of paths) if (path) writes.push({ path, dir, tree: false, ...guess, ...options });
    };

    const home = path => path.replace(/^~(?=\/|$)/, env.HOME ?? '~');
    /** 相對於 from 的完整路徑；有不知道的部分時 null。 */
    const at = (from, path) => (path.includes(ANY) || (from === null && !path.startsWith('/')) ? null : resolve(from ?? '/', home(path)));

    function subs(word) { for (const part of word) if (part.code !== undefined) run(part.code, dir, depth + 1); }

    function finish(op) {
      const { words, redirects } = simple;
      simple = { words: [], redirects: [] };
      for (const { word } of redirects) if (word) subs(word);
      for (const word of words) subs(word);
      const assigned = [];
      while (words.length) {
        const head = textOf(words[0]);
        const m = words[0][0]?.text?.match(/^(\w+)\+?=/);
        if (m) { assigned.push([m[1], words.shift()]); continue; }
        if (words[0].length === 1 && RESERVED.has(head)) { words.shift(); continue; }
        break;
      }
      for (const [name, word] of assigned) {
        const rest = [{ text: word[0].text.replace(/^\w+\+?=\(?/, '') }, ...word.slice(1)];
        vars.set(name, [...(vars.get(name) ?? []), ...values(rest)]);
      }
      const doc = redirects.find(item => item.body !== undefined);
      let body = doc?.body;
      if (doc && !doc.literal) {
        const word = tokenize(`"${body.replace(/\\[\s\S]|"/g, text => (text === '"' ? '\\"' : text))}"`)[0].word;
        subs(word);
        body = raw(word);
      }
      const targets = redirects.filter(({ op: kind }) => ['>', '>>', '>|', '>!', '&>', '&>>', '<>'].includes(kind) || kind === '>&').filter(({ op: kind, word }) => word && !(kind === '>&' && /^(?:\d+|-)$/.test(textOf(word))));
      for (const { word } of targets) write(word);
      const args = words;
      if (args.length) invoke(args, { body, here: redirects.find(({ op: kind }) => kind === '<<<')?.word, targets, upstream });
      upstream = op === '|' || op === '|&' ? { args, body, upstream } : null;
    }

    function invoke(args, io) {
      let name = basename(one(args[0]));
      let list = args.slice(1);
      // sudo、env、timeout 之類的前綴後面才是真正的指令。
      while (name in PREFIXES && list.length) {
        const takes = PREFIXES[name];
        let positional = name === 'timeout' ? 1 : 0;
        while (list.length) {
          const text = textOf(list[0]);
          if (takes?.test(text)) { list = list.slice(2); continue; }
          if (/^-/.test(text)) { list = list.slice(1); continue; }
          if (/^\w+=/.test(text)) { list = list.slice(1); continue; }
          if (positional > 0) { positional -= 1; list = list.slice(1); continue; }
          break;
        }
        if (!list.length) return;
        name = basename(one(list[0]));
        args = list;
        list = list.slice(1);
      }
      const flags = list.map(textOf);
      const plain = list.filter((word, at) => !/^-./.test(flags[at]) || word[0]?.text === undefined);
      const flagged = pattern => flags.some(flag => pattern.test(flag));
      const script = one(args[0]);

      if (name === 'cd' || name === 'pushd') {
        const next = flags[0] === '-' ? previous : plain[0] ? at(dir, sure(plain[0])) : env.HOME ?? '/';
        if (name === 'pushd') stack.push(dir);
        previous = dir; dir = next;
        return;
      }
      if (name === 'popd') { previous = dir; dir = stack.pop() ?? startDir; return; }
      if (['export', 'declare', 'local', 'readonly', 'typeset'].includes(name)) {
        for (const word of list) { const m = word[0]?.text?.match(/^(\w+)=/); if (m) vars.set(m[1], [...(vars.get(m[1]) ?? []), ...values([{ text: word[0].text.slice(m[0].length) }, ...word.slice(1)])]); }
        return;
      }
      if (['read', 'mapfile', 'readarray'].includes(name)) { for (const word of plain) fed.add(textOf(word)); return; }
      if (name === 'for' || name === 'select') { if (flags[1] === 'in') vars.set(flags[0], list.slice(2).flatMap(word => values(word))); return; }
      if (name === 'trap') { if (list.length > 1) run(raw(list[0]), dir, depth + 1); return; }
      if (/^(?:uv|poetry|pipenv|pnpm|yarn|npm|bun)$/.test(name) && /^(?:run|exec|dlx|x)$/.test(flags[0])) { const rest = list.slice(flags[1] === '--' ? 2 : 1); if (rest.length) invoke(rest, io); return; }
      if (name === 'eval') { run(list.map(raw).join(' '), dir, depth + 1); return; }

      // 執行的腳本不是寫入目標；其他參數記下來，變數解不開時當候選。
      const runs = INTERPRETERS.test(name) || SHELLS.has(name) || name === 'source' || name === '.';
      for (const word of runs ? plain.slice(1) : list) for (const value of word.every(part => part.text !== undefined) ? braces(textOf(word)) : []) if (value) mentioned.add(value);

      // 內容寫進檔案、等一下又執行它：記住內容。
      if (io.body !== undefined) for (const word of [...io.targets.map(({ word }) => word), ...(name === 'tee' ? plain : [])]) created.set(at(dir, one(word)), io.body);

      if (SHELLS.has(name) || name === 'su') {
        const c = flags.findIndex(flag => /^-[a-zA-Z]*c$/.test(flag));
        if (c >= 0 && list[c + 1]) { for (const item of list.slice(c + 2)) for (const value of values(item)) mentioned.add(value); run(raw(list[c + 1]), dir, depth + 1); return; }
        if (plain.length && !flagged(/^-[a-zA-Z]*s$/)) { external(plain[0], plain.slice(1), 'sh'); return; }
        const code = stdin(io);
        if (code) run(code, dir, depth + 1);
        return;
      }
      if (name === 'source' || name === '.') { if (plain[0]) external(plain[0], plain.slice(1), 'sh'); return; }
      if (INPLACE[name] && flagged(INPLACE[name])) { for (const word of list) write(word, { tree: true, root: true }); return; }
      if (INTERPRETERS.test(name)) {
        const module = /^python/.test(name) ? flags.indexOf('-m') : -1;
        if (module >= 0 && list[module + 1]) { invoke(list.slice(module + 1), io); return; }
        const e = flags.findIndex(flag => (name === 'php' ? /^-r$/ : /^(?:-[a-zA-Z0]*[ceEp]|--eval|--print|eval)$/).test(flag));
        if (e >= 0 && list[e + 1]) { inline(raw(list[e + 1]), list.slice(e + 2)); return; }
        const eq = flags.findIndex(flag => /^--(?:eval|print)=/.test(flag));
        if (eq >= 0) { inline(raw(list[eq]), list.slice(eq + 1)); return; }
        const file = plain.find(word => !['-', 'run'].includes(textOf(word)));
        if (file && !flags.includes('-')) { external(file, plain.slice(plain.indexOf(file) + 1), 'code'); return; }
        const code = stdin(io);
        if (code) inline(code, plain.filter(word => textOf(word) !== '-'));
        return;
      }
      if (script.includes('/') && external(args[0], list, null)) return;
      if (name === 'xargs' || name === 'parallel') {
        // 參數從前一個指令來：前面提過的都當候選。
        for (const value of stdin(io).split(/[\s'"]+/)) if (value) mentioned.add(value);
        let from = 0;
        let slot = null;
        for (; from < list.length && /^-/.test(flags[from]); from += 1) {
          const m = flags[from].match(/^-[IJ](.*)$/);
          if (m) slot = m[1] || flags[from += 1];
          else if (/^-[nPLsdEa]$/.test(flags[from])) from += 1;
        }
        const before = writes.length;
        const input = [{ name: '\u0000' }];
        const inner = list.slice(from);
        if (inner.length) invoke(slot ? inner.map(word => word.flatMap(part => (part.text?.includes(slot) ? part.text.split(slot).flatMap((text, k) => [...(k ? input : []), ...(text ? [{ text }] : [])]) : [part]))) : [...inner, input], { targets: [] });
        for (const item of writes.slice(before)) item.tree = true;
        return;
      }
      if (name === 'find' || name === 'fd') {
        const exec = flags.findIndex(flag => /^(?:-exec|-execdir|-ok|-okdir|-x|-X)$/.test(flag));
        const roots = [];
        for (const word of list) { if (/^[-(!]/.test(textOf(word))) break; roots.push(word); }
        const filter = flags.findIndex(flag => /^-i?(?:name|path|wholename)$/.test(flag));
        const names = filter >= 0 ? values(list[filter + 1]) : [''];
        // 樣式可能在任何一層，所以各接一次「中間還有幾層」。
        const found = (roots.length ? roots.flatMap(word => values(word)) : ['.']).flatMap(root => names.map(item => (item ? `${root}/${ANY}${item.split('/').at(-1)}` : root)));
        const hit = () => { for (const path of found) writes.push({ path, dir, tree: true }); };
        if (flags.includes('-delete') || flagged(/^-fprint/)) hit();
        if (exec >= 0) {
          const before = writes.length;
          invoke(list.slice(exec + 1).filter(word => ![';', '+'].includes(textOf(word))).map(word => (textOf(word) === '{}' ? [{ text: '\u0003' }] : word)), { targets: [] });
          const inner = writes.splice(before);
          writes.push(...inner.filter(({ path }) => !path.includes('\u0003')));
          if (inner.some(({ path }) => path.startsWith('\u0003') || path === ANY)) hit();
        }
        return;
      }
      if (name === 'git') { gitCommand(list); return; }
      if (name === 'dd') { for (const word of list) if (/^of=/.test(textOf(word))) write(values(word)[0].slice(3)); return; }
      if (/^g?awk$|^mawk$|^nawk$/.test(name)) {
        if (flagged(/^inplace$/)) for (const word of list) write(word);
        for (const word of list) for (const [, path] of one(word).matchAll(/>>?\s*"([^"]+)"/g)) write(path);
        return;
      }
      if (name === 'sed' || name === 'gsed') { for (const word of list) for (const [, path] of one(word).matchAll(/(?:^|[\s;/}\dgI])w\s+([^\s;}]+)/g)) write(path); return; }
      if (name === 'tar' || name === 'bsdtar') {
        const extracts = /^-?[a-zA-Z]*x/.test(flags[0] ?? '') || flagged(/^--(?:extract|get)$/);
        const c = flags.findIndex(flag => /^(?:-C|--directory)$/.test(flag));
        if (extracts) { if (c >= 0) write(list[c + 1], { tree: true, root: true }); } else { const f = flags.findIndex(flag => /^-?[a-zA-Z]*f$/.test(flag)); if (f >= 0 && !/^-?[a-zA-Z]*t/.test(flags[f]) && list[f + 1]) write(list[f + 1]); }
        return;
      }
      if (name === 'unzip') { const d = flags.indexOf('-d'); if (d >= 0) write(list[d + 1], { tree: true, root: true }); return; }
      if (COPIES.has(name)) { copy(name, list, flags); return; }
      if (WRITE_ALL.has(name)) {
        if (['black', 'isort', 'rustfmt'].includes(name) && flagged(/^--(?:check|diff)/)) return;
        if (/^(?:gzip|gunzip|bzip2|bunzip2|xz|unxz|zstd)$/.test(name) && flagged(/^-[a-z]*[clt]|^--(?:stdout|list|test)/)) return;
        const tree = name === 'rm' || name === 'trash' || name === 'srm' || flagged(/^-[a-zA-Z]*R|^--recursive/);
        for (const word of plain) write(word, { tree, root: name !== 'chmod' });
        return;
      }
      if (flagged(/^--(?:write|fix|in-?place)$/)) { for (const word of plain) write(word, { tree: true, root: true }); return; }
      if (NOT_OUTPUT.has(name)) return;
      output(list, flags, name);
    }

    /** 輸出檔旗標：-o 檔、--output 檔、--output=檔；wget 另有 -O、-P。 */
    function output(list, flags, name) {
      flags.forEach((flag, at) => {
        const m = flag.match(/^--(?:output|out|output-file|output-document|outfile|directory-prefix|output-dir|log-file)(=(.*))?$/s);
        if (m?.[1]) write(values(list[at])[0].replace(/^[^=]*=/, ''));
        else if ((m || /^-[a-zA-Z]*o$/.test(flag) || (name === 'wget' && /^-[a-zA-Z]*[OP]$/.test(flag))) && list[at + 1]) write(list[at + 1]);
        else if (/^-o[^-]/.test(flag) && /[/.]/.test(flag)) write(flag.slice(2));
      });
    }

    function copy(name, list, flags) {
      const paths = [];
      let target = null;
      for (let at = 0; at < list.length; at += 1) {
        const flag = flags[at];
        if (/^(?:-t|--target-directory)$/.test(flag)) { target = list[at += 1]; continue; }
        if (/^--target-directory=/.test(flag)) { target = [{ text: flag.replace(/^[^=]*=/, '') }]; continue; }
        if (COPY_VALUE_FLAG.test(flag)) { at += 1; continue; }
        if (/^-./.test(flag) && list[at][0].text !== undefined) continue;
        paths.push(list[at]);
      }
      const moves = name === 'mv' || name === 'gmv' || name === 'rename' || flags.includes('--remove-source-files');
      // ln 只寫一個參數時，連結放在目前目錄。
      const into = target ?? (paths.length > 1 ? paths.pop() : name === 'ln' ? [{ text: '.' }] : null);
      if (moves) for (const word of paths) write(word, { tree: true });
      if (name === 'rename') { if (into) write(into, { tree: true }); return; }
      if (!into) return;
      for (const to of values(into)) {
        const folder = target !== null || paths.length > 1 || to.endsWith('/') || ['.', '..'].includes(to) || (dir !== null && isDir(resolve(dir, home(to))));
        if (!folder) { writes.push({ path: to, dir, tree: false }); continue; }
        // `cp -r 來源/ 目的地`、rsync 的結尾斜線：內容直接放進目的地。
        for (const from of paths.flatMap(word => values(word))) writes.push({ path: `${to}/${from.endsWith('/') && name === 'rsync' ? '.' : basename(from)}`, dir, tree: true });
      }
      if (name === 'rsync' && flags.some(flag => flag.startsWith('--delete'))) write(into, { tree: true });
    }

    function gitCommand(list) {
      let where = dir;
      let k = 0;
      for (; k < list.length; k += 1) {
        const flag = textOf(list[k]);
        if (flag === '-C') where = at(where, sure(list[k += 1] ?? [])); else if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(flag)) k += 1;
        else if (!flag.startsWith('-')) break;
      }
      const action = textOf(list[k] ?? []);
      const rest = list.slice(k + 1);
      const flags = rest.map(textOf);
      if (action === 'add' || action === 'stage') adds = true;
      if (action === 'commit' || action === 'push') { git.push({ action, dir: where }); return; }
      flags.forEach((flag, index) => { if (/^--output(?:=|$)/.test(flag)) write(flag.includes('=') ? values(rest[index])[0].replace(/^[^=]*=/, '') : rest[index + 1] ?? '', { dir: where }); });
      if (action === 'archive') { const o = flags.findIndex(flag => flag === '-o'); if (o >= 0) write(rest[o + 1], { dir: where }); return; }
      if (!GIT_WRITES.has(action) || (action === 'apply' && flags.some(flag => ['--check', '--stat', '--numstat', '--summary'].includes(flag)))) return;
      // 換分支或還原整個目錄不指定保護檔案；實際內容由 commit 的差異檢查。
      for (const word of rest) if (!/^-/.test(textOf(word)) || word[0]?.text === undefined) for (const path of values(word)) if (!(['checkout', 'restore'].includes(action) && /^(?:\.|:\/)$/.test(path))) writes.push({ path, dir: where, tree: true });
    }

    /** 沒有給腳本時從 stdin 讀的程式：heredoc、<<<，或前一個指令印出來的字。 */
    function stdin({ body, here, upstream: from }) {
      if (body !== undefined) return body;
      if (here) return raw(here);
      if (!from) return '';
      return from.body ?? (['echo', 'printf'].includes(textOf(from.args[0] ?? [])) ? from.args.slice(1).filter(word => !/^-\w$/.test(textOf(word))).map(raw).join('\n').replaceAll('\\n', '\n') : '');
    }
    /** 行內程式：有寫檔跡象時，裡面提到的路徑都當目標。 */
    function inline(code, args) {
      if (!CODE_WRITES.test(code.replace(PRINTS, ''))) return;
      const strings = [...code.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g)].map(([, , text]) => text.replace(/^\+?[<>]+\s*/, ''));
      // 會再執行 shell 的才看字串中間的字；不然在別的檔案裡提到保護路徑也會被擋。
      const names = !CODE_SHELLS.test(code) ? [] : code.match(/[^\s'"`;&|<>()=,[\]{}]+\/[^\s'"`;&|<>()=,[\]{}]*/g) ?? [];
      // os.path.join('.github', 'x')：相鄰字串也接起來看。
      const joined = [...code.matchAll(/(?:join|resolve)\(([^)]*)\)/g)].map(([, inside]) => [...inside.matchAll(/(['"`])(.*?)\1/g)].map(([, , text]) => text).join('/'));
      for (const path of new Set([...strings, ...names, ...joined])) if (path && !/\s/.test(path)) writes.push({ path, dir, tree: true });
      for (const word of args) write(word, { tree: true });
    }
    /** 執行檔案裡的程式。repo 裡的腳本放行；外面的看內容，讀不到內容時看參數。kind 是 null 時是直接執行，不是腳本就回 false。 */
    function external(word, args, kind) {
      const path = one(word);
      const full = at(dir, path);
      const text = full === null ? undefined : created.get(full) ?? read(full);
      if (text === null) return kind !== null;
      if (kind === null && !(created.has(full) || text?.startsWith('#!'))) return false;
      if (text === undefined) { for (const item of args) write(item); return true; }
      const shell = kind === 'sh' || (kind === null && !/^#!.*(?:python|node|perl|ruby)/.test(text));
      if (!shell) { inline(text, args); return true; }
      for (const item of args) for (const value of values(item)) mentioned.add(value);
      run(text, dir, depth + 1);
      return true;
    }

    const parents = [];
    for (let at = 0; at < tokens.length; at += 1) {
      const { word, op, body, literal } = tokens[at];
      if (word) {
        simple.words.push(word);
        // [[ a > b ]] 裡的 > 是比較，不是重導向。
        if (simple.words.length === 1 && textOf(word) === '[[') { while (at + 1 < tokens.length && textOf(tokens[at + 1].word ?? []) !== ']]') at += 1; }
        continue;
      }
      if (REDIRECTS.has(op)) {
        const next = body === undefined && !op.startsWith('<<') || op === '<<<' ? tokens[at + 1]?.word : undefined;
        if (next) at += 1;
        simple.redirects.push({ op, word: next, body, literal });
        continue;
      }
      if (op === '(') {
        // 陣列 a=(…)：內容當成它的值。
        const array = simple.words.at(-1)?.at(-1)?.text?.match(/(\w+)\+?=$/);
        if (array) {
          const items = [];
          while (at + 1 < tokens.length && tokens[at + 1].op !== ')') { at += 1; if (tokens[at].word) items.push(...values(tokens[at].word)); }
          at += 1; simple.words.pop();
          vars.set(array[1], [...(vars.get(array[1]) ?? []), ...items]);
          continue;
        }
        finish(op); parents.push(dir); continue;
      }
      finish(op);
      if (op === ')' && parents.length) {
        dir = parents.pop();
      }
    }
    finish(null);
  }

  // 先看一遍收集出現過的參數：變數解不開時，候選可能寫在後面。
  run(command, cwd, 0);
  writes.length = 0; git.length = 0;
  vars.clear();
  run(command, cwd, 0);
  return { writes, git: git.map(item => ({ ...item, adds })) };
}

/** `{a,b}` 展開；沒有就原樣。 */
function braces(text) {
  const m = text.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s);
  return m ? m[2].split(',').flatMap(item => braces(`${m[1]}${item}${m[3]}`)).slice(0, 200) : [text];
}
