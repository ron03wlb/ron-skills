// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// claude-hook-git-bypass.mjs 與 claude-hook-zsh-equals.mjs 是一組（ron-skills #963，investing#991）：
// 未加引號的 here-doc 本文有反引號（#498）原本由 zsh-equals 攔，#939 搬到 git-bypass 的 heredocBacktickReason，zsh-equals 的測試反過來斷言放行。
// 兩份範本各自的測試只看自己，investing 6769ac16 只退回 git-bypass 時兩支都 exit 0，五個 hook 測試與 check_template_copies 仍全綠。
// 這裡放同一批 #498 寫法與「各送進兩支 hook」的跑法，heredoc-hook-pair.test.mjs 斷言每條至少一支 exit 2。
// 兩支 hook 以下面的 URL 引用，`copy-templates.mjs <repo> heredoc-hook-pair` 會連同兩支 hook 與合測一起帶入：兩份副本必須一起同步、一起退回。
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
];

/** 兩支 hook 都要放行的對照：[說明, Bash 指令]。 */
export const ALLOWED = [
  ['分隔字加引號', "cat <<'EOF'\nsee `x`\nEOF\necho ok"],
  ['本文沒有反引號', 'cat <<EOF\nplain text\nEOF\necho ok'],
];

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
