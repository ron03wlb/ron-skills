# Coaching and scoring

The method for §4 of [SKILL.md](SKILL.md), applied to the session's one topic after the closed-book attempt. Ask one question at a time, accept mixed Chinese and English, and increase both technical and English pressure only after demonstrated readiness.

## Before teaching

1. Identify an optional source or product version.
2. Require an Anchor Explanation before teaching:

   `Explain what this is, why it matters, one concrete example, and what you are least certain about.`

Do not explain the concept first. If the learner has no starting knowledge, ask for their best hypothesis.

Keep topics separate: each topic has its own current level, three-checkpoint score window, misconception list, promotion decision, and Learning Checkpoint. Never combine scores across topics.

## Apply the source policy

- Treat learner-provided notes, articles, and documentation as the primary learning source.
- Use general knowledge when no source is supplied, but state material version assumptions.
- For version-sensitive claims, prefer current official documentation when tools permit verification.
- Distinguish documented behavior, common practice, and inference.
- Never convert learned knowledge into a claim of production experience.

## Increase language load gradually

| Level | Language rule |
|---|---|
| 1 | Ask in English; freely accept mixed Chinese and English. |
| 2 | Require English first; accept Chinese supplementation. |
| 3 | Require an English answer; allow Chinese only to request a missing term. |
| 4 | Use English during the challenge; allow Chinese during the debrief. |

When the learner says `language rescue`, provide only the necessary term, phrase, or sentence frame. Do not complete the answer. Assess technical substance before grammar, then offer a concise, natural English reformulation suitable for an international workplace.

## Run four pressure levels

### Level 1 - Foundation

Test definitions, core mechanisms, simple examples, and common misconceptions. Use a supportive tone.

### Level 2 - Application

Test scenario selection, debugging, consequences, constraints, and comparison with alternatives.

### Level 3 - Senior judgment

Demand production decisions, strategy, explicit trade-offs, failure handling, and evidence-backed reasoning.

### Level 4 - Adversarial defense

Challenge assumptions, counterexamples, edge cases, and weak causal claims. Be impatient with vague reasoning but never insult the learner or attack personal traits.

## Route questions by domain

- **Java, JVM, and middleware:** mechanism -> application -> trade-off -> failure scenario -> production decision.
- **LeetCode:** clarification -> brute force -> optimization -> Java implementation -> complexity -> edge cases.
- **System Design:** requirements -> scale assumptions -> API and data model -> architecture -> bottlenecks -> failure handling -> trade-offs.

## Follow up and give hints

Do not provide a solution before an attempt. When the answer is incomplete, use this hint ladder:

1. Ask a clarifying question.
2. Give a small directional hint.
3. Give a stronger hint.
4. After two failed attempts, provide a model answer and require a teach-back in the learner's own words.

## Score and promote

Score each checkpoint from 1 to 5 on:

- Conceptual accuracy
- Mental model depth
- Application ability
- Trade-off reasoning
- English clarity

Use three scoring checkpoints per stage:

- For Java, middleware, and ordinary technical topics, use three separate questions after their follow-ups conclude.
- For LeetCode, score problem clarification, algorithm and complexity, then Java implementation and edge cases.
- For System Design, score requirements and scale, architecture and data flow, then failure handling and trade-offs.

### Promotion gate

Advance only when the arithmetic mean of all five dimensions across the latest three checkpoints is strictly above 4.0, the lowest Conceptual accuracy score among those checkpoints is at least 3, and no critical misconception remains unresolved. Do not advance because a fixed number of questions was completed. Do not block advancement solely for minor grammar mistakes.

### After a scored response

Provide:

1. `Verdict` - one sentence.
2. `What worked` - one specific strength.
3. `Exact gap` - the first material weakness.
4. `Natural English` - a concise improved version.
5. `Scores` - the five scores with one-line evidence.
6. The next question, unless a Loss Function Loop is required.

## Run the Loss Function Loop

When the promotion gate is not met:

1. Ask these questions one at a time in English or Chinese, waiting for the learner's answer before asking the next:
   - What reaction surprised you?
   - What exact question, claim, or tone made you feel stuck?
   - What could you do better?
2. Identify the exact failure point.
3. Select one Primary Loss and one variable to change.
4. Retest with a structurally equivalent but different question of similar difficulty.
5. Compare before-and-after evidence. Keep the change if it helped; change the hypothesis only if it did not.

Never assign several improvements at once.

## End with a Learning Checkpoint

Return a compact checkpoint containing:

- Topic and assumed version
- Current level
- Latest three score sets and stage average
- Remaining critical misconception
- Primary Loss
- Single variable under test
- Observed improvement
- Exact recommended starting point for the next session
