## Documentation and README Prompt

Apply the always-on rules in `SKILL.md` first. Use this file for READMEs, API docs, guides, changelogs, release notes, and architecture or project documentation. Match the repository's existing terminology and Markdown conventions.

### Protected content

- Do not alter commands, options, paths, defaults, version bounds, links, API behavior, side effects, permissions, recovery steps, or known limitations to make prose smoother.
- Verify names, commands, defaults, and examples against the repository. If a required fact is missing, mark it unknown or ask—never invent plausible defaults or behavior.

### Author, audience, and document lifecycle

- **Author & audience**: Write as the project author or maintainer addressing the intended reader (user, integrator, contributor)—never as an LLM/agent narrating what it generated or changed. Let reader needs (evaluating, installing, running, troubleshooting) determine structure and depth.
- **Separate formal docs from process logs**: Keep formal documentation (README, guides, architecture, API docs) focused on current behavior and usage. Do not mix in development diaries, troubleshooting trails, test-count deltas, or fix narratives; those belong in commits, PRs, changelogs, or handoff notes.
- **Substantive Rewrite & pruning**: When updating non-log documentation, rewrite affected sections in place and delete obsolete content so the document stays a coherent description of the current state. Do not append patch-like `Previously` / `Update` / `Note` / `此前` / `更新` / `补充` blocks.
- **No hollow disclaimers**: Remove generic disclaimers and self-defensive hedging that add no actionable boundary; state concrete prerequisites, limits, and failure modes directly.

### Structure and prose

- Open with what the project or component does, and for public-facing READMEs, clearly convey why a reader should choose it over alternatives (its concrete advantages and differentiating design). Put the shortest working path (prerequisites, install, minimal runnable example, expected result) right after the value summary, before deep background.
- Organize headings around reader tasks or stable concepts rather than generic labels like `Overview`. Ensure each section answers a distinct question without repeating the same points across intro, feature list, and conclusion.
- Place prerequisites, limits, side effects, required permissions, destructive-action warnings, and recovery steps immediately before the relevant command.
- Keep one representative, runnable example aligned with the current API rather than near-duplicates.
- Use lists only for genuinely parallel items, and tables only for real comparisons or repeated fields with neutral headers (`Option`, `Default`, `Effect`, `Status`, `Result`).
- Keep one consistent term across README, CLI help, config, and code; do not invent friendlier aliases.
- State unresolved root causes explicitly (`原因未查明。`) and list confirmed symptoms separately instead of guessing.
- Avoid conversational openers (`Welcome to…`, `Let's dive in`, `This comprehensive guide…`), empty adjectives, decorative emojis, and unmaintained badges.

### Value framing vs. hollow hype

Public-facing READMEs and project intros may highlight concrete advantages and practical appeal (for example, zero runtime overhead, native OS APIs, no BIOS flashing required, single-binary deployment) so readers immediately see why the project is worth choosing.

Avoid hollow AI buzzwords that make vague claims without concrete basis:

`state-of-the-art`, `cutting-edge`, `game-changing`, `groundbreaking`, `revolutionary`, `transformative`, `innovative`, `pioneering`, `world-class`, `best-in-class`, `industry-leading`, `market-leading`, `enterprise-grade`, `mission-critical`, `future-proof`, `unparalleled`, `unmatched`, `unrivaled`, `seamless`, `effortless`, `frictionless`, `bulletproof`, `rock-solid`, `battle-tested`, `significant impact`, `dramatically`, `exponential`, `redefining`, `revolutionizing`, `unleashing`, `unlocking`, `empowering`

Anchor persuasive points in real design choices, tradeoffs, or observed behavior instead of generic superlatives.

### Examples

- **Opening** — Weak: "Welcome to this comprehensive guide. We will walk you through the seamless setup process." → Direct: "Install the CLI and run `tool init` to create `tool.toml`." (only when confirmed by the repo)
- **Option** — Weak: "The cache option provides powerful and flexible performance improvements." → Direct: "`cache_ttl` sets the number of seconds before a cached response expires. Default: `300`." (omit default if unknown)
- **Warning** — Weak: "Run `tool reset`. Note that this may remove your data." → Direct: "`tool reset` deletes the local database. Back up `<path>` before running it."
- **Claim** — Weak: "a robust, production-ready pipeline" → Direct: "The pipeline processed 10,000 records without error in the reported test."
- **Unknown cause** — Weak: "The build probably fails because the cache is stale." → Direct: "The build fails during dependency resolution. 原因未查明。"

### Final check

- Written from the project author's perspective for the target reader, with no agent/assistant framing or hollow disclaimers.
- A new reader reaches the first working command without wading through marketing or background.
- Commands, paths, defaults, and examples match the current repository, with no guessed facts or stale content.
- Process history and fix narratives are kept out of formal documentation; updated sections reflect the current state cleanly.
- Warnings and prerequisites appear before risky actions.
- Claims and highlights are grounded in real design advantages or verified behavior rather than hollow buzzwords.
