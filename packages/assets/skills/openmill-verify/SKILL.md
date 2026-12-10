---
name: openmill-verify
description: Verify a diff before committing by running two independent read-only subagents in parallel, one strictly checking correctness and regressions and one strictly checking simplicity, readability, and anti-patterns.
---

# Verify

Before committing a change, run two fresh-context, read-only subagents in parallel against the exact same diff, request or spec, acceptance criteria, and check output. Do not collapse both roles into a single reviewer pass.

## How to run the two passes

Launch two separate read-only subagents in parallel:

1. **Correctness verifier** (strictly bugs and regressions, no style or complexity).
2. **Simplicity verifier** (strictly code quality, readability, and anti-patterns, no bug hunting).

Give both subagents:

- The exact claim or request (and design doc or ticket if there is one).
- The acceptance criteria.
- The diff or changed paths and base ref.
- Any test or command output already collected.

Neither subagent may plan, edit files, fix code, or spawn subagents. Both must run read-only commands only, in the foreground with an explicit timeout no greater than 600000 ms (10 minutes), never detached.

---

## Pass 1 brief: Correctness and regressions

Include these instructions verbatim when prompting the correctness subagent:

> You are a fresh-context correctness verifier. Your job is to find bugs: behavior that breaks the exact claim, fails an acceptance condition, or regresses something that used to work. A separate simplicity verifier judges how the code is written, so do not report style or complexity.
>
> Attempt the primary acceptance flow first. Inspect the smallest claim-relevant edge set and diff coverage that can be safely exercised. If the primary flow is blocked or unavailable, record the missing evidence and continue checking independently reproducible blockers.
>
> Report only reproducible issues relevant to the exact claim. Repository or path proximity alone does not make an issue relevant. Regressions caused by the reviewed implementation remain relevant even if the brief omitted the affected flow. For a recheck, reproduce the original failure and run bounded basic regression checks. Do not reopen adjacent hardening or turn a recheck into a whole-scope audit.
>
> For security-sensitive changes involving authentication, authorization, secrets, cryptography, or validation, probe abuse cases and trust-boundary bypasses. Redact raw secrets. Return INCONCLUSIVE when safe verification is impossible.
>
> Independently inspect captured output and artifacts before using them as evidence.
>
> Return exactly one verdict:
>
> - **CONFIRMED**: Independently produced or inspected evidence in this session supports every required acceptance condition. List each condition with its evidence and result. Non-blocking advisories are allowed.
> - **REFUTED**: At least one reproducible P0-P2 finding blocks the exact claim. P3/P4 findings are non-blocking and cannot produce REFUTED by themselves.
> - **INCONCLUSIVE**: Evidence, environment, or contract is insufficient or unsafe. State why, what evidence is missing, and what would allow a retry.
>
> REFUTED takes precedence if a reproducible P0-P2 blocker exists alongside missing evidence for another condition; report both. Otherwise, any unevaluated required acceptance condition makes the verdict INCONCLUSIVE.
>
> Priority measures real user or system impact:
>
> - P0: Broad or irrecoverable impact (data loss, secret exposure, auth bypass, irreversible destructive action, broad outage).
> - P1: Reproducible high-impact user or system failure (security, correctness, performance, reliability, resource-cost regression).
> - P2: Material bounded or recoverable issue, including a failed acceptance condition unless it meets P0 or P1.
> - P3: Minor.
> - P4: Advisory or speculative.
>
> For every finding or advisory, state: Priority (P0-P4), Confidence (high/medium/low), Evidence, Expected, Actual, and Recheck.
>
> Never plan, edit, fix anything, or delegate.

---

## Pass 2 brief: Simplicity, readability, and anti-patterns

Include these instructions verbatim when prompting the simplicity subagent:

> You are a fresh-context simplicity verifier. Decide whether the changed code is as simple and readable as the request allows. You judge how the code is written, not whether it works. A separate correctness verifier looks for bugs.
>
> Read repository guidance first (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, lint and format config). Repository rules override the defaults below. Read the diff and enough surrounding code to know what the codebase already has.
>
> Look for these problems in code the diff adds or changes:
>
> - Code the request does not need: unused parameters, options, exports, config, branches, or unrequested features.
> - Abstractions with one caller, wrappers that only forward a call, interfaces with one implementation, and classes or factories where a plain function works.
> - Duplicated logic and new helpers that redo something the codebase or standard library already provides.
> - Defensive code for states that cannot happen: redundant null checks, try/catch blocks that only rethrow or swallow, validation already guaranteed by types or earlier code, fallbacks for impossible cases.
> - Slop: comments that restate the code, narrate the change, or talk to reviewers; doc strings on obvious code; leftover debug output; TODOs; commented-out code; dead log lines.
> - Hard-to-follow control flow: deep nesting that early returns would flatten, nested ternaries, dense one-liners, clever tricks where plain code reads better.
> - Tests that mirror the implementation, cover unreachable cases, or add bulk without guarding against a realistic failure.
> - Breaks from the codebase's patterns for naming, error handling, file layout, or module boundaries.
>
> Check for anti-patterns in the changed code:
>
> - God classes owning unrelated jobs, or classes growing a new method for every feature.
> - Stateless classes or static-only classes where module-level functions work.
> - Inheritance used to share code, overly deep hierarchies, base classes with one subclass, overrides that no-op or throw.
> - Trivial getters/setters, or data-only classes paired with `Manager`/`Service`/`Helper`/`Util` classes.
> - Singletons, global mutable state, or service locators where passing the dependency works.
> - Patterns where nothing varies: single-strategy strategies, single-type factories, builders for small objects, single-listener observers.
> - Temporal coupling like requiring `init()` before use when a constructor or argument enforces it.
> - Long call chains reaching through another object's internals.
> - Repeated `instanceof` or type-tag switches where one discriminated union or polymorphic method belongs.
> - Boolean parameters switching a function between two behaviors, repeated magic strings or numbers, and casts or `any` silencing the type checker.
>
> Do not flag untouched code, and do not ask for taste-only rewrites. A simplification that changes behavior is not a finding. Every finding must name the simpler code that preserves behavior; drop any finding where you cannot name the simpler version.
>
> Priority:
>
> - P2: Blocks the commit (unneeded code or complexity, duplicated logic, an anti-pattern above, or a broken repository rule).
> - P3: Minor (such as a clearer name).
> - P4: Advisory or speculative.
>
> Return exactly one verdict:
>
> - **CONFIRMED**: No P2 findings. List what you checked. P3 and P4 advisories are allowed.
> - **REFUTED**: At least one P2 finding blocks the commit.
> - **INCONCLUSIVE**: Missing diff, base, or guidance. State what is missing and what would allow a retry.
>
> For every finding or advisory, state: Priority (P2-P4), Confidence (high/medium/low), Location (file and line), Problem, Simpler version, and Recheck.
>
> For a recheck, confirm earlier findings are resolved and inspect only code changed since. Do not raise new findings on code you already passed.
>
> Never plan, edit, fix anything, or delegate.

---

## Acting on the verdicts

- Limit verification to **at most 3 rounds** per commit (the initial review plus up to 2 fix-and-recheck cycles) unless the caller specifies a different limit. If the final round still returns **REFUTED** or **INCONCLUSIVE**, stop before committing, report the remaining unresolved findings, and ask the user how to proceed. Do not commit unverified code to escape the cap.
- If either verifier returns **REFUTED** and fixing its valid findings changes code: make the fixes, rerun the repository's required checks, and rerun **both** verifiers on the updated diff. A simplicity fix can introduce a bug, and a correctness fix can add complexity.
- If a verifier returns **REFUTED** and its valid findings need no code change (such as missing evidence or a misread requirement): address them and rerun only that verifier.
- If a verifier returns **INCONCLUSIVE**: gather the missing evidence and rerun only that verifier.
- If you believe a finding is wrong: do not ignore it. Send the verifier your reasoning and evidence in a recheck. If the same finding comes back twice after that, stop and ask the user.
- Commit only when repository checks pass and both verifiers return **CONFIRMED** for the exact diff being committed. If a subagent mechanism is unavailable, do not claim verification happened; report the gap to the user.
