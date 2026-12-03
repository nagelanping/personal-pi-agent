---
description: Guided AGENTS.md setup — scan the repo and create or refine high-signal, LLM-friendly project agent rules
argument-hint: "[focus or constraints]"
---
Create or update `AGENTS.md` for this repository (project root / current working directory).

The goal is a compact, durable instruction file that helps future agents ramp up quickly and avoid real mistakes. Every line must pass two tests:

1. **"Would an agent likely get this wrong without being told?"**
2. **"Can an agent NOT get this faster and more accurately by grepping the code?"**

If a line fails either test, replace it with a code pointer or leave it out.

User-provided focus or constraints (honor these):
$ARGUMENTS

## How to investigate

Read the highest-value sources first:

- `README*`, root manifests, workspace/monorepo config, lockfiles
- build, test, lint, formatter, typecheck, and codegen config
- CI workflows, task runners, and pre-commit hooks
- existing instruction files (`AGENTS.md`, `CLAUDE.md`, rules, scoped sub-directory `AGENTS.md`)
- companion project docs if present (`WORKFLOW.md`, `HANDOFF.md`, `docs/`, `design/`, ADRs, logs) — map their roles and spot cross-doc duplication or drift rather than copying their contents

If architecture or invariants are still unclear, inspect a small set of representative files that show how the system is wired together (real entrypoints, shared boundaries, persistence/lock/auth layers) rather than random leaf files.

Respect repository boundaries while investigating: do not read or print ignored/private data, secrets, credentials, or personal fixtures.

Prefer executable sources of truth over prose. When docs conflict with config, scripts, or code — or with each other — trust the executable source and only write down what you directly verified.

## What to extract

Focus on hard-earned, repo-specific context that takes reading multiple files (or hitting a bug) to learn:

1. **Orientation & doc map**
   - 1–2 sentences on project purpose, runtime/stack shape, and current scope.
   - Pointers to companion docs by responsibility (workflow, on-demand domain architecture docs, active handoff/open issues, open decisions, append-only logs). Each topic should have **one** source of truth; link instead of duplicating.
2. **Exact commands & verification loop**
   - Real commands for dev, build, lint, typecheck, full test, and focused single-file/single-package test — plus required order when it matters (e.g., `check -> test`).
   - Non-obvious flags, env vars, runtime matrices, or traps (e.g., commands that scan the whole repo, reserved ports, unsafe process-kill patterns, cleanup scope).
   - Clear separation between routine offline verification and expensive or side-effectful commands (real APIs, paid models, deploys, migrations).
3. **Hard constraints & safety boundaries**
   - Non-negotiable technical boundaries (runtime compatibility, forbidden APIs, version pinning, dependency approval policy).
   - Paths or artifacts agents must not read, edit, or delete (generated code, private/ignored data, local state, archive conventions).
   - Operational safety: actions requiring explicit user approval (external network/API calls, destructive git commands, schema/data migrations) and preserving uncommitted user changes.
4. **Architecture, module ownership & canonical implementations**
   - Major directory/package boundaries, real entrypoints, and module responsibilities that are not obvious from filenames.
   - **Canonical single sources of truth**: existing helpers/modules agents must reuse instead of reinventing (e.g., path resolution, atomic writes, locks, validation, error-to-status mapping).
   - **Grep anchors instead of summaries**: point to authoritative route headers, config files, section markers (e.g., `// ── section ──`), or key symbol names rather than copying full route tables, field catalogs, or step-by-step code walkthroughs.
5. **Repo-specific conventions & testing quirks**
   - Conventions that differ from language/framework defaults and are **not** already enforced by linters/formatters.
   - Testing architecture: fixtures, fake servers/mocks, isolation rules, UI/browser verification flow, flaky or prerequisite-heavy suites, and project-specific test invariants.
6. **Known pitfalls & invariants**
   - Separate **external dependency/framework/SDK quirks** from **internal system invariants** (locking order, reentrancy, persistence/recovery order, state-machine edges, TOCTOU).
   - Record only verified or measured facts; never speculate.

## Questions

Only ask the user if the repo cannot answer something important. Keep it to one short batch at most.

Good questions:

- undocumented team conventions or ownership boundaries
- branch, commit, PR, or release expectations
- hidden setup prerequisites, environment secrets, or side-effectful commands to guard

Do not ask about anything the repo already makes clear.

## Writing rules

### Judgment & flexibility first

Treat the checklists and outline in this prompt as **guides, not a rigid template**. Exercise judgment to tailor `AGENTS.md` to the specific repository's shape, stack, maturity, and real risks (a tiny CLI, a library, a research repo, a monorepo, and a vibe-coded full-stack app should not look identical):

- Choose whatever section names, order, and grouping fit the repo most naturally (one common pattern for non-trivial repos is `Overview & Doc Map` → `Commands` → `Hard Constraints` → `Architecture & Canonical Modules` → `Conventions & Testing` → `Pitfalls & Invariants`, but freely merge, rename, add, or drop sections).
- Use short sections and crisp, single-idea bullets (avoid dense wall-of-text paragraphs).
- **Scale to the repo & respect context budget**: keep small repos minimal; for large repos or monorepos, keep the root `AGENTS.md` lean in both lines and bytes (roughly ~150–200 lines / ~20 KB as a loose rule of thumb, not a hard cap) and push subsystem details into on-demand domain docs or scoped subdirectory `AGENTS.md` files referenced from the root.
- Match the repository's primary documentation language (or the language requested in `$ARGUMENTS`). Write in clear, direct, objective prose — no filler or motivational fluff.

### Exclude

- Details easily and more reliably obtained by grepping source (full API route tables, complete config/field tables, per-function walkthroughs, fine-grained UI/CSS implementation details)
- Generic software engineering advice or obvious language idioms (except the optional starter blocks below when setting up a greenfield / vibe-coded repo without established standards)
- Rules already mechanically enforced by the repo's linter, formatter, or compiler
- Exhaustive directory trees, line numbers, test counts, or other brittle details that rot quickly
- Long tutorials, design rationale essays, or speculative claims you could not verify
- Task progress, TODO lists, changelogs, or debugging history (these belong in handoff/log/issue files, never in `AGENTS.md`)

When in doubt, omit or replace with a pointer to the authoritative source file.

### Optional starter blocks (for greenfield / vibe-coded repos)

For greenfield or vibe-coded repositories that lack established engineering or UI standards (or when requested in `$ARGUMENTS`), draw from the starter blocks below — freely trimming, adapting, or rewriting them in the repo's language and stack rather than copying verbatim. Skip them for mature repos that already enforce their own standards; include the frontend block only if the repo has a UI.

- **Code Standards (optional)**
  - Follow **DRY, KISS, YAGNI**, aiming for four qualities: **self-robustness** (type constraints, boundary checks, invariant validation, explicit errors/fallbacks), **mutual robustness** (clean, idiomatic, consistent patterns that guide future agents), **maintainability** (single responsibility, intuitive flow), and **extensibility** (reusable without speculative frameworks).
  - **Before editing**: read the target module, its callers, and its tests to understand existing invariants; reuse existing canonical implementations instead of reinventing; fix bugs at their root cause in the owning module rather than adding caller special-cases, blind retries, `try/catch` error swallowing, or compensatory patches.
  - **Writing & wrap-up**: keep functions single-purpose; implement only current requirements (extract on second reuse, refactor before a third special-case); express constraints with types (avoid `any`, unnecessary casts, and unexhaustive branches); validate inputs at trust boundaries and trust validated internal data downstream; keep errors visible with named error types and preserved causes; when replacing an old implementation, delete dead code, unused exports, and stale comments in the same change (no `_old` copies or speculative compatibility shims); comment only *why*, never restating code; review the full diff before finishing to strip duplication, dead parameters, and naming drift.
- **Frontend Aesthetic & Verification Standards (optional, UI repos only)**
  - Derive polish and visual order from typography, scale, weight, layout, spacing, hierarchy, and restrained color — never from piling on visual decoration.
  - Keep a cohesive visual language across the app: natural, calm surfaces with restrained, well-paced motion and interaction feedback.
  - Avoid gratuitous visual effects, flashy palettes, or jarring elements that break the established aesthetic.
  - Judge UI changes by real browser inspection/screenshots across light mode, dark mode, keyboard navigation, and narrow/mobile viewports — never from reading code alone.

### Updating an existing `AGENTS.md` (Substantive Rewrite)

- Improve in place rather than rewriting blindly: preserve verified, high-signal guidance and reconcile every claim against the current codebase.
- Actively clear **stale "TBD / unverified" claims** and **cross-document conflicts** (e.g., rules duplicated in `WORKFLOW.md` or design docs that have drifted).
- Apply **substantive rewrite**: rewrite affected sections to describe the **current state** cleanly and delete stale or superseded rules. Never append "Update:", "Previously:", or changelog-style patches to `AGENTS.md`.

### Keep `AGENTS.md` self-maintaining

Include brief maintenance guidance (if not already present) reminding future agents to:

- update module ownership, canonical helpers, and newly discovered pitfalls in `AGENTS.md` (via substantive rewrite) whenever code changes invalidate them — keeping code-derivable details in source rather than mirroring them in docs
- track active progress, handoffs, open decisions, and history in dedicated companion files (e.g., `HANDOFF.md`, `WORKFLOW.md`, `LOG.md`, or the repo's existing equivalents) rather than in `AGENTS.md`

## Before finishing

Verify that every command, file path, doc link, and symbol name mentioned in `AGENTS.md` exists in the repo, check that no rule contradicts companion docs or executable configs, and drop any line that fails the signal/grep-first tests.

Write the file. After writing, tell the user to run `/reload` (or start a new session) so pi picks up the updated context file.
