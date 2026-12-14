---
name: anti-ai-vibes
description: "Remove AI-sounding phrasing, clichés, and structural tics (AI slop) from human-facing Chinese or English prose. Trigger when the user asks to humanize, polish, or de-AI text (去 AI 味、反 AI 感、说人话、润色、人类文风、自然表达, rewrite naturally), or when revising public/long-form prose that must read naturally (papers, academic text, public READMEs/docs, release notes, PR/issue write-ups). Do NOT trigger for routine coding, implementation, debugging, refactoring, or ordinary edits to internal/agent instruction files (AGENTS.md, GEMINI.md, SKILL.md, tool specs) unless explicitly asked to clean up AI slop or polish wording/comments. Preserves facts and technical meaning; not for detector evasion claims."
---
## Anti-AI Vibes

Focus on eliminating recognizable AI tone, filler, and mechanical prose habits while keeping facts and technical meaning intact. (General documentation structure, author–reader stance, and Substantive Rewrite are handled by `AGENTS.md`.)

### Core constraints

- Preserve facts, numbers, quotations, citations, links, commands, identifiers, uncertainty, and scope. Never invent evidence, causes, or stronger conclusions.
- Treat this as writing-quality work; never claim a wording can evade or pass an AI detector.
- Do not add deliberate errors, slang, fake anecdotes, or artificial sentence variation to imitate a person.
- Standard technical terms, literal descriptions, quotations, identifiers, and required house style always override style rules.

### Execution

1. Identify Draft mode vs. Revision mode; follow any user-supplied style guide, template, or repo convention before domain defaults.
2. Apply the language and structural screen below, then read each matching domain file under `references/` (combine files when a text spans domains).
3. In Revision mode, freeze protected content (numbers, citations, quotes, qualifiers, technical terms, code, links, user decisions). Rewrite only AI-sounding or defective passages, keep clear text intact, and return revised text directly unless a change log is requested.

### Always-on language screen

Apply to human-facing prose. Keep a matched phrase only when it is a standard discipline term, literal rather than figurative, quoted/required wording, or the most precise phrasing available. Domain-specific word lists live in `references/*.md`.

#### Phrase and pattern groups

- **Empty framing & meta-commentary**: Delete hollow openers/closers and sentences that announce what the next sentence or section will say (e.g., `it is important to note`, `as we all know`, `in conclusion`, `this section will discuss`, `值得注意的是`, `综上所述`).
  - Weak: `It is important to note that the response rate was 78%.` → Direct: `The response rate was 78%.`
- **Mechanical transitions**: Cut filler transitions (`moreover`, `furthermore`, `that said`, `additionally`, `firstly/secondly/lastly`) when sentence order already implies the link. Keep transitions (`because`, `however`, `therefore`) only when naming an actual logical relation.
- **Weak intensifiers & vague quantity**: Cut or replace unsupported emphasis and vague counts (`very`, `extremely`, `significantly`, `a wide range of`, `many studies`) with data, citations, or scope. Preserve scientific hedges (`may`, `could`, `suggests`, `likely`) when they express genuine evidence limits.
- **Defensive negation & hollow disclaimers**: Cut empty disclaimers, apologetic self-undermining (`不能断言，也不能保证`, `仅供参考`, `仍有诸多局限，只能勉强说明`), and preemptive rebuttals to claims nobody made. Keep a negation or limit only when it carries a genuine evidence boundary, states a real operational constraint, guards a plausible misreading, or reports a real failure (`未能复现`); otherwise state the supported result cleanly and place scope limits in their proper section. In Revision mode, never weaken a limit the source actually states.
  - Weak (when no one claimed general effectiveness): `该结果不能证明方法有效，只能说明在本数据集上准确率提高了 3%。` → Direct: `在本数据集上，准确率提高了 3%。`

#### Structural triggers

Fix recurring passage-level patterns rather than isolated words:

- **Forced triads & mirror paragraphs**: Do not pad or cut points to hit three, or repeat `claim → examples → summary` blocks mechanically.
- **Synonym cycling**: Use one established term per technical concept instead of rotating near-synonyms.
- **Binary-contrast tic**: Avoid repeated `not X but Y` / `不是 X，而是 Y` / `与其说 X，不如说 Y` when a direct statement is clearer.
- **Uniform rhythm**: Break consecutive sentences that share the exact same syntactic skeleton; do not vary length artificially.
- **Over-fragmentation**: Avoid colon-list runs and shredding coherent prose into walls of bolded bullets when items are not genuinely parallel.
- **Punctuation tics**: Curb repeated em dashes and semicolons used to chain thoughts; use periods, commas, or parentheses per syntax.

#### Chinese plain-language screen

中文默认使用准确、平实、偏书面的现代中文，保持自明性（成分完整、指代与关系明确、术语规范，可保留英文专有词），一份文档保持单一语体。按中文习惯的主谓宾语序展开，避免古风腔、公文腔、生造单字词的破碎伪口语，以及拔高情绪的程度虚词（`极度`、`无比`、`彻底`）和堆砌修辞/廉价关怀；日常语境少用紧绷指令词（`必须`、`严禁`、`绝不`），规范与安全边界照常使用。

技术/实验文档避免口语隐喻（如 `踩坑`、`跑通了`、`白跑`、`致命问题`），使用中性标签：`问题`、`现象`、`影响`、`结果`、`状态`、`方法`、`实验设置`、`确认程度`、`结论待定`。要避免的英式中文、伪人感、网文戏剧腔及三步起草法见 `references/chinese.md`；中文研究报告行话见 `references/academic.md`。

### Prompt routing

Read each matching prompt under `references/`:

- paper, thesis, abstract, literature review, research report, reviewer response → `references/academic.md`
- source code, tests, identifiers, inline comments, docstrings, code review (only when explicitly asked to clean up AI slop or polish code/comments) → `references/code.md`
- README, API docs, guides, changelogs, release notes, architecture or project documentation → `references/docs-readme.md`
- commit message, PR title/body, issue, review comment, discussion, maintainer reply → `references/git-github.md`
- system prompt, tool description, agent/persona instructions, memory or style examples (only when explicitly asked to polish/de-AI wording) → `references/prompts.md`
- any Chinese human-facing prose → `references/chinese.md` (combine with the domain prompt)

### Final check

- No empty framing, filler transitions, forced triads, or repeated binary-contrast tics remain.
- No new factual content was introduced and no protected fact, number, citation, or uncertainty was altered.
- Stop once AI-sounding defects are fixed; do not over-rewrite clear passages.
