import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendRecord,
	initCase,
	loadCase,
	readLedger,
	renderMarkdown,
	renderRecordDetail,
	summarize,
	verifyCase,
} from "./ledger.ts";
import {
	addScopeCidr,
	addScopeDomain,
	addScopeExclude,
	checkTarget,
	collectUrlTargets,
	extractTargetsFromBash,
	removeScopeEntry,
	type ScopeData,
} from "./scope.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempProject(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "assessment-ledger-test-"));
	tempDirs.push(dir);
	return dir;
}

describe("scope", () => {
	it("supports domain, CIDR, and IP/CIDR excludes", () => {
		const scope: ScopeData = { domains: [], cidrs: [], excludes: [], notes: "" };
		addScopeDomain(scope, "*.example.com");
		addScopeCidr(scope, "10.0.0.0/8");
		addScopeExclude(scope, "internal.example.com");
		addScopeExclude(scope, "10.1.0.0/16");
		addScopeExclude(scope, "10.2.3.4");

		expect(checkTarget("https://api.example.com/v1", scope).allowed).toBe(true);
		expect(checkTarget("https://internal.example.com", scope).allowed).toBe(false);
		expect(checkTarget("10.2.0.1", scope).allowed).toBe(true);
		expect(checkTarget("10.1.2.3", scope).allowed).toBe(false);
		expect(checkTarget("10.2.3.4", scope).allowed).toBe(false);

		expect(removeScopeEntry(scope, "10.1.0.0/16")).toBe(true);
		expect(checkTarget("10.1.2.3", scope).allowed).toBe(true);
	});

	it("extracts HTTP/WebSocket targets including flag=value and websocat", () => {
		expect(extractTargetsFromBash("websocat wss://ws.example.com/socket", process.cwd())).toEqual(["ws.example.com"]);
		expect(extractTargetsFromBash("curl --url=https://api.example.com/health", process.cwd())).toEqual(["api.example.com"]);
		expect(extractTargetsFromBash("ffuf -u https://target.example.com/FUZZ -w /tmp/w.txt", process.cwd())).toEqual([
			"target.example.com",
		]);
		expect(extractTargetsFromBash("ls -la /tmp", process.cwd())).toEqual([]);
		expect(collectUrlTargets({ url: "wss://stream.example.com/feed", nested: ["https://api.example.com"] })).toEqual([
			"stream.example.com",
			"api.example.com",
		]);
	});
});

describe("ledger", () => {
	it("records observations, findings, updates, retests, detail views, and verifies integrity", async () => {
		const project = await makeTempProject();
		const { caseDir } = await initCase(project, ".pi", "测试项目");

		const { record: obs } = await appendRecord(
			caseDir,
			{ kind: "observation", title: "初始观察", detail: "发现 /api/v1/users 端点" },
			project,
		);
		expect(obs.source).toBe("tool_output");
		expect(obs.confidence).toBe("observed");

		await expect(
			appendRecord(
				caseDir,
				{
					kind: "finding",
					title: "静态推导",
					detail: "仅源码可见",
					category: "access-control",
					severity: "medium",
					proof_basis: "static-analysis-unexecuted",
					impact: "理论可行",
					artifacts: [{ text: "snippet" }],
				},
				project,
			),
		).rejects.toThrow("static-analysis-unexecuted");

		const { record: lowFinding } = await appendRecord(
			caseDir,
			{
				kind: "finding",
				title: "低危问题",
				detail: "复现步骤",
				category: "configuration",
				severity: "low",
				proof_basis: "executed-live",
				impact: "1/1 响应包含冗余头",
				artifacts: [{ text: "HTTP/1.1 200 OK", note: "响应头" }],
			},
			project,
		);
		const { record: highFinding } = await appendRecord(
			caseDir,
			{
				kind: "finding",
				title: "高危越权",
				detail: "账号 A 访问账号 B 对象",
				category: "access-control",
				severity: "high",
				proof_basis: "executed-live",
				impact: "2/2 请求返回账号 B 数据",
				artifacts: [{ text: "HTTP/1.1 200 OK\n{\"user\":\"B\"}", note: "越权响应" }],
			},
			project,
		);

		await expect(
			appendRecord(
				caseDir,
				{ kind: "finding_update", finding_id: highFinding.id, proof_basis: "static-analysis-unexecuted" },
				project,
			),
		).rejects.toThrow("static-analysis-unexecuted");

		await appendRecord(
			caseDir,
			{
				kind: "finding_update",
				finding_id: highFinding.id,
				detail: "补充双会话对比",
				artifacts: [{ text: "HTTP/1.1 200 OK\n{\"user\":\"B\"}", note: "越权响应" }],
			},
			project,
		);
		await appendRecord(
			caseDir,
			{ kind: "retest", finding_id: highFinding.id, verdict: "fixed", detail: "复测返回 403" },
			project,
		);

		const data = await loadCase(caseDir);
		const records = await readLedger(caseDir);
		const summary = summarize(records);
		const highView = summary.findings.find((f) => f.id === highFinding.id);
		expect(highView?.evidence.length).toBe(1);

		const detailText = renderRecordDetail(highFinding.id, records);
		expect(detailText).toContain("高危越权");
		expect(detailText).toContain("补充双会话对比");
		expect(detailText).toContain("最近复测结论：fixed");

		const md = renderMarkdown(data, records);
		expect(md.indexOf(highFinding.id)).toBeLessThan(md.indexOf(lowFinding.id));
		expect(md).toContain("| ID | 严重程度 | 类别 | 证明方式 | 最近复测 | 标题 |");

		const okCheck = await verifyCase(caseDir);
		expect(okCheck.ok).toBe(true);
		expect(okCheck.checked).toBe(2);

		const evidenceHash = highFinding.evidence?.[0]?.sha256;
		expect(evidenceHash).toBeDefined();
		await writeFile(join(caseDir, "evidence", evidenceHash!), "tampered", "utf8");
		const tamperedCheck = await verifyCase(caseDir);
		expect(tamperedCheck.ok).toBe(false);
		expect(tamperedCheck.issues.some((issue) => issue.includes("证据哈希不匹配"))).toBe(true);
	});
});
