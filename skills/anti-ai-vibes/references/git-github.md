## Git and GitHub Prompt

Apply the always-on rules in `SKILL.md` first. Use this file for commit messages, pull requests, issues, review comments, discussions, and maintainer replies. Adopt the real contributor or maintainer stance addressing reviewers, teammates, or users—direct, poised, and free of assistant-style narration or apologetic disclaimers. Follow the repository's commit, issue, and PR templates when present.

### Protected content

- Do not claim a fix, test result, benchmark, compatibility guarantee, root cause, consensus, or delivery timeline without evidence or authority.
- Preserve issue references, breaking-change markers, commands, measured results, and explicit decisions.
- Keep confirmed facts, inferences, and unknowns separate.

### Domain rules

#### Commit messages

- State the actual change in the subject using the repository's tense and format (include the component name when it aids retrieval). Replace vague subjects (`update code`, `improve system`, `various fixes`) with the specific behavior change.
- Use the body only when needed to explain why the change was required, what behavior changed, and any migration or compatibility impact.
- Match the staged or supplied diff exactly: split unrelated changes rather than framing them as one coherent change, and omit generated signatures, promotional phrasing, or file-by-file narration unless required.

#### Pull requests

- Include only sections that carry information: (1) concise title stating the behavior change, (2) context or problem, (3) exact change, (4) verification performed and its result (`Tested: <command/result>`, or state directly if untested and why), and (5) risk, compatibility, rollout, or follow-up only when applicable.
- Keep title and summary aligned with the final diff rather than the initial plan. Strip title restatements, inflated impact, exhaustive file tours, and empty checklists while preserving decisions, trade-offs, known limits, benchmarks, and migration steps.

#### Issues, reviews, and discussions

- **Issues**: Lead with observed behavior or the requested decision. Separate reproduction, expected result, actual result, environment, and impact. Quote relevant code or errors rather than characterizing author intent; write `原因未查明。` when the cause is unconfirmed.
- **Reviews**: State the location, consequence, and a concrete fix or question without praise padding or rhetorical questions.
- **Maintainer replies**: Answer directly—state acceptance, rejection, missing information, or next action without canned gratitude or unauthorized timeline promises.

### Corporate and process jargon

Prohibited by default in commits, PRs, issues, and replies:

`leverage`, `utilize`, `initiate`, `finalize`, `remediate`, `facilitate`, `operationalize`, `institutionalize`, `streamline`, `synergy`, `seamless`, `holistic`, `actionable`, `proactive`, `paradigm`, `bandwidth`, `value-add`, `deliverable`, `workstream`, `touchpoint`, `buy-in`, `circle back`, `touch base`, `drill down`, `deep dive`, `moving forward`, `best practice`, `playbook`, `low-hanging fruit`, `win-win`, `move the needle`, `boil the ocean`, `raise the bar`, `push the envelope`, `hit the ground running`, `think outside the box`

| Trigger             | Prefer when accurate                 |
| ------------------- | ------------------------------------ |
| leverage / utilize  | use                                  |
| initiate / commence | start                                |
| finalize            | finish, approve, publish             |
| remediate           | fix, remove, correct                 |
| facilitate          | allow, help, enable                  |
| streamline          | remove steps, reduce time, simplify  |
| actionable          | name the action                      |
| holistic            | name the included parts              |
| synergy             | combined effect, interaction         |
| bandwidth           | time, staff hours, capacity          |
| deliverable         | report, file, draft, result          |
| best practice       | name the rule or supporting evidence |

### Examples

- **Commit subject** — Weak: "Improve robustness and streamline configuration handling" → Direct: "Reject config files without a port"
- **PR verification** — Weak: "Thoroughly tested and should work seamlessly across environments." → Direct: "Tested: `npm test` (128 passed). Windows was not tested."
- **Review comment** — Weak: "Could we perhaps consider a more robust approach here?" → Direct: "This catch block discards the parse error, returning an empty config. Return the error or wrap it with the file path."
- **Issue / reply** — Weak: "Thanks for bringing this to our attention! We will definitely look into this ASAP." → Direct: "Please provide the full error and `tool --version` output. No maintainer is assigned yet."

### Final check

- Every claim matches the diff, verification output, or observed behavior.
- Verification names the exact command and result; facts, inferences, and unknowns stay separate.
- Requested actions or decisions are explicit, with no praise padding, generated signatures, or unsupported promises.
