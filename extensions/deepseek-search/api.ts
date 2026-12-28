/** Transport and validation for DeepSeek's standalone Search and Fetch APIs. */

import { setTimeout as delay } from "node:timers/promises";

export const ORIGIN = "https://api.deepseek.com";
export const MAX_QUERY = 10_000;
// Only locally generated messages may be shown to Pi.
export class ToolError extends Error {}
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
export const PRICE_PER_SUCCESSFUL_REQUEST_USD = 0.00075;

export interface SearchInput {
  query: string;
  count?: number;
  allowed_domains?: string[];
  blocked_domains?: string[];
}

export interface SearchResult {
  rerank_score: number;
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: string;
  site_name: string | null;
  site_icon: string | null;
  date: string | null;
  authority: number;
}

export interface FetchPage {
  title: string;
  content: string;
}

function charCount(value: string): number {
  return Array.from(value).length;
}

function validateText(value: string, label: string): void {
  if (typeof value !== "string" || !value.trim() || charCount(value) > MAX_QUERY) {
    throw new ToolError(`${label} must contain 1 to ${MAX_QUERY} Unicode characters and cannot be blank.`);
  }
}

function validateDomains(domains: string[] | undefined, label: string): string[] {
  if (domains === undefined) return [];
  if (!Array.isArray(domains)) throw new ToolError(`${label} must be a list of domain names.`);
  for (const domain of domains) {
    if (
      typeof domain !== "string" ||
      domain.length > 253 ||
      !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(domain)
    ) {
      throw new ToolError(`${label} must contain plain domain names without schemes or paths.`);
    }
  }
  return domains;
}

export function buildQuery(input: SearchInput): string {
  validateText(input.query, "query");
  const allowed = validateDomains(input.allowed_domains, "allowed_domains");
  const blocked = validateDomains(input.blocked_domains, "blocked_domains");
  if (allowed.length && blocked.length)
    throw new ToolError("allowed_domains and blocked_domains cannot be combined.");
  let query = input.query.trim();
  if (allowed.length) query += ` site:${allowed.join(" OR site:")}`;
  if (blocked.length) query += ` ${blocked.map((domain) => `-site:${domain}`).join(" ")}`;
  validateText(query, "query with domain filters");

  return query;
}

export function validateFetchUrl(url: string): void {
  if (typeof url !== "string" || charCount(url) > 8192)
    throw new ToolError("url must be at most 8192 characters.");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolError("url must be a valid HTTP(S) URL with a host.");
  }
  if (
    !/^https?:\/\/[^/@?#\\\s]+(?:[/?#]|$)/i.test(url) ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password
  ) {
    throw new ToolError("url must be an HTTP(S) URL with a host and without a username or password.");
  }
}

function retryDelay(response: Response, attempt: number): number {
  const value = response.headers.get("retry-after");
  const seconds = value === null ? NaN : Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  if (value) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(date - Date.now(), 0);
  }
  return 500 * 2 ** attempt;
}

async function postJson<T>(
  path: "search" | "fetch",
  apiKey: string,
  body: object,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetchImpl(`${ORIGIN}/v1/tools/${path}`, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: requestSignal,
      });
      if (response.status === 200) {
        const data = await response.json();
        requestSignal.throwIfAborted();
        if (data?.error) throw new ToolError(`DeepSeek ${path} API returned an error.`);
        return data as T;
      }
      await response.body?.cancel();
    } catch (error) {
      // A local timeout does not tell us whether this POST was already billed.
      if (!signal?.aborted && timeout.aborted) {
        throw new ToolError(`DeepSeek ${path} timed out after ${REQUEST_TIMEOUT_MS / 1000}s. Billing status unknown; not retried.`);
      }
      throw error;
    }
    if (
      (response.status === 408 || response.status === 429 || response.status >= 500) &&
      attempt < MAX_ATTEMPTS - 1
    ) {
      const wait = retryDelay(response, attempt);
      if (wait > 5000) {
        throw new ToolError(`DeepSeek ${path} API HTTP ${response.status}. Retry after ${Math.ceil(wait / 1000)}s.`);
      }
      await delay(wait, undefined, { signal });
      continue;
    }
    throw new ToolError(`DeepSeek ${path} API HTTP ${response.status}`);
  }
  throw new Error(`DeepSeek ${path} API failed after ${MAX_ATTEMPTS} attempts.`);
}

export async function search(
  apiKey: string,
  input: SearchInput,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<{
  results: SearchResult[];
  billable: boolean;
  estimatedCostUsd: number;
}> {
  const { count = 10 } = input;
  if (!Number.isInteger(count) || count < 1 || count > 50)
    throw new ToolError("count must be an integer from 1 to 50.");
  const data = await postJson<{ results: SearchResult[] }>(
    "search",
    apiKey,
    { query: buildQuery(input), count },
    signal,
    fetchImpl,
  );
  if (!Array.isArray(data?.results))
    throw new ToolError("DeepSeek Search returned an invalid results payload.");
  const billable = data.results.length > 0;
  return {
    results: data.results,
    billable,
    estimatedCostUsd: billable ? PRICE_PER_SUCCESSFUL_REQUEST_USD : 0,
  };
}

export async function fetchPage(
  apiKey: string,
  url: string,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<{ page: FetchPage; billable: boolean; estimatedCostUsd: number }> {
  validateFetchUrl(url);
  const page = await postJson<FetchPage>("fetch", apiKey, { url }, signal, fetchImpl);
  if (typeof page?.title !== "string" || typeof page?.content !== "string")
    throw new ToolError("DeepSeek Fetch returned an invalid page payload.");
  const billable = page.content.length > 0;
  return {
    page,
    billable,
    estimatedCostUsd: billable ? PRICE_PER_SUCCESSFUL_REQUEST_USD : 0,
  };
}
