// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// Bash hook 共用的引號比對（#360）：雙引號裡的 `$( … )` 與反引號是新的命令替換，引號狀態重設，裡面的 `"` 不是外層雙引號的結尾。
// claude-hook-zsh-equals 與 claude-hook-main-checkout 都用它找雙引號字串的結尾：
// 先前兩支各自找下一個 `"`，`echo "PR: $(jq -r '[.[]|"\(.name)=\(.bucket)"]' …)"` 與 `echo "x $(gh api "/x?created=>=1" …)"`
// 都被切錯，`=\(.bucket)` 當成 EQUALS 字、`>=1` 當成重導向（#324 第 3 項、#330 第 5 項）。
// 只比對結構，不展開任何東西；沒有閉合時回傳字串長度（呼叫端照原本的未閉合處理）。

/**
 * 雙引號字串的結尾。
 * @param {string} command
 * @param {number} start `"` 的位置
 * @returns {{end: number, commands: string[]}} end 是閉合 `"` 的位置（未閉合時為 command.length）；
 *   commands 是直接出現在這段雙引號裡的命令替換內容（`$( … )` 與反引號，不含確定是算式的 `$(( … ))`），依出現順序
 */
export function doubleQuoteEnd(command, start) {
  const commands = [];
  let i = start + 1;
  while (i < command.length && command[i] !== '"') {
    if (command[i] === '\\') { i += 2; continue; }
    if (command[i] === '$' && command[i + 1] === '(') {
      const end = substitutionEnd(command, i);
      if (command[i + 2] !== '(' || !isArithmetic(command, i + 3, substitutionEnd(command, i + 1))) commands.push(command.slice(i + 2, end));
      i = end + 1;
      continue;
    }
    if (command[i] === '`') {
      const end = backtickEnd(command, i);
      commands.push(command.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return { end: Math.min(i, command.length), commands };
}

/**
 * `$( … )` 或 `$(( … ))` 的閉合 `)` 位置：裡面依單引號、雙引號（遞迴）、反引號與跳脫規則略過，括號計層數。
 * @param {string} command
 * @param {number} start `$` 的位置
 * @returns {number} 閉合 `)` 的位置（未閉合時為 command.length）
 */
export function substitutionEnd(command, start) {
  let depth = 0;
  for (let i = start + 1; i < command.length; i += 1) {
    const c = command[i];
    if (c === '\\') i += 1;
    else if (c === "'") { const end = command.indexOf("'", i + 1); i = end < 0 ? command.length : end; }
    else if (c === '"') i = doubleQuoteEnd(command, i).end;
    else if (c === '`') i = backtickEnd(command, i);
    else if (c === '(') depth += 1;
    else if (c === ')' && --depth === 0) return i;
  }
  return command.length;
}

/**
 * `(( … ))`、`$(( … ))` 的內容確定是算式（#1112）。zsh 只在括號數得成對時才當算式，否則整段改當子 shell 執行，
 * `((echo '(' > new.md))` 真的會寫檔；bash 遇到註解與 `${ … }` 裡的括號也一樣。引號、跳脫、反引號、`${ … }` 裡的括號不成對，
 * 或有註解、heredoc 時判斷不了，回傳 false，呼叫端照子 shell 解析。`$( … )` 兩種 shell 都自己配對，不看裡面。
 * @param {string} command
 * @param {number} from 內容的開頭（第二個 `(` 之後）
 * @param {number} end 內容的結尾（第二個 `(` 的閉合位置）；下一個字不是 `)` 就是巢狀子 shell
 */
export function isArithmetic(command, from, end) {
  if (command[end + 1] !== ')') return false;
  for (let i = from; i < end; i += 1) {
    const c = command[i];
    let close = -1;
    if (c === '\\') close = i + 1;
    else if (c === "'") close = command.indexOf("'", i + 1);
    else if (c === '"') close = doubleQuoteEnd(command, i).end;
    else if (c === '`') close = backtickEnd(command, i);
    else if (c === '$' && command[i + 1] === '(') { i = substitutionEnd(command, i); continue; }
    else if (c === '$' && command[i + 1] === '{') close = command.indexOf('}', i);
    else if (c === '#' && /[\s;&|(]/.test(command[i - 1])) return false;
    else if (c === '<' && command[i + 1] === '<' && command.slice(i, end).includes('\n')) return false;
    if (close < 0) { if (c === '$' && command[i + 1] === '{') return false; continue; }
    if (close >= end || !pairedParens(command, i, close)) return false;
    i = close;
  }
  return true;
}

/** command[from..to] 裡的括號成對（不看 `$( … )`）。 */
function pairedParens(command, from, to) {
  let depth = 0;
  for (let i = from; i <= to; i += 1) {
    if (command[from] !== "'" && command[i] === '$' && command[i + 1] === '(') i = substitutionEnd(command, i);
    else if (command[i] === '(') depth += 1;
    else if (command[i] === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

/** 反引號命令替換的閉合反引號位置（未閉合時為 command.length）。 */
function backtickEnd(command, start) {
  let i = start + 1;
  while (i < command.length && command[i] !== '`') i += command[i] === '\\' ? 2 : 1;
  return Math.min(i, command.length);
}
