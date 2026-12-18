import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";

export interface ScopeData {
	domains: string[];
	cidrs: string[];
	excludes: string[];
	notes: string;
}

export interface TargetCheck {
	allowed: boolean;
	host: string | null;
	reason: string;
}

const FILE_LIKE_TLDS = new Set([
	"json", "jsonl", "txt", "xml", "yaml", "yml", "html", "htm", "js", "mjs", "cjs", "ts", "tsx", "jsx",
	"go", "py", "rb", "rs", "java", "c", "h", "cpp", "md", "csv", "log", "conf", "cfg", "ini", "sh", "zsh",
	"bash", "zip", "tar", "gz", "tgz", "bz2", "xz", "png", "jpg", "jpeg", "gif", "svg", "pdf", "env", "toml",
	"lock", "sum", "mod", "sql", "db", "bak", "tmp", "out", "err", "pid", "so", "dll", "exe", "bin", "class",
]);

const NETWORK_COMMANDS = new Set([
	"curl", "wget", "http", "https", "nc", "ncat", "netcat", "socat", "websocat", "grpcurl", "nmap", "masscan",
	"httpx", "nuclei", "ffuf", "gobuster", "dirsearch", "feroxbuster", "sqlmap", "katana", "dnsx", "subfinder",
	"amass", "bbot", "whatweb", "nikto", "wapiti", "wpscan", "ssh", "scp", "sftp", "rsync", "ftp", "telnet",
	"openssl", "dig", "nslookup", "host", "whois", "ping", "traceroute", "mtr", "firefox-cli", "playwright-cli",
]);

const COMMAND_PREFIXES = new Set(["sudo", "env", "time", "timeout", "nohup", "nice", "stdbuf", "command", "exec"]);

function stripBrackets(value: string): string {
	return value.replace(/^\[/, "").replace(/\]$/, "");
}

export function extractHostFromUrl(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed);
		return stripBrackets(url.hostname).toLowerCase().replace(/\.$/, "") || null;
	} catch {
		return null;
	}
}

export function normalizeHost(input: string): string | null {
	const raw = input.trim();
	if (!raw) return null;
	if (raw.includes("://")) {
		const host = extractHostFromUrl(raw);
		if (host) return host;
	}
	let host = raw;
	const scheme = host.match(/^[a-z][a-z0-9+.-]*:\/\//i);
	if (scheme) host = host.slice(scheme[0].length);
	// Strip user information.
	const at = host.lastIndexOf("@");
	if (at >= 0) host = host.slice(at + 1);
	// Strip path, query and fragment.
	host = host.split(/[/?#]/, 1)[0] ?? "";
	host = host.replace(/:$/, "");
	if (host.startsWith("[")) {
		const end = host.indexOf("]");
		if (end > 0) host = host.slice(1, end);
	} else {
		// Strip a numeric port from host:port, preserving IPv6 literals.
		const firstColon = host.indexOf(":");
		const lastColon = host.lastIndexOf(":");
		if (firstColon > 0 && firstColon === lastColon) {
			const port = host.slice(firstColon + 1);
			if (/^\d+$/.test(port)) host = host.slice(0, firstColon);
		}
	}
	host = host.trim().toLowerCase().replace(/\.$/, "");
	if (!host) return null;
	if (host.includes(" ") || host.includes("\\")) return null;
	return host;
}

function ipv4ToBigInt(ip: string): bigint {
	const parts = ip.split(".");
	let value = 0n;
	for (const part of parts) value = (value << 8n) + BigInt(Number(part));
	return value;
}

function ipv6ToBigInt(ip: string): bigint {
	let input = ip.toLowerCase();
	if (input.includes(".")) {
		const lastColon = input.lastIndexOf(":");
		const v4 = input.slice(lastColon + 1);
		if (isIP(v4) === 4) {
			const n = ipv4ToBigInt(v4);
			const hi = Number((n >> 16n) & 0xffffn).toString(16);
			const lo = Number(n & 0xffffn).toString(16);
			input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
		}
	}
	const halves = input.split("::");
	const expand = (part: string) => (part ? part.split(":") : []);
	let groups: string[];
	if (halves.length === 2) {
		const left = expand(halves[0] ?? "");
		const right = expand(halves[1] ?? "");
		const missing = 8 - left.length - right.length;
		if (missing < 0) throw new Error(`invalid IPv6 address: ${ip}`);
		groups = [...left, ...Array<string>(missing).fill("0"), ...right];
	} else if (halves.length === 1) {
		groups = expand(halves[0] ?? "");
	} else {
		throw new Error(`invalid IPv6 address: ${ip}`);
	}
	if (groups.length !== 8) throw new Error(`invalid IPv6 address: ${ip}`);
	let value = 0n;
	for (const group of groups) {
		if (!/^[0-9a-f]{1,4}$/.test(group)) throw new Error(`invalid IPv6 address: ${ip}`);
		value = (value << 16n) + BigInt(parseInt(group, 16));
	}
	return value;
}

function ipToBigInt(ip: string): { value: bigint; family: 4 | 6 } | null {
	const family = isIP(ip);
	if (family === 4) return { value: ipv4ToBigInt(ip), family: 4 };
	if (family === 6) {
		try {
			return { value: ipv6ToBigInt(ip), family: 6 };
		} catch {
			return null;
		}
	}
	return null;
}

export function normalizeCidr(input: string): string | null {
	const raw = input.trim().toLowerCase();
	if (!raw) return null;
	const [ipPartRaw, prefixRaw] = raw.split("/", 2);
	const ip = stripBrackets(ipPartRaw ?? "");
	const family = isIP(ip);
	if (!family) return null;
	const maxBits = family === 4 ? 32 : 128;
	const prefix = prefixRaw === undefined || prefixRaw === "" ? maxBits : Number(prefixRaw);
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return null;
	return `${ip}/${prefix}`;
}

export function cidrContains(cidr: string, ip: string): boolean {
	const norm = normalizeCidr(cidr);
	if (!norm) return false;
	const [netPart, prefixPart] = norm.split("/");
	const parsedNet = ipToBigInt(netPart ?? "");
	const parsedIp = ipToBigInt(ip);
	if (!parsedNet || !parsedIp || parsedNet.family !== parsedIp.family) return false;
	const bits = Number(prefixPart);
	const shift = BigInt((parsedNet.family === 4 ? 32 : 128) - bits);
	return (parsedNet.value >> shift) === (parsedIp.value >> shift);
}

function normalizeDomainPattern(input: string): string | null {
	let value = input.trim().toLowerCase();
	value = value.replace(/^\*\./, "");
	if (value.includes("://")) {
		const host = extractHostFromUrl(value);
		if (!host) return null;
		value = host;
	}
	value = value.replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
	if (!value || value.includes(" ") || value.includes("/")) return null;
	return value;
}

export function matchesHostPattern(host: string, pattern: string): boolean {
	if (!pattern) return false;
	return host === pattern || host.endsWith(`.${pattern}`);
}

export function addScopeDomain(scope: ScopeData, input: string): string | null {
	const domain = normalizeDomainPattern(input);
	if (!domain) return null;
	if (!scope.domains.includes(domain)) scope.domains.push(domain);
	return domain;
}

export function addScopeCidr(scope: ScopeData, input: string): string | null {
	const cidr = normalizeCidr(input);
	if (!cidr) return null;
	if (!scope.cidrs.includes(cidr)) scope.cidrs.push(cidr);
	return cidr;
}

export function addScopeExclude(scope: ScopeData, input: string): string | null {
	const cidr = normalizeCidr(input);
	if (cidr) {
		if (!scope.excludes.includes(cidr)) scope.excludes.push(cidr);
		return cidr;
	}
	const domain = normalizeDomainPattern(input);
	if (!domain) return null;
	if (!scope.excludes.includes(domain)) scope.excludes.push(domain);
	return domain;
}

export function removeScopeEntry(scope: ScopeData, input: string): boolean {
	const raw = input.trim();
	const cidr = normalizeCidr(raw);
	const domain = normalizeDomainPattern(raw);
	let removed = false;
	if (cidr) {
		for (const key of ["cidrs", "excludes"] as const) {
			const before = scope[key].length;
			scope[key] = scope[key].filter((item) => item !== cidr);
			removed ||= scope[key].length !== before;
		}
	}
	if (domain) {
		for (const key of ["domains", "excludes"] as const) {
			const before = scope[key].length;
			scope[key] = scope[key].filter((item) => item !== domain);
			removed ||= scope[key].length !== before;
		}
	}
	return removed;
}

function matchesExclude(host: string, pattern: string): boolean {
	if (isIP(host)) {
		const cidr = normalizeCidr(pattern);
		if (cidr) return cidrContains(cidr, host);
		return host === pattern.trim().toLowerCase();
	}
	return matchesHostPattern(host, pattern);
}

export function checkTarget(target: string, scope: ScopeData): TargetCheck {
	const host = normalizeHost(target);
	if (!host) return { allowed: false, host: null, reason: "无法从目标中识别主机名" };
	if (scope.excludes.some((pattern) => matchesExclude(host, pattern))) {
		return { allowed: false, host, reason: `主机 ${host} 属于当前排除范围` };
	}
	if (isIP(host)) {
		const hit = scope.cidrs.find((cidr) => cidrContains(cidr, host));
		if (hit) return { allowed: true, host, reason: `IP 在 ${hit} 范围内` };
		return { allowed: false, host, reason: `IP ${host} 尚未列入当前 CIDR 范围` };
	}
	const hit = scope.domains.find((domain) => matchesHostPattern(host, domain));
	if (hit) return { allowed: true, host, reason: `域名在 ${hit} 范围内` };
	return { allowed: false, host, reason: `主机 ${host} 尚未列入当前域名范围` };
}

function shellTokens(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: string | null = null;
	for (const ch of segment) {
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
		} else {
			current += ch;
		}
	}
	if (current) tokens.push(current);
	return tokens;
}

function hostTokenCandidate(token: string, cwd: string): string | null {
	let trimmed = token.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("-")) {
		const eq = trimmed.indexOf("=");
		if (eq <= 0) return null;
		trimmed = trimmed.slice(eq + 1).trim();
		if (!trimmed) return null;
	}
	if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
		const host = extractHostFromUrl(trimmed);
		return host && !host.includes(" ") ? host : null;
	}
	if (trimmed.includes("://")) {
		const host = normalizeHost(trimmed);
		return host;
	}
	const host = normalizeHost(trimmed);
	if (!host) return null;
	if (isIP(host)) return host;
	if (host === "localhost") return host;
	if (!host.includes(".")) return null;
	if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return null;
	const tld = host.slice(host.lastIndexOf(".") + 1);
	if (FILE_LIKE_TLDS.has(tld)) return null;
	if (existsSync(resolve(cwd, trimmed.split("/")[0] ?? trimmed))) return null;
	return host;
}

export function extractTargetsFromBash(command: string, cwd: string): string[] {
	const targets = new Set<string>();
	const segments = command.split(/\|\||&&|[|;\n]/);
	let mentionsNetwork = false;
	for (const segment of segments) {
		const tokens = shellTokens(segment.trim());
		if (tokens.length === 0) continue;
		for (const token of tokens) {
			const base = token.split("/").pop()?.toLowerCase() ?? "";
			if (NETWORK_COMMANDS.has(base)) mentionsNetwork = true;
		}
		let index = 0;
		while (index < tokens.length) {
			const token = tokens[index] ?? "";
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || COMMAND_PREFIXES.has(token)) {
				index += 1;
				if (token === "timeout" && /^\d/.test(tokens[index] ?? "")) index += 1;
				continue;
			}
			break;
		}
		const commandToken = tokens[index] ?? "";
		if (!commandToken) continue;
		const cmd = commandToken.split("/").pop()?.toLowerCase() ?? "";
		if (!NETWORK_COMMANDS.has(cmd)) continue;
		for (let i = index + 1; i < tokens.length; i += 1) {
			const raw = tokens[i] ?? "";
			const candidate = hostTokenCandidate(raw, cwd);
			if (candidate) targets.add(candidate);
		}
	}
	// Nested shells (bash -c '...') or pipelines that mention a network command:
	// still collect explicit URLs from the whole command text.
	if (mentionsNetwork) {
		for (const match of command.matchAll(/(?:https?|wss?):\/\/[^\s"'`<>)]+/gi)) {
			const host = extractHostFromUrl(match[0].replace(/[.,;]+$/, ""));
			if (host) targets.add(host);
		}
	}
	return [...targets];
}

export function collectUrlTargets(input: unknown): string[] {
	const targets = new Set<string>();
	const visit = (value: unknown): void => {
		if (typeof value === "string") {
			for (const match of value.matchAll(/(?:https?|wss?):\/\/[^\s"'`<>)]+/gi)) {
				const host = extractHostFromUrl(match[0].replace(/[.,;]+$/, ""));
				if (host) targets.add(host);
			}
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}
		if (value && typeof value === "object") {
			for (const item of Object.values(value as Record<string, unknown>)) visit(item);
		}
	};
	visit(input);
	return [...targets];
}
