// 這個 session 自己用了多少 token：讀 Claude Code 存在本機的對話紀錄（含子代理），依模型加總，組成留言裡的 CLOUD_USAGE 行。
// 只取模型名稱與四個數字，不碰對話內容。同一個請求在紀錄裡會有好幾行，只算一次。讀不到就是 unknown，不丟錯：用量不能影響回報。
// 算到回報當下為止，之後的收尾（例如最後那次 tick）不在內。
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { format } from './protocol.mjs';

const FIELDS = { input: 'input_tokens', cacheRead: 'cache_read_input_tokens', cacheWrite: 'cache_creation_input_tokens', output: 'output_tokens' };
const isCount = value => Number.isSafeInteger(value) && value >= 0;

/** 這個 session 的主紀錄，加上同名資料夾裡所有子代理的紀錄；找不到主紀錄時是空的。 */
function transcripts(env) {
  const id = env.CLAUDE_CODE_SESSION_ID ?? '';
  if (!/^[\w-]+$/.test(id)) return [];
  const root = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(({ name }) => {
    const dir = join(root, name);
    const names = readdirSync(dir);
    if (!names.includes(`${id}.jsonl`)) return [];
    const agents = names.includes(id) ? readdirSync(join(dir, id), { recursive: true }).filter(path => path.endsWith('.jsonl')).map(path => join(dir, id, path)) : [];
    return [join(dir, `${id}.jsonl`), ...agents];
  });
}

/** 一份紀錄的每一行；最後一行可能正在寫，讀不懂就略過，其他行讀不懂時丟錯（數字會少算）。 */
function records(path) {
  const lines = readFileSync(path, 'utf8').split('\n');
  return lines.flatMap((line, at) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; } catch (error) { if (at === lines.length - 1) return []; throw error; }
  });
}

/** 依模型加總：[{ model, input, cacheRead, cacheWrite, output }]，照模型名稱排序；讀不到或不完整時 null。 */
export function sessionUsage(env = process.env) {
  try {
    const requests = new Map();
    for (const path of transcripts(env)) {
      for (const { type, requestId, message } of records(path)) {
        // <synthetic> 是 Claude Code 自己補的訊息，沒有送出請求。
        if (type !== 'assistant' || !message?.usage || message.model === '<synthetic>') continue;
        const counts = Object.fromEntries(Object.entries(FIELDS).map(([key, field]) => [key, message.usage[field] ?? 0]));
        const key = requestId ?? message.id;
        if (!key || !/^[\w.:@/[\]-]+$/.test(message.model ?? '') || !Object.values(counts).every(isCount)) return null;
        // 同一個請求的各行數字通常相同；邊收邊寫時後面的較大，取最大的。
        const seen = requests.get(key);
        requests.set(key, { model: message.model, ...Object.fromEntries(Object.entries(counts).map(([name, value]) => [name, Math.max(value, seen?.[name] ?? 0)])) });
      }
    }
    if (!requests.size) return null;
    const totals = new Map();
    for (const { model, ...counts } of requests.values()) {
      const total = totals.get(model) ?? { model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
      for (const name of Object.keys(FIELDS)) total[name] += counts[name];
      totals.set(model, total);
    }
    return [...totals.values()].sort((a, b) => (a.model < b.model ? -1 : 1));
  } catch { return null; }
}

/** 留言裡的用量：每個模型一行，讀不到時一行 unknown。 */
export const usageLines = ({ id, role }, usage) => (usage ?? [{}]).map(item => format.usage({ id, role, ...item })).join('\n');
