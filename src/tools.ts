/**
 * Model-facing subagent tools.
 *
 * These are the delegation and control surface documented for the subagent
 * subsystem: start work (`subagent_run`), join it (`subagent_wait`), inspect the
 * tree (`subagent_list`), and steer, interrupt or re-route a member
 * (`subagent_message`, `subagent_interrupt`, `subagent_select_model`).
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { SUBAGENT_TOOL_NAMES } from "./names.ts";
import type { SubagentRuntime } from "./runtime.ts";
import { clip } from "./runtime.ts";
import {
	SubagentError,
	type SubagentActivation,
	type SubagentDescendantListEntry,
	type SubagentResult,
	type SubagentStopReason,
	type SubagentTaskRequest,
} from "./types.ts";

const MAX_TASK_OUTPUT = 16 * 1024;
const MAX_TOTAL_OUTPUT = 48 * 1024;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

interface RunTaskDetail {
	name: string;
	childId?: string;
	provider: string;
	status: "running" | "completed" | "failed" | "not-started";
	stopReason?: SubagentStopReason;
	diagnostic?: string;
	durationMs?: number;
	outputChars: number;
}

interface RunDetails {
	tasks: RunTaskDetail[];
	waited: boolean;
}

interface WaitDetails {
	waited: Array<{ name: string; stopReason: SubagentStopReason; durationMs?: number }>;
}

interface ListDetails {
	members: Array<{
		name: string;
		path?: string;
		childId: string;
		parentId?: string;
		depth: number;
		status: string;
		provider: string;
		mode: string;
		label?: string;
		model?: string;
	}>;
}

interface MessageDetails {
	childId: string;
	delivery: string;
	resumed: boolean;
}

interface SimpleDetails {
	ok: boolean;
	note?: string;
}

interface SelectModelDetails {
	selected: string;
}

const taskSchema = Type.Object({
	task: Type.String({
		description:
			"The complete, self-contained task for the child. It cannot see this conversation unless the provider is `fork`.",
	}),
	provider: Type.Optional(
		StringEnum(["spawn", "fork"] as const, {
			description:
				"`spawn` (default) starts with a fresh context holding only this task; `fork` seeds the child with this conversation through its last completed turn (not the current unfinished turn).",
		}),
	),
	name: Type.Optional(
		Type.String({
			description:
				"Unique name among this agent's children: 1-32 lower-case letters, digits or hyphens starting with a letter. Defaults to the first free agent-N.",
		}),
	),
	agent: Type.Optional(
		Type.String({
			description:
				"Agent preset from ~/.pi/agent/agents or .pi/agents. Presets set a system prompt, tools and model, and require `spawn`.",
		}),
	),
	label: Type.Optional(Type.String({ description: "Short display label retained in the child catalog." })),
	cwd: Type.Optional(
		Type.String({ description: "Initial directory; relative paths resolve against this session's cwd." }),
	),
	model: Type.Optional(Type.String({ description: "Model override as `provider/modelId` or a bare model id." })),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Reasoning effort override." })),
});

const runSchema = Type.Object({
	tasks: Type.Array(taskSchema, {
		minItems: 1,
		maxItems: 8,
		description: "One or more delegations. All tasks start together.",
	}),
		wait: Type.Optional(
			Type.Boolean({
				description:
					"Default false: return as soon as the children start, keep working, and receive each settlement as a notice. Set true only when you need the results in this same turn.",
			}),
		),
	notify: Type.Optional(
			StringEnum(["parent", "silent"] as const, {
				description:
					"With wait:false, `parent` (default) sends a subagent-settled notice that wakes this conversation. `silent` suppresses it and is only for calls whose results you will collect with subagent_wait. Ignored when wait is true.",
			}),
	),
	maxDepth: Type.Optional(
		Type.Number({ description: "Absolute delegation-depth cap for the children (requires provider support)." }),
	),
});

const waitSchema = Type.Object({
	targets: Type.Optional(
		Type.Array(Type.String(), {
			description: "Names, slash paths or session ids. Omit to join every running member of this tree.",
		}),
	),
	timeoutMs: Type.Optional(Type.Number({ description: "Give up after this many milliseconds." })),
});

const listSchema = Type.Object({
	include_inactive: Type.Optional(
		Type.Boolean({ description: "Include cataloged members that are not currently running. Default true." }),
	),
});

const messageSchema = Type.Object({
	target: Type.String({ description: "Member name, slash path, or session id." }),
	message: Type.String({ description: "The message to deliver to that member." }),
	mode: Type.Optional(
		StringEnum(["auto", "steer", "queue"] as const, {
			description:
				"`auto` (default) steers a running member and starts a turn for an idle one; `steer` targets the nearest step; `queue` waits for its turn.",
		}),
	),
});

const interruptSchema = Type.Object({
	target: Type.String({ description: "Member name, slash path, or session id." }),
	scope: Type.Optional(
		StringEnum(["agent", "tree"] as const, {
			description: "`agent` (default) interrupts one member; `tree` also interrupts every member of that subtree.",
		}),
	),
});

const selectModelSchema = Type.Object({
	target: Type.String({ description: "Member name, slash path, or session id." }),
	model: Type.String({ description: "Complete model choice as `provider/modelId` or a bare model id." }),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Reasoning effort; omit to keep the model default." })),
});

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	if (ms < 1000) return `${ms}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function statusIcon(stopReason: SubagentStopReason): string {
	return stopReason === "completed" ? "✓" : stopReason === "aborted" ? "◼" : "✗";
}

function formatResult(name: string, result: SubagentResult): string {
	const icon = statusIcon(result.stopReason);
	const meta = [result.stopReason, formatDuration(result.durationMs)].filter(Boolean).join(", ");
	const header = `${icon} ${name} - ${meta}`;
	const body = result.output.trim();
	const parts = [header];
	if (result.diagnostic) parts.push(`Diagnostic: ${result.diagnostic}`);
	if (body) parts.push(clip(body, MAX_TASK_OUTPUT));
	else if (!result.diagnostic) parts.push("(no output)");
	return parts.join("\n");
}

function capTotal(text: string): string {
	return clip(text, MAX_TOTAL_OUTPUT);
}

function callerId(ctx: ExtensionToolContext): string {
	return ctx.sessionManager.getSessionId();
}

function toSpec(
	request: SubagentTaskRequest,
	delivery: "parent" | "caller",
	maxDepth: number | undefined,
	signal: AbortSignal | undefined,
) {
	return {
		provider: request.provider ?? "spawn",
		name: request.name,
		label: request.label ?? request.agent,
		cwd: request.cwd,
		agentPreset: request.agent,
		agentOptions:
			request.model || request.thinking
				? { model: request.model, thinkingLevel: request.thinking as ThinkingLevel | undefined }
				: undefined,
		maxDepth: request.maxDepth ?? maxDepth,
		prompt: request.task,
		signal,
		delivery,
	};
}

function describeMember(member: SubagentDescendantListEntry): string {
	const flags = [member.status, member.provider, member.label].filter(Boolean);
	if (member.model) flags.push(member.model);
	const indent = "  ".repeat(Math.max(0, member.depth - 1));
	const name = member.path ?? member.name ?? member.sessionId;
	return `${indent}- ${name} [${flags.join(" | ")}]`;
}

function toErrorMessage(error: unknown): string {
	if (error instanceof SubagentError) return `${error.code}: ${error.message}`;
	if (error instanceof Error) return error.message;
	return String(error);
}

/**
 * Register the subagent tools for one session. The calling member is always
 * derived from the tool context, so one registration serves every session the
 * extension is loaded into.
 */
export function registerSubagentTools(pi: ExtensionAPI, runtime: SubagentRuntime): void {
	pi.registerTool({
		name: "subagent_run",
		label: "Run Subagent",
		description:
			"Delegate one or more tasks to child agents. Each child runs in its own session with its own context window; `spawn` children see only the task, `fork` children also see this conversation's completed turns. Use this proactively for non-trivial, independent, context-heavy, or review work. By default it returns as soon as the children start; continue useful work and let their completion notices wake you. Pass wait:true only when you need their results in this same turn.",
		promptSnippet: "Proactively delegate parallel, context-heavy, or review work to child agents",
		promptGuidelines: [
			"Use subagent_run proactively for non-trivial work and follow the <delegation> system-prompt section: start independent delegations together, continue useful work, and end your turn when only their results remain.",
			"Write each subagent_run task as a complete brief: the child does not see this conversation unless provider is `fork`, which adds completed turns but not the current unfinished turn.",
			"Use subagent_message to steer a running child or hand follow-up work to an idle one, and subagent_list to inspect the tree before addressing a child by name.",
		],
		parameters: runSchema,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			runtime.observeContext(callerId(ctx), ctx);
			const wait = params.wait ?? false;
			// With wait:false the caller gets no result in hand, so a notice is the only
			// report unless the caller opts out and collects it with subagent_wait.
			const notify = params.notify ?? "parent";
			const delivery: "parent" | "caller" = wait || notify === "silent" ? "caller" : "parent";
			const details: RunDetails = { tasks: [], waited: wait };
			details.tasks = params.tasks.map((task, index) => ({
				name: task.name ?? task.label ?? `task ${index + 1}`,
				provider: task.provider ?? "spawn",
				status: "not-started",
				outputChars: 0,
			}));
			onUpdate?.({
				content: [{ type: "text", text: `Starting ${params.tasks.length} subagent(s)…` }],
				details,
			});

			const started: Array<{ activation?: SubagentActivation; error?: unknown }> = new Array(params.tasks.length);
			await Promise.all(
				params.tasks.map(async (task, index) => {
					try {
						const activation = await runtime.startActivation(
							callerId(ctx),
							toSpec(task, delivery, params.maxDepth, signal),
						);
						started[index] = { activation };
						details.tasks[index].name = activation.name;
						details.tasks[index].childId = activation.childId;
						details.tasks[index].status = "running";
					} catch (error) {
						started[index] = { error };
						details.tasks[index].status = "failed";
						details.tasks[index].diagnostic = toErrorMessage(error);
					}
				}),
			);

			if (!wait) {
				const startedCount = started.filter((entry) => entry.activation).length;
				const lines = [
					notify === "silent"
						? `Started ${startedCount} subagent(s); collect their results with subagent_wait.`
						: `Started ${startedCount} subagent(s); continue useful work while they run, or end your turn if only their results remain. Completion notices will wake you.`,
				];
				for (let index = 0; index < params.tasks.length; index += 1) {
					const entry = started[index];
					const detail = details.tasks[index];
					lines.push(entry.error ? `✗ ${detail.name}: ${detail.diagnostic}` : `⏳ ${detail.name} (${detail.provider})`);
				}
				return { content: [{ type: "text", text: lines.join("\n") }], details };
			}

			const activations = started
				.map((entry) => entry.activation)
				.filter((value): value is SubagentActivation => Boolean(value));
			const disposeOnAbort = () => {
				for (const activation of activations) void activation.dispose();
			};
			signal?.addEventListener("abort", disposeOnAbort, { once: true });
			try {
				await Promise.all(
					started.map(async (entry, index) => {
						if (!entry.activation) return;
						const result = await entry.activation.result;
						details.tasks[index].status = result.stopReason === "completed" ? "completed" : "failed";
						details.tasks[index].stopReason = result.stopReason;
						details.tasks[index].durationMs = result.durationMs;
						details.tasks[index].outputChars = result.output.length;
						details.tasks[index].diagnostic = result.diagnostic;
					}),
				);
			} finally {
				signal?.removeEventListener("abort", disposeOnAbort);
			}

			const blocks: string[] = [];
			let failures = 0;
			for (let index = 0; index < params.tasks.length; index += 1) {
				const entry = started[index];
				const detail = details.tasks[index];
				if (entry.error || !entry.activation) {
					failures += 1;
					blocks.push(`✗ ${detail.name}: ${detail.diagnostic ?? "not started"}`);
					continue;
				}
				// Re-read the result: the activation promise is settled by now.
				const result = await entry.activation.result;
				if (result.stopReason !== "completed") failures += 1;
				blocks.push(formatResult(detail.name, result));
			}
			const header =
				failures === 0
					? `All ${blocks.length} subagent(s) completed.`
					: `${failures} of ${blocks.length} subagent(s) did not complete cleanly.`;
			const text = capTotal(`${header}\n\n${blocks.join("\n\n")}`);
			return {
				content: [{ type: "text", text }],
				details,
				...(failures > 0 ? { isError: true } : {}),
			};
		},
	});

	pi.registerTool({
		name: "subagent_wait",
		label: "Wait For Subagents",
		description:
			"Wait for subagent work to settle and return the latest result of each selected member. With no targets, joins every running member of this tree.",
		promptSnippet: "Wait for running subagents and read their results",
		promptGuidelines: [
			"Use subagent_wait only to join a silent subagent_run or when you need its result in this same turn; on the default asynchronous path, follow <delegation> and end your turn when only waiting remains.",
		],
		parameters: waitSchema,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			runtime.observeContext(callerId(ctx), ctx);
			const rootId = runtime.rootOf(callerId(ctx));
			const targets =
				params.targets && params.targets.length > 0
					? params.targets.map((target) => ({ ref: target, id: runtime.resolveName(callerId(ctx), target, signal) }))
					: (await runtime.listDescendants(rootId, { includeInactive: true }))
							.filter((member) => member.status === "running" || member.status === "starting")
							.map((member) => ({ ref: member.path ?? member.name ?? member.sessionId, id: member.sessionId }));
			if (targets.length === 0) {
				return {
					content: [{ type: "text", text: "No subagent work is running in this tree." }],
					details: { waited: [] } satisfies WaitDetails,
				};
			}
			onUpdate?.({
				content: [{ type: "text", text: `Waiting for ${targets.length} subagent(s)…` }],
				details: { waited: [] } satisfies WaitDetails,
			});
			const details: WaitDetails = { waited: [] };
			const blocks: string[] = [];
			for (const target of targets) {
				try {
					const result = await runtime.waitMember(target.id, params.timeoutMs);
					details.waited.push({
						name: target.ref,
						stopReason: result.stopReason,
						durationMs: result.durationMs,
					});
					blocks.push(formatResult(target.ref, result));
				} catch (error) {
					blocks.push(`✗ ${target.ref}: ${toErrorMessage(error)}`);
				}
			}
			return { content: [{ type: "text", text: capTotal(blocks.join("\n\n")) }], details };
		},
	});

	pi.registerTool({
		name: "subagent_list",
		label: "List Subagents",
		description:
			"List the members of this subagent tree: names, depth, status, provider and model. Status is running or inactive and never describes task completion.",
		promptSnippet: "Inspect this subagent tree before addressing a member by name",
		promptGuidelines: [
			"Use subagent_list to resolve a child's name before calling subagent_message, subagent_interrupt or subagent_select_model.",
		],
		parameters: listSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			runtime.observeContext(callerId(ctx), ctx);
			const rootId = runtime.rootOf(callerId(ctx));
			const members = await runtime.listDescendants(rootId, {
				includeInactive: params.include_inactive ?? true,
			});
			const details: ListDetails = {
				members: members.map((member) => ({
					name: member.path ?? member.name ?? member.sessionId,
					path: member.path,
					childId: member.sessionId,
					parentId: member.parentId,
					depth: member.depth,
					status: member.status === "running" || member.status === "starting" ? "running" : "inactive",
					provider: member.provider,
					mode: member.mode,
					label: member.label,
					model: member.currentModel ? `${member.currentModel.provider}/${member.currentModel.id}` : undefined,
				})),
			};
			if (members.length === 0) {
				const providers = runtime.listProviders().map((provider) => provider.name).join(", ");
				return {
					content: [
						{
							type: "text",
							text: `This tree has no subagents yet. Providers: ${providers || "none"}.`,
						},
					],
					details,
				};
			}
			const capacity = runtime.capacityOf(callerId(ctx));
			const lines = [
				`Subagent tree (${capacity.running}/${capacity.limit} resident):`,
				...members.map((member) => describeMember({ ...member, path: member.path })),
			];
			return { content: [{ type: "text", text: lines.join("\n") }], details };
		},
	});

	pi.registerTool({
		name: "subagent_message",
		label: "Message Subagent",
		description:
			"Send a message to another member of this subagent tree. A running member receives it at its next step; an idle member starts a new turn; a closed durable member is cold-resumed first.",
		promptSnippet: "Steer a running subagent or hand follow-up work to an idle one",
		promptGuidelines: [
			"Use subagent_message rather than starting a new subagent when a child already has the context for the follow-up.",
		],
		parameters: messageSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			runtime.observeContext(callerId(ctx), ctx);
			let receipt: Awaited<ReturnType<SubagentRuntime["sendMessage"]>>;
			try {
				receipt = await runtime.sendMessage(callerId(ctx), params.target, params.message, {
					signal,
					mode: params.mode ?? "auto",
				});
			} catch (error) {
				return {
					content: [{ type: "text", text: toErrorMessage(error) }],
					details: { ok: false, note: toErrorMessage(error) } satisfies SimpleDetails,
					isError: true,
				};
			}
			const detail: MessageDetails = {
				childId: receipt.childId,
				delivery: receipt.delivery,
				resumed: receipt.resumed,
			};
			const how = receipt.resumed ? " (cold-resumed)" : "";
			const text =
				receipt.delivery === "steer"
					? `Steered ${params.target}${how}; the message is delivered after the current turn's tool calls.`
					: `Delivered to ${params.target}${how}; a new turn is starting.`;
			return { content: [{ type: "text", text }], details: detail };
		},
	});

	pi.registerTool({
		name: "subagent_interrupt",
		label: "Interrupt Subagent",
		description:
			"Cancel the current execution of a member, or of its whole subtree. Pending inbox work, the activation, and published descendants are preserved.",
		promptSnippet: "Cancel a subagent's current execution",
		promptGuidelines: [
			"Use subagent_interrupt when a child is clearly on the wrong track; then send a corrected subagent_message to resume it.",
		],
		parameters: interruptSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			runtime.observeContext(callerId(ctx), ctx);
			let targetId: string;
			try {
				targetId = runtime.resolveName(callerId(ctx), params.target, signal);
				await runtime.interrupt(targetId, { kind: "ancestor", sessionId: callerId(ctx) }, params.scope ?? "agent");
			} catch (error) {
				return {
					content: [{ type: "text", text: toErrorMessage(error) }],
					details: { ok: false, note: toErrorMessage(error) } satisfies SimpleDetails,
					isError: true,
				};
			}
			const detail: SimpleDetails = { ok: true, note: params.scope ?? "agent" };
			return {
				content: [{ type: "text", text: `Interrupted ${params.target} (${params.scope ?? "agent"}).` }],
				details: detail,
			};
		},
	});

	pi.registerTool({
		name: "subagent_close",
		label: "Close Subagent",
		description:
			"Release a member and its descendants, freeing tree capacity. The child's durable session and catalog entry remain, so a later message cold-resumes it.",
		promptSnippet: "Release a subagent and free tree capacity",
		promptGuidelines: [
			"Use subagent_close when the tree is at capacity or a child is no longer useful; the durable transcript stays resumable.",
		],
		parameters: Type.Object({
			target: Type.String({ description: "Member name, slash path, or session id." }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			runtime.observeContext(callerId(ctx), ctx);
			let targetId: string;
			try {
				targetId = runtime.resolveName(callerId(ctx), params.target, signal);
			} catch (error) {
				return {
					content: [{ type: "text", text: toErrorMessage(error) }],
					details: { ok: false, note: toErrorMessage(error) } satisfies SimpleDetails,
					isError: true,
				};
			}
			const member = runtime.getMember(targetId);
			if (!member || member.isRoot) {
				return {
					content: [{ type: "text", text: `${params.target} is not a live child.` }],
					details: { ok: false, note: "not-live" } satisfies SimpleDetails,
					isError: true,
				};
			}
			const descendants = (await runtime.listDescendants(targetId, { includeInactive: false })).length;
			try {
				await runtime.closeMember(targetId, { kind: "ancestor", sessionId: callerId(ctx) });
			} catch (error) {
				return {
					content: [{ type: "text", text: toErrorMessage(error) }],
					details: { ok: false, note: toErrorMessage(error) } satisfies SimpleDetails,
					isError: true,
				};
			}
			const detail: SimpleDetails = { ok: true, note: `released ${descendants + 1} member(s)` };
			return {
				content: [
					{
						type: "text",
						text: `Closed ${params.target}${descendants > 0 ? ` and ${descendants} descendant(s)` : ""}; it remains cataloged for cold resume.`,
					},
				],
				details: detail,
			};
		},
	});

	pi.registerTool({
		name: "subagent_select_model",
		label: "Select Subagent Model",
		description:
			"Change a live child's model for its future steps without adding a message or changing user defaults.",
		promptSnippet: "Re-route a child to a different model",
		promptGuidelines: [
			"Use subagent_select_model when a child should continue on a cheaper or stronger model than the one it started with.",
		],
		parameters: selectModelSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			runtime.observeContext(callerId(ctx), ctx);
			let receipt: Awaited<ReturnType<SubagentRuntime["selectModel"]>>;
			try {
				const targetId = runtime.resolveName(callerId(ctx), params.target, signal);
				receipt = await runtime.selectModel(
					{
						childSessionId: targetId,
						model: params.model,
						thinkingLevel: params.thinking as ThinkingLevel | undefined,
					},
					{ kind: "ancestor", sessionId: callerId(ctx) },
				);
			} catch (error) {
				return {
					content: [{ type: "text", text: toErrorMessage(error) }],
					details: { selected: "", note: toErrorMessage(error) },
					isError: true,
				};
			}
			const details: SelectModelDetails = { selected: receipt.selected };
			return {
				content: [{ type: "text", text: `${params.target} now uses ${receipt.selected}.` }],
				details,
			};
		},
	});
}

export { SUBAGENT_TOOL_NAMES };
