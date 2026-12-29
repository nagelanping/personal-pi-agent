import type { ResponsesBody } from "./types.ts";

// Codex models-manager/models.json: only models advertising Ultra. When no
// multi_agent_reasoning_effort is set, all these models support the Max fallback.
const ultraEfforts = new Map([
	["gpt-6.3-astra", "xhigh"],
	["gpt-6.2-astra", "xhigh"],
	["gpt-6-astra", "xhigh"],
	["gpt-6.2-sol", "xhigh"],
	["gpt-6.1-sol", "xhigh"],
	["gpt-6.1-terra", "xhigh"],
	["gpt-6-sol", "max"],
	["gpt-5.6-sol", "max"],
	["gpt-5.6-terra", "max"],
	["gpt-daybreak-blue-latest", "max"],
	["gpt-daybreak-red-latest", "max"],
]);

// Adapt Codex's proactive multi-agent policy to Pi's existing tool, not Codex's native tool names.
const proactive = `<multi_agent_mode>
Proactive multi-agent delegation is active. Respect user preferences and tool permissions.

Use the subagent tool for independent parallel work when it saves time or improves quality. Keep simple tasks local and avoid recursive delegation.
</multi_agent_mode>`;

export function ultraEffort(model: string) {
	return ultraEfforts.get(model.split("/").at(-1)!);
}

export function ultraRequest(body: ResponsesBody, subagentAvailable: boolean): ResponsesBody {
	const effort = ultraEffort(body.model);
	if (!effort) return body;
	// The policy is dynamic. Never prepend it to a locked compaction prefix.
	const delegate = subagentAvailable && body.tool_choice !== "none" &&
		body.tools?.some((tool) => tool && typeof tool === "object" && "name" in tool && tool.name === "subagent");
	const input = delegate ? [...body.input] : body.input;
	if (delegate) {
		const checkpoint = input.findIndex((item) => item && typeof item === "object" && "type" in item && item.type === "compaction");
		input.splice(checkpoint + 1, 0, { role: "developer", content: proactive });
	}
	return {
		...body,
		reasoning: { ...body.reasoning, effort },
		input,
	};
}
