// 雲端流程的設定與常數。設定檔 .github/cloud-flow.json 一律讀 main 上的版本；欄位說明見 docs/cloud-flow.md。
// 讀不到、缺欄位或值不認得時往安全側：enabled 當 false、merge_mode 當 human、start_mode 當 label。
import { linkedGlobs, matchesAny, validGlob } from './paths.mjs';

export const CONFIG_PATH = '.github/cloud-flow.json';
export const BOT_LOGIN = 'github-actions[bot]';
/** 雲端 session 貼的留言，GitHub 會標上這個 App（`performed_via_github_app.id`，slug 是 claude）；貼的人改不了，本機的 gh 貼的沒有。寫死在受保護的程式裡，不收設定或環境變數。 */
export const CLAUDE_APP_ID = 1236702;
/** 所有 repo 共用、不能由設定檔放寬的上限。 */
export const LIMITS = {
  concurrent: 1,
  daily: 10,
  consecutiveFailures: 3,
  fixes: 2,
  updates: 2,
  refines: 2,
  reviewsPerSha: 2,
  /** 一個問題最多列幾項要擁有者決定的；沒列出來的不算看過，回答之後再問。 */
  shownAsks: 50,
  timeoutMs: 3 * 3600_000,
  ackMs: 15 * 60_000,
  /** 檢查結果貼出後，等 GitHub 把它寫成狀態的時間。 */
  statusMs: 10 * 60_000,
  /** 審查通過後，總管等這麼久還看不到 cloud-check 通過，就叫醒寫狀態的流程檔一次；平常約一分鐘內寫好。 */
  wakeMs: 90_000,
  retroCount: 5,
  retroAgeMs: 8 * 3600_000,
};
/**
 * 總管在 Claude 雲端執行時的定時總管：每幾小時一次、一天幾次。要改只改這裡，再到 routine 改排程。
 * 它由 routine 啟動，程式擋不掉，所以派工要先替當天還沒跑的次數保留名額（decide.mjs 的 dailyFull）：一天最多派 daily - perDay 個，加上定時的不超過 daily。
 */
export const TIMED_TICK = { everyHours: 12, perDay: 2 };
/** 每日主線檢查（main-check.mjs）：沒有跑到時當天再派一次，一天最多派幾次；還要跑的那一次先保留名額。 */
export const MAIN_CHECK = { attempts: 2 };
/** 只差必要檢查就能合併時，這一輪留下來每隔多久重看一次、最多幾次：狀態寫好不會叫醒總管，直接結束要等到下一次 tick。 */
export const POLL = { everyMs: 20_000, times: 10 };
export const LABELS = { cloud: 'cloud', run: 'cloud-run', stop: 'cloud-stop', owner: 'needs-owner', mac: 'needs-mac', ready: 'ready-to-merge' };
/** 雲端完整檢查寫成的 commit 狀態名稱；和 GitHub 上的 checks 不同名，兩個才能並存。 */
export const CHECK_CONTEXT = 'cloud-check';
/** 不論設定檔怎麼寫都受保護：設定檔、流程檔、權限與總管自己。 */
const PROTECTED_FLOOR = ['.github/**', '.claude/settings*.json', 'scripts/cloud/**', 'bin/check'];

/** 第二級只能是這個資料夾底下的檔；設了第二級時，這裡沒有列到的檔（含新檔）都算第一級。 */
const TIERED = 'docs/agents/**';

/** 認得的欄位；拼錯的名稱要報錯，不然那份清單等於沒寫。`$` 開頭的（如 `$schema`）不看。 */
const FIELDS = ['enabled', 'coordinator', 'merge_mode', 'checks_mode', 'start_mode', 'check_command', 'check_timeout_minutes', 'check_requires', 'allowed_skips', 'protected_paths', 'review_paths', 'auto_copies', 'needs_mac_paths', 'control_issue'];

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
  for (const name of Object.keys(raw)) if (!FIELDS.includes(name) && !name.startsWith('$')) errors.push(`不認得的欄位：${name}`);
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
    coordinator: oneOf('coordinator', ['actions', 'cloud'], 'actions'),
    start_mode: oneOf('start_mode', ['label', 'api'], 'label'),
    check_command: list('check_command'),
    check_timeout_minutes: raw.check_timeout_minutes,
    check_requires: list('check_requires'),
    allowed_skips: raw.allowed_skips,
    protected_paths: [...new Set([...PROTECTED_FLOOR, ...list('protected_paths')])],
    review_paths: raw.review_paths === undefined ? [] : list('review_paths'),
    // 有寫 review_paths 就分兩級，寫錯或清空時也一樣：docs/agents/ 底下全部算第一級。
    tiered: raw.review_paths !== undefined,
    auto_copies: raw.auto_copies === undefined ? [] : list('auto_copies'),
    needs_mac_paths: list('needs_mac_paths'),
    control_issue: Number.isSafeInteger(raw.control_issue) && raw.control_issue > 0 ? raw.control_issue : null,
  };
  for (const name of ['protected_paths', 'needs_mac_paths']) for (const glob of config[name]) if (!validGlob(glob)) errors.push(`${name} 的樣式無效：${glob}`);
  // 一個檔寫一行，不用萬用字元：新檔不會不知不覺變成第二級。
  for (const path of config.review_paths) if (!validGlob(path) || /[*?]|(?:^|\/)\.\.?\//.test(path) || !matchesAny(path, [TIERED])) errors.push(`review_paths 只能逐檔列 docs/agents/ 底下的檔：${path}`);
  if (config.coordinator === 'cloud' && config.start_mode !== 'label') errors.push('coordinator 是 cloud 時 start_mode 只能是 label');
  // GitHub 檢查跑完不會叫醒雲端的總管；GitHub 能用時就該用 actions。
  if (config.coordinator === 'cloud' && config.checks_mode !== 'reviewer') errors.push('coordinator 是 cloud 時 checks_mode 只能是 reviewer');
  for (const path of config.auto_copies) if (!validGlob(path) || /[*?]|(?:^|\/)\.\.?\//.test(path)) errors.push(`auto_copies 要逐檔列出副本的路徑：${path}`);
  if (!config.check_command.length) errors.push('check_command 不能是空的');
  if (!Number.isFinite(config.check_timeout_minutes) || config.check_timeout_minutes <= 0) errors.push('check_timeout_minutes 要是正數');
  if (!Array.isArray(config.allowed_skips) || !config.allowed_skips.every(skip => typeof skip?.name === 'string' && typeof skip?.reason === 'string' && skip.name && skip.reason)) {
    errors.push('allowed_skips 要是 [{name, reason}]');
    config.allowed_skips = [];
  }
  if (raw.control_issue !== null && config.control_issue === null) errors.push('control_issue 要是正整數或 null');
  return { config, errors };
}

/** 這個 repo 要不要有 GitHub Actions 的三個流程檔：流程打開、而且總管在 Actions 執行時才要，其他情況留著只會白開機器。text 是設定檔內容，沒有時 null。 */
export function wantsWorkflows(text) {
  const { config } = parseConfig(text);
  return config.enabled && config.coordinator === 'actions';
}

/** 台北時間當天 00:00 的時刻（ms）；台北沒有日光節約時間，固定 UTC+8。 */
export function taipeiMidnight(now) {
  const offset = 8 * 3600_000;
  return Math.floor((now + offset) / 86400_000) * 86400_000 - offset;
}

/** 兩級保護檔案合起來的樣式：審查要逐檔說明的範圍。第一級另外一律問擁有者（owner-gate.mjs）。 */
export const guardedPaths = config => [...config.protected_paths, ...(config.tiered ? [TIERED] : [])];
/** 加上主線的 symlink [{ path, target }]：保護路徑實際指到的檔，tierOf 才認得。 */
export const withLinks = (config, links) => ({ ...config, via: linkedGlobs(links, guardedPaths(config)).via });
/** 雲端 hook 用的設定：設定檔有錯，或讀不到主線的 symlink（links 是 null）時，每個檔都當成第一級，並附上 broken 原因。 */
export function hookConfig(text, links) {
  const { config, errors } = parseConfig(text);
  const broken = [...errors, ...(links ? [] : ['讀不到主線的檔案樹'])];
  return broken.length ? { ...config, protected_paths: ['**'], review_paths: [], broken: broken.join('；') } : withLinks(config, links);
}
/** repo 自己的 skill 是從 .claude/skills 連過去的：本文可以讓雲端改，合併仍要擁有者同意；同一個資料夾裡的程式照第一級。 */
const isSkillText = (path, from) => /^\.claude\/skills\//.test(from) && /\.md$/i.test(path);
/**
 * 保護檔案是哪一級：'owner'（雲端不能改，合併一定要擁有者同意）、'skill'（雲端可以改，合併要擁有者同意）、'review'（雲端可以改，審查逐檔說明）、null（不受保護）。
 * hook、審查前與合併前都用這一支。兩份清單都列到時算第一級；第二級要逐字相同，大小寫不同也算第一級。config 要先經過 withLinks 才看得到 symlink 指到的檔。
 */
export function tierOf(path, config) {
  if (!matchesAny(path, guardedPaths(config))) {
    const from = (config.via ?? []).filter(({ glob }) => matchesAny(path, [glob]));
    return !from.length ? null : from.every(item => isSkillText(path, item.from)) ? 'skill' : 'owner';
  }
  return !matchesAny(path, config.protected_paths) && config.review_paths.some(item => item.normalize('NFC') === path.normalize('NFC')) ? 'review' : 'owner';
}
export const isProtected = (path, config) => tierOf(path, config) === 'owner';
