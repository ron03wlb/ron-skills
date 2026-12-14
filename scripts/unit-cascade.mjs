#!/usr/bin/env node
// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 單位層級 Cascade 的開關（ADR 0005，retro-collect SKILL 的 Implement 步驟、ADAPTER.md 的 Pilot **Unit cascade** 條目；issue-run worker 不讀它）。
// 用法：node scripts/unit-cascade.mjs
//       node scripts/unit-cascade.mjs record <ref> <unit> accepted|escalated [<原因>...]
//   讀主 checkout（`git worktree list` 的第一個）的 adapter：`docs/agents/issue-run.md` 的 Pilot 段與它連到的檔
//   （同 pilot-probe.mjs 的 pilotFiles，也就是 pilot-handoff.mjs 讀 `Coordinator model:` 的來源）。
//   宣告 `Unit cascade: on`（寫在行首或 `- **Unit cascade.** ` 條目開頭，可包在反引號裡，開頭的反引號沒收尾就不合法；句中提到的不算）印 `UNIT_CASCADE on`；沒宣告或宣告 `off` 印 `UNIT_CASCADE off`。
//   其他值在 stderr 印 `WARN unit-cascade-invalid <值>`、宣告了不同的值印 `WARN unit-cascade-conflict <值…>`，都照關著印 `UNIT_CASCADE off`。
// record：judge 對一個單位下結論後記一行（試行評估用），附加到主 checkout 的 `.scratch/unit-cascade/results.md`（不 commit；worktree 落地後會刪，所以不寫在 worktree）：
//   `<time>   <ref>   <unit>   <accepted|escalated>   <原因>`，欄位以三個空白分隔、時間是帶時區的 ISO 8601、只附加（同 PILOT-STORE.md 的行格式慣例）。
//   <ref> 是 Issue 編號（不帶 `#`，shell 會把它當註解）或 retro-collect 的 `retro-<key>`；<unit> 是單位的短名；兩者都不含空白。
//   accepted：子代理（`model: sonnet`）寫的通過 judge；escalated：沒過，judge 自己重做，<原因> 寫哪一項沒過。沒給原因時記 `-`。
//   印 `UNIT_RESULT <ref> <unit> <accepted|escalated>`。開關是關是開都能記：開關只決定要不要走 Cascade。
// exit：0 完成；1 不在 git repo；2 用法錯誤（不寫檔）。
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { now, usage } from './lib/pilot-store.mjs';
import { ADAPTER, pilotFiles, pilotSection } from './pilot-probe.mjs';

const USAGE = '用法：node scripts/unit-cascade.mjs | record <ref> <unit> accepted|escalated [<原因>...]（<ref>、<unit> 不含空白；原因不含換行或連續三個空白）';
/** 單位結果紀錄，相對於主 checkout。 */
export const RESULTS = '.scratch/unit-cascade/results.md';

/**
 * adapter 文字裡的 `Unit cascade: <值>` 宣告：只認行首（可先縮排、可包反引號）或 `- **Unit cascade.** ` 條目開頭的，
 * 其他條目的說明文字提到它不算（review 4：`Add \`Unit cascade: on\` after …` 不能把開關打開）。
 * 沒宣告或 `off` 時 `{ on: false }`，`on` 時 `{ on: true }`；
 * 值包在反引號裡時是反引號之間的整段（`on off` 是一個不合法的值，不是 on），整行包在反引號裡時是到收尾反引號為止的整段，沒包時取到第一個空白或反引號為止；
 * 開頭有反引號卻沒有收尾反引號時，整段原文（`` `Unit cascade: on off ``）就是值，一律不合法；
 * 其他值或宣告了不同的值時 `{ on: false, warn }`：宣告寫錯就照關著跑，不擋工作。
 */
export function declaredCascade(text) {
  const values = [...new Set([...String(text ?? '').matchAll(/^[ \t]*(?:- \*\*Unit cascade\.\*\*[ \t]+)?(?:`Unit cascade:[ \t]*([^`\n]*)`|(`Unit cascade:[^`\n]*)$|Unit cascade:[ \t]*(?:`([^`\n]*)`|([^\s`]*)))/gm)].map(match => match[1]?.trim() ?? match[2]?.trim() ?? match[3] ?? match[4]))];
  if (!values.length) return { on: false };
  if (values.length > 1) return { on: false, warn: `unit-cascade-conflict ${values.map(value => value || '(空白)').join(' ')}` };
  if (values[0] === 'on' || values[0] === 'off') return { on: values[0] === 'on' };
  return { on: false, warn: `unit-cascade-invalid ${values[0] || '(空白)'}` };
}

/** 主 checkout 的 adapter 的 Pilot 段與它連到的檔宣告的開關（declaredCascade）；檔案不在就當沒宣告。 */
export function unitCascade(main) {
  const read = file => (existsSync(join(main, file)) ? readFileSync(join(main, file), 'utf8') : '');
  const adapter = read(ADAPTER);
  return declaredCascade([pilotSection(adapter), ...pilotFiles(adapter).map(read)].join('\n'));
}

/** 本 repo 的主 checkout：`git worktree list` 的第一個，從任何 worktree 呼叫都指回同一處。 */
function mainCheckout() {
  const result = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const main = result.status === 0 ? result.stdout.match(/^worktree (.*)$/m)?.[1] : undefined;
  if (!main) {
    console.error(`git worktree list 失敗：${(result.stderr || '').trim() || '沒有 worktree'}`);
    process.exit(1);
  }
  return main;
}

/** `record` 子指令：驗欄位、附加一行、印 UNIT_RESULT。 */
function record([ref, unit, result, ...rest]) {
  const reason = rest.join(' ').trim();
  const token = value => typeof value === 'string' && /^\S+$/.test(value);
  if (!token(ref) || !token(unit) || !['accepted', 'escalated'].includes(result)) usage(USAGE);
  if (/[\r\n]| {3}/.test(reason)) usage(USAGE);
  const file = join(mainCheckout(), RESULTS);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${[now(), ref, unit, result, reason || '-'].join('   ')}\n`);
  console.log(`UNIT_RESULT ${ref} ${unit} ${result}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === 'record') {
    record(args.slice(1));
    process.exit(0);
  }
  if (args.length) usage(USAGE);
  const { on, warn } = unitCascade(mainCheckout());
  if (warn) console.error(`WARN ${warn}`);
  console.log(`UNIT_CASCADE ${on ? 'on' : 'off'}`);
}
