// 實測用，不合併：雲端跑完整檢查時一定失敗（雲端是 Linux），本機照常通過。用來證明沒過的檢查會擋住合併。
import assert from 'node:assert/strict';
import { test } from 'node:test';

test('實測：在 Linux 上故意失敗', () => assert.notEqual(process.platform, 'linux'));
