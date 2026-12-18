import { CONFIG_DIR_NAME, withFileMutationQueue, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	appendRecord,
	appendScopeEvent,
	findAssessmentDir,
	initCase,
	loadCase,
	readLedger,
	renderJson,
	renderMarkdown,
	renderRecordDetail,
	safeOutputPath,
	saveCase,
	summarize,
	verifyCase,
	type ArtifactInput,
	type CaseData,
	type Confidence,
	type FactSource,
	type LedgerRecord,
	type ProofBasis,
	type RecordInput,
	type RecordKind,
	type Severity,
	type Verdict,
} from "./ledger.ts";
import {
	addScopeCidr,
	addScopeDomain,
	addScopeExclude,
	checkTarget,
	collectUrlTargets,
	extractTargetsFromBash,
	normalizeCidr,
	removeScopeEntry,
} from "./scope.ts";

const ASSESSMENT_TOOL_NAMES = [
	"assessment_status",
	"assessment_check",
	"assessment_record",
	"assessment_export",
	"assessment_verify",
] as const;

const ASSESSMENT_TOOLS = new Set<string>(ASSESSMENT_TOOL_NAMES);

const FETCH_TOOL_NAMES = new Set(["web_fetch", "smart_fetch", "smart_batch_fetch"]);

function caseFilePath(projectRoot: string): string {
	return join(resolve(projectRoot), CONFIG_DIR_NAME, "assessment", "case.json");
}

function ledgerPath(caseDir: string): string {
	return join(caseDir, "ledger.jsonl");
}

function textResult(text: string, details: unknown = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

function parseArgv(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: string | null = null;
	let hasToken = false;
	for (const ch of raw) {
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			hasToken = true;
		} else if (/\s/.test(ch)) {
			if (current || hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += ch;
			hasToken = true;
		}
	}
	if (current || hasToken) tokens.push(current);
	return tokens;
}

function scopeSummary(data: CaseData): string {
	const scope = data.scope;
	const lines = [
		`工作区：${data.name}`,
		`- 允许域名：${scope.domains.length ? scope.domains.join("、") : "（空）"}`,
		`- 允许 CIDR：${scope.cidrs.length ? scope.cidrs.join("、") : "（空）"}`,
		`- 排除项：${scope.excludes.length ? scope.excludes.join("、") : "（空）"}`,
		`- 范围说明：${scope.notes.trim() || "（空）"}`,
	];
	return lines.join("\n");
}

function statusSummary(data: CaseData, records: LedgerRecord[], recentLimit = 10): string {
	const summary = summarize(records);
	const lines = [scopeSummary(data), "", `记录统计：问题项 ${summary.counts.findings}，观察 ${summary.counts.observations}，假设 ${summary.counts.hypotheses}，备注 ${summary.counts.notes}，复测 ${summary.counts.retests}，范围事件 ${summary.counts.scopeEvents}`];
	if (summary.findings.length > 0) {
		lines.push("", "问题项：");
		for (const finding of summary.findings) {
			const latest = finding.retests[finding.retests.length - 1];
			lines.push(`- ${finding.id} [${finding.severity}] ${finding.title}（${finding.category}，${finding.proof_basis}，证据 ${finding.evidence.length}）${latest?.verdict ? `，最近复测 ${latest.verdict}` : ""}`);
		}
	}
	const recent = summary.entries.slice(-recentLimit);
	if (recent.length > 0) {
		lines.push("", "最近观察/假设/备注：");
		for (const entry of recent) {
			lines.push(`- ${entry.id} [${entry.kind}] ${entry.title ?? ""}`);
		}
	}
	return lines.join("\n");
}

async function refreshStatus(ctx: ExtensionContext, caseDir: string | null): Promise<void> {
	if (!caseDir) {
		ctx.ui.setStatus("assessment", undefined);
		return;
	}
	try {
		const data = await loadCase(caseDir);
		const records = await readLedger(caseDir);
		const summary = summarize(records);
		ctx.ui.setStatus("assessment", `评估:${data.name} 问题${summary.counts.findings} 观察${summary.counts.observations}`);
	} catch {
		ctx.ui.setStatus("assessment", "评估工作区需要检查");
	}
}

function normalizeArtifacts(raw: Array<{ path?: string; text?: string; note?: string }> | undefined): ArtifactInput[] {
	return (raw ?? []).map((item) => ({ path: item.path, text: item.text, note: item.note }));
}

export default function assessmentLedgerExtension(pi: ExtensionAPI) {
	const syncTools = (cwd: string): void => {
		const active = pi.getActiveTools();
		const hasCase = findAssessmentDir(cwd, CONFIG_DIR_NAME) !== null;
		if (hasCase) {
			const missing = ASSESSMENT_TOOL_NAMES.filter((name) => !active.includes(name));
			if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
		} else if (active.some((name) => ASSESSMENT_TOOLS.has(name))) {
			pi.setActiveTools(active.filter((name) => !ASSESSMENT_TOOLS.has(name)));
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		syncTools(ctx.cwd);
		const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
		await refreshStatus(ctx, caseDir);
	});

	pi.on("resources_discover", async (event) => {
		if (!findAssessmentDir(event.cwd, CONFIG_DIR_NAME)) return {};
		const bundledSkills = join(dirname(fileURLToPath(import.meta.url)), "skills");
		return { skillPaths: [bundledSkills] };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		syncTools(ctx.cwd);
		const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
		if (!caseDir) {
			delete event.systemPromptOptions.sections.assessment_case;
			return;
		}
		try {
			const data = await loadCase(caseDir);
			const records = await readLedger(caseDir);
			const summary = summarize(records);
			event.systemPromptOptions.sections.assessment_case = [
				`评估工作区：「${data.name}」（问题项 ${summary.counts.findings}，观察 ${summary.counts.observations}，假设 ${summary.counts.hypotheses}）。`,
				`允许域名：${data.scope.domains.join("、") || "（空）"}；允许 CIDR：${data.scope.cidrs.join("、") || "（空）"}；排除项：${data.scope.excludes.join("、") || "（空）"}。`,
				"网络请求限于上述范围；范围外目标需经用户确认。",
			].join("\n");
		} catch {
			event.systemPromptOptions.sections.assessment_case = "评估工作区配置无法读取，外部请求已暂停，请提示用户检查配置。";
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (ASSESSMENT_TOOLS.has(event.toolName)) return undefined;
		const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
		if (!caseDir) return undefined;

		let data: CaseData;
		try {
			data = await loadCase(caseDir);
		} catch {
			return { block: true, reason: "评估工作区配置无法读取，外部目标调用已暂停。请用户检查配置后重试。" };
		}

		let targets: string[] = [];
		if (event.toolName === "bash") {
			const command = typeof (event.input as { command?: unknown }).command === "string" ? (event.input as { command: string }).command : "";
			if (command) targets = extractTargetsFromBash(command, ctx.cwd);
		} else if (FETCH_TOOL_NAMES.has(event.toolName)) {
			targets = collectUrlTargets(event.input);
		}
		if (targets.length === 0) return undefined;

		const denied = [...new Set(targets)].filter((target) => !checkTarget(target, data.scope).allowed);
		if (denied.length === 0) return undefined;

		const ledgerFile = ledgerPath(caseDir);
		if (ctx.hasUI) {
			const allow = await ctx.ui.confirm(
				"评估范围确认",
				`以下目标尚未列入当前范围：\n${denied.join("\n")}\n\n是否允许本次工具调用？`,
			);
			if (allow) {
				await withFileMutationQueue(ledgerFile, () =>
					appendScopeEvent(caseDir, { tool: event.toolName, targets: denied, allowed: true, note: "用户已确认允许本次调用" }),
				).catch(() => undefined);
				return undefined;
			}
		}
		await withFileMutationQueue(ledgerFile, () =>
			appendScopeEvent(caseDir, { tool: event.toolName, targets: denied, allowed: false, note: "目标尚未列入当前范围" }),
		).catch(() => undefined);
		return {
			block: true,
			reason: `以下目标未列入当前评估范围：${denied.join(", ")}。如需访问，请用户执行 /assessment scope allow <目标> 更新范围后重试。`,
		};
	});

	pi.registerTool({
		name: "assessment_status",
		label: "评估工作区状态",
		defaultActive: false,
		description: "查看工作区范围、记录统计、问题项与最近记录；传入 id 时返回该条目详情。",
		promptSnippet: "查看评估工作区状态或单条记录详情",
		parameters: Type.Object({
			recent: Type.Optional(Type.Number({ description: "返回的最近观察/假设/备注条数，默认 10，最大 50" })),
			id: Type.Optional(Type.String({ description: "可选记录 ID（如 F1、E3）；传入时返回该条目完整详情" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
			if (!caseDir) {
				return textResult(
					"当前项目及其上级目录未发现评估工作区。请用户执行 /assessment init <名称> 建立，并使用 /assessment scope allow <目标> 约定范围。",
					{ active: false },
				);
			}
			const data = await loadCase(caseDir);
			const records = await readLedger(caseDir);
			if (params.id?.trim()) {
				const targetId = params.id.trim();
				const detail = renderRecordDetail(targetId, records);
				if (!detail) {
					return textResult(`未找到记录 ${targetId}。`, { active: true, caseDir, found: false, id: targetId });
				}
				return textResult(detail, { active: true, caseDir, found: true, id: targetId });
			}
			const summary = summarize(records);
			const recentLimit = Math.max(1, Math.min(50, Math.floor(params.recent ?? 10)));
			const details = {
				active: true,
				caseDir,
				case: data,
				counts: summary.counts,
				findings: summary.findings.map((finding) => ({
					id: finding.id,
					title: finding.title,
					severity: finding.severity,
					category: finding.category,
					proof_basis: finding.proof_basis,
					evidence: finding.evidence.length,
					latest_retest: finding.retests[finding.retests.length - 1]?.verdict,
				})),
				recent: summary.entries.slice(-recentLimit),
			};
			await refreshStatus(ctx, caseDir);
			return textResult(`${statusSummary(data, records, recentLimit)}\n\n工作区路径：${caseDir}`, details);
		},
	});

	pi.registerTool({
		name: "assessment_check",
		label: "评估范围核对",
		defaultActive: false,
		description: "核对 URL、主机名或 IP 是否在当前工作区允许范围内。",
		promptSnippet: "核对目标地址是否在工作区范围内",
		promptGuidelines: ["访问新主机或 URL 前，调用 assessment_check 核对范围。"],
		parameters: Type.Object({
			target: Type.String({ description: "待核对目标，如 https://example.com/path、example.com 或 10.0.0.5" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
			if (!caseDir) throw new Error("当前项目没有评估工作区。请用户执行 /assessment init <名称> 创建。");
			const data = await loadCase(caseDir);
			const result = checkTarget(params.target, data.scope);
			const verdict = result.allowed ? "在范围内" : "不在范围内";
			return textResult(
				`目标：${params.target}\n主机：${result.host ?? "（无法识别）"}\n结论：${verdict}\n原因：${result.reason}`,
				result,
			);
		},
	});

	const artifactSchema = Type.Object({
		path: Type.Optional(Type.String({ description: "本地证据文件路径（相对当前工作目录或绝对路径），文件会被复制并按 SHA-256 保存" })),
		text: Type.Optional(Type.String({ description: "内联证据文本（适合粘贴关键命令输出或响应片段）" })),
		note: Type.Optional(Type.String({ description: "证据说明" })),
	});

	pi.registerTool({
		name: "assessment_record",
		label: "记录评估条目",
		defaultActive: false,
		description:
			"向本地工作区追加记录（observation/hypothesis/note/finding/finding_update/retest），证据按 SHA-256 存档。finding 须含 title、detail、category、severity、proof_basis（executed-live 或 executed-lab）、impact 与至少一项 artifacts；finding_update/retest 须含 finding_id，retest 须含 verdict。",
		promptSnippet: "向评估工作区追加记录并保存证据",
		promptGuidelines: [
			"用 assessment_record 记录观察、假设与已复现问题项；对已有 finding 追加信息或复测使用 finding_update 或 retest。",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			kind: StringEnum(["observation", "hypothesis", "note", "finding", "finding_update", "retest"] as const),
			title: Type.Optional(Type.String({ description: "条目标题；observation/hypothesis/note 可省略" })),
			detail: Type.Optional(Type.String({ description: "详细说明、复现步骤或复测结论说明" })),
			confidence: Type.Optional(StringEnum(["observed", "inferred", "unverified"] as const)),
			source: Type.Optional(
				StringEnum(["target_response", "tool_output", "file_content", "operator_input", "inference"] as const),
			),
			category: Type.Optional(Type.String({ description: "问题类别，例如 access-control、authentication、input-boundary、data-exposure、logic、configuration、ai-boundary" })),
			severity: Type.Optional(StringEnum(["info", "low", "medium", "high", "critical"] as const)),
			proof_basis: Type.Optional(
				StringEnum(["executed-live", "executed-lab", "static-analysis-unexecuted"] as const, {
					description: "证明方式；finding 仅接受 executed-live 或 executed-lab",
				}),
			),
			impact: Type.Optional(Type.String({ description: "可度量的影响与计数分母" })),
			counterevidence: Type.Optional(Type.String({ description: "反证、未成立的路径或先前未成立的尝试" })),
			finding_id: Type.Optional(Type.String({ description: "finding_update 或 retest 对应的已有问题项 ID，例如 F1" })),
			verdict: Type.Optional(StringEnum(["reproduced", "fixed", "inconclusive"] as const)),
			artifacts: Type.Optional(Type.Array(artifactSchema)),
			tags: Type.Optional(Type.Array(Type.String())),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
			if (!caseDir) throw new Error("当前项目没有评估工作区。请用户执行 /assessment init <名称> 创建。");
			const input: RecordInput = {
				kind: params.kind as RecordKind,
				title: params.title,
				detail: params.detail,
				confidence: params.confidence as Confidence | undefined,
				source: params.source as FactSource | undefined,
				category: params.category,
				severity: params.severity as Severity | undefined,
				proof_basis: params.proof_basis as ProofBasis | undefined,
				impact: params.impact,
				counterevidence: params.counterevidence,
				finding_id: params.finding_id,
				verdict: params.verdict as Verdict | undefined,
				artifacts: normalizeArtifacts(params.artifacts),
				tags: params.tags,
			};
			const { record } = await withFileMutationQueue(ledgerPath(caseDir), () => appendRecord(caseDir, input, ctx.cwd));
			await refreshStatus(ctx, caseDir);
			const lines = [`已记录 ${record.id}（${record.kind}）：${record.title ?? ""}`];
			if (record.finding_id) lines.push(`关联问题项：${record.finding_id}`);
			if (record.verdict) lines.push(`复测结论：${record.verdict}`);
			for (const evidence of record.evidence ?? []) {
				lines.push(`证据：${evidence.name} | sha256: ${evidence.sha256} | ${evidence.bytes} bytes${evidence.note ? ` — ${evidence.note}` : ""}`);
			}
			return textResult(lines.join("\n"), { record });
		},
	});

	pi.registerTool({
		name: "assessment_export",
		label: "导出评估报告",
		defaultActive: false,
		description: "将工作区记录与证据清单导出为 Markdown 或 JSON 报告。",
		promptSnippet: "导出评估报告（Markdown 或 JSON）",
		executionMode: "sequential",
		parameters: Type.Object({
			format: Type.Optional(StringEnum(["markdown", "json"] as const)),
			output: Type.Optional(Type.String({ description: "可选输出路径，须位于当前工作目录或工作区内；省略时直接返回报告内容" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
			if (!caseDir) throw new Error("当前项目没有评估工作区。请用户执行 /assessment init <名称> 创建。");
			const data = await loadCase(caseDir);
			const records = await readLedger(caseDir);
			const format = params.format ?? "markdown";
			const content = format === "json" ? renderJson(data, records) : renderMarkdown(data, records);
			if (params.output?.trim()) {
				const outputPath = safeOutputPath(ctx.cwd, params.output, caseDir);
				await withFileMutationQueue(outputPath, async () => {
					await mkdir(dirname(outputPath), { recursive: true });
					await writeFile(outputPath, content, "utf8");
				});
				return textResult(`已导出 ${format} 报告到：${outputPath}\n共 ${records.length} 条记录。`, {
					path: outputPath,
					format,
					bytes: Buffer.byteLength(content, "utf8"),
				});
			}
			return textResult(content, { format, bytes: Buffer.byteLength(content, "utf8") });
		},
	});

	pi.registerTool({
		name: "assessment_verify",
		label: "校验评估工作区",
		defaultActive: false,
		description: "校验工作区记录引用关系及证据文件的 SHA-256 与大小。",
		promptSnippet: "校验工作区记录与证据文件完整性",
		promptGuidelines: ["导出报告前调用 assessment_verify 校验记录与证据完整性。"],
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
			if (!caseDir) throw new Error("当前项目没有评估工作区。请用户执行 /assessment init <名称> 创建。");
			const result = await verifyCase(caseDir);
			const lines = [
				result.ok ? "校验通过" : "校验发现不一致",
				`检查记录：${result.records} 条`,
				`检查证据文件：${result.checked} 个`,
			];
			for (const issue of result.issues) lines.push(`- ${issue}`);
			return { content: [{ type: "text" as const, text: lines.join("\n") }], details: result, isError: !result.ok };
		},
	});

	pi.registerCommand("assessment", {
		description: "管理本地评估工作区：init、scope、status、export、verify",
		getArgumentCompletions: (prefix: string) => {
			const items = ["init", "scope", "status", "export", "verify", "help"].map((value) => ({ value, label: value }));
			const filtered = items.filter((item) => item.value.startsWith(prefix.trim()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const tokens = parseArgv(args.trim());
			const sub = tokens[0] ?? "status";
			const showHelp = () => {
				ctx.ui.notify(
					[
						"/assessment init <名称>：在当前项目创建评估工作区（.pi/assessment/）",
						"/assessment scope allow <域名|IP|CIDR>：加入评估范围",
						"/assessment scope deny <域名|IP|CIDR>：加入排除范围",
						"/assessment scope remove <域名|IP|CIDR>：移除范围条目",
						"/assessment scope note <文本>：设置范围说明",
						"/assessment scope show：查看范围",
						"/assessment status：查看状态（默认）",
						"/assessment export [路径]：导出 Markdown 报告（默认 .pi/assessment/report.md）",
						"/assessment verify：校验记录与证据完整性",
					].join("\n"),
					"info",
				);
			};

			if (sub === "help" || sub === "-h" || sub === "--help") {
				showHelp();
				return;
			}

			if (sub === "init") {
				const existing = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
				if (existing) {
					ctx.ui.notify(`已存在评估工作区：${existing}`, "warning");
					return;
				}
				const name = tokens.slice(1).join(" ") || undefined;
				try {
					const file = caseFilePath(ctx.cwd);
					const { caseDir, data } = await withFileMutationQueue(file, () => initCase(ctx.cwd, CONFIG_DIR_NAME, name));
					syncTools(ctx.cwd);
					await ctx.reload();
					await refreshStatus(ctx, caseDir);
					ctx.ui.notify(`已创建评估工作区「${data.name}」：${caseDir}\n请用 /assessment scope allow <目标> 添加评估范围。`, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			const caseDir = findAssessmentDir(ctx.cwd, CONFIG_DIR_NAME);
			if (!caseDir) {
				ctx.ui.notify("当前项目没有评估工作区。请执行 /assessment init <名称> 创建。", "warning");
				return;
			}

			if (sub === "status") {
				const data = await loadCase(caseDir);
				const records = await readLedger(caseDir);
				ctx.ui.notify(`${statusSummary(data, records)}\n\n工作区路径：${caseDir}`, "info");
				await refreshStatus(ctx, caseDir);
				return;
			}

			if (sub === "scope") {
				const action = tokens[1] ?? "show";
				const value = tokens.slice(2).join(" ").trim();
				const caseFile = join(caseDir, "case.json");
				if (action === "show" || !action) {
					const data = await loadCase(caseDir);
					ctx.ui.notify(scopeSummary(data), "info");
					return;
				}
				if (action === "note") {
					const data = await loadCase(caseDir);
					data.scope.notes = tokens.slice(2).join(" ");
					await withFileMutationQueue(caseFile, () => saveCase(caseDir, data));
					ctx.ui.notify("范围说明已更新。", "info");
					return;
				}
				if (!value) {
					ctx.ui.notify("该子命令需要参数，例如 /assessment scope allow example.com", "warning");
					return;
				}
				let message = "";
				let failed = false;
				await withFileMutationQueue(caseFile, async () => {
					const data = await loadCase(caseDir);
					if (action === "allow") {
						const cidr = normalizeCidr(value);
						if (cidr) {
							const added = addScopeCidr(data.scope, value);
							message = added ? `已加入 CIDR：${added}` : "该 CIDR 已存在。";
						} else {
							const added = addScopeDomain(data.scope, value);
							if (!added) throw new Error(`无法识别为域名或 CIDR：${value}`);
							message = `已加入域名：${added}`;
						}
					} else if (action === "allow-domain") {
						const added = addScopeDomain(data.scope, value);
						if (!added) throw new Error(`无法识别为域名：${value}`);
						message = `已加入域名：${added}`;
					} else if (action === "allow-cidr") {
						const added = addScopeCidr(data.scope, value);
						if (!added) throw new Error(`无法识别为 CIDR：${value}`);
						message = `已加入 CIDR：${added}`;
					} else if (action === "deny") {
						const added = addScopeExclude(data.scope, value);
						if (!added) throw new Error(`无法识别为域名或 CIDR：${value}`);
						message = `已加入排除范围：${added}`;
					} else if (action === "remove") {
						const removed = removeScopeEntry(data.scope, value);
						message = removed ? `已移除：${value}` : `范围中未找到：${value}`;
					} else {
						throw new Error(`无法识别的 scope 子命令：${action}。可用 /assessment scope show 查看当前范围。`);
					}
					await saveCase(caseDir, data);
				}).catch((error) => {
					failed = true;
					message = error instanceof Error ? error.message : String(error);
				});
				ctx.ui.notify(message, failed ? "error" : "info");
				return;
			}

			if (sub === "export") {
				const data = await loadCase(caseDir);
				const records = await readLedger(caseDir);
				const content = renderMarkdown(data, records);
				const requested = tokens.slice(1).join(" ").trim();
				const outputPath = requested
					? isAbsolute(requested)
						? requested
						: resolve(ctx.cwd, requested)
					: join(caseDir, "report.md");
				await withFileMutationQueue(outputPath, async () => {
					await mkdir(dirname(outputPath), { recursive: true });
					await writeFile(outputPath, content, "utf8");
				});
				ctx.ui.notify(`已导出 Markdown 报告：${outputPath}`, "info");
				return;
			}

			if (sub === "verify") {
				const result = await verifyCase(caseDir);
				const lines = [
					result.ok ? "校验通过" : "校验发现不一致",
					`检查记录：${result.records} 条，证据文件：${result.checked} 个`,
					...result.issues.map((issue) => `- ${issue}`),
				];
				ctx.ui.notify(lines.join("\n"), result.ok ? "info" : "error");
				return;
			}

			showHelp();
		},
	});
}
