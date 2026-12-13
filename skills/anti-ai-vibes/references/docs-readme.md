## Documentation and README Prompt

Apply the always-on rules in `SKILL.md` first. Use this file for READMEs, API docs, guides, changelogs, release notes, and architecture or project documentation. Match the repository's existing terminology and Markdown conventions.

### Protected content

- Do not alter commands, options, paths, defaults, version bounds, links, API behavior, side effects, permissions, recovery steps, or known limitations to make prose smoother.
- Verify names, commands, defaults, and examples against the repository. If a required fact is missing, mark it unknown or ask—never invent plausible defaults or behavior.

### Structure and prose

- Open with what the project or component does, adding target users and scope only when they affect usage. Put the shortest working path (prerequisites, install, minimal runnable example, expected result) before background or feature tours.
- Organize headings around reader tasks or stable concepts rather than generic labels like `Overview`. Ensure each section answers a distinct question without repeating the same points across intro, feature list, and conclusion.
- Place prerequisites, limits, side effects, required permissions, destructive-action warnings, and recovery steps immediately before the relevant command.
- Keep one representative, runnable example aligned with the current API rather than near-duplicates.
- Use lists only for genuinely parallel items, and tables only for real comparisons or repeated fields with neutral headers (`Option`, `Default`, `Effect`, `Status`, `Result`).
- Keep one consistent term across README, CLI help, config, and code; do not invent friendlier aliases.
- State unresolved root causes explicitly (`原因未查明。`) and list confirmed symptoms separately instead of guessing.
- Avoid conversational openers (`Welcome to…`, `Let's dive in`, `This comprehensive guide…`), empty adjectives, decorative emojis, and unmaintained badges.

### Promotional claims

Prohibited by default unless backed by a defined comparison and evidence:

`state-of-the-art`, `cutting-edge`, `game-changing`, `groundbreaking`, `revolutionary`, `transformative`, `innovative`, `pioneering`, `world-class`, `best-in-class`, `industry-leading`, `market-leading`, `enterprise-grade`, `production-ready`, `mission-critical`, `future-proof`, `unparalleled`, `unmatched`, `unrivaled`, `powerful`, `seamless`, `effortless`, `frictionless`, `bulletproof`, `rock-solid`, `battle-tested`, `comprehensive`, `robust`, `significant impact`, `dramatically`, `exponential`, `redefining`, `revolutionizing`, `unleashing`, `unlocking`, `empowering`

Replace value judgments with the tested property and its bound; if no measurement exists, delete the claim.

### Examples

- **Opening** — Weak: "Welcome to this comprehensive guide. We will walk you through the seamless setup process." → Direct: "Install the CLI and run `tool init` to create `tool.toml`." (only when confirmed by the repo)
- **Option** — Weak: "The cache option provides powerful and flexible performance improvements." → Direct: "`cache_ttl` sets the number of seconds before a cached response expires. Default: `300`." (omit default if unknown)
- **Warning** — Weak: "Run `tool reset`. Note that this may remove your data." → Direct: "`tool reset` deletes the local database. Back up `<path>` before running it."
- **Claim** — Weak: "a robust, production-ready pipeline" → Direct: "The pipeline processed 10,000 records without error in the reported test."
- **Unknown cause** — Weak: "The build probably fails because the cache is stale." → Direct: "The build fails during dependency resolution. 原因未查明。"

### Final check

- A new reader reaches the first working command without wading through marketing or background.
- Commands, paths, defaults, and examples match the current repository, with no guessed facts.
- Warnings and prerequisites appear before risky actions.
- Claims describe verified behavior and bounds rather than product value.
