import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { projectedTokens } from './fold.ts';

type Request = {
  messages?: readonly AgentMessage[];
  extra?: readonly (TextContent | ImageContent)[];
  ids?: readonly string[];
  model?: ExtensionContext['model'];
  pendingTokens?: number;
};
const tokens = (s: string) => Math.ceil(s.length / 4);

// Count the projection, not last-turn usage (which already includes system and tools
// and may describe a different prefix). Pi's compaction threshold isn't an output cap.
export function checkCapacity(pi: ExtensionAPI, ctx: ExtensionContext, request: Request = {}) {
  const model = request.model ?? ctx.model;
  const window = model?.contextWindow || ctx.getContextUsage?.()?.contextWindow || null;
  const messages = request.messages ?? ctx.sessionManager.buildSessionProjection?.()?.messages ?? [];
  let input = request.pendingTokens ?? 0;
  let prompt = false, declarations = false;
  const sections = new Map<string, string>();
  const tools = new Map<string, number>();
  for (const m of messages) {
    if (m.role === 'bashExecution') {
      if (!m.excludeFromContext) input += tokens(m.command + m.output) + 12;
      continue;
    }
    if (m.role === 'compactionSummary' || m.role === 'branchSummary') {
      input += tokens(m.summary) + 24;
      continue;
    }
    input += projectedTokens([m]);
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) if (b.type === 'thinking' && typeof b.thinking === 'string') input += tokens(b.thinking);
    }
    if (m.role === 'system') {
      // Pi appends content but patches named sections and declarations in order.
      const sectionEntries = m.sections ? Object.entries(m.sections) : [];
      const hasContent = typeof m.content === 'string'
        ? m.content.length > 0
        : Array.isArray(m.content) && m.content.length > 0;
      prompt ||= sectionEntries.length > 0 || hasContent;
      declarations ||= (m.toolsAdded?.length ?? 0) > 0 || (m.toolsRemoved?.length ?? 0) > 0;
      for (const [name, value] of sectionEntries) {
        if (value === null) sections.delete(name);
        else sections.set(name, value);
      }
      for (const tool of m.toolsRemoved ?? []) tools.delete(tool.name);
      for (const tool of m.toolsAdded ?? []) tools.set(tool.name, tokens(JSON.stringify(tool)));
    }
  }
  for (const text of sections.values()) input += tokens(text + '\n\n');
  for (const size of tools.values()) input += size;
  if (!prompt) input += tokens(ctx.getSystemPrompt?.() ?? '');
  if (!declarations) {
    const available = pi.getAllTools?.() ?? [];
    const active = new Set(available.length ? pi.getActiveTools?.() : []);
    for (const { name, description, parameters } of available) {
      if (active.has(name)) input += tokens(JSON.stringify({ name, description, parameters }));
    }
  }
  if (request.extra?.length) input += projectedTokens([{ role: 'user', content: request.extra }]);
  const output = window ? Math.min(model?.maxTokens || 8192, 8192, Math.ceil(window / 8)) : 0;
  const margin = Math.ceil(input / 10);
  const gap = window ? Math.max(0, input + output + margin - window) : 0;
  const ids = [...new Set(request.ids)];
  const message = gap
    ? `Context capacity: estimated gap ${gap} tokens (window ${window}); protected/requested IDs: ${ids.join(', ') || 'none'}. Retire expired copies first. Check context_status for exploration groups to fold in batches; narrow scope, unpin eligible items, split independent investigations or choose a larger window. Do not retry unchanged.`
    : '';
  return { window, input, output, margin, gap, fits: gap === 0, message };
}
