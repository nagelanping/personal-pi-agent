## System Prompts, Tool Descriptions, and Agent Instructions Prompt

Apply the always-on rules in `SKILL.md` first. Read this file when drafting or revising system prompts, tool descriptions, environment injections, persona/role definitions, memory examples, or skill instructions.
For Chinese prompts and instructions, also apply `references/chinese.md`.

### Core premise: prompts are implicit few-shot examples

Every sentence injected into model context shapes the model's output register and habits. If a prompt is tense, hyperbolic, overly defensive, or shredded into rigid checklists, the model tends to mirror that tone in its own replies. Write prompts in the same clean, calm, natural prose you want the model to produce.

### Protected content

Preserve:

- tool names, parameter names, schemas, paths, tags, commands, and exact operational constraints;
- safety boundaries, permissions, and behavioral invariants;
- explicit user voice preferences, persona facts, and required perspective.

Do not soften a hard technical constraint into ambiguity; replace tense phrasing with clear, exact statements of behavior.

### Domain workflow

#### 1. Match perspective to the document's role

- **Persona and self-narrative files** (role definitions, voice guides, memory examples): use calm first-person self-description (`我会`、`我习惯`、`当……时我便……` / `I tend to`, `When X happens, I...`), internalizing rules as natural habits and intentions rather than external orders.
- **Tool descriptions and environment specs** (tool `description`, parameter notes, tag definitions, system injections): use clean, direct, objective prose stating what it is, when to use it, and how to use it. Omit defensive disclaimers, redundant politeness, and lecturing filler.

#### 2. Replace over-controlling imperatives with clear behavior

Avoid stacking tense control words across every sentence (`必须`、`严禁`、`绝不`、`时刻`、`力求`、`务必`、`警惕` / `MUST`, `NEVER`, `STRICTLY FORBIDDEN`, `ALWAYS`, `CRITICAL`, `AT ALL TIMES`) when plain statement of the rule or habit works. Over-controlling phrasing induces defensive boilerplate, hedging, and rigid compliance.

- Weak: `你必须时刻警惕，严禁在任何情况下使用空洞的修辞，务必力求表达自然！`
- Direct (persona): `表达时我倾向于直白平实，不用空洞的修辞去拔高语气。`
- Direct (spec): `说明参数作用与调用条件，不堆砌修辞或套话。`

Keep explicit constraint words (`须`、`不得` / `must`, `do not`) only for true hard invariants, security boundaries, or formal rule tables where mandatory vs. optional distinction matters.

#### 3. Calibrate base-model habits with concrete patterns

When writing voice calibration or debiasing instructions for a specific model:

- Name the exact bad habits to remove (e.g., hyperbolic intensifiers, chopped pseudo-casual sentences, melodramatic dialogue tics, tone-weighing commentary) and show the direct replacement.
- Avoid vague exhortations (`be human`, `sound natural`, `be relaxed`), which often push models toward pseudo-casual slang or fragmented sentences.
- For Chinese base models prone to severe AI vibes or pseudo-human slang, consider instructing a three-stage internal pipeline: **classical Chinese pre-thinking & draft → style alignment → final modern output** (`文言文预思考与拟答 → 风格对齐 → 正式输出`). Reasoning and drafting core intent in concise classical Chinese isolates the model from polluted modern web-fiction and alignment-speak corpora; the style-alignment step then translates the anchored meaning into the target modern register. Explicitly require that the classical draft stays internal and that final output converts cleanly with zero semi-classical residue.

#### 4. Prefer prose-first layout over Markdown walls

Do not shred coherent guidance into nested bullet lists and bolded keywords when natural paragraphs read more smoothly.

- Use blank lines (`\n\n`) to separate distinct ideas or topics.
- In long Chinese self-narrative or screen-read prompts, single line breaks (`\n`) at clause boundaries can give long sentences natural breathing room without chopping them into fragments.
- Reserve headings for real macro-sections, lists for genuinely parallel enumerations, and inline code or bolding for identifiers, paths, or truly load-bearing distinctions.

### Final check

- The prompt's own prose matches the register and clarity expected from the model.
- Perspective (first-person vs. objective spec) is consistent with the document's role.
- Tense control words and hyperbolic intensifiers are removed except at true hard invariants.
- Tool descriptions state what, when, and how directly, without defensive disclaimers.
- Layout uses natural paragraphs rather than unnecessary bullet-and-bold shredding.
