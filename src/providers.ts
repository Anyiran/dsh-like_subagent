/**
 * Built-in providers and local child-session materialization.
 *
 * `spawn` starts a child with no inherited transcript; `fork` seeds it with the
 * parent's transcript through its last completed turn. Both run in-process,
 * own a durable session file, and stay continuable through the runtime's catalog.
 */

import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
	sessionEntryToContextMessages,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentPreset } from "./agents.ts";
import { childExtensionFactory } from "./child-extension.ts";
import type { MemberRecord, SubagentRuntime } from "./runtime.ts";
import { SUBAGENT_TOOL_NAMES } from "./names.ts";
import type { ContinuableCreateSpec, SubagentProvider } from "./types.ts";

const SPAWN_CAPABILITIES = {
	agentOptions: true,
	agentPreset: true,
	outputSchema: false,
	depthLimit: true,
} as const;

/** Fresh-context provider: the child sees only its task. */
export function createSpawnProvider(): SubagentProvider {
	return {
		name: "spawn",
		capabilities: { ...SPAWN_CAPABILITIES },
		inheritsParentContext: false,
		async prepareContinuable(): Promise<ContinuableCreateSpec> {
			return {};
		},
	};
}

/** Fork provider: the child is seeded with the parent's transcript. */
export function createForkProvider(): SubagentProvider {
	return {
		name: "fork",
		capabilities: { ...SPAWN_CAPABILITIES, agentPreset: false },
		inheritsParentContext: true,
		async prepareContinuable({ parent, signal }): Promise<ContinuableCreateSpec> {
			signal?.throwIfAborted();
			const manager = parent.sessionManager;
			if (!manager) return {};
			// `buildContextEntries()` applies compaction. The cut below then follows
			// the DSH contract: inherit through the parent's last completed turn, not
			// the unfinished turn that contains this delegation tool call.
			const seed = completedTurnSeed(
				manager.buildContextEntries().flatMap((entry) => sessionEntryToContextMessages(entry)) as Message[],
			);
			return { seed };
		},
	};
}

/**
 * Keep the parent transcript through its last completed turn.
 *
 * A fork starts while the parent is inside a turn: the current user request,
 * the assistant's delegation tool call and possibly prior tool results belong
 * to unfinished work. Like DSH's copy through the last `turn/end`, this
 * function cuts after the last assistant message that did not request tools.
 * Trailing work in the current turn is not inherited, so the child cannot
 * mistake the parent's delegation instruction for its own task. With no
 * completed assistant response yet, the seed is empty.
 */
export function completedTurnSeed(messages: readonly Message[]): Message[] {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as { role?: string; content?: unknown; stopReason?: string };
		if (message.role !== "assistant") continue;
		const hasToolCall =
			Array.isArray(message.content) &&
			message.content.some((part) => (part as { type?: string } | undefined)?.type === "toolCall");
		if (
			hasToolCall ||
			message.stopReason === "toolUse" ||
			message.stopReason === "pending" ||
			message.stopReason === "deferred"
		) {
			continue;
		}
		return messages.slice(0, index + 1);
	}
	return [];
}

/** Options for materializing one local child. */
export interface LocalChildOptions {
	/** Root of the subagent tree, used to place durable child sessions. */
	rootSessionId: string;
	/** Transcript prefix copied from the parent (fork). */
	seed?: readonly Message[];
	/** Agent preset selected for this child. */
	preset?: AgentPreset;
	/** Resolved model; omitted inherits the factory default. */
	model?: Model<any>;
	thinkingLevel?: ThinkingLevel;
	/** Tool names active in the parent when the child was created. */
	inheritedTools?: readonly string[];
	/** Provider-supplied system prompt override. */
	systemPrompt?: string;
	/** Provider-supplied tool allowlist. */
	tools?: readonly string[];
	/** Existing session file to reopen instead of creating a new one. */
	resumeFrom?: string;
}

/** Directory holding durable child sessions for one tree. */
export function subagentSessionDir(rootSessionId: string): string {
	return join(getAgentDir(), "subagent-sessions", rootSessionId);
}

/**
 * Create (or reopen) the in-process AgentSession for one child.
 *
 * The child's extension is the same subsystem, bound to this member's identity,
 * so nested delegation shares one runtime and one tree.
 */
export async function createLocalChildSession(
	runtime: SubagentRuntime,
	node: MemberRecord,
	options: LocalChildOptions,
): Promise<AgentSession> {
	let sessionManager: SessionManager;
	if (options.resumeFrom) {
		sessionManager = SessionManager.open(options.resumeFrom);
	} else {
		sessionManager = SessionManager.create(node.cwd, subagentSessionDir(options.rootSessionId), { id: node.sessionId });
		for (const message of options.seed ?? []) {
			sessionManager.appendMessage(message);
		}
	}

	const settingsManager = SettingsManager.create(node.cwd, getAgentDir());
	const systemPrompt = options.systemPrompt ?? options.preset?.systemPrompt;
	const loader = new DefaultResourceLoader({
		cwd: node.cwd,
		agentDir: getAgentDir(),
		settingsManager,
		// Children get the subagent extension (for nested delegation) and the
		// standard context files, but no unrelated extensions or UI resources.
		noExtensions: true,
		noThemes: true,
		noPromptTemplates: true,
		extensionFactories: [
			{
				name: "subagent",
				hidden: true,
				factory: (pi: ExtensionAPI) => {
					childExtensionFactory(runtime, node)(pi);
					// Durable catalog + transcript reads for this child's own children.
					runtime.registerChild(node, pi, sessionManager);
				},
			},
		],
		...(systemPrompt ? { systemPrompt } : {}),
	});
	await loader.reload();

	const { session } = await createAgentSession({
		cwd: node.cwd,
		resourceLoader: loader,
		sessionManager,
		...(options.model ? { model: options.model } : {}),
		...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
	});

	await session.bindExtensions({ mode: "json" });

	const available = new Set(session.getAllTools().map((tool) => tool.name));
	const presetTools = options.preset?.tools ?? options.tools;
	const desired = [
		...(presetTools ?? options.inheritedTools ?? []),
		...SUBAGENT_TOOL_NAMES,
	];
	session.setActiveToolsByName([...new Set(desired)].filter((name) => available.has(name)));

	return session;
}
