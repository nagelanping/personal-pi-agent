## Academic Writing and Revision Prompt

Apply `SKILL.md` first (including its rules on punctuation tics, throat-clearing openers, forced triads, synonym cycling, binary contrast, and uniform rhythm). Use this file for papers, theses, abstracts, literature reviews, research reports, and reviewer responses. For Chinese academic text, also apply `references/chinese.md`.

### Protected content

Freeze before drafting from supplied material or revising text:

- citations, quotations, attribution, bibliographic details, and source-to-claim links;
- numbers, units, dates, equations, statistical notation, effect sizes, sample details, and named methods;
- negation and direction (`increased`, `decreased`, `no difference`);
- evidence status: observation, association, interpretation, mechanism, causation, prediction, or recommendation;
- qualifiers (`may`, `suggests`, `in this sample`, `preliminary`, `correlational`, `after adjustment`);
- limitations, uncertainty, null results, and alternative interpretations.

Never fabricate evidence or citations. Do not convert association into causation, and do not rewrite a null result as equivalence unless equivalence was tested. Strengthen syntax without strengthening the scientific claim.

### Author–reader stance and avoiding excessive defensiveness

- **Human author & reader awareness**: Write as the human researcher presenting original work to advisors, committee members, reviewers, or peers—never as an AI assistant summarizing or auditing someone else's draft. Align framing with what academic readers look for: clear motivation, explicit contribution, coherent design rationale, and evidence-backed conclusions.
- **Calibrated confidence over defensive self-undermining**: Distinguish honest scientific hedging from excessive defensiveness. Do not apologize for scope boundaries, stack preemptive caveats, or undercut verified results in the Abstract, Introduction, or Results with timid phrasing (`不能证明……只能说明……`, `仅取得微弱改善`, `虽然存在诸多不足，但或许有一定参考价值`).
- **Constructive placement of limitations**: State what the method achieves and under what conditions plainly and confidently within the evidence. Consolidate genuine limitations in the Discussion or Limitations section, framed concisely as clear scope boundaries, trade-offs, or directions for future work—never as repeated self-deprecation scattered across the paper.
- **Reviewer responses**: Address critiques calmly and directly as a peer researcher—acknowledge valid points without obsequious flattery, clarify misunderstandings with evidence, and state exact manuscript revisions.

Examples:

- **Over-defensive** — `虽然本方法在泛化能力上仍有较大局限，不能证明在所有任务上都有效，只能说明在当前三个基准上较基线略有提升（+2.4%）。` → **Poised & faithful**: `在三个基准测试上，本方法较基线平均提升 2.4%。`（跨领域泛化边界归入 Limitations 集中说明。）
- **Over-defensive** — `While our preliminary findings cannot establish definitive superiority and should be interpreted with extreme caution, the model appears to reduce latency by 18%.` → **Poised & faithful**: `Under the evaluated workload, the model reduces latency by 18%.`

### Discipline register

Match voice, formality (full forms such as `do not`), and terminology to the target discipline:

| Discipline                  | Voice & Register                                                                  | Conventions & Example                                                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sciences (Natural, Applied) | Formal, impersonal; passive common for methods                                    | SI units, exact measurements, statistical notation. *"The sample was heated to 350°C for 2 hours, yielding a conversion rate of 87.3% (SD = 2.1)."*         |
| Social Sciences             | Formal, theory-informed; active encouraged, first person for researcher decisions | Operationalized variables, participant details. *"We used semi-structured interviews to examine how participants understood institutional change (N = 24)."* |
| Humanities                  | Formal, argument-driven, interpretive; active voice, first person acceptable      | Close-reading and theoretical vocabulary. *"I argue that the text's spatial metaphors reveal anxiety about institutional permanence."*                       |
| Engineering / CS            | Formal, problem-solution oriented; passive for methods, active for contributions  | Exact complexity, specs, benchmark deltas. *"The algorithm achieves O(n log n) time, reducing latency by 34% over the baseline."*                            |
| Education                   | Formal, practice-oriented; active voice, first person for reflexive practice      | Pedagogical and assessment statistics. *"The intervention raised self-regulation scores (t(45) = 3.21, p = .002, d = 0.72)."*                                |
| Medicine / Health           | Formal, evidence-hierarchy conscious; passive for methods, active for findings    | Clinical criteria, risk ratios, CIs. *"The intervention reduced readmission by 40% (RR = 0.60, 95% CI [0.45, 0.80], p = .001)."*                             |

### Hedging and tense

#### Hedging boundaries

| Strength | Devices                                         | Example                                          |
| -------- | ----------------------------------------------- | ------------------------------------------------ |
| Weak     | `may`, `might`, `could`, `possibly`     | *"This may indicate a correlation."*           |
| Moderate | `suggests`, `indicates`, `appears`        | *"The data suggest a positive trend."*         |
| Strong   | `demonstrates`, `establishes`, `confirms` | *"The evidence demonstrates a direct effect."* |

- **Hedge**: results needing replication, causal inferences from correlational data, generalizations from limited samples, and interpretations with rival explanations.
- **Do not hedge**: factual data (*"The response rate was 78%,"* not *"appeared to be"*), completed methods (*"We used thematic analysis,"* not *"we attempted to use"*), or established facts.

#### Tense conventions

| Section                                    | Tense            | Example                                       |
| ------------------------------------------ | ---------------- | --------------------------------------------- |
| Literature review (specific findings)      | Past             | *"Smith (2024) found that..."*              |
| Literature review (ongoing state / theory) | Present          | *"The theory posits that..."*               |
| Methodology                                | Past             | *"Data were collected through..."*          |
| Results                                    | Past             | *"The analysis revealed..."*                |
| Discussion (interpreting findings)         | Present          | *"These findings suggest..."*               |
| Conclusion (implications / future work)    | Present / Future | *"This implies... / Future work should..."* |

### Academic structure and precision

- **Introduction roadmap exception**: Unlike generic meta-commentary cut by `SKILL.md`, concise roadmap sentences in the Introduction (*"Section 2 reviews prior work; Section 3 details the method"*) are standard academic practice and should be kept.
- **Analytical paragraphs**: When a literature-review or discussion point needs evidence and interpretation, structure it as Topic → Evidence → Explanation (→ optional Link). Do not force procedural or descriptive sections (e.g., Methods) into this template.
- **Replace vague academic quantifiers**: `"many studies"` → cite specific studies; `"a significant impact"` → state the metric/effect size (reserve *significant* for statistical significance); `"in recent years"` → give a timeframe (`since 2020`); `"some researchers"` → name and cite.

### High-frequency AI literary defaults

Flag these when used as decorative filler or vague abstraction; replace with the concrete object, relation, or discipline term:

| Flagged term                                           | Preferred academic alternatives                                                                    |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `delve` / `embark`                                 | `examine`, `investigate`, `analyze` / `begin`, `initiate`, `undertake`                 |
| `tapestry` / `cornerstone`                         | `network`, `interplay`, `structure` / `foundation`, `basis`, `core element`            |
| `landscape` / `realm`                              | `field`, `domain`, `context`, `area`                                                       |
| `pivotal` / `crucial`                              | `central`, `key`, `essential`, `necessary`                                                 |
| `foster` / `underscore`                            | `promote`, `encourage`, `support` / `emphasize`, `highlight`, `reinforce`              |
| `showcase` / `testament`                           | `demonstrate`, `illustrate`, `present` / `evidence`, `indicator`                         |
| `navigate` / `leverage`                            | `manage`, `address`, `handle` / `use`, `employ`, `apply`                               |
| `multifaceted` / `intricate`                       | `complex`, `varied`, `detailed`, `multilayered`                                            |
| `nuanced` / `comprehensive` / `robust`           | `subtle`, `qualified` / `thorough`, `extensive` / `reliable`, `rigorous`               |
| `paradigm` / `synergy` / `holistic`              | `framework`, `model` / `interaction`, `combined effect` / `integrated`, `whole-system` |
| `groundbreaking` / `cutting-edge` / `streamline` | `novel`, `first-reported` / `recent`, `current` / `simplify`, `optimize`               |

**Exemption**: Keep a term when it is standard discipline terminology or literal—e.g., `paradigm shift` in philosophy of science, `robust estimator` in statistics, literal `landscape` in ecology/geography, or literal `navigate` in wayfinding.

- Weak: `This study delves into the intricate landscape of digital trust.` → Direct: `This study examines how users assess digital trust.`
- Weak: `The result underscores the pivotal role of feedback.` → Direct: `Students who received feedback scored 12% higher.`

### Chinese research-report plain language

For Chinese research, experiment, and evaluation reports, replace colloquial metaphor and personification with the observable measure or mechanism:

| Avoid              | Prefer                            |
| ------------------ | --------------------------------- |
| 刷奖励             | 奖励提高但目标指标未改善          |
| 吃掉一半空间       | 已占用一半容量 / 已覆盖一半区间   |
| 认题目的检索器     | 退化为问题识别                    |
| 误差范围盖着基准线 | 置信区间与基线重叠                |
| 天生需要大量样本   | 所需样本量为……                  |
| 模型不愿意……     | 模型未生成…… / 该策略未选择…… |

- Weak: `24 步训练只挪动了 0.05。` → Direct: `24 步训练后，正确率变化为 0.05。`
- Weak: `这可能也解释了前文现象。` → Direct (when unverified): `该现象与截断的关系尚未验证。`

### Fidelity examples

**Association vs. causation**

- Source: `Sleep duration was associated with examination scores after adjustment for age and prior GPA.`
- Unsafe: `Longer sleep improved examination performance.`
- Faithful: `After adjustment for age and prior GPA, longer sleep duration was associated with higher examination scores.`

**Null result vs. equivalence**

- Source: `We did not detect a statistically significant difference (p = .18).`
- Unsafe: `The interventions were equally effective.`
- Faithful: `We did not detect a difference between the interventions (p = .18).`

### Final check

- Written in the human author's voice for academic readers (advisors, reviewers, peers), with poised framing and no excessive defensive self-undermining.
- Every citation, value, unit, direction, qualifier, limitation, and attribution matches the source.
- Claim strength stays within the research design (no correlation-to-causation or null-to-equivalence drift), and limitations sit constructively in their proper section.
- Tense, voice, and hedging match the section and discipline; standard disciplinary terms (e.g., `robust estimator`) are preserved.
- Literary AI defaults and vague academic quantifiers are replaced without introducing new facts.
