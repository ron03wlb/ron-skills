import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pilotDocs } from './helpers/pilot-docs.mjs';

// #245：pilot-land、pilot-close 改成 setup-workflow 正本的副本後，ron-skills 的專案值改由參數給。少了旗標時指令照樣跑完：
// pilot-land 改跑 `bin/check`（沒有 --upstream，看不到 overlay 漂移）、條目衝突與流程站戳記都變成 STOP conflict；pilot-close 沒有 --repo 就 exit 2。
// 所以 adapter 裡每一條這兩支的指令都要帶上 ron-skills 的值。
// Pilot 段連到的每份都掃（#344 拆出 pilot-round.md 時，寫死的清單會漏掉搬過去的 Stage）。
const FILES = pilotDocs.map(({ path }) => path);
const LAND_FLAGS = "--check-command 'bin/check --upstream' --resolver scripts/pilot-resolve.mjs";
const CLOSE_FLAGS = '--repo ron03wlb/ron-skills';
// #857：batch 的 Stage（`<key>`、`req-<n> --branch …`）另帶 `--macos-job checks-macos`，改到腳本的批次才會在 Regression 加跑 macOS；
// 少了它指令照樣跑完，只是又回到 Push gate 的 PR 才看到 macOS 專屬的失敗。sync-main 與 push 不用它。
const STAGE_FLAGS = '--macos-job checks-macos';
const landOk = command => command.includes(LAND_FLAGS) && (/pilot-land\.mjs (sync-main|push)(\s|$)/.test(command) || command.includes(STAGE_FLAGS));

/** 文字裡反引號包住、以 `node ` 開頭的 pilot-land／pilot-close 指令，缺了 ron-skills 旗標的那些。 */
export function missingFlags(text) {
  return [...text.matchAll(/`(node [^`]*?pilot-(land|close)\.mjs[^`]*)`/g)]
    .filter(([, command, name]) => !(name === 'land' ? landOk(command) : command.includes(CLOSE_FLAGS)))
    .map(([, command]) => command);
}

test('adapter 的 pilot-land、pilot-close 指令都帶 ron-skills 的專案值', () => {
  let seen = 0;
  for (const file of FILES) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    seen += [...text.matchAll(/`node [^`]*?pilot-(land|close)\.mjs/g)].length;
    assert.deepEqual(missingFlags(text), [], file);
  }
  // Stage、sync-main、請求分支與 Close 都有指令：零命中表示 regex 沒認得寫法。
  assert.ok(seen >= 4, `只找到 ${seen} 條指令`);
});

test('缺旗標的寫法被抓到', () => {
  assert.deepEqual(missingFlags('跑 `node scripts/pilot-land.mjs <key>`，再 `node scripts/pilot-close.mjs <key> <pr> <merge sha>`'),
    ['node scripts/pilot-land.mjs <key>', 'node scripts/pilot-close.mjs <key> <pr> <merge sha>']);
  assert.deepEqual(missingFlags(`\`node <stage worktree>/scripts/pilot-land.mjs sync-main ${LAND_FLAGS}\`、\`node scripts/pilot-close.mjs 1 2 abc ${CLOSE_FLAGS}\``), []);
  // #857：Stage 的指令少了 --macos-job 也算缺；push 與 sync-main 不必帶。
  assert.deepEqual(missingFlags(`\`node scripts/pilot-land.mjs <key> ${LAND_FLAGS}\`、\`node scripts/pilot-land.mjs req-<行號> --branch retro/<x> ${LAND_FLAGS}\``),
    [`node scripts/pilot-land.mjs <key> ${LAND_FLAGS}`, `node scripts/pilot-land.mjs req-<行號> --branch retro/<x> ${LAND_FLAGS}`]);
  assert.deepEqual(missingFlags(`\`node scripts/pilot-land.mjs <key> ${LAND_FLAGS} ${STAGE_FLAGS}\`、\`node scripts/pilot-land.mjs push --title 'x' ${LAND_FLAGS}\``), []);
});
