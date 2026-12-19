// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 假 Orca CLI 的回應一律從真實樣本長出來，測試替身才不會和真實輸出形狀分家
// （曾發生：假 Orca 回 `{ satisfied }`、真實是 `{ wait: { satisfied } }`，測試全綠、派工兩次都誤報 tui-timeout）。
// 樣本在 fixtures/orca/<名稱>.json，是 `"$ORCA_CLI_COMMAND" terminal <子指令> --json` 的 `result`（字串已去識別化）；Orca 改版時重錄樣本：
//   "$ORCA_CLI_COMMAND" terminal wait --terminal <h> --for tui-idle --timeout-ms 3000 --json → wait.json，其餘依檔名類推。
// 平台：fixtures/orca/ 是 WSL 上錄的，fixtures/orca/macos/ 是 macOS Orca 1.4.245 重錄的（create、list、read、send 多出欄位，
// 其餘 WSL 的欄位都在且型別相同）。`FAKE_ORCA_PLATFORM=macos` 換成 macOS 樣本，兩份都要跑：檢查入口要以它再跑一次
// 呼叫 `orcaReplySource` 的測試檔（ron-skills 的 bin/check 以 `grep -l orcaReplySource` 挑檔；採用的 repo 自行接進自己的檢查入口）。
// list-visual.json 是 `terminal list --include-visual-layouts` 的 result，形狀依 WSL 真實輸出；macos/ 那份是同形狀的副本，還沒在 macOS 重錄。
// worktree-list.json 是 `worktree list --json` 的 result（WSL Orca 錄，只留一列，路徑是 WSL 的 UNC 形式 `\\wsl.localhost\<distro>\…`）；
// macos/ 那份是同形狀的副本、路徑改成 POSIX，還沒在 macOS 重錄（#394）。
// chat-rename.json、agent-list.json、bot-chats.json 是 `chat rename`、`agent list`、`bot chats` 的 result（macOS Orca 1.4.271 錄，#335，只留一列並去識別化）；
// 頂層 fixtures/orca/ 那份是同形狀的副本，Orca 聊天只在 macOS 錄過。
// read-working.json 是工作中 Claude Code session 的 `terminal read` result（WSL Orca 1.4.271 錄，#507：畫面有 spinner 行、`draft` 是未送出的草稿）；
// macos/ 那份是 macOS Orca 1.4.288 錄的（#828，Claude Code v2.1.337；指令同 #507：自己的丟棄式分頁送長工作、打不送出的草稿、spinner 還在時
// `"$ORCA_CLI_COMMAND" terminal read --terminal <h> --json`），回應行開頭是 `⏺`（WSL 是 `●`），spinner 行是 `· Drizzling… (16s …)`。
// 與 WSL 逐位元組相同的 macOS 樣本（agent-list、bot-chats、chat-rename、close、rename、wait）在 macOS 核對過（#828，Orca 1.4.288）：
// close、rename、wait 以丟棄式分頁重跑同一條指令，結構相同；
// agent-list、bot-chats 是 macOS 錄的（見上），重跑後樣本的欄位與型別都還在；真實輸出另有變化：`lastAssistantMessage`、`lastSaid` 可能是 null，
// 部分 chat 列沒有 `repo` 鍵（樣本那列有；本 repo 的腳本不讀 agent 的 `repo`）；
// chat-rename 是 macOS 1.4.271 錄的，Orca 沒有關掉 chat 的指令、改名會動到真的 chat，沒有重跑。
// 用法：在假 CLI 的原始碼裡放 `${orcaReplySource()}`，之後 `reply('wait', { wait: { satisfied } })` 印出 `{ ok: true, result }`。
// patch 只能覆寫樣本已有的欄位；寫了樣本沒有的欄位會丟錯，替身因此無法自創真實 Orca 沒有的形狀。陣列整個取代，每個元素以樣本第一個元素為底。
// 物件 patch 逐鍵合併：樣本有、patch 沒寫的兄弟鍵照樣留下（陣列元素也一樣，以樣本第一個元素為底）。例如 list-visual 的
//   `panes: { second: { handle: SELF } }` 合併後 `first` 仍是樣本的 term_sample，tab-state 的 isSplitChild 就把本 pane 當成 split 出來的
//   （#503 第 2 項：只印 TAB_STATE_SKIP split，測試看起來像「記錄沒變」）。要整個換掉一個物件時，把樣本上它的每個鍵都寫進 patch（如 `panes: { first: …, second: … }`）。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, 'fixtures/orca');

export const ORCA_PLATFORMS = ['wsl', 'macos'];

/** 縮短 orca-session-send 的等待，讓重送與兩輪 TUI 等待在測試裡瞬間跑完。 */
export const FAST = { SESSION_TUI_WAIT_MS: '10', SESSION_SEND_CONFIRM_MS: '1', SESSION_SEND_RESEND_MS: '1', SESSION_SEND_LATE_RESEND_MS: '1' };

/** 該平台的樣本：`{ <名稱>: result }`。 */
export function orcaSamples(platform) {
  if (!ORCA_PLATFORMS.includes(platform)) throw new Error(`fake-orca：FAKE_ORCA_PLATFORM=${platform} 不是 ${ORCA_PLATFORMS.join('、')}`);
  const from = platform === 'wsl' ? dir : join(dir, platform);
  return Object.fromEntries(readdirSync(from).filter(file => file.endsWith('.json'))
    .map(file => [file.replace(/\.json$/, ''), JSON.parse(readFileSync(join(from, file), 'utf8'))]));
}

export const ORCA_SAMPLES = orcaSamples(process.env.FAKE_ORCA_PLATFORM ?? 'wsl');

export function mergeSample(sample, patch, path) {
  if (Array.isArray(patch)) {
    if (!Array.isArray(sample)) throw new Error(`fake-orca：${path} 在真實樣本不是陣列`);
    return patch.map((item, i) => mergeSample(sample[0], item, `${path}[${i}]`));
  }
  if (patch === null || typeof patch !== 'object') return patch;
  if (sample === null || typeof sample !== 'object' || Array.isArray(sample)) {
    if (sample === null) return patch;
    throw new Error(`fake-orca：${path} 在真實樣本不是物件`);
  }
  const merged = { ...sample };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in sample)) throw new Error(`fake-orca：${path}.${key} 不在真實樣本`);
    merged[key] = mergeSample(sample[key], value, `${path}.${key}`);
  }
  return merged;
}

/** 嵌進假 CLI（CommonJS）原始碼的片段：定義 `reply(name, patch)` 與 `fail(code)`。 */
export function orcaReplySource() {
  return `const ORCA_SAMPLES = ${JSON.stringify(ORCA_SAMPLES)};
const mergeSample = ${mergeSample.toString()};
const reply = (name, patch = {}) => console.log(JSON.stringify({ ok: true, result: mergeSample(ORCA_SAMPLES[name], patch, name) }));
const fail = code => console.log(JSON.stringify({ ok: false, error: { code } }));`;
}

// 嵌進假 CLI（CommonJS）原始碼的共用檔頭：定義 `fs`、`has(k)`、`arg(k)`，（給 log 路徑時）先把呼叫記進 log，再套 Orca 的參數驗證。
// 原始碼在 template literal 裡：反斜線寫兩次（換行寫 '\\n'），不寫反引號（註解也不行，否則測試報 SyntaxError，#429、#981）。
// `arg(k)` 旗標不存在時回 undefined（舊的 `process.argv[process.argv.indexOf(k) + 1]` 會回 process.argv[0]，node 執行檔路徑）。
// Orca 1.4.312 起 `terminal send` 拒絕空的 --text（印 invalid_argument、exit 1）：只送 Enter 要單獨帶 --enter（#979）；
// 驗證在記 log 之後，被拒的呼叫仍留在 log 裡。用法：`${fakeOrcaPrelude(log)}`，測試自己不再宣告 fs、has、arg。
export function fakeOrcaPrelude(log) {
  return `const fs = require('fs'); const has = k => process.argv.includes(k); const arg = k => has(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined;
${log === undefined ? '' : `fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\n`}if (process.argv[2] === 'terminal' && process.argv[3] === 'send' && has('--text') && !arg('--text')) {
  console.log(JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'Missing value for --text' } })); process.exit(1);
}`;
}
