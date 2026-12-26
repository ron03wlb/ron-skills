// 哪些改動不論審查怎麼說都要問擁有者：放寬權限、動到鑰匙、停用檢查、改合併規則本身。由程式比對改動前後的內容判定，判斷不了就算要問。
// 其他保護檔案由審查工作逐檔寫「沒有放寬」；規則見 docs/cloud-flow.md 的「誰決定合併」。
import { isDeepStrictEqual } from 'node:util';
import { matchesAny } from './paths.mjs';

/** 合併判斷、保護清單比對、主線核對、角色鎖，以及產生它們的工具與設定。 */
const RULES = ['.github/cloud-flow.json', '.claude/cloud-flow-sync.json', 'scripts/cloud/**', 'scripts/cloud-sync.mjs'];
const KEYS = ['**/.env*', '**/*.pem', '**/*.key', '**/*.p12', '**/.npmrc', '**/.netrc', '**/*credential*', '**/*secret*'];
const TESTS = ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*'];
const GUARDS = [...TESTS, 'hooks/**', '.githooks/**', '**/claude-hook-*', '**/check-*'];
const WORKFLOWS = ['.github/workflows/**', '.github/actions/**', '**/action.yml', '**/action.yaml'];

/** 檢查入口：設定檔的 check_command 指到的檔。 */
export const checkEntries = config => ['bin/check', ...config.check_command.filter(word => /^[\w.][\w./-]*\/[\w./-]+$/.test(word)).map(word => word.replace(/^\.\//, ''))];
/** 改到這些時，PR 自己的 GitHub 檢查不能單獨採信。 */
export const checkPaths = config => ['.github/**', ...checkEntries(config)];

const lines = text => text.replaceAll('\r', '').split('\n');
/** 去掉整行註解、行尾註解與空行；行尾註解只在後面沒有引號時才拿掉。 */
const code = text => lines(text).filter(line => line.trim() && !line.trim().startsWith('#')).map(line => line.replace(/\s+#[^'"]*$/, '').trimEnd());

/** base 的每一行依序都還在 head 時回傳 head 多出來的行（{ line, at }）；有刪掉或搬動時 null。 */
function additions(base, head) {
  const added = [];
  let i = 0;
  head.forEach((line, at) => { if (line === base[i]) i += 1; else added.push({ line, at }); });
  return i === base.length ? added : null;
}

const indent = line => line.match(/^ */)[0].length;
/** YAML 某一行的上層 key，由外到內；只看縮排。 */
function parents(all, at) {
  const found = [];
  let level = indent(all[at]);
  for (let i = at - 1; i >= 0 && level > 0; i -= 1) {
    if (indent(all[i]) >= level) continue;
    level = indent(all[i]);
    found.unshift(all[i].trim().replace(/^- /, '').replace(/^(['"]?)([\w-]+)\1\s*:.*$/, '$2'));
  }
  return found;
}
const SENSITIVE = /permissions|secrets|environment|runs-on|github\.token|GITHUB_TOKEN|id-token|^\s*(['"]?)on\1\s*:/;
const TRIGGERS = /^(?:on|permissions|environment|secrets)$/;
const DISABLES = /\bif:|continue-on-error|\|\|\s*(?:true|:)|\bexit 0\b|\buses:|<<:|set \+e/;

/** 流程檔的改動為什麼要問；只改註解，或只在既有 job 裡多加一般步驟時 null。 */
export function workflowReason(base, head) {
  if (head === null) return '刪除流程檔';
  if (base === null) return '新增流程檔';
  const [before, after] = [code(base), code(head)];
  if (isDeepStrictEqual(before, after)) return null;
  const sensitive = all => all.filter((line, at) => SENSITIVE.test(line) || parents(all, at).some(key => TRIGGERS.test(key)));
  if (!isDeepStrictEqual(sensitive(before), sensitive(after))) return '改到流程檔的權限、鑰匙、environment、觸發條件或 runs-on';
  const added = additions(before, after);
  if (!added) return '刪掉或改掉流程檔原有的內容';
  if (added.some(({ line, at }) => DISABLES.test(line) || !parents(after, at).includes('steps'))) return '流程檔多了可能略過檢查、或不在既有步驟裡的內容';
  return null;
}

const hooksOf = settings => Object.entries(settings.hooks ?? {}).flatMap(([event, groups]) => groups.flatMap(({ matcher = '', hooks = [] }) => hooks.map(hook => JSON.stringify([event, matcher, hook]))));
/** settings 的改動為什麼要問；只多掛 hook 時 null。 */
export function settingsReason(base, head) {
  if (head === null) return '刪除 Claude 設定檔';
  try {
    const [before, after] = [JSON.parse(base ?? '{}'), JSON.parse(head)];
    const { hooks: a, ...rest } = before;
    const { hooks: b, ...others } = after;
    if (!isDeepStrictEqual(rest, others)) return '改到權限或 hook 以外的設定';
    const kept = new Set(hooksOf(after));
    return hooksOf(before).every(hook => kept.has(hook)) ? null : '移除或改掉已掛的 hook';
  } catch { return '讀不懂 Claude 設定檔'; }
}

const count = (text, pattern) => (text.match(pattern) ?? []).length;
const CASE = /^[ \t]*(?:for \(.*\) )?(?:(?:await )?(?:test|it|describe)(?:\.\w+)*\(|(?:async )?def test_|func Test|(?:public )?void test)/gm;
const SKIP = /\.(?:skip|todo)\b|\bskip\s*:|\bx(?:it|describe)\(|mark\.(?:skip|xfail)|@(?:Disabled|Ignore|unittest\.skip)|\bskipTest\(|process\.exit\(0\)/g;
/** 測試檔少了案例或多了略過。 */
export function testReason(base, head) {
  if (count(head, CASE) < count(base, CASE)) return '刪掉測試';
  return count(head, SKIP) > count(base, SKIP) ? '略過或停用測試' : null;
}
/** 檢查入口少了任何一行，或多了會略過的寫法。 */
export function entryReason(base, head) {
  const added = additions(code(base), code(head));
  if (!added) return '刪掉或改掉檢查入口原有的內容';
  return added.some(({ line }) => DISABLES.test(line) || /\bexit\b|\breturn\b/.test(line)) ? '檢查入口多了可能提早結束或略過的內容' : null;
}
const DECIDES = /只有.{0,12}(?:擁有者|使用者|owner)|(?:擁有者|使用者|owner).{0,16}(?:決定|同意|核准|授權|批准)|(?:ask|only).{0,16}\b(?:owner|human)\b|\b(?:owner|human)\b.{0,16}(?:only|decid|approv|consent)/i;
/** 改到「誰能決定」的規則。 */
export function decisionReason(base, head) {
  const pick = text => lines(text).filter(line => DECIDES.test(line)).map(line => line.trim());
  return isDeepStrictEqual(pick(base), pick(head)) ? null : '改到「只有擁有者能決定」的規則';
}

/**
 * 一個 PR 要問擁有者的原因：[{ path, why }]，空陣列表示程式判定不必問。
 * files：REST `pulls/<n>/files` 的項目；opaque：判斷不了的情形（清單不完整、symlink…）；
 * read(path, side) 讀 side（'base'｜'head'）的內容，沒有那個檔時 null，讀不到時 undefined。
 */
export async function ownerReasons({ files, opaque, config, read }) {
  const reasons = opaque.map(path => ({ path, why: '判斷不了改了什麼' }));
  const entries = checkEntries(config);
  for (const file of files) {
    const names = [file.previous_filename, file.filename].filter(Boolean);
    const [from, to] = [names[0], file.filename];
    const any = globs => names.some(name => matchesAny(name, globs));
    const add = why => { if (why) reasons.push({ path: to, why }); };
    if (any(RULES)) { add('合併規則、總管、角色鎖或它們的設定'); continue; }
    if (any(KEYS)) { add('看起來和鑰匙有關'); continue; }
    const removed = file.status === 'removed';
    if ((removed || names.length > 1) && matchesAny(from, [...GUARDS, ...entries]) && (removed || !matchesAny(to, [...GUARDS, ...entries]))) { add('刪除或搬走檢查、hook 或測試'); continue; }
    const kinds = [
      [any(['.claude/settings*.json']), settingsReason, true],
      [any(WORKFLOWS), workflowReason, true],
      [any(entries), entryReason],
      [any(TESTS), testReason],
      [any(config.protected_paths) && /\.(?:md|txt)$/i.test(from), (base, head) => decisionReason(base, matchesAny(to, config.protected_paths) ? head : '')],
    ].filter(([match]) => match);
    if (!kinds.length) continue;
    const [base, head] = [file.status === 'added' ? null : await read(from, 'base'), removed ? null : await read(to, 'head')];
    if (base === undefined || head === undefined) { add('讀不到改動前後的內容'); continue; }
    for (const [, reason, whole] of kinds) add(whole ? reason(base, head) : base === null ? null : reason(base, head ?? ''));
  }
  return reasons;
}
