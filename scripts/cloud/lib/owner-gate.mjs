// 哪些改動不論審查怎麼說都要問擁有者：決定「檢查、權限、合併」的檔案、鑰匙、測試的刪除與搬移、合併規則本身。
// 第一級保護檔案（protected_paths）、範本副本清單裡不在 auto_copies 的副本與正本也一律問，審查寫沒有放寬也不算。
// 改了就問，連只加註解也一樣：程式分不出一行註解會不會改變執行的內容，也不列舉放寬的寫法來猜。
// 第二級保護檔案由審查工作逐檔寫「沒有放寬」；規則見 docs/cloud-flow.md 的「誰決定合併」。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { guardedPaths, tierOf, withLinks } from './config.mjs';
import { matchesAny, namesOf } from './paths.mjs';

/** 合併判斷、保護清單比對、主線核對、角色鎖，以及產生它們的工具與設定。 */
const RULES = ['.github/cloud-flow.json', '.claude/cloud-flow-sync.json', 'scripts/cloud/**', 'scripts/cloud-sync.mjs'];
const KEYS = ['**/.env*', '**/*.pem', '**/*.key', '**/*.p12', '**/.npmrc', '**/.netrc', '**/*credential*', '**/*secret*'];
const TESTS = ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/*_spec.*', '**/test_*', '**/*Test.*', '**/*Tests.*'];
/** 測試資料夾裡的輔助檔與資料：刪除、搬移、改名要問；內容的改動由審查看。 */
const TEST_DIRS = ['**/test/**', '**/tests/**', '**/__tests__/**', '**/spec/**'];
const DECISIVE = ['.github/**', '**/action.yml', '**/action.yaml', '.claude/settings*.json', 'hooks/**', '.githooks/**'];
/** 用檔名認出來的檢查與 hook；它們自己的測試（check-x.test.mjs）照測試的規則。 */
const NAMED = ['**/claude-hook-*', '**/check-*'];

/** 檢查入口：設定檔的 check_command 指到的檔。 */
export const checkEntries = config => ['bin/check', ...config.check_command.filter(word => /^[\w.][\w./-]*\/[\w./-]+$/.test(word)).map(word => word.replace(/^\.\//, ''))];
/** 改到這些時，PR 自己的 GitHub 檢查不能單獨採信。 */
export const checkPaths = config => ['.github/**', ...checkEntries(config)];

const lines = text => text.replaceAll('\r', '').split('\n');
const indent = line => line.match(/^[ \t]*/)[0].length;

const count = (text, pattern) => (text.match(pattern) ?? []).length;
const CASE = /^[ \t]*(?:for \(.*\) )?(?:(?:await )?(?:\w+\.)?(?:test|it|describe)(?:\.\w+)*[( ]|(?:async )?def test_|func (?:Test|Fuzz)|(?:public )?void test|@(?:Parameterized)?Test\b|#\[(?:\w+::)?test\b|t\.Run\()/;
/** 會讓測試不執行的常見寫法。只是加強：認不得的寫法靠下面的結構比對與審查的 owner_gate。 */
const SKIP = new RegExp([
  String.raw`\.(?:skip|todo|only|skipIf|runIf|fixme|fails)\b`, String.raw`\b(?:skip|only|todo)\s*:`, String.raw`\b[xf](?:it|test|describe|context)\s*\(`,
  String.raw`mark\.(?:skip|xfail)`, String.raw`pytest\.(?:skip|importorskip|exit)`, String.raw`@(?:Disabled|Ignore)\b`, String.raw`\bskipTest\b|SkipTest|\.skip(?:If|Unless)\b`, String.raw`\.Skip(?:f|Now)?\(`, String.raw`#\[ignore`,
  String.raw`\b(?:process|os|sys)\.(?:_?[eE]xit)\b`, String.raw`^[ \t]*exit\b`, String.raw`\bif\s*\(?\s*(?:false|False|0|!1)\b`, String.raw`(?:^|[\s;{(])/\*(?!.*\*/)`, String.raw`^[^"\n]*"""[^"\n]*$|^[^'\n]*'''[^'\n]*$`, String.raw`^[ \t]*:\s*<<`,
].join('|'), 'gm');
const OPENS = /(?:[{([:`]|=>|\b(?:then|do|else))$/;
/** 每個案例的那一行，加上直接包著它的那一行；案例被包進別的東西裡時就對不上。 */
function casesOf(text) {
  const all = lines(text).map(line => line.trimEnd());
  return all.flatMap((line, at) => {
    if (!CASE.test(line)) return [];
    const outer = all.slice(0, at).findLast(other => other && indent(other) <= indent(line)) ?? '';
    return [`${line}\n${OPENS.test(outer) ? outer : ''}`];
  });
}
/** 測試檔的改動為什麼要問：既有的案例不見、改寫或被包起來，多了會略過的寫法，或認不出案例而又不是單純新增。 */
export function testReason(base, head) {
  if (count(head, SKIP) > count(base, SKIP)) return '測試多了會略過、只跑一部分或提早結束的寫法';
  const left = casesOf(head);
  const kept = casesOf(base).every(item => { const at = left.indexOf(item); if (at >= 0) left.splice(at, 1); return at >= 0; });
  if (!kept) return '既有的測試案例不見、改寫或被包起來';
  if (casesOf(base).length) return null;
  const rest = lines(head).filter(line => line.trim());
  const all = lines(base).filter(line => line.trim()).every(line => { const at = rest.indexOf(line); if (at >= 0) rest.splice(0, at + 1); return at >= 0; });
  return all ? null : '認不出這個測試檔的案例，無法確定沒有少測';
}
const DECIDES = /只有.{0,12}(?:擁有者|使用者|owner)|(?:擁有者|使用者|owner).{0,16}(?:決定|同意|核准|授權|批准)|(?:ask|only).{0,16}\b(?:owner|human)\b|\b(?:owner|human)\b.{0,16}(?:only|decid|approv|consent)/i;
/** 寫著「誰能決定」的行。 */
export const decisions = text => lines(text).filter(line => DECIDES.test(line)).map(line => line.trim());
/** 改到「誰能決定」的規則。 */
export function decisionReason(base, head) {
  return isDeepStrictEqual(decisions(base), decisions(head)) ? null : '改到「只有擁有者能決定」的規則';
}

/** 範本副本清單：每一項記正本路徑、ron-skills commit 與副本的 sha256（ADR 0001）。 */
export const MANIFEST = 'docs/agents/workflow-templates.json';
const TEMPLATES = /^skills\/engineering\/setup-workflow\/templates\/(?!(?:.*\/)?\.\.?\/)[\w./-]+$/;
/** 清單裡不能自動更新的副本與它們的正本；沒有清單時是空的，讀不到或讀不懂時 null。 */
async function heldCopies(auto, read) {
  const text = await read(MANIFEST, 'base');
  if (text === null) return [];
  try { return Object.entries(JSON.parse(text).copies).flatMap(([path, { template }]) => (auto.includes(path) ? [] : [path, template])); } catch { return null; }
}
/**
 * 範本副本清單的改動為什麼要問：改到的每一項都要在 auto（設定檔的 auto_copies）裡，副本、正本與記下的 sha256 要一致；
 * 不能拿掉還在的副本、換正本，或改清單的其他欄位。
 * touched 是這個 PR 改到的路徑：清單那一項沒動、但副本或正本動了也要核對。bytes(path, side) 讀原始位元組：解碼成文字再比，不同的無效位元組會變成一樣。
 */
export async function manifestReason(base, head, { touched, auto, bytes }) {
  let before, after;
  try { [before, after] = [JSON.parse(base), JSON.parse(head)]; } catch { return '讀不懂範本副本清單'; }
  if (![before, after].every(item => item?.copies && typeof item.copies === 'object')) return '讀不懂範本副本清單';
  const { copies: was, ...rest } = before;
  const { copies: now, ...others } = after;
  if (!isDeepStrictEqual(rest, others)) return '改到範本副本清單的其他欄位';
  const held = path => `範本副本清單的 ${path} 不在可以自動更新的名單（auto_copies）`;
  for (const path of Object.keys(was)) {
    if (Object.hasOwn(now, path)) continue;
    if (!auto.includes(path)) return held(path);
    if (await bytes(path, 'head') !== null) return `從範本副本清單拿掉還在的 ${path}`;
  }
  for (const [path, entry] of Object.entries(now)) {
    const old = Object.hasOwn(was, path) ? was[path] : undefined;
    if (isDeepStrictEqual(old, entry) && !touched.has(path) && !touched.has(entry?.template)) continue;
    if (!auto.includes(path)) return held(path);
    const { template, commit, sha256, ...extra } = entry ?? {};
    if (Object.keys(extra).length || !TEMPLATES.test(template ?? '') || !/^[0-9a-f]{40}$/.test(commit ?? '')) return `範本副本清單的 ${path} 格式不對`;
    if (old && old.template !== template) return `範本副本清單的 ${path} 換了正本`;
    const [copy, source] = [await bytes(path, 'head'), await bytes(template, 'head')];
    if (!copy || !source || !copy.equals(source) || createHash('sha256').update(copy).digest('hex') !== sha256) return `範本副本清單的 ${path} 和正本或雜湊對不上`;
  }
  return null;
}

/**
 * 一個 PR 要問擁有者的原因：[{ path, why }]，空陣列表示程式判定不必問。
 * files：REST `pulls/<n>/files` 的項目；opaque：判斷不了的情形（清單不完整、symlink…）；links：主線的 symlink，
 * 規則用解開 symlink 後的每個名稱比對；read(path, side) 讀 side（'base'｜'head'）的文字內容，沒有那個檔時 null，讀不到時 undefined；bytes 同 read，但回 Buffer。
 */
export async function ownerReasons({ files, opaque, config, links = [], read, bytes }) {
  const reasons = opaque.map(path => ({ path, why: '判斷不了改了什麼' }));
  const decisive = [...DECISIVE, ...checkEntries(config)];
  const guarded = guardedPaths(config);
  const tiers = withLinks(config, links);
  const auto = config.auto_copies ?? [];
  const held = await heldCopies(auto, read);
  if (!held) reasons.push({ path: MANIFEST, why: '讀不到或讀不懂主線的範本副本清單' });
  const touched = new Set(files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean)));
  for (const file of files) {
    const paths = [file.previous_filename, file.filename].filter(Boolean);
    const [from, to] = [paths[0], file.filename];
    const any = (globs, of = paths) => of.some(path => namesOf(path, links).some(name => matchesAny(name, globs)));
    const add = why => { if (why) reasons.push({ path: to, why }); };
    const removed = file.status === 'removed';
    const isTest = any(TESTS);
    const isSkill = paths.some(path => tierOf(path, tiers) === 'skill');
    // 第二級的範本副本清單由程式核對雜湊與正本；從別的檔改名過來的不算。
    const isManifest = paths.length === 1 && to === MANIFEST && tierOf(to, tiers) === 'review';
    const isOwner = paths.some(path => tierOf(path, tiers) === 'owner') || (!isSkill && any(config.protected_paths));
    const isDecisive = any(decisive) || (!isTest && !isManifest && (any(NAMED) || any(guarded, paths.filter(path => !/\.md$/i.test(path)))));
    if (isSkill) add('雲端流程會載入的 skill 本文，合併要擁有者同意');
    if (any(RULES)) add('合併規則、總管、角色鎖或它們的設定');
    else if (any(KEYS)) add('看起來和鑰匙有關');
    else if (isDecisive) add('決定檢查、權限或合併的檔案');
    else if (isOwner) add('第一級保護檔案，合併一定要擁有者同意');
    else if (any(held ?? [])) add('範本副本或它的正本，不在可以自動更新的名單（auto_copies）');
    else if ((removed || paths.length > 1) && (isTest || any(TEST_DIRS))) add('刪除、搬移或改名測試');
    else {
      const rule = isManifest ? manifestReason : isTest ? testReason : any(guarded) ? decisionReason : null;
      if (!rule) continue;
      const [base, head] = [file.status === 'added' ? null : await read(from, 'base'), removed ? null : await read(to, 'head')];
      if (base === undefined || head === undefined) add('讀不到改動前後的內容');
      else if (isManifest) add(await manifestReason(base, head, { touched, auto, bytes }));
      else if (base === null) continue;
      else if (isTest && base === head) add('測試檔只改了檔案權限，可能不再執行');
      else add(rule(base, any(isTest ? TESTS : guarded, [to]) ? head ?? '' : ''));
    }
  }
  return reasons;
}
