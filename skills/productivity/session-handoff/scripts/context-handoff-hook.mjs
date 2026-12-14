#!/usr/bin/env node
// Orca bot 的 context 交接 Stop hook（單一來源；各 bot 的 .claude/settings.json Stop hook 指向這裡）。
// 每輪結束讀 transcript 最後一則有 usage 的 assistant 訊息，context＝input＋cache_creation＋cache_read。
// 到門檻第一次、之後每多一個 step（預設 10 萬）各觸發一次：用 decision:block 回灌，叫 bot 先確認是 Home Chat。
// 之後看 <home>/.claude/context-handoff.json 的 mode（CoS item 370，owner 2026-12-14：預設 ask，owner 決定交接時機）：
//   ask（預設，不寫就是 ask）：只在回覆最後加一行提醒 owner，不交接、不寫快照、不換 chat；owner 說要換才跑 session-handoff。
//   auto：跑 session-handoff、最後自己執行 orca bot new-chat（item 359 原本的自動交接）。
// 門檻怎麼定見 context-handoff-lib.mjs（env > <home>/.claude/context-handoff.json > 動態 > 預設 20 萬）。
// 同一個 session 同一級只觸發一次，紀錄在 <home>/.scratch/context-handoff/<session_id>.json。
// bot home 取 CLAUDE_PROJECT_DIR，沒有就取 hook 輸入的 cwd。
// stop_hook_active（上一個 Stop hook 剛回灌過）時不再回灌，避免連鎖。
// 出錯不安靜：讀不到 stdin、transcript、設定檔或 transcript 目錄時，用 systemMessage 明確示警（不擋住結束），
// 並寫進 errors.log；同一個 session 同一種錯誤只示警一次。
// 測試用環境變數：CONTEXT_HANDOFF_DIR（狀態目錄）、CONTEXT_HANDOFF_THRESHOLD、CONTEXT_HANDOFF_STEP、CONTEXT_HANDOFF_COST。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { level, lastContext, MIN_THRESHOLD, resolveThreshold } from './context-handoff-lib.mjs';

const safeId = id => String(id || 'unknown').replace(/[^\w.-]/g, '_');
const wan = n => Math.round(n / 10000);

const homeCheck = '先用 `orca bot chats` 看這個 chat 是不是 Home Chat（標 (this chat) 的那列標題是「Home Chat」）。不是 Home（排程、側聊或主題 chat）就什麼都不做，照常結束這一輪。';

// ask 只提醒：reason 裡不出現交接 skill 或換 chat 指令的名字，bot 才不會順手執行。
function askReason(ctx, threshold, source) {
  return [
    `這個 chat 的 context 已到約 ${wan(ctx)} 萬 token（提醒門檻 ${wan(threshold)} 萬，來源 ${source}；mode ask：CoS item 370，owner 2026-12-14 決定由 owner 決定交接時機）。`,
    homeCheck,
    `是 Home 的話，只在回覆最後加一行提醒 owner：「context 已到約 ${wan(ctx)} 萬，要交接時說一聲『換新聊天』」。`,
    '這一輪不要自己寫交接、不要寫快照、不要換聊天；等 owner 明確說要換再做。',
  ].join('');
}

function autoReason(ctx, threshold, source) {
  return [
    `這個 chat 的 context 已到約 ${wan(ctx)} 萬 token（交接門檻 ${wan(threshold)} 萬，來源 ${source}；mode auto：這個 bot 設定成自動交接）。`,
    homeCheck,
    '是 Home 的話：① 跑 session-handoff skill：把進行中的狀態落到 MEMORY.md、items，寫 memory/session-handoff.md 快照（狀態「接續中」，寫清楚下一步）；',
    '② 最後一個動作自己執行 `orca bot new-chat`（owner 已授權自動換新 Home chat）；',
    `③ 最後的訊息要把上一則給 owner 的答覆完整重述一次（上一則會被收起來，不能丟掉 owner 在等的答覆），最後再加一行：「context 已到約 ${wan(ctx)} 萬，已寫好交接並換到新的主聊天。」`,
    '如果 new-chat 失敗，改成在回覆最後告訴 owner 失敗原因，並請他說一聲「換新聊天」。',
  ].join('');
}

const reason = (ctx, t) => (t.mode === 'auto' ? autoReason : askReason)(ctx, t.threshold, t.source);

function main() {
  const warnings = [];
  let stateDir = process.env.CONTEXT_HANDOFF_DIR;
  let sessionId = 'unknown';
  const warn = (kind, message) => {
    try {
      if (stateDir) {
        mkdirSync(stateDir, { recursive: true });
        appendFileSync(join(stateDir, 'errors.log'), `${new Date().toISOString()} ${sessionId} ${kind} ${message}\n`);
        const flag = join(stateDir, `${safeId(sessionId)}.warned-${kind}`);
        if (existsSync(flag)) return;
        writeFileSync(flag, message);
      }
    } catch { /* 連狀態目錄都寫不了：照樣示警 */ }
    warnings.push(`context-handoff hook 示警（${kind}）：${message}`);
  };
  const finish = (extra = {}) => {
    const out = { ...extra };
    if (warnings.length) out.systemMessage = warnings.join('\n');
    if (Object.keys(out).length) process.stdout.write(JSON.stringify(out));
  };

  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch (e) {
    warn('stdin', `讀不到 hook 輸入：${e.message}。這一輪沒量到 context，交接提醒沒有作用`);
    return finish();
  }
  sessionId = input.session_id || 'unknown';
  const home = process.env.CLAUDE_PROJECT_DIR || input.cwd;
  if (!stateDir && home) stateDir = join(home, '.scratch', 'context-handoff');
  if (!home) warn('home', '沒有 CLAUDE_PROJECT_DIR 也沒有 cwd，找不到 bot home：讀不到 bot 的門檻設定、也記不了已提醒的級數');
  if (input.stop_hook_active) return finish(); // 剛被 Stop hook 回灌過，這輪不再回灌
  const path = input.transcript_path;
  if (!path) {
    warn('no-transcript', 'hook 輸入沒有 transcript_path。這一輪沒量到 context，交接提醒沒有作用');
    return finish();
  }
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    warn('read', `讀不到 transcript ${path}：${e.code || e.message}。這一輪沒量到 context，交接提醒沒有作用`);
    return finish();
  }
  const ctx = lastContext(text);
  if (ctx === undefined) return finish(); // 還沒有 assistant 訊息（新 chat 第一輪）

  const opts = { home, transcriptDir: dirname(path), stateDir, warn };
  // context 還低於動態門檻的下限時，只看 env／設定檔（便宜），不必量 transcript。
  const t = resolveThreshold({ ...opts, dynamic: ctx >= MIN_THRESHOLD });
  if (t.threshold === undefined) return finish();
  const lv = level(ctx, t.threshold, t.step);
  if (lv === 0) return finish();

  if (!stateDir) return finish({ decision: 'block', reason: reason(ctx, t) });
  mkdirSync(stateDir, { recursive: true });
  const stateFile = join(stateDir, `${safeId(sessionId)}.json`);
  let notified = 0;
  try { notified = JSON.parse(readFileSync(stateFile, 'utf8')).notified || 0; } catch { /* 沒提醒過 */ }
  if (lv <= notified) return finish();
  writeFileSync(stateFile, JSON.stringify({ notified: lv, context: ctx, threshold: t.threshold, source: t.source, at: new Date().toISOString() }));
  finish({ decision: 'block', reason: reason(ctx, t) });
}

try { main(); } catch (e) {
  process.stdout.write(JSON.stringify({ systemMessage: `context-handoff hook 示警（crash）：${e.message}。這一輪交接提醒沒有作用` }));
}
