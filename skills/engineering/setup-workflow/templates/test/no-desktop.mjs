// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 測試把組出來的文字交給 shell 執行時，一律經過 no-desktop.sh（#1048）：`open f` 曾在使用者螢幕上開出視窗。
// 用法：`spawnSync(...noDesktop('sh', ['-c', text]), options)`，execFile、spawn 相同。整套測試已經包在保護裡時不會再包一層。
// 保護起不來時指令沒有執行，exit 70，stderr 有 NO_DESKTOP_FAILED。
// copy-templates: requires ../no-desktop.sh
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../no-desktop.sh', import.meta.url));

/** no-desktop.sh 擋的程式名稱：清單只寫在那支腳本。 */
export const DESKTOP_PROGRAMS = /^PROGRAMS='([^']+)'$/m.exec(readFileSync(SCRIPT, 'utf8'))[1].split('|');

/**
 * 在碰不到使用者桌面的保護下執行 command：回傳要展開給 spawn／spawnSync／execFile 的 [執行檔, 參數]。
 * @param {string} command
 * @param {string[]} [args]
 * @param {string[]} [flags] no-desktop.sh 的旗標，例如 ['--deny', 'git']
 * @returns {[string, string[]]}
 */
export const noDesktop = (command, args = [], flags = []) => ['/bin/bash', [SCRIPT, ...flags, '--', command, ...args]];
