## Code and Code-Style Prompt

Apply the always-on rules in `SKILL.md` first. Use this file for source code, tests, identifiers, inline comments, docstrings, diagnostics, and code review. Repository conventions and formatters always take priority.

### Protected content

- Do not change runtime behavior merely to improve style.
- Do not weaken validation, error handling, type safety, security, accessibility, compatibility, or data-loss protection.
- Keep public names, contracts, and identifiers outside the requested scope stable unless renaming is explicitly requested; trace callers before modifying shared interfaces or error paths.

### Scope and structure

- Read surrounding code first and reuse existing naming, typing, error, logging, and test patterns.
- Prefer the standard library, native platform features, or existing project helpers; do not introduce speculative abstractions, options, or dependencies for hypothetical future use.
- Keep changes scoped to the requested behavior without bundling unrelated refactors or cleanup.
- Remove generated-looking boilerplate only when it adds no contract, safety, or compatibility value.
- Simplify nested or duplicated logic at the shared root cause rather than spreading equivalent guards across callers; keep each unit focused on one job.
- Delete dead code (unreachable statements, commented-out code, unused variables) and leftover markers (`TODO`, `FIXME`, `HACK`, debug logs, `.only(` in tests, block-level lint disables) before finishing.

### Names, types, and errors

- **Naming**: Name values for their domain role, booleans as predicates (`isSessionExpired`), and functions for their effect or result. Replace generic placeholders (`data`, `item`, `tmp`, `helper`, `manager`, `util`, `processData`) with local domain terms, using one term per concept. Extract non-obvious magic literals into named constants.
- **Type safety**: Avoid silencing the type system with `any`, `@ts-ignore`, `@ts-nocheck`, or unverified non-null assertions (`!`). Use `unknown` with narrowing, or runtime checks that throw descriptive errors; use `@ts-expect-error` only for known tracked errors.
- **Error handling**: Never swallow errors (no empty `catch`, bare `except: pass`, or no-op rethrows). Catch specific exceptions; handle, wrap with context, re-raise, or return a typed failure. If ignoring an error is deliberate, log it and comment why.
- **Diagnostics**: State the failed operation and actionable context without exposing secrets, blame, or conversational filler.

### Comments and docstrings

- Comment why a constraint, invariant, or non-obvious decision exists—never narrate what the next line does.
- Check comments against adjacent code; update stale comments or delete them.
- Use docstrings for public contracts, accepted inputs, outputs, and failure cases—not to paraphrase a signature or add promotional adjectives.

### Examples

- **Comment** — Bad: `// Loop through the users and process each user.` → Better: omit it, or state the constraint: `// Preserve input order because the API returns results positionally.`
- **Docstring** — Bad: `This robust helper seamlessly handles a wide range of inputs.` → Better: state accepted types, return value, and error conditions.
- **Diagnostic** — Bad: `Something went wrong.` → Better: `Failed to parse config at {path}: missing "port".`
- **Name** — Bad: `processData(items)` → Better: `resolveInvoiceRecipients(invoices)` (use the repository's actual domain term).

### Final check

- Behavior, public contracts, and safety checks outside scope are untouched.
- No speculative abstraction, dead code, or leftover debug/TODO marker remains.
- Comments explain constraints rather than syntax; docstrings and diagnostics are specific and actionable.
- The smallest relevant repository check (formatter, type check, lint, or targeted test) passes for the changed behavior.
