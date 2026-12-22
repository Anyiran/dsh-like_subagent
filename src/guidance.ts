/**
 * Model-facing delegation policy, rendered as its own system-prompt section,
 * plus a one-shot nudge when the model does exploratory work inline.
 *
 * pi's tool guidelines are flat bullets mixed into the general <rules> list. The
 * DSH delegation contract is a shared, dedicated section instead: it tells the
 * model to delegate proactively, run independent children together, keep
 * working while they run, and end the turn when only their results remain.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentRuntime } from "./runtime.ts";

/** The model explicitly asked us not to delegate this task. */
const NO_DELEGATION = /\b(?:(?:do not|don't|without|no)\s+(?:use\s+)?(?:a\s+|any\s+)?subagents?|do (?:it|this) yourself)\b|不要(?:使用|用|调用)?\s*子代理|自己(?:做|来|完成)/i;

export function buildDelegationGuidance(limit: number): string {
	return [
		"Delegation is the default for non-trivial work. Use `subagent_run` proactively without waiting for the user to mention subagents or ask permission. Delegate when the work is broad multi-file reconnaissance, independent workstreams, a long log or test investigation, a substantial self-contained implementation, or an independent review. If you would otherwise make several exploratory read, grep, or bash calls before you can act, delegate that investigation. Keep trivial one-step questions and edits local.",
		`Start independent delegations with \`subagent_run\` together in one assistant message and continue useful work while they run. The concurrency limit of all subagents in this tree is ${limit}. When only waiting for their results remains, end your turn instead of calling \`subagent_wait\`, sleeping, or polling; each \`subagent-settled\` notice starts a new turn. Collect all subagent results required to complete the task before giving the user a final answer.`,
		'Asynchronous `subagent_run` calls default to `wait: false` and `notify: "parent"`. Pass `wait: true` only when you need results before your next action, and do not set `notify: "silent"` unless you will collect that child with `subagent_wait`.',
		"Bash, formatters, code generators, and scripts can overwrite concurrent edits without conflict detection; coordinate changes explicitly. The agent integrating the work must review the final diff and run relevant tests.",
	].join("\n\n");
}

export function buildDelegationNudge(toolCalls: number): string {
	return `Delegation reminder after ${toolCalls} tool calls: you have been exploring inline without using subagent_run. If meaningful work remains and can be split off, call subagent_run now with a complete brief and then continue useful work or end your turn. Do not repeat work already completed. If the task is effectively complete or truly one-step, finish normally.`;
}

/**
 * Install the delegation section and the nudge for one extension instance.
 * Every session (root or child) calls this when it can see subagent_run.
 */
export function registerDelegationGuidance(pi: ExtensionAPI, runtime: SubagentRuntime): void {
	let enabled = false;
	let toolCalls = 0;
	let delegated = false;
	let nudged = false;
	let optedOut = false;

	pi.on("before_agent_start", (event, ctx) => {
		if (!runtime.getMember(ctx.sessionManager.getSessionId())) return;
		enabled = event.systemPromptOptions.selectedTools.includes("subagent_run");
		if (!enabled) return;
		event.systemPromptOptions.sections.delegation = buildDelegationGuidance(runtime.limit);
		if (event.messageType !== "user") return;
		toolCalls = 0;
		delegated = false;
		nudged = false;
		optedOut = NO_DELEGATION.test(event.prompt);
	});

	pi.on("tool_execution_start", (event) => {
		if (enabled && event.toolName === "subagent_run") delegated = true;
	});

	// A prompt-only policy is not enough for models that prefer to read everything
	// inline. After the configured number of tool calls without subagent_run, steer
	// one hidden reminder into the current run. It is never stored as user text and
	// never repeats: the model can ignore it and finish a genuinely trivial task.
	pi.on("tool_execution_end", (event, ctx) => {
		if (!enabled || event.toolName === "subagent_run") return;
		if (delegated || nudged || optedOut || runtime.nudgeAfter <= 0) return;
		toolCalls += 1;
		if (toolCalls < runtime.nudgeAfter) return;
		const sessionId = ctx.sessionManager.getSessionId();
		const member = runtime.getMember(sessionId);
		if (!member) return;
		if (runtime.maxDepth !== undefined && member.depth >= runtime.maxDepth) return;
		nudged = true;
		try {
			pi.sendMessage(
				{
					customType: "subagent-delegation-nudge",
					content: buildDelegationNudge(toolCalls),
					display: false,
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		} catch {
			// A steering race near settlement must not break the run.
		}
	});
}
