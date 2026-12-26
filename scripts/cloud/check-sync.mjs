#!/usr/bin/env node
// 比對這個 repo 的雲端流程檔與 skill 副本有沒有走樣：內容要和清單 .claude/cloud-flow-sync.json 記的 SHA-256 相同，不能多、不能少。
// 清單與副本由 ron-skills 的 scripts/cloud-sync.mjs 產生；這支隨副本一起進 consumer，接進它自己的完整檢查。不連網路。
// 用法：node scripts/cloud/check-sync.mjs [<repo 根目錄，預設目前目錄>]
// 設定檔（.github/cloud-flow.json）打開或換了 coordinator 之後沒有重跑 cloud-sync.mjs，流程檔會少了或多了，也算走樣。
// stdout：沒走樣印 `CLOUD_SYNC_OK <檔數>`、exit 0；否則每個檔一行 `CLOUD_SYNC_DRIFT <missing|changed|extra> <路徑>`、流程檔和設定檔對不上時一行 `CLOUD_SYNC_DRIFT workflows <說明>`、exit 1。讀不到清單 exit 2。
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, wantsWorkflows } from './lib/config.mjs';

export const MANIFEST = '.claude/cloud-flow-sync.json';

/** 檔案內容的 SHA-256；symlink 記它的目標，不跟過去。 */
export function digest(path) {
  const link = lstatSync(path).isSymbolicLink();
  return `${link ? 'link:' : ''}${createHash('sha256').update(link ? readlinkSync(path) : readFileSync(path)).digest('hex')}`;
}

/** dir 底下的全部檔案與 symlink（不跟進 symlink），相對 root 的路徑，排序過。 */
export function filesIn(root, dir) {
  const path = join(root, dir);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) return [dir];
  return readdirSync(path).filter(name => name !== '.DS_Store').flatMap(name => filesIn(root, join(dir, name))).sort();
}

/** 走樣的檔：[{ kind, path }]。manifest.managed 是整個目錄都由同步管理的路徑，裡面多出來的檔也算。 */
export function drift(root, manifest) {
  const listed = Object.entries(manifest.files);
  const changed = listed.flatMap(([path, hash]) => {
    const at = join(root, path);
    if (!lstatSync(at, { throwIfNoEntry: false })) return [{ kind: 'missing', path }];
    return digest(at) === hash ? [] : [{ kind: 'changed', path }];
  });
  const extra = manifest.managed.flatMap(dir => filesIn(root, dir)).filter(path => !Object.hasOwn(manifest.files, path)).map(path => ({ kind: 'extra', path }));
  return [...changed, ...extra];
}

/** 流程檔和設定檔對不上的說明，沒問題時 null。ron-skills 自己的流程檔不由同步管，清單沒有來源 commit，不查。 */
export function workflowDrift(root, manifest) {
  if (!manifest.source?.ronSkills) return null;
  let text;
  try { text = readFileSync(join(root, CONFIG_PATH), 'utf8'); } catch { text = null; }
  const wants = wantsWorkflows(text);
  if (wants === Object.keys(manifest.files).some(path => path.startsWith('.github/workflows/'))) return null;
  return `${wants ? '流程已打開，但少了 GitHub Actions 的流程檔' : '流程沒打開或總管在雲端執行，卻還有 GitHub Actions 的流程檔'}：重跑 ron-skills 的 cloud-sync.mjs`;
}

export function main([root = '.', ...rest]) {
  if (rest.length) { console.error('用法：node scripts/cloud/check-sync.mjs [<repo 根目錄>]'); return 2; }
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')); } catch (error) { console.error(`讀不到 ${relative('.', join(root, MANIFEST))}：${error.message}`); return 2; }
  const found = drift(root, manifest);
  for (const { kind, path } of found) console.log(`CLOUD_SYNC_DRIFT ${kind} ${path}`);
  const workflows = workflowDrift(root, manifest);
  if (workflows) console.log(`CLOUD_SYNC_DRIFT workflows ${workflows}`);
  if (!found.length && !workflows) console.log(`CLOUD_SYNC_OK ${Object.keys(manifest.files).length}`);
  return found.length || workflows ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
