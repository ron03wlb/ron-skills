// session-handoff 的 context 門檻：量 transcript、決定門檻、算建議值。
// hook（context-handoff-hook.mjs）和建議值指令（context-handoff-suggest.mjs）共用這裡。
//
// 門檻的來源依序：env CONTEXT_HANDOFF_THRESHOLD > bot 設定 <home>/.claude/context-handoff.json 的 threshold
// > 從這個 bot 自己的 transcript 算出的值 > 預設 20 萬。
// 算法（CoS item 359，owner 2026-12-14）：門檻 = new-chat 起始中位數 + √(2 × 交接成本 × 每次呼叫成長中位數)，
// clamp 在 13 萬～20 萬；30+ 次呼叫的 session 少於 5 個（或成長樣本少於 5 個）就用預設。
// 到門檻後怎麼做看同一個設定檔的 mode（CoS item 370，owner 2026-12-14）：ask（預設）只提醒 owner，auto 自己交接並換新 chat。
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const DEFAULT_THRESHOLD = 200000;
export const MIN_THRESHOLD = 130000;
export const MAX_THRESHOLD = 200000;
export const DEFAULT_STEP = 100000;
export const DEFAULT_HANDOFF_COST = 2000000;
export const LONG_SESSION_CALLS = 30;
export const MIN_SAMPLES = 5;
export const MAX_SESSIONS = 200; // 只看最新的 200 個 session，hook 才不會在大 bot 上超時
export const CACHE_MS = 24 * 60 * 60 * 1000;
export const MODES = ['ask', 'auto'];
export const DEFAULT_MODE = 'ask';

const usageCtx = u => (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);

/** transcript JSONL 最後一則有 usage 的 assistant 訊息的 context 大小；找不到時 undefined。 */
export function lastContext(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    const u = rec?.message?.usage;
    if (rec?.type !== 'assistant' || !u || rec.isSidechain) continue;
    return usageCtx(u);
  }
  return undefined;
}

/** 一個 session 每次 API 呼叫的 context 大小（略過 sidechain，同一個 message.id 只算一次）。 */
export function sessionContexts(text) {
  const ctx = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const u = rec?.message?.usage;
    if (rec?.type !== 'assistant' || !u || rec.isSidechain) continue;
    const id = rec.message.id;
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    ctx.push(usageCtx(u));
  }
  return ctx;
}

const median = a => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};

/**
 * 量一個 transcript 目錄（一個 bot 的 ~/.claude/projects/<編碼後的 home>），算出建議門檻。
 * 回傳 { sessions, long, growthSamples, startMedian, growthPerCall, raw, threshold, sufficient, handoffCost }；
 * 樣本不足時 sufficient=false、threshold=DEFAULT_THRESHOLD。目錄讀不到會丟例外。
 */
export function measure(dir, { handoffCost = DEFAULT_HANDOFF_COST, cap = DEFAULT_THRESHOLD, maxSessions = MAX_SESSIONS } = {}) {
  const files = readdirSync(dir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxSessions);
  const starts = [];
  const growth = [];
  let sessions = 0;
  let long = 0;
  for (const { path } of files) {
    let text;
    try { text = readFileSync(path, 'utf8'); } catch { continue; }
    const ctx = sessionContexts(text);
    if (!ctx.length) continue;
    sessions++;
    if (ctx.length < LONG_SESSION_CALLS) continue;
    long++;
    starts.push(ctx[0]);
    let i = ctx.findIndex(c => c >= cap);
    if (i < 0) i = ctx.length - 1;
    if (i > 10) growth.push((ctx[i] - ctx[0]) / i);
  }
  const startMedian = median(starts);
  const growthPerCall = median(growth);
  const sufficient = long >= MIN_SAMPLES && growth.length >= MIN_SAMPLES;
  const raw = sufficient ? Math.round(startMedian + Math.sqrt(2 * handoffCost * growthPerCall)) : undefined;
  const threshold = sufficient ? Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, raw)) : DEFAULT_THRESHOLD;
  return { dir, sessions, long, growthSamples: growth.length, startMedian, growthPerCall, raw, threshold, sufficient, handoffCost };
}

/** Claude Code 存某個專案（bot home）transcript 的目錄。 */
export function transcriptDirFor(home, claudeHome = join(homedir(), '.claude')) {
  return join(claudeHome, 'projects', resolve(home).replace(/[^a-zA-Z0-9]/g, '-'));
}

const positive = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** 讀 <home>/.claude/context-handoff.json；沒有檔案回 {}，壞掉的話 warn 後回 {}。 */
export function readConfig(home, warn) {
  const path = join(home, '.claude', 'context-handoff.json');
  if (!existsSync(path)) return {};
  let cfg;
  try { cfg = JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    warn('config', `設定檔 ${path} 讀不到或不是 JSON：${e.message}，改用下一順位的門檻`);
    return {};
  }
  const out = {};
  for (const key of ['threshold', 'handoffCost', 'step']) {
    if (cfg?.[key] === undefined) continue;
    if (positive(cfg[key])) out[key] = cfg[key];
    else warn('config', `設定檔 ${path} 的 ${key} 不是正數（${JSON.stringify(cfg[key])}），略過`);
  }
  if (cfg?.mode !== undefined) {
    if (MODES.includes(cfg.mode)) out.mode = cfg.mode;
    else warn('config', `設定檔 ${path} 的 mode 不是 ${MODES.map(m => `"${m}"`).join(' 或 ')}（${JSON.stringify(cfg.mode)}），用預設 "${DEFAULT_MODE}"`);
  }
  return out;
}

function envNumber(env, name, warn) {
  if (env[name] === undefined || env[name] === '') return undefined;
  const n = Number(env[name]);
  if (positive(n)) return n;
  warn('env', `環境變數 ${name}=${env[name]} 不是正數，略過`);
  return undefined;
}

/**
 * 決定門檻。回傳 { threshold, step, source, details, mode }，source 是 env / config / dynamic / default；
 * mode 是設定檔的 mode，沒寫就是 ask。
 * dynamic 的結果快取在 <stateDir>/threshold.json，一天重算一次。
 * dynamic=false 時不量 transcript（呼叫端知道 context 還低於下限、不需要真正的門檻時用）。
 */
export function resolveThreshold({ home, warn = () => {}, ...rest }) {
  const cfg = home ? readConfig(home, warn) : {};
  return { ...thresholdFrom(cfg, { warn, ...rest }), mode: cfg.mode || DEFAULT_MODE };
}

function thresholdFrom(cfg, { env = process.env, transcriptDir, stateDir, now = Date.now(), warn, dynamic = true }) {
  const step = envNumber(env, 'CONTEXT_HANDOFF_STEP', warn) || cfg.step || DEFAULT_STEP;
  const fromEnv = envNumber(env, 'CONTEXT_HANDOFF_THRESHOLD', warn);
  if (fromEnv) return { threshold: fromEnv, step, source: 'env' };
  if (cfg.threshold) return { threshold: cfg.threshold, step, source: 'config' };
  if (!dynamic) return { threshold: undefined, step, source: 'unresolved' };
  const handoffCost = envNumber(env, 'CONTEXT_HANDOFF_COST', warn) || cfg.handoffCost || DEFAULT_HANDOFF_COST;
  if (!transcriptDir) {
    warn('dynamic', '不知道這個 bot 的 transcript 目錄，動態門檻算不出來，用預設 20 萬');
    return { threshold: DEFAULT_THRESHOLD, step, source: 'default' };
  }
  const cacheFile = stateDir && join(stateDir, 'threshold.json');
  if (cacheFile) {
    try {
      const c = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (c.transcriptDir === transcriptDir && c.handoffCost === handoffCost && now - Date.parse(c.computedAt) < CACHE_MS && positive(c.threshold)) {
        return { threshold: c.threshold, step, source: c.source, details: c.details, cached: true };
      }
    } catch { /* 沒快取或快取壞了：重算 */ }
  }
  let details;
  try { details = measure(transcriptDir, { handoffCost }); } catch (e) {
    warn('dynamic', `讀不到 transcript 目錄 ${transcriptDir}：${e.code || e.message}，動態門檻算不出來，用預設 20 萬`);
    return { threshold: DEFAULT_THRESHOLD, step, source: 'default' };
  }
  const source = details.sufficient ? 'dynamic' : 'default';
  if (cacheFile) {
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ threshold: details.threshold, source, transcriptDir, handoffCost, computedAt: new Date(now).toISOString(), details }));
    } catch (e) { warn('cache', `門檻快取 ${cacheFile} 寫不進去：${e.code || e.message}（每輪都會重算）`); }
  }
  return { threshold: details.threshold, step, source, details };
}

/** 這個 context 落在第幾級（0＝未到門檻，1＝門檻，2＝門檻＋1 個 step…）。 */
export const level = (ctx, threshold, step = DEFAULT_STEP) => (ctx < threshold ? 0 : 1 + Math.floor((ctx - threshold) / step));
