import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkTarget, type ScopeData } from "./scope.ts";

export const WORKSPACE_DIRNAME = "assessment";

export type RecordKind = "observation" | "hypothesis" | "note" | "finding" | "finding_update" | "retest";
export type Confidence = "observed" | "inferred" | "unverified";
export type FactSource = "target_response" | "tool_output" | "file_content" | "operator_input" | "inference";
export type Severity = "info" | "low" | "medium" | "high" | "critical";
export type ProofBasis = "executed-live" | "executed-lab" | "static-analysis-unexecuted";
export type Verdict = "reproduced" | "fixed" | "inconclusive";

export interface CaseData {
	version: 1;
	name: string;
	createdAt: string;
	updatedAt: string;
	scope: ScopeData;
}

export interface ArtifactInput {
	path?: string;
	text?: string;
	note?: string;
}

export interface EvidenceRef {
	sha256: string;
	bytes: number;
	name: string;
	source: string;
	note?: string;
	createdAt: string;
}

export interface RecordInput {
	kind: RecordKind;
	title?: string;
	detail?: string;
	confidence?: Confidence;
	source?: FactSource;
	category?: string;
	severity?: Severity;
	proof_basis?: ProofBasis;
	impact?: string;
	counterevidence?: string;
	finding_id?: string;
	verdict?: Verdict;
	artifacts?: ArtifactInput[];
	tags?: string[];
}

export interface LedgerRecord {
	id: string;
	ts: string;
	kind: RecordKind | "scope_event";
	title?: string;
	detail?: string;
	confidence?: Confidence;
	source?: FactSource;
	category?: string;
	severity?: Severity;
	proof_basis?: ProofBasis;
	impact?: string;
	counterevidence?: string;
	finding_id?: string;
	verdict?: Verdict;
	evidence?: EvidenceRef[];
	tags?: string[];
	tool?: string;
	targets?: string[];
	allowed?: boolean;
}

export interface FindingView {
	id: string;
	ts: string;
	title: string;
	detail: string;
	category: string;
	severity: Severity;
	proof_basis: ProofBasis;
	confidence?: Confidence;
	source?: FactSource;
	impact?: string;
	counterevidence?: string;
	evidence: EvidenceRef[];
	tags?: string[];
	updates: LedgerRecord[];
	retests: LedgerRecord[];
}

export interface Summary {
	findings: FindingView[];
	entries: LedgerRecord[];
	scopeEvents: LedgerRecord[];
	counts: {
		observations: number;
		hypotheses: number;
		notes: number;
		findings: number;
		retests: number;
		scopeEvents: number;
	};
}

export function assessmentDir(projectRoot: string, configDirName: string): string {
	return join(projectRoot, configDirName, WORKSPACE_DIRNAME);
}

export function findAssessmentDir(cwd: string, configDirName: string): string | null {
	let current = resolve(cwd);
	for (let depth = 0; depth < 12; depth += 1) {
		const candidate = assessmentDir(current, configDirName);
		if (existsSync(join(candidate, "case.json"))) return candidate;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return null;
}

export async function initCase(projectRoot: string, configDirName: string, name?: string): Promise<{ caseDir: string; data: CaseData }> {
	const caseDir = assessmentDir(resolve(projectRoot), configDirName);
	if (existsSync(join(caseDir, "case.json"))) {
		throw new Error(`当前项目已存在评估工作区：${caseDir}`);
	}
	await mkdir(join(caseDir, "evidence"), { recursive: true });
	const now = new Date().toISOString();
	const data: CaseData = {
		version: 1,
		name: (name ?? "").trim() || basename(resolve(projectRoot)),
		createdAt: now,
		updatedAt: now,
		scope: { domains: [], cidrs: [], excludes: [], notes: "" },
	};
	await writeFile(join(caseDir, "case.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
	await writeFile(join(caseDir, "ledger.jsonl"), "", "utf8");
	return { caseDir, data };
}

export async function loadCase(caseDir: string): Promise<CaseData> {
	const raw = await readFile(join(caseDir, "case.json"), "utf8");
	const parsed = JSON.parse(raw) as Partial<CaseData>;
	if (!parsed || typeof parsed !== "object" || typeof parsed.name !== "string") {
		throw new Error(`工作区配置文件无效：${join(caseDir, "case.json")}`);
	}
	const scope = parsed.scope ?? {};
	return {
		version: 1,
		name: parsed.name,
		createdAt: parsed.createdAt ?? new Date().toISOString(),
		updatedAt: parsed.updatedAt ?? new Date().toISOString(),
		scope: {
			domains: Array.isArray(scope.domains) ? scope.domains.filter((x): x is string => typeof x === "string") : [],
			cidrs: Array.isArray(scope.cidrs) ? scope.cidrs.filter((x): x is string => typeof x === "string") : [],
			excludes: Array.isArray(scope.excludes) ? scope.excludes.filter((x): x is string => typeof x === "string") : [],
			notes: typeof scope.notes === "string" ? scope.notes : "",
		},
	};
}

export async function saveCase(caseDir: string, data: CaseData): Promise<void> {
	data.updatedAt = new Date().toISOString();
	await writeFile(join(caseDir, "case.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export async function readLedger(caseDir: string): Promise<LedgerRecord[]> {
	const ledgerFile = join(caseDir, "ledger.jsonl");
	if (!existsSync(ledgerFile)) return [];
	const raw = await readFile(ledgerFile, "utf8");
	const records: LedgerRecord[] = [];
	const lines = raw.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]?.trim();
		if (!line) continue;
		try {
			records.push(JSON.parse(line) as LedgerRecord);
		} catch {
			throw new Error(`ledger.jsonl 第 ${i + 1} 行不是有效 JSON`);
		}
	}
	return records;
}

function nextId(records: LedgerRecord[], prefix: string): string {
	let max = 0;
	for (const record of records) {
		const match = new RegExp(`^${prefix}(\\d+)$`).exec(record.id ?? "");
		if (match) max = Math.max(max, Number(match[1]));
	}
	return `${prefix}${max + 1}`;
}

function assertText(value: unknown, field: string, maxLength: number): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`请补充 ${field}`);
	if (value.length > maxLength) throw new Error(`${field} 超过 ${maxLength} 字符上限`);
	return value.trim();
}

function safeFileLabel(name: string): string {
	const cleaned = basename(name).replace(/[\u0000-\u001f\u007f]/g, "_").slice(0, 160);
	return cleaned || "artifact";
}

async function storeEvidence(caseDir: string, artifacts: ArtifactInput[], cwd: string): Promise<EvidenceRef[]> {
	if (artifacts.length > 20) throw new Error("单条记录最多附带 20 个证据片段");
	const evidenceDir = join(caseDir, "evidence");
	await mkdir(evidenceDir, { recursive: true });
	const now = new Date().toISOString();
	const refs: EvidenceRef[] = [];
	for (const artifact of artifacts) {
		let buffer: Buffer;
		let label: string;
		let source: string;
		if (typeof artifact.text === "string" && artifact.text.length > 0) {
			if (artifact.text.length > 1024 * 1024) throw new Error("内联文本证据超过 1 MiB 上限");
			buffer = Buffer.from(artifact.text, "utf8");
			label = "inline.txt";
			source = "inline";
		} else if (typeof artifact.path === "string" && artifact.path.trim()) {
			let targetPath = artifact.path.trim();
			if (targetPath.startsWith("@")) targetPath = targetPath.slice(1);
			const absolute = isAbsolute(targetPath) ? targetPath : resolve(cwd, targetPath);
			let info;
			try {
				info = await stat(absolute);
			} catch {
				throw new Error(`证据文件不存在：${absolute}`);
			}
			if (!info.isFile()) throw new Error(`证据路径不是文件：${absolute}`);
			if (info.size > 25 * 1024 * 1024) throw new Error(`证据文件超过 25 MiB 上限：${absolute}`);
			buffer = await readFile(absolute);
			label = safeFileLabel(absolute);
			source = absolute;
		} else {
			throw new Error("证据片段缺少 path 或 text");
		}
		const sha256 = createHash("sha256").update(buffer).digest("hex");
		const destination = join(evidenceDir, sha256);
		if (!existsSync(destination)) await writeFile(destination, buffer);
		const ref: EvidenceRef = {
			sha256,
			bytes: buffer.length,
			name: label,
			source,
			note: typeof artifact.note === "string" && artifact.note.trim() ? artifact.note.trim() : undefined,
			createdAt: now,
		};
		if (!refs.some((item) => item.sha256 === sha256 && item.note === ref.note)) refs.push(ref);
	}
	return refs;
}

export async function appendRecord(caseDir: string, input: RecordInput, cwd: string): Promise<{ record: LedgerRecord; caseData: CaseData }> {
	const caseData = await loadCase(caseDir);
	const records = await readLedger(caseDir);
	const kind = input.kind;
	const artifacts = input.artifacts ?? [];
	if (!Array.isArray(artifacts)) throw new Error("artifacts 须为数组");

	const finding = input.finding_id?.trim();
	if (kind === "finding_update" || kind === "retest") {
		if (!finding) throw new Error(`${kind} 缺少 finding_id`);
		const summary = summarize(records);
		if (!summary.findings.some((item) => item.id === finding)) {
			throw new Error(`未找到问题项 ${finding}`);
		}
	}

	let title = input.title?.trim() ?? "";
	let detail = input.detail?.trim() ?? "";
	let severity = input.severity;
	let proofBasis = input.proof_basis;
	let category = input.category?.trim();
	let impact = input.impact?.trim();
	let counterevidence = input.counterevidence?.trim();
	let verdict = input.verdict;

	if (kind === "finding") {
		if (!title) throw new Error("finding 缺少 title");
		detail = assertText(detail, "detail", 60000);
		category = assertText(category, "category", 120);
		if (!severity) throw new Error("finding 缺少 severity");
		if (!proofBasis) throw new Error("finding 缺少 proof_basis");
		if (proofBasis === "static-analysis-unexecuted") {
			throw new Error("static-analysis-unexecuted 不可记录为 finding，请先记录为 hypothesis 或 note；取得 executed-live 或 executed-lab 复现证据后再新建 finding。");
		}
		impact = assertText(impact, "impact", 4000);
		if (artifacts.length === 0) throw new Error("finding 缺少证据片段（artifacts.path 或 artifacts.text）");
	} else if (kind === "retest") {
		if (!verdict) throw new Error("retest 缺少 verdict");
		detail = assertText(detail, "detail", 60000);
		if (!title) title = `复测 ${finding}`;
	} else if (kind === "finding_update") {
		if (!detail && !title && artifacts.length === 0 && !impact && !counterevidence && !severity && !proofBasis) {
			throw new Error("finding_update 至少提供一项更新内容");
		}
		if (proofBasis === "static-analysis-unexecuted") {
			throw new Error("finding 的 proof_basis 不可改为 static-analysis-unexecuted。");
		}
		if (detail) detail = assertText(detail, "detail", 60000);
		if (!title) title = `更新 ${finding}`;
	} else {
		detail = assertText(detail, "detail", 60000);
		if (!title) title = detail.slice(0, 60);
	}

	const evidence = await storeEvidence(caseDir, artifacts, cwd);
	let id: string;
	if (kind === "finding") id = nextId(records, "F");
	else id = nextId(records, "E");

	const source: FactSource =
		input.source ?? (kind === "hypothesis" || kind === "note" ? "inference" : "tool_output");
	const confidence: Confidence =
		input.confidence ?? (kind === "hypothesis" || kind === "note" ? "inferred" : "observed");

	const record: LedgerRecord = {
		id,
		ts: new Date().toISOString(),
		kind,
		title: title || undefined,
		detail: detail || undefined,
		confidence,
		source,
		category: kind === "finding" ? category : category || undefined,
		severity: kind === "finding" ? severity : severity || undefined,
		proof_basis: proofBasis || undefined,
		impact: impact || undefined,
		counterevidence: counterevidence || undefined,
		finding_id: kind === "finding" ? undefined : finding || undefined,
		verdict: kind === "retest" ? verdict : undefined,
		evidence: evidence.length > 0 ? evidence : undefined,
		tags: input.tags && input.tags.length > 0 ? input.tags.slice(0, 20) : undefined,
	};

	await appendFile(join(caseDir, "ledger.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
	await saveCase(caseDir, caseData);
	return { record, caseData };
}

export async function appendScopeEvent(
	caseDir: string,
	event: { tool: string; targets: string[]; allowed: boolean; note?: string },
): Promise<LedgerRecord> {
	const records = await readLedger(caseDir);
	const record: LedgerRecord = {
		id: nextId(records, "E"),
		ts: new Date().toISOString(),
		kind: "scope_event",
		title: event.allowed ? "经用户确认，允许访问范围外目标" : "目标未列入范围，本次调用已暂停并记录",
		detail: event.note,
		tool: event.tool,
		targets: event.targets,
		allowed: event.allowed,
	};
	await appendFile(join(caseDir, "ledger.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
	return record;
}

export function summarize(records: LedgerRecord[]): Summary {
	const findings = new Map<string, FindingView>();
	const entries: LedgerRecord[] = [];
	const scopeEvents: LedgerRecord[] = [];
	let observations = 0;
	let hypotheses = 0;
	let notes = 0;
	let retests = 0;

	for (const record of records) {
		if (record.kind === "finding") {
			const view: FindingView = {
				id: record.id,
				ts: record.ts,
				title: record.title ?? "(无标题)",
				detail: record.detail ?? "",
				category: record.category ?? "general",
				severity: (record.severity ?? "info") as Severity,
				proof_basis: (record.proof_basis ?? "executed-live") as ProofBasis,
				confidence: record.confidence,
				source: record.source,
				impact: record.impact,
				counterevidence: record.counterevidence,
				evidence: record.evidence ?? [],
				tags: record.tags,
				updates: [],
				retests: [],
			};
			findings.set(record.id, view);
		} else if (record.kind === "finding_update") {
			const view = record.finding_id ? findings.get(record.finding_id) : undefined;
			if (view) {
				if (record.title && !record.title.startsWith("更新 ")) view.title = record.title;
				if (record.detail) view.detail = view.detail ? `${view.detail}\n\n${record.detail}` : record.detail;
				if (record.category) view.category = record.category;
				if (record.severity) view.severity = record.severity;
				if (record.proof_basis) view.proof_basis = record.proof_basis;
				if (record.impact) view.impact = record.impact;
				if (record.counterevidence) view.counterevidence = record.counterevidence;
				if (record.evidence) {
					for (const item of record.evidence) {
						if (!view.evidence.some((existing) => existing.sha256 === item.sha256 && existing.note === item.note)) {
							view.evidence.push(item);
						}
					}
				}
				view.updates.push(record);
			}
		} else if (record.kind === "retest") {
			retests += 1;
			const view = record.finding_id ? findings.get(record.finding_id) : undefined;
			if (view) view.retests.push(record);
		} else if (record.kind === "scope_event") {
			scopeEvents.push(record);
		} else {
			entries.push(record);
			if (record.kind === "observation") observations += 1;
			else if (record.kind === "hypothesis") hypotheses += 1;
			else if (record.kind === "note") notes += 1;
		}
	}

	return {
		findings: [...findings.values()],
		entries,
		scopeEvents,
		counts: {
			observations,
			hypotheses,
			notes,
			findings: findings.size,
			retests,
			scopeEvents: scopeEvents.length,
		},
	};
}

export async function verifyCase(caseDir: string): Promise<{ ok: boolean; checked: number; records: number; issues: string[] }> {
	const issues: string[] = [];
	let caseData: CaseData | null = null;
	try {
		caseData = await loadCase(caseDir);
	} catch (error) {
		issues.push(error instanceof Error ? error.message : String(error));
	}
	let records: LedgerRecord[] = [];
	try {
		records = await readLedger(caseDir);
	} catch (error) {
		issues.push(error instanceof Error ? error.message : String(error));
	}
	const findingIds = new Set(records.filter((item) => item.kind === "finding").map((item) => item.id));
	for (const record of records) {
		if ((record.kind === "finding_update" || record.kind === "retest") && record.finding_id && !findingIds.has(record.finding_id)) {
			issues.push(`记录 ${record.id} 引用了不存在的问题项 ${record.finding_id}`);
		}
	}
	const seen = new Map<string, EvidenceRef>();
	for (const record of records) {
		for (const evidence of record.evidence ?? []) {
			if (!seen.has(evidence.sha256)) seen.set(evidence.sha256, evidence);
		}
	}
	let checked = 0;
	for (const [sha256, evidence] of seen) {
		checked += 1;
		const path = join(caseDir, "evidence", sha256);
		if (!existsSync(path)) {
			issues.push(`证据文件缺失：${sha256}（${evidence.name}）`);
			continue;
		}
		const buffer = await readFile(path);
		const actual = createHash("sha256").update(buffer).digest("hex");
		if (actual !== sha256) issues.push(`证据哈希不匹配：${evidence.name} 期望 ${sha256}，实际 ${actual}`);
		if (buffer.length !== evidence.bytes) issues.push(`证据大小不匹配：${evidence.name} 期望 ${evidence.bytes}，实际 ${buffer.length}`);
	}
	if (!caseData) issues.push("case.json 无法读取");
	return { ok: issues.length === 0, checked, records: records.length, issues };
}

const SEVERITY_ORDER: Record<Severity, number> = {
	critical: 0,
	high: 1,
	medium: 2,
	low: 3,
	info: 4,
};

function sortFindingsBySeverity(findings: FindingView[]): FindingView[] {
	return [...findings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

function renderFindingSection(finding: FindingView, headingLevel: "###" | "#"): string[] {
	const subHeading = headingLevel === "#" ? "##" : "####";
	const latestRetest = finding.retests[finding.retests.length - 1];
	const lines: string[] = [
		`${headingLevel} ${finding.id} [${finding.severity}] ${finding.title}`,
		"",
		`- 类别：${finding.category}`,
		`- 证明方式：${finding.proof_basis}`,
		`- 记录时间：${finding.ts}`,
	];
	if (finding.confidence) lines.push(`- 可信度：${finding.confidence}`);
	if (finding.source) lines.push(`- 来源：${finding.source}`);
	if (finding.tags && finding.tags.length > 0) lines.push(`- 标签：${finding.tags.join("、")}`);
	if (latestRetest?.verdict) lines.push(`- 最近复测结论：${latestRetest.verdict}`);
	lines.push("", `${subHeading} 说明`, finding.detail || "（无）");
	lines.push("", `${subHeading} 影响`, finding.impact || "（未填写）");
	if (finding.counterevidence) {
		lines.push("", `${subHeading} 反证与未成立路径`, finding.counterevidence);
	}
	lines.push("", `${subHeading} 证据`);
	if (finding.evidence.length === 0) {
		lines.push("（无）");
	} else {
		for (const evidence of finding.evidence) {
			const note = evidence.note ? ` — ${evidence.note}` : "";
			lines.push(`- \`${evidence.name}\` | sha256: ${evidence.sha256} | ${evidence.bytes} bytes${note}`);
		}
	}
	if (finding.retests.length > 0) {
		lines.push("", `${subHeading} 复测`);
		for (const retest of finding.retests) {
			lines.push(`- [${retest.verdict ?? "inconclusive"}] ${retest.ts}：${retest.detail ?? ""}`);
			for (const evidence of retest.evidence ?? []) {
				lines.push(`  - \`${evidence.name}\` | sha256: ${evidence.sha256}${evidence.note ? ` — ${evidence.note}` : ""}`);
			}
		}
	}
	return lines;
}

export function renderRecordDetail(id: string, records: LedgerRecord[]): string | null {
	const summary = summarize(records);
	const finding = summary.findings.find((item) => item.id === id);
	if (finding) return renderFindingSection(finding, "#").join("\n");
	const record = records.find((item) => item.id === id);
	if (!record) return null;
	const lines = [
		`# ${record.id} [${record.kind}] ${record.title ?? ""}`.trim(),
		"",
		`- 记录时间：${record.ts}`,
	];
	if (record.confidence) lines.push(`- 可信度：${record.confidence}`);
	if (record.source) lines.push(`- 来源：${record.source}`);
	if (record.finding_id) lines.push(`- 关联问题项：${record.finding_id}`);
	if (record.verdict) lines.push(`- 复测结论：${record.verdict}`);
	if (record.tool) lines.push(`- 工具：${record.tool}`);
	if (record.targets && record.targets.length > 0) lines.push(`- 目标：${record.targets.join(", ")}`);
	if (record.tags && record.tags.length > 0) lines.push(`- 标签：${record.tags.join("、")}`);
	if (record.detail) lines.push("", "## 说明", record.detail);
	if (record.evidence && record.evidence.length > 0) {
		lines.push("", "## 证据");
		for (const evidence of record.evidence) {
			const note = evidence.note ? ` — ${evidence.note}` : "";
			lines.push(`- \`${evidence.name}\` | sha256: ${evidence.sha256} | ${evidence.bytes} bytes${note}`);
		}
	}
	return lines.join("\n");
}

function scopeLine(label: string, items: string[]): string {
	return `- ${label}：${items.length > 0 ? items.join("、") : "（空）"}`;
}

export function renderMarkdown(data: CaseData, records: LedgerRecord[]): string {
	const summary = summarize(records);
	const sortedFindings = sortFindingsBySeverity(summary.findings);
	const severityCounts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
	for (const finding of sortedFindings) severityCounts[finding.severity] += 1;

	const lines: string[] = [];
	lines.push(`# 评估报告：${data.name}`);
	lines.push("");
	lines.push(`- 工作区创建时间：${data.createdAt}`);
	lines.push(`- 最近更新时间：${data.updatedAt}`);
	lines.push(`- 范围说明：${data.scope.notes?.trim() || "（空）"}`);
	lines.push("");
	lines.push("## 范围");
	lines.push(scopeLine("允许域名", data.scope.domains));
	lines.push(scopeLine("允许 CIDR", data.scope.cidrs));
	lines.push(scopeLine("排除项", data.scope.excludes));
	lines.push("");
	lines.push("## 汇总");
	lines.push(`- 问题项：${summary.counts.findings}（critical ${severityCounts.critical} / high ${severityCounts.high} / medium ${severityCounts.medium} / low ${severityCounts.low} / info ${severityCounts.info}）`);
	lines.push(`- 观察记录：${summary.counts.observations}`);
	lines.push(`- 待验证假设：${summary.counts.hypotheses}`);
	lines.push(`- 备注：${summary.counts.notes}`);
	lines.push(`- 复测记录：${summary.counts.retests}`);
	lines.push(`- 范围事件：${summary.counts.scopeEvents}`);
	lines.push("");

	lines.push("## 问题项");
	if (sortedFindings.length === 0) {
		lines.push("");
		lines.push("（暂无已记录的问题项）");
	} else {
		lines.push("");
		lines.push("| ID | 严重程度 | 类别 | 证明方式 | 最近复测 | 标题 |");
		lines.push("|---|---|---|---|---|---|");
		for (const finding of sortedFindings) {
			const latestRetest = finding.retests[finding.retests.length - 1]?.verdict ?? "-";
			const safeTitle = finding.title.replace(/\|/g, "\\|");
			lines.push(`| ${finding.id} | ${finding.severity} | ${finding.category} | ${finding.proof_basis} | ${latestRetest} | ${safeTitle} |`);
		}
		for (const finding of sortedFindings) {
			lines.push("");
			lines.push(...renderFindingSection(finding, "###"));
		}
	}

	lines.push("");
	lines.push("## 观察、假设与备注");
	if (summary.entries.length === 0) {
		lines.push("");
		lines.push("（暂无）");
	}
	for (const entry of summary.entries) {
		lines.push("");
		lines.push(`- [${entry.id}] ${entry.ts} | ${entry.kind} | ${entry.confidence ?? "-"} | ${entry.source ?? "-"} | ${entry.title ?? ""}`);
		if (entry.detail) lines.push(`  - 详情：${entry.detail.replace(/\n/g, "\n    ")}`);
		for (const evidence of entry.evidence ?? []) {
			lines.push(`  - 证据：\`${evidence.name}\` | sha256: ${evidence.sha256} | ${evidence.bytes} bytes${evidence.note ? ` — ${evidence.note}` : ""}`);
		}
	}

	if (summary.scopeEvents.length > 0) {
		lines.push("");
		lines.push("## 范围事件");
		for (const event of summary.scopeEvents) {
			lines.push(`- [${event.id}] ${event.ts} | ${event.title ?? ""} | 工具：${event.tool ?? "-"} | 目标：${(event.targets ?? []).join(", ")}`);
			if (event.detail) lines.push(`  - 说明：${event.detail}`);
		}
	}

	lines.push("");
	lines.push("---");
	lines.push("本报告由本地评估工作区生成；证据文件以 SHA-256 命名保存于 `.pi/assessment/evidence/`，可用 `assessment_verify` 或 `/assessment verify` 校验完整性。");
	lines.push("");
	return lines.join("\n");
}

export function renderJson(data: CaseData, records: LedgerRecord[]): string {
	return `${JSON.stringify({ case: data, summary: summarize(records) }, null, 2)}\n`;
}

export function safeOutputPath(cwd: string, requested: string | undefined, caseDir: string): string {
	if (!requested?.trim()) return join(caseDir, "report.md");
	const resolved = isAbsolute(requested) ? requested : resolve(cwd, requested);
	const fromCwd = relative(resolve(cwd), resolved);
	const fromCase = relative(resolve(caseDir), resolved);
	const inside = (rel: string) => rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	if (!inside(fromCwd) && !inside(fromCase)) {
		throw new Error(`输出路径须位于当前工作目录或评估工作区内：${resolved}`);
	}
	return resolved;
}
