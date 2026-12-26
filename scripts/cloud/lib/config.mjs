// 雲端流程的設定與常數。設定檔 .github/cloud-flow.json 一律讀 main 上的版本；欄位說明見 docs/cloud-flow.md。
// 讀不到、缺欄位或值不認得時往安全側：enabled 當 false、merge_mode 當 human、start_mode 當 label。
import { matchesAny, validGlob } from './paths.mjs';

export const CONFIG_PATH = '.github/cloud-flow.json';
export const BOT_LOGIN = 'github-actions[bot]';
/** 所有 repo 共用、不能由設定檔放寬的上限。 */
export const LIMITS = {
  concurrent: 1,
  daily: 10,
  consecutiveFailures: 3,
  fixes: 2,
  updates: 2,
  refines: 2,
  reviewsPerSha: 2,
  timeoutMs: 3 * 3600_000,
  ackMs: 15 * 60_000,
  retroCount: 5,
  retroAgeMs: 8 * 3600_000,
};
export const LABELS = { cloud: 'cloud', run: 'cloud-run', stop: 'cloud-stop', owner: 'needs-owner', mac: 'needs-mac' };
/** 不論設定檔怎麼寫都受保護：設定檔、流程檔、權限與總管自己。 */
const PROTECTED_FLOOR = ['.github/**', '.claude/settings*.json', 'scripts/cloud/**', 'bin/check'];

const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0);

/**
 * 解析設定檔內容。回傳 { config, errors }：errors 不是空的時，呼叫端不啟動也不合併。
 * config 一定有值，merge_mode 只有在明確寫 auto 時才是 auto。
 */
export function parseConfig(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { raw = null; }
  const errors = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    raw = {};
    errors.push('設定檔不存在或不是 JSON 物件');
  }
  const oneOf = (name, allowed, fallback) => {
    if (allowed.includes(raw[name])) return raw[name];
    if (raw[name] !== undefined) errors.push(`${name} 只能是 ${allowed.join('、')}`);
    return fallback;
  };
  const list = name => {
    if (strings(raw[name])) return raw[name];
    errors.push(`${name} 要是字串陣列`);
    return [];
  };
  const config = {
    enabled: raw.enabled === true,
    merge_mode: oneOf('merge_mode', ['auto', 'human'], 'human'),
    checks_mode: oneOf('checks_mode', ['github', 'reviewer'], 'reviewer'),
    start_mode: oneOf('start_mode', ['label', 'api'], 'label'),
    check_command: list('check_command'),
    check_timeout_minutes: raw.check_timeout_minutes,
    check_requires: list('check_requires'),
    allowed_skips: raw.allowed_skips,
    protected_paths: [...new Set([...PROTECTED_FLOOR, ...list('protected_paths')])],
    needs_mac_paths: list('needs_mac_paths'),
    control_issue: Number.isSafeInteger(raw.control_issue) && raw.control_issue > 0 ? raw.control_issue : null,
  };
  for (const name of ['protected_paths', 'needs_mac_paths']) for (const glob of config[name]) if (!validGlob(glob)) errors.push(`${name} 的樣式無效：${glob}`);
  if (!config.check_command.length) errors.push('check_command 不能是空的');
  if (!Number.isFinite(config.check_timeout_minutes) || config.check_timeout_minutes <= 0) errors.push('check_timeout_minutes 要是正數');
  if (!Array.isArray(config.allowed_skips) || !config.allowed_skips.every(skip => typeof skip?.name === 'string' && typeof skip?.reason === 'string' && skip.name && skip.reason)) {
    errors.push('allowed_skips 要是 [{name, reason}]');
    config.allowed_skips = [];
  }
  if (config.merge_mode === 'auto' && config.start_mode !== 'api') errors.push('merge_mode auto 一定要 start_mode api：審查代碼只能經啟動文字私下交給審查工作');
  if (config.merge_mode === 'auto' && config.checks_mode !== 'github') errors.push('merge_mode auto 一定要 checks_mode github：審查工作自報的檢查結果只能搭配 human');
  if (raw.control_issue !== null && config.control_issue === null) errors.push('control_issue 要是正整數或 null');
  return { config, errors };
}

/** 台北時間當天 00:00 的時刻（ms）；台北沒有日光節約時間，固定 UTC+8。 */
export function taipeiMidnight(now) {
  const offset = 8 * 3600_000;
  return Math.floor((now + offset) / 86400_000) * 86400_000 - offset;
}

export const isProtected = (path, config) => matchesAny(path, config.protected_paths);
