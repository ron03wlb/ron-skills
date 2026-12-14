// 假的 ron-skills 的 setup-workflow 目錄：把 copy-templates.mjs 與它（靜態 import、requires 宣告）的相依閉包照原相對位置複製進去。
// 不再手列 copy-templates.mjs import 了什麼：它每多一個 import 就不必改三個測試（#851、#929 各改過一輪）。
import { fileURLToPath } from 'node:url';
import { copyScripts } from '../../skills/engineering/setup-workflow/templates/test/script-deps.mjs';

/** 真的 setup-workflow 目錄（絕對路徑，不帶結尾斜線）。 */
export const SETUP_WORKFLOW = fileURLToPath(new URL('../../skills/engineering/setup-workflow', import.meta.url));

/** 把 copy-templates.mjs 加上 `extra`（相對 setup-workflow 的路徑，如 'scripts/skill-brings.mjs'）的相依閉包複製進 `skillDir`；回複製的相對路徑。 */
export const copyCopier = (skillDir, extra = []) => copyScripts(SETUP_WORKFLOW, skillDir, ['scripts/copy-templates.mjs', ...extra]);
