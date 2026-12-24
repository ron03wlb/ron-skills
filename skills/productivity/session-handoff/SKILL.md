---
name: session-handoff
description: For Orca bots only — before a new Home chat opens (when the owner says to switch, or by the bot itself under the context hook's auto mode), land the conversation's live state into the bot's own MEMORY.md and items and write a fixed snapshot at memory/session-handoff.md that the new chat picks up. Use when the owner asks for a new chat (「換新聊天」「交接」), the context-handoff hook fires in auto mode, an Orca bot conversation grows long, or work reaches a stopping point. Not for handing work to another agent: a one-off handoff document is `handoff`, and continuing in a background agent is `claude-handoff`. User-facing output in Traditional Chinese.
---

# Session Handoff

A fresh Orca Home chat auto-reads only SOUL.md + MEMORY.md. So before the chat turns over, this skill lands everything a new chat needs and writes one snapshot the new chat can pick up from. **Durable facts go to MEMORY.md/items; the snapshot is the ephemeral "where am I right now".** Talk to the owner in Traditional Chinese.

Four ways it starts:

- **Context hook, `ask` mode (the default; owner-decided 2026-12-14, CoS item 370: the owner decides when to hand off)**: the Stop hook `scripts/context-handoff-hook.mjs` blocks the turn when the chat's context reaches the threshold (see "Context hook"). First run `orca bot chats`: if the row marked `(this chat)` is not titled「Home Chat」(a scheduled, side or topic chat), do nothing and end the turn. If it is Home, only end the reply with one line for the owner:「context 已到約 <n> 萬，要交接時說一聲『換新聊天』」. Do not run this skill, write the snapshot, or run `orca bot new-chat`.
- **Owner says to switch** (「換新聊天」「交接」or similar, including after the `ask` reminder): steps 0–3, then step 4 in its **switch** form: you run `orca bot new-chat` yourself as the last action.
- **Context hook, `auto` mode** (only a bot whose `.claude/context-handoff.json` sets `"mode": "auto"`): same Home check; if Home, steps 0–3, then step 4 in its **switch** form, with the line「context 已到約 <n> 萬，已寫好交接並換到新的主聊天。」.
- **Owner invokes `/session-handoff`, or on your own** without asking, when a unit of work reaches a stopping point (owner-approved, 2026-11-20): steps 0–3, then step 4 in its **summary** form. On your own, the summary opens with「我先做了交接」so the owner knows why.

Landing to memory, items and the snapshot is reversible, so no confirmation is needed.

## 0. Locate the bot home

The bot home is the folder holding this bot's SOUL.md and MEMORY.md (the primary working directory). Confirm MEMORY.md and the `memory/` directory exist there; the snapshot and any topic files are written under it. Done when the home path and MEMORY.md are confirmed.

## 1. Scan live state and categorize

Read the current conversation top-to-bottom and sort its still-live state into these buckets. Pull the machine-readable side from Orca, not memory:

- **進行中的交辦 / worker**：`orca bot work list` (worker, dispatch id, PR + CI, age) and anything in this chat handed to a worker. Record each as `dispatch:<id>` with its PR URL when known.
- **需 owner 的未決決策**：open questions waiting on the owner — each with one line of context and, where the answer is a known set, the options.
- **owner 新偏好 / 指示**：preferences or instructions the owner gave this chat that should outlive it (how to work, what to avoid, naming, cadence).
- **未完成的追蹤 / items**：`orca bot item list` — which deliverables are In progress / Needs you, and what each is waiting on.
- **下一步 TODO**：the concrete next actions, in order, with enough detail that a fresh context can start without re-deriving them.
- **在等誰回覆**：open threads waiting on a person, another bot, CI, or a deadline — name who/what and where the reply lands. Include any waits already set (`orca automations list`).

Done when every live thread in the conversation lands in exactly one bucket, with its Orca id/link attached where one exists.

## 2. Land the durable facts

Separate what must survive any chat (→ long-term memory) from what is only "current position" (→ snapshot, step 3).

- **MEMORY.md**: one line per fact, dated, newest first; details in `memory/<topic>.md`. Follow this bot's memory conventions. owner preferences/instructions → a `feedback` memory (with why + how-to-apply); ongoing work/goals/constraints not derivable from code or git → a `project` memory (convert relative dates to absolute). Do **not** store secrets, or things the repo/git already records. Check for an existing memory that covers it and update rather than duplicate; add the one-line pointer to MEMORY.md.
- **Items**: for each trackable deliverable or owner decision, `orca bot item add`/`item comment`/`item set` so it is visible after the chat turns over. Put a decision the owner must make on its item and set it to Needs you; link known workers/PRs with `orca bot item link`.

Done when nothing that must outlive this chat exists only in the conversation — it is in MEMORY.md, a topic file, or an item.

## 3. Write the handoff snapshot

Write the fixed-location snapshot `memory/session-handoff.md`. **Overwrite** the single current snapshot (durable facts already live in MEMORY.md/items, so the snapshot always reflects only "now"); if the outgoing one still has unfinished threads worth keeping verbatim, move it to `memory/handoffs/<YYYY-MM-DD>.md` first. Structure:

```markdown
# 交接快照

日期：<YYYY-MM-DD>　狀態：接續中
來源 chat：<orca session id if known>

## 現在進行到哪
- <2–5 lines: what was just done, what state the work is in>

## 下一步（接手先做這些）
1. <ordered concrete actions>

## 進行中的 worker / 交辦
- dispatch:<id> — <what> — <PR URL + CI state>

## open threads / 在等誰
- <who/what, where the reply lands, any wait automation id>

## 需 owner 決策
- <item #n / question, with options if known>

## 指標（給週報 C 欄）
- adopted / 關閉 issue / PR / 已做的可逆決策 / 需決策項 / 卡住 / 風險
```

Keep it skimmable — links and ids, not prose. Done when the snapshot is written and every step-1 bucket with live content appears in it.

## 4. Summary, then the new chat

**Summary form** (`/session-handoff`, or you ran it on your own): give the owner a short 交接摘要 in chat (Traditional Chinese): what was landed to memory/items, the snapshot path, the top 3 next steps, and anything waiting on them. Ask them to verify; the owner opens the new chat when ready (`orca bot new-chat`, or by saying「換新聊天」); do not open it yourself.

**Switch form** (the owner said to switch, or the context hook fired in `auto` mode in the Home Chat): the old chat is collapsed once the new one opens, so the owner may never see the answer they were waiting for there. Write the final message first, then turn over:

1. Restate in full the previous answer the owner was waiting on (not a summary of it), then the 交接摘要. In `auto` mode end with the line「context 已到約 <n> 萬，已寫好交接並換到新的主聊天。」.
2. As the last action, run `orca bot new-chat`.
3. If it fails, end the reply with the error and ask the owner to say「換新聊天」again or open the new chat themselves. Do not retry in a loop.

Done when the new Home chat is open, or the owner has the failure reason.

## 5. Picking up in the new chat

A fresh Home chat auto-reads SOUL.md + MEMORY.md only. For it to continue seamlessly it must also read `memory/session-handoff.md`. Two ways, in order of preference:

1. **SOUL.md line (the owner adds it by hand; this skill never writes SOUL.md)**: under `## How I work`, the line `- 開新 chat 先讀 memory/session-handoff.md（沒有就略過）：狀態是「接續中」就照「下一步」接續，接完把狀態改成「已接續」。`
2. **Fallback while a bot's SOUL.md lacks that line**: the step-4 summary ends with 「新 chat 請先讀 memory/session-handoff.md 接續」 for the owner to paste as the new chat's first message.

On pickup: read the snapshot, re-check each item/worker/thread is still live (item mail can repeat; a worker may have finished), do the "下一步", then set the snapshot 狀態 to `已接續` or refresh it for the next handoff. Done when the new chat has resumed the "下一步" and the snapshot reflects the new position.

## Context hook

`scripts/context-handoff-hook.mjs` is the single source; each bot's `.claude/settings.json` Stop hook points at it through the synced skill (on Windows: `node "<your Windows user folder>/.claude/skills/session-handoff/scripts/context-handoff-hook.mjs"`, with that folder written out in full). Other Stop hooks stay as their own entries. The bot home is `$CLAUDE_PROJECT_DIR` (else the hook input's `cwd`); per-session state is under `<home>/.scratch/context-handoff/`.

- **Mode**: `"mode"` in the same `<home>/.claude/context-handoff.json`, `"ask"` or `"auto"`; absent means `"ask"`, and any other value warns and falls back to `"ask"`. `ask` only tells the bot to remind the owner (the reason names neither this skill nor `new-chat`); `auto` tells it to run this skill and `orca bot new-chat` itself.
- **Threshold, first match wins**: env `CONTEXT_HANDOFF_THRESHOLD` > `<home>/.claude/context-handoff.json` `{ "threshold": 200000 }` (each bot pins 200000) > computed from this bot's own transcripts > 200000.
- **Computed**: new-chat start median + √(2 × handoff cost × per-call growth median), over the newest 200 sessions, sidechains skipped, each `message.id` counted once; handoff cost defaults to 2,000,000 tokens (`handoffCost` in the same file, or env `CONTEXT_HANDOFF_COST`); clamped to 130000–200000. Fewer than 5 sessions of 30+ calls means the default. Cached a day in `threshold.json`.
- **Repeats**: fires once at the threshold and once per further step (`step`, default 100000: 20 萬, 30 萬…), never twice at the same level in one session.
- **Errors are loud**: an unreadable transcript, config, or transcript directory produces a `systemMessage` warning (once per session and kind) and a line in `errors.log`.
- **Suggested value**: `node scripts/context-handoff-suggest.mjs <bot home>` prints the computed threshold, the numbers behind it, the threshold in effect, and the mode.
