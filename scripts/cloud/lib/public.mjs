// 會留在公開 Issue 上的回報：拿掉網址、本機路徑與 git 的原始輸出。寧可多拿掉，完整的內容在那個 session 自己的紀錄裡看。

/** 合併工作的回報只留這些固定格式的行。 */
const MERGE_LINE = /^(?:ACTION merge(?:-skipped|-refused)? .*|MERGE_SKIPPED .*|NOT_HERE .*|TICK_BUSY|DISABLED|exit=\d+)$/;
const GIT = '（git 的輸出已略過）';

/** 錯誤訊息或做不到的說明，拿掉不能公開的部分。 */
export const scrub = text => text.replaceAll('\r', '')
  .replace(/(?:\b(?:fatal|error|remote|hint|warning): |^\s*! \[|^\s*To (?=\S+$)).*$/gm, GIT)
  .replaceAll(new RegExp(`(?:${GIT}\\n)+${GIT}`, 'g'), GIT)
  .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>，。）」]+/gi, '（網址）')
  .replace(/\b[\w.-]+@[\w.-]+:[\w./-]+|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '（網址）')
  .replace(/(?<![\w./-])(?:~|\/[^\s/'"`<>():，。；：、）」]+)(?:\/[^\s/'"`<>():，。；：、）」]*)+/g, '（路徑）');

/** 合併工作的回報內文：不論檔案裡寫了什麼，只留固定格式的行。 */
export function mergeReport(text) {
  const kept = text.replaceAll('\r', '').split('\n').map(line => line.trimEnd()).filter(line => MERGE_LINE.test(line));
  return scrub(kept.length ? kept.join('\n') : '沒有固定格式的結果行，原因看這個 session 自己的紀錄。');
}
