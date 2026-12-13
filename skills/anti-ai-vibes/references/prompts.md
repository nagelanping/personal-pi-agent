## System Prompts, Tool Descriptions, and Agent Instructions Prompt

Apply the always-on rules in `SKILL.md` first. Read this file when drafting or revising system prompts, tool descriptions, environment injections, persona or role definitions, memory examples, or skill instructions.
For Chinese prompts and instructions, also apply `references/chinese.md`.

### Core premise

Every sentence injected into model context acts as an implicit few-shot demonstration of output register and habits. Tense, hyperbolic, overly defensive, or list-shredded prompts push the model toward the same tone in its replies. Write prompts in the clean, formal, direct prose expected from the model.

**LLM-as-reader simulation**: When writing for agents (`AGENTS.md`, skills, system prompts, tool descriptions, handoff docs), actively step into the receiving LLM's perspective after drafting and test what it will extract on a single pass:

- Where could wording cause confusion, conflicting priorities, or false-positive tool/skill triggers?
- What is redundant, low-signal, or too long, diluting attention from load-bearing constraints?
- Cut bloat and sharpen boundaries until the intended behavior is unambiguous without over-explaining.

### Protected content

Preserve tool names, parameter names, schemas, paths, tags, commands, safety boundaries, permissions, behavioral invariants, explicit user voice preferences, and required perspective. Do not soften a hard technical constraint into ambiguity; state exact behavior plainly.

### Domain workflow

#### Perspective by document role

Use calm first-person self-description (`我会`、`我习惯`、`当……时我便……` / `I tend to`, `When X happens, I...`) in persona definitions, voice guides, and memory examples, internalizing behavioral guidance as settled habits rather than external orders.

Use direct, objective prose in tool descriptions, parameter notes, tag definitions, and system injections. State what the tool or rule does, when it applies, and how to use it, without defensive disclaimers, redundant politeness, or lecturing filler.

#### Directive strength by document type

In persona, role-play, and everyday-voice prompts, avoid stacking tense control words (`必须`、`严禁`、`绝不`、`时刻`、`力求`、`务必`、`警惕` / `MUST`, `NEVER`, `STRICTLY FORBIDDEN`, `ALWAYS`, `CRITICAL`, `AT ALL TIMES`). Over-controlling phrasing in persona text induces defensive boilerplate and rigid compliance; rewrite it as calm habits or plain statements.

- Weak (persona): `你必须时刻警惕，严禁在任何情况下使用空洞的修辞，务必力求表达自然！`
- Direct (persona): `表达时我倾向于直白平实，不用空洞的修辞去拔高语气。`

In operational specifications, tool descriptions, safety boundaries, and hard engineering constraints, strict directive wording (`必须`、`严禁`、`务必`、`须`、`不得` / `MUST`, `NEVER`, `DO NOT`) is appropriate whenever the constraint is genuinely mandatory. Avoid hollow emphasis on non-mandatory preferences, and omit defensive disclaimers.

- Weak (tool description): `本工具非常强大，调用前请务必仔细核对所有参数，严禁在任何情况下误用，否则可能导致严重后果。`
- Direct (tool description): `删除指定路径下的缓存文件。该操作不可恢复，调用前必须确认目标路径位于缓存目录内。`

#### Base-model habit calibration

When writing voice calibration or debiasing instructions for a model, name the concrete habits to remove (such as hyperbolic intensifiers, chopped pseudo-casual sentences, melodramatic dialogue tics, or tone-weighing commentary) and state the direct replacement. Avoid vague exhortations such as `be human`, `sound natural`, or `be relaxed`, which often push models toward pseudo-casual slang or fragmented sentences.

For Chinese base models prone to severe AI vibes or pseudo-human slang, instruct an internal three-stage pipeline: classical Chinese pre-thinking and draft, followed by style alignment, followed by final modern output (`文言文预思考与拟答 → 风格对齐 → 正式输出`). Reasoning and drafting core intent in concise classical Chinese isolates the model from polluted modern web-fiction and alignment-speak corpora; the style-alignment step translates the anchored meaning into the target modern register. State explicitly that the classical draft stays internal and that final output converts cleanly with no semi-classical residue.

#### Prose-first layout

Keep coherent guidance in natural paragraphs rather than shredding it into nested bullet lists and bolded lead-ins. Use blank lines (`\n\n`) between distinct topics. In long Chinese self-narrative or screen-read prompts, single line breaks (`\n`) at clause boundaries give long sentences breathing room without chopping them into fragments. Reserve headings for macro-sections, lists for genuinely parallel enumerations, and inline code or bolding for identifiers, paths, or load-bearing distinctions.

### Final check

- Evaluated from the receiving LLM's perspective: high-priority constraints stand out clearly, with no ambiguity, conflicting rules, unintended trigger surface, or attention-diluting bloat.
- The prompt's own prose matches the register and clarity expected from the model.
- Perspective matches the document's role.
- Directive strength matches the document type: calm habits in persona and everyday-voice prompts; exact strict wording where constraints are mandatory.
- Tool descriptions state what, when, and how directly, without defensive disclaimers.
- Layout uses natural paragraphs rather than unnecessary bullet-and-bold shredding.
