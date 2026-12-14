#!/usr/bin/env node
// 印出一個 bot 的交接門檻建議值與背後數字（CoS item 359 的量測，以 359-sweet.mjs 為底）。
// 用法：node context-handoff-suggest.mjs [<bot home>] [--transcripts <dir>] [--cost <token 數>]
//   <bot home> 預設是目前目錄；transcript 目錄預設是 ~/.claude/projects/<編碼後的 bot home>。
// 印出的「生效門檻」照 hook 的順序：env CONTEXT_HANDOFF_THRESHOLD > <home>/.claude/context-handoff.json > 動態 > 預設。
// 這個指令不讀也不寫 hook 的快取，每次都重新量。
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_HANDOFF_COST, DEFAULT_THRESHOLD, LONG_SESSION_CALLS, MAX_SESSIONS, MAX_THRESHOLD, MIN_SAMPLES, MIN_THRESHOLD, measure, readConfig, resolveThreshold, transcriptDirFor } from './context-handoff-lib.mjs';

const args = process.argv.slice(2);
const opt = name => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const transcriptsArg = opt('--transcripts');
const costArg = opt('--cost');
const home = resolve(args[0] || process.cwd());
const transcriptDir = transcriptsArg ? resolve(transcriptsArg) : transcriptDirFor(home);
const warnings = [];
const warn = (kind, message) => warnings.push(`警告（${kind}）：${message}`);
const k = n => (Number.isFinite(n) ? `${Math.round(n / 1000)}k` : '—');
const wan = n => `${(n / 10000).toFixed(1)} 萬`;

if (!existsSync(home)) warn('home', `bot home ${home} 不存在`);
const cfg = readConfig(home, warn);
const cost = Number(costArg || process.env.CONTEXT_HANDOFF_COST || cfg.handoffCost || DEFAULT_HANDOFF_COST);

let m;
try { m = measure(transcriptDir, { handoffCost: cost }); } catch (e) {
  warn('transcripts', `讀不到 transcript 目錄 ${transcriptDir}：${e.code || e.message}`);
}
const env = costArg ? { ...process.env, CONTEXT_HANDOFF_COST: costArg } : process.env;
const eff = resolveThreshold({ env, home, transcriptDir, stateDir: undefined, warn: () => {} });

console.log(`bot home：${home}`);
console.log(`transcript 目錄：${transcriptDir}`);
if (m) {
  console.log(`session：${m.sessions}（最新 ${MAX_SESSIONS} 個內）；${LONG_SESSION_CALLS}+ 次呼叫的長 session：${m.long}；成長樣本：${m.growthSamples}（各需 ≥ ${MIN_SAMPLES}）`);
  console.log(`new-chat 起始中位數：${k(m.startMedian)}；每次呼叫成長中位數：${Number.isFinite(m.growthPerCall) ? Math.round(m.growthPerCall) : '—'} token`);
  console.log(`交接成本：${cost} token`);
  if (m.sufficient) {
    console.log(`公式：${k(m.startMedian)} + √(2 × ${cost} × ${Math.round(m.growthPerCall)}) = ${k(m.raw)} → clamp ${k(MIN_THRESHOLD)}～${k(MAX_THRESHOLD)} → 建議 ${m.threshold}（${wan(m.threshold)}）`);
  } else {
    console.log(`樣本不足，建議值退回預設 ${DEFAULT_THRESHOLD}（${wan(DEFAULT_THRESHOLD)}）`);
  }
}
console.log(`生效門檻：${eff.threshold}（${wan(eff.threshold)}，來源 ${eff.source}${cfg.threshold ? `，設定檔 pin ${cfg.threshold}` : ''}）；之後每多 ${eff.step} 再觸發一次`);
console.log(`到門檻的做法：mode ${eff.mode}${cfg.mode ? '（設定檔）' : '（預設）'}；${eff.mode === 'auto' ? 'bot 自己交接並換新 chat' : '只提醒 owner，owner 說要換才交接'}`);
for (const w of warnings) console.error(w);
process.exitCode = warnings.length ? 1 : 0;
