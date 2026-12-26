---
name: code-review
description: "Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented coding standards?) and Spec (does the code match what the originating issue/spec asked for?). Runs both reviews in parallel sub-agents and reports them side by side. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to \"review since X\"."
---

Two-axis review of the changes since a fixed point the user supplies:

- **Standards**: does the code conform to this repo's documented coding standards?
- **Spec**: does the code faithfully implement the originating issue / spec?

Both axes run as **parallel sub-agents** so they don't pollute each other's context, then this skill aggregates their findings. Start every sub-agent with a fresh context window.

The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

## Process

### 1. Pin the fixed point

Whatever the user said is the fixed point (a commit SHA, branch name, tag, `main`, `HEAD~5`, etc.). If they didn't specify one, ask for it.

The diff is `git diff --merge-base <fixed-point>` plus the untracked files (`git ls-files --others --exclude-standard`). List the commits with `git log <fixed-point>..HEAD --oneline`.

Before going further, confirm the fixed point resolves (`git rev-parse <fixed-point>`) and the diff is non-empty. A bad ref or empty diff should fail here, not inside two parallel sub-agents.

### 2. Identify the spec source

Look for the originating spec, in this order:

1. Issue references in the commit messages (`#123`, `Closes #45`, GitLab `!67`, etc.), fetched via the workflow in the tracker doc.
2. A path the user passed as an argument.
3. A spec file under `docs/`, `specs/`, or `.scratch/` matching the branch name or feature.
4. If nothing is found, ask the user where the spec is. If they say there isn't one, the **Spec** sub-agent will skip and report "no spec available".

### 3. Identify the standards sources

Search the repo for every file that documents how code should be written. When `CODING_STANDARDS.md` or `CONTRIBUTING.md` exists, it must be on the list.

On top of whatever the repo documents, the Standards axis always carries the **smell baseline** below: a fixed set of Fowler code smells (_Refactoring_, ch.3) that applies even when a repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Like any standard here, skip anything tooling already enforces.

Each smell reads *what it is* → *how to fix*; match it against the diff:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps**: the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches**: the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

### 4. Spawn both sub-agents in parallel

**Inputs first.** Any commit you are making, any brief or spec file the sub-agents read, and the checks you run before a review must have finished, with their success output seen (`git rev-parse HEAD`, the file listed, the check's exit 0), in an earlier tool-call batch than the two sub-agent calls. Calls in one batch run independently: when a hook blocks the Bash call, the sub-agents still start and read a missing file or the old commit. (#1081)

Issue both sub-agent calls together, in the foreground, and aggregate the reports they return.

**Models.** Spawn the **Standards** sub-agent with `model: sonnet`: it matches the diff against written rules. Spawn the **Spec** sub-agent with `model: sonnet` only when the caller's arguments say `low-risk`; otherwise leave `model` unset so it runs on the session's model, since a missed requirement costs more than the tokens.

**Commit trailers.** Add to both the Standards and the Spec brief: "Skip commit trailers such as `Co-Authored-By`: they name the calling session's model, not yours, and the repo's own checks cover them."

**Tool evidence.** Add to both briefs: "A finding that rests on a search or command quotes that command and pastes its output verbatim (the matching lines, or `exit 1, no output`), never a summary of it; with no tool run, say so and drop the claim." (#656)

**Line evidence.** Add to both briefs, next to the tool-evidence sentence: "Each finding at P2 or above, and each hard violation, cites the code line that supports it as `path:line` plus that line's text. Before asserting how code outside the diff behaves, read that line." (#531)

**Test results.** Add to both briefs the test commands the caller ran and their exit codes, and: "Review the diff only; rerun no test — the caller already ran these. With no test results given, you may run one single test file."

**Evidence reruns.** Add to the Spec brief: "Changes to an evidence JSON's `sourceVersion`, counts, or `inputs` made by `rerun-evidence.mjs --apply` are expected; do not report them as scope creep."

**Deferred evidence reruns.** When the repo has `scripts/pinned-sources.mjs`, add to both briefs: "An evidence report that `pinned-sources.mjs` names in an `EVIDENCE_INPUT` line, or that an `Evidence-rerun:` line names, is rerun, rehashed, and regenerated into the site after the last review round. Until then its stale inputs, `sourceVersion`, or hash, and a `check-spay4-generated-fresh.mjs` failure on it, are not findings." Without `scripts/pinned-sources.mjs`, leave this sentence out.

**Parsed tool output.** Add to the Spec brief: "A finding against code that parses a tool's output must be reproduced with that tool's real output on this machine: paste the command and its output. A finding built on a sample you wrote yourself is marked as a guess and rated no higher than P3."

**Adapter entries.** When the repo has `scripts/adapter-line.mjs`, add to both briefs: "In `docs/agents/**`, a bare `[Entry]` not followed by `(` or `:` is an adapter entry name that `node scripts/adapter-line.mjs '<Entry>'` resolves; the repo's checks cover it, so do not report it as a broken link." Without `scripts/adapter-line.mjs`, leave this sentence out. (#569)

**Standards sub-agent prompt** should include:

- Both diff commands and the commit list.
- The list of standards-source files you found in step 3, **plus the smell baseline from step 3** pasted in full (the sub-agent has no other access to it).
- The brief: "Report, per file/hunk where relevant, (a) every place the diff violates a documented standard: cite the standard (file + the rule); and (b) any baseline smell you spot: name it and quote the hunk. Distinguish hard violations from judgement calls: documented-standard breaches can be hard, but baseline smells are always judgement calls, and a documented repo standard overrides the baseline. Skip anything tooling enforces."

**Spec sub-agent prompt** should include:

- Both diff commands and the commit list.
- The path or fetched contents of the spec.
- The brief: "Report: (a) requirements the spec asked for that are missing or partial; (b) behaviour in the diff that wasn't asked for (scope creep); (c) requirements that look implemented but where the implementation looks wrong. Quote the spec line for each finding."

If the spec is missing, skip the Spec sub-agent and note this in the final report.

### 5. Aggregate

Present the two reports under `## Standards` and `## Spec` headings, verbatim or lightly cleaned. Do **not** merge or rerank findings, because the two axes are deliberately separate (see _Why two axes_).

End with a one-line summary: total findings per axis, and the worst issue _within each axis_ (if any). Don't pick a single winner across axes: that's the reranking the separation exists to prevent.

## Why two axes

A change can pass one axis and fail the other:

- Code that follows every standard but implements the wrong thing → **Standards pass, Spec fail.**
- Code that does exactly what the issue asked but breaks the project's conventions → **Spec pass, Standards fail.**

Reporting them separately stops one axis from masking the other.
