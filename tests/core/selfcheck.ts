/**
 * Deterministic core checks (no model calls).
 *
 * Loaded next to the plugin:
 *   pi -e ./ --no-session -e tests/core/selfcheck.ts -p ""
 *
 * It registers a fake external provider and exercises the runtime contract that
 * scenario prompts cannot assert precisely: provider capabilities, activation
 * identity/catalog, name rules and resolution, tree authority, external input
 * rejection, disposal and provider removal.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDefaultRuntime } from "../../src/runtime.ts";
import { buildDelegationGuidance, registerDelegationGuidance } from "../../src/guidance.ts";
import { renderStatusLines, SubagentStatusWidget } from "../../src/ui.ts";
import { CATALOG_ENTRY_TYPE } from "../../src/runtime.ts";
import { completedTurnSeed, createForkProvider, createSpawnProvider } from "../../src/providers.ts";
import { SubagentError, type SubagentProvider, type SubagentResult } from "../../src/types.ts";

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
	return (async () => {
		try {
			await fn();
			checks.push({ name, ok: true });
		} catch (error) {
			checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
		}
	})();
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function expectError(code: string, fn: () => Promise<unknown>): Promise<void> {
	try {
		await fn();
	} catch (error) {
		assert(error instanceof SubagentError, `expected SubagentError ${code}, got ${String(error)}`);
		const subagentError = error as SubagentError;
		assert(subagentError.code === code, `expected ${code}, got ${subagentError.code}: ${subagentError.message}`);
		return;
	}
	throw new Error(`expected ${code}, but the call succeeded`);
}

function fakeProvider(capabilities?: Partial<SubagentProvider["capabilities"]>): SubagentProvider {
	return {
		name: "fake",
		capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false, ...capabilities },
		inheritsParentContext: false,
		async start({ sessionId }): Promise<{ id: string; result: Promise<SubagentResult>; dispose(): Promise<void> }> {
			return {
				id: sessionId,
				result: Promise.resolve({ output: "FAKE", stopReason: "completed" }),
				dispose: async () => undefined,
			};
		},
	};
}

export default function selfcheck(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const runtime = getDefaultRuntime();
		const rootId = ctx.sessionManager.getSessionId();
		if (!runtime.getMember(rootId)) {
			runtime.registerRoot({ sessionId: rootId, pi, cwd: ctx.cwd, sessionManager: ctx.sessionManager });
		}
		const root = runtime.requireMember(rootId);

		await check("plugin registered its tools in this session", () => {
			const names = pi.getAllTools().map((tool) => tool.name);
			for (const expected of ["subagent_run", "subagent_wait", "subagent_list", "subagent_message", "subagent_interrupt", "subagent_close", "subagent_select_model"]) {
				assert(names.includes(expected), `${expected} is not registered`);
			}
		});

		await check("built-in providers have documented capabilities", () => {
			// Extensions load with isolated module graphs, so this harness owns its runtime
			// instance; register the shipped providers to assert their descriptors.
			if (!runtime.getProvider("spawn")) runtime.registerProvider(createSpawnProvider());
			if (!runtime.getProvider("fork")) runtime.registerProvider(createForkProvider());
			const spawn = runtime.getProvider("spawn");
			const fork = runtime.getProvider("fork");
			assert(spawn, "spawn provider missing");
			assert(fork, "fork provider missing");
			assert(spawn.inheritsParentContext === false, "spawn must not inherit parent context");
			assert(fork.inheritsParentContext === true, "fork must inherit parent context");
			assert(fork.capabilities.agentPreset === false, "fork cannot accept an independent preset");
			assert(runtime.getProvider("nope") === undefined, "unknown provider resolved");
		});

		await check("fork seed stops at the parent's last completed turn", () => {
			const user = { role: "user", content: [{ type: "text", text: "hi" }] };
			const currentUser = { role: "user", content: [{ type: "text", text: "delegate now" }] };
			const assistantText = {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
				stopReason: "stop",
			};
			const assistantCall = {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "subagent_run", arguments: {} }],
				stopReason: "toolUse",
			};
			const toolResult = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "subagent_run",
				content: [{ type: "text", text: "ok" }],
			};
			const dangling = completedTurnSeed([user, assistantCall] as never[]);
			assert(dangling.length === 0, `an unfinished first turn was inherited: ${dangling.length} messages`);
			const inProgress = completedTurnSeed([user, assistantCall, toolResult] as never[]);
			assert(inProgress.length === 0, `a tool-loop tail was inherited: ${inProgress.length} messages`);
			const untouched = completedTurnSeed([user, assistantText] as never[]);
			assert(untouched.length === 2, "a finished turn must not be modified");
			const partial = completedTurnSeed([user, assistantText, currentUser, assistantCall, toolResult] as never[]);
			assert(partial.length === 2, `partial current turn survived the cut: ${partial.length} messages`);
			assert(partial[1] === assistantText, "the seed must end on the last completed assistant response");
			const afterToolLoop = completedTurnSeed([user, assistantCall, toolResult, assistantText, currentUser] as never[]);
			assert(afterToolLoop.length === 4, `completed tool loop lost messages: ${afterToolLoop.length}`);
			assert(afterToolLoop[3] === assistantText, "completed tool loop must stay in the seed");
		});

		await check("root is lead and has no parent", () => {
			const names = runtime.namesOf(rootId);
			assert(names.self === "lead", `root self name ${names.self}`);
			assert(names.parent === undefined, "root must not have a parent name");
		});

		await check("delegation gets a dedicated section and one opt-out-aware nudge", async () => {
			const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
			const sent: Array<{ message: { customType?: string; display?: boolean; content?: string }; options?: unknown }> = [];
			const fakePi = {
				on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
					const list = handlers.get(event) ?? [];
					list.push(handler);
					handlers.set(event, list);
					return () => undefined;
				},
				sendMessage: (message: { customType?: string; display?: boolean; content?: string }, options?: unknown) => {
					sent.push({ message, options });
				},
			} as unknown as ExtensionAPI;
			const fakeRuntime = {
				limit: 8,
				nudgeAfter: 2,
				maxDepth: undefined,
				getMember: () => ({ depth: 1 }),
			} as unknown as import("../../src/runtime.ts").SubagentRuntime;
			registerDelegationGuidance(fakePi, fakeRuntime);
			const ctx = { sessionManager: { getSessionId: () => "guidance-test" } };
			const sentCount = () => sent.length;
			const fire = async (event: string, payload: unknown) => {
				for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
			};
			const promptOptions = () => ({ selectedTools: ["subagent_run"], sections: {} as Record<string, string> });
			const startPrompt = async (prompt: string) => {
				const options = promptOptions();
				await fire("before_agent_start", {
					messageType: "user",
					prompt,
					systemPromptOptions: options,
				});
				return options;
			};
			const options = await startPrompt("Review the codebase and report the risks");
			assert(options.sections.delegation === buildDelegationGuidance(8), "delegation section was not installed");
			assert(options.sections.delegation.includes("proactively"), "delegation section is not proactive");
			await fire("tool_execution_end", { toolName: "read" });
			assert(sentCount() === 0, "nudged before reaching the threshold");
			await fire("tool_execution_end", { toolName: "read" });
			assert(sentCount() === 1, "no nudge at the threshold");
			assert(sent[0].message.customType === "subagent-delegation-nudge", "wrong nudge type");
			assert(sent[0].message.display === false, "nudge must be hidden");
			assert(JSON.stringify(sent[0].options) === JSON.stringify({ deliverAs: "steer", triggerTurn: true }), "wrong nudge delivery");
			await fire("tool_execution_end", { toolName: "read" });
			assert(sentCount() === 1, "nudge repeated in the same prompt");
			await startPrompt("Do not use subagents for this quick check");
			await fire("tool_execution_end", { toolName: "read" });
			await fire("tool_execution_end", { toolName: "read" });
			assert(sentCount() === 1, "nudge ignored an explicit no-subagent request");
			await startPrompt("Review the codebase and report the risks");
			await fire("tool_execution_start", { toolName: "subagent_run" });
			await fire("tool_execution_end", { toolName: "read" });
			await fire("tool_execution_end", { toolName: "read" });
			assert(sentCount() === 1, "nudge fired after the agent already delegated");
			(fakeRuntime as unknown as { nudgeAfter: number }).nudgeAfter = 0;
			await startPrompt("Review another area of the codebase");
			await fire("tool_execution_end", { toolName: "read" });
			await fire("tool_execution_end", { toolName: "read" });
			assert(sentCount() === 1, "nudge fired with PI_SUBAGENT_NUDGE_AFTER=0");
		});

		await check("providers without an execution method are rejected at registration", () => {
			let threw = false;
			try {
				runtime.registerProvider({ name: "bare", capabilities: fakeProvider().capabilities, inheritsParentContext: false });
			} catch (error) {
				threw = error instanceof SubagentError && error.code === "UNSUPPORTED_CAPABILITY";
			}
			assert(threw, "registering a bare provider must fail with UNSUPPORTED_CAPABILITY");
		});

		const disposeFake = runtime.registerProvider(fakeProvider());

		await check("external activation publishes identity, name and catalog entry", async () => {
			const activation = await runtime.startActivation(rootId, {
				provider: "fake",
				prompt: "noop",
				delivery: "caller",
			});
			assert(/^agent-\d+$/.test(activation.name), `unexpected default name ${activation.name}`);
			const result = await activation.result;
			assert(result.output === "FAKE", `unexpected output ${result.output}`);
			assert(result.stopReason === "completed", `unexpected stopReason ${result.stopReason}`);
			const member = runtime.getMember(activation.childId);
			assert(member, "activation is not a live member");
			assert(member.mode === "external", `member mode ${member.mode}`);
			const entries = ctx.sessionManager.getEntries() as Array<{ type: string; customType?: string; data?: { childId?: string } }>;
			const cataloged = entries.some(
				(entry) => entry.type === "custom" && entry.customType === CATALOG_ENTRY_TYPE && entry.data?.childId === activation.childId,
			);
			assert(cataloged, "catalog entry was not persisted in the parent session");
			// Keep the id for later checks.
			(root as unknown as { fakeChildId?: string }).fakeChildId = activation.childId;
			(root as unknown as { fakeName?: string }).fakeName = activation.name;
		});

		const fakeChildId = (root as unknown as { fakeChildId?: string }).fakeChildId ?? "";
		const fakeName = (root as unknown as { fakeName?: string }).fakeName ?? "";

		await check("capacity excludes the root and settled external members", () => {
			const capacity = runtime.capacityOf(rootId);
			assert(capacity.limit >= 1, `bad limit ${capacity.limit}`);
			assert(capacity.running === 0, `settled external member still counts as running: ${capacity.running}`);
		});

		await check("name resolution: full name, session id, raw token, missing path", () => {
			assert(runtime.resolveName(rootId, fakeName) === fakeChildId, "name did not resolve to the child id");
			assert(runtime.resolveName(rootId, fakeChildId) === fakeChildId, "session id did not resolve");
			assert(runtime.resolveName(rootId, "plain-token-9") === "plain-token-9", "unknown token must pass through");
			let missing: SubagentError | undefined;
			try {
				runtime.resolveName(rootId, "ghost/child");
			} catch (error) {
				missing = error as SubagentError;
			}
			assert(missing?.code === "AGENT_NAME_NOT_FOUND", `missing path gave ${missing?.code}`);
		});

		await check("name rules: reserved, malformed and duplicate names are rejected", async () => {
			await expectError("INVALID_NAME", () =>
				runtime.startActivation(rootId, { provider: "fake", prompt: "x", delivery: "caller", name: "lead" }),
			);
			await expectError("INVALID_NAME", () =>
				runtime.startActivation(rootId, { provider: "fake", prompt: "x", delivery: "caller", name: "Bad Name" }),
			);
			await expectError("NAME_TAKEN", () =>
				runtime.startActivation(rootId, { provider: "fake", prompt: "x", delivery: "caller", name: fakeName }),
			);
		});

		await check("capability flags reject unsupported requests before startup", async () => {
			await expectError("UNSUPPORTED_CAPABILITY", () =>
				runtime.startActivation(rootId, {
					provider: "fake",
					prompt: "x",
					delivery: "caller",
					agentOptions: { model: "deepseek/deepseek-flash" },
				}),
			);
			await expectError("UNSUPPORTED_CAPABILITY", () =>
				runtime.startActivation(rootId, { provider: "fake", prompt: "x", delivery: "caller", maxDepth: 3 }),
			);
		});

		await check("external execution rejects further input", async () => {
			await expectError("NOT_RESUMABLE", () => runtime.sendMessage(rootId, fakeChildId, "hello"));
		});

		await check("tree authority: lead cannot be messaged, unknown targets are a no-op interrupt", async () => {
			await expectError("UNAUTHORIZED", () => runtime.sendMessage(rootId, "lead", "hello"));
			await runtime.interrupt("does-not-exist", { kind: "user" });
		});

		await check("control authority: self and siblings are rejected, the root can still control", async () => {
			const first = await runtime.startActivation(rootId, { provider: "fake", prompt: "noop", delivery: "caller" });
			const second = await runtime.startActivation(rootId, { provider: "fake", prompt: "noop", delivery: "caller" });
			await first.result;
			await second.result;
			const read = await runtime.waitMember(second.childId);
			assert(read.output === "FAKE", "a sibling must be able to read another branch's settled result");
			await expectError("UNAUTHORIZED", () =>
				runtime.interrupt(second.childId, { kind: "ancestor", sessionId: first.childId }),
			);
			await expectError("UNAUTHORIZED", () => runtime.sendMessage(first.childId, first.childId, "self"));
			await expectError("UNAUTHORIZED", () =>
				runtime.interrupt(first.childId, { kind: "ancestor", sessionId: first.childId }),
			);
			await expectError("UNAUTHORIZED", () =>
				runtime.closeMember(first.childId, { kind: "ancestor", sessionId: first.childId }),
			);
			await expectError("UNAUTHORIZED", () =>
				runtime.closeMember(second.childId, { kind: "ancestor", sessionId: first.childId }),
			);
			await expectError("UNAUTHORIZED", () =>
				runtime.selectModel(
					{ childSessionId: first.childId, model: "deepseek/deepseek-flash" },
					{ kind: "ancestor", sessionId: first.childId },
				),
			);
			assert(runtime.getMember(first.childId), "an unauthorized self-control call removed its target");
			assert(runtime.getMember(second.childId), "an unauthorized sibling close removed its target");
			await runtime.interrupt(second.childId, { kind: "ancestor", sessionId: rootId });
			await runtime.interrupt(second.childId, { kind: "user" });
			await runtime.closeMember(second.childId, { kind: "ancestor", sessionId: rootId });
			assert(!runtime.getMember(second.childId), "the root's authorized close did not remove the child");
		});

		await check("tree interrupt stops only the target's subtree, not siblings", async () => {
			const disposed: string[] = [];
			const settle = new Map<string, (result: SubagentResult) => void>();
			const disposeScoped = runtime.registerProvider({
				name: "scoped",
				capabilities: fakeProvider().capabilities,
				inheritsParentContext: false,
				async start({ sessionId }) {
					return {
						id: sessionId,
						result: new Promise<SubagentResult>((resolve) => settle.set(sessionId, resolve)),
						dispose: async () => {
							disposed.push(sessionId);
							settle.get(sessionId)?.({ output: "", stopReason: "aborted" });
						},
					};
				},
			});
			const parent = await runtime.startActivation(rootId, {
				provider: "scoped",
				prompt: "parent",
				delivery: "caller",
				name: "scope-parent",
			});
			const child = await runtime.startActivation(parent.childId, {
				provider: "scoped",
				prompt: "child",
				delivery: "caller",
				name: "scope-child",
			});
			const sibling = await runtime.startActivation(rootId, {
				provider: "scoped",
				prompt: "sibling",
				delivery: "caller",
				name: "scope-sibling",
			});
			await runtime.interrupt(parent.childId, { kind: "ancestor", sessionId: rootId }, "tree");
			assert(disposed.includes(parent.childId), "tree interrupt missed its target");
			assert(disposed.includes(child.childId), "tree interrupt missed a target descendant");
			assert(!disposed.includes(sibling.childId), "tree interrupt leaked into a sibling subtree");
			assert(!runtime.getMember(sibling.childId)?.abortRequested, "sibling was marked aborted by another branch");
			await runtime.disposeMember(sibling.childId);
			await runtime.disposeMember(parent.childId);
			disposeScoped();
		});

		await check("descendants list includes cataloged members with paths", async () => {
			const rows = await runtime.listDescendants(rootId, { includeInactive: true });
			const row = rows.find((candidate) => candidate.sessionId === fakeChildId);
			assert(row, "cataloged external member missing from descendants");
			assert(row.path === fakeName, `bad path ${row.path}`);
			assert(row.mode === "external", `bad mode ${row.mode}`);
			assert(rows.length >= 1, "empty descendant list");
		});

		await check("dispose removes the member but keeps it discoverable", async () => {
			await runtime.disposeMember(fakeChildId);
			assert(!runtime.getMember(fakeChildId), "member still live after dispose");
			const rows = await runtime.listDescendants(rootId, { includeInactive: true });
			assert(
				rows.some((candidate) => candidate.sessionId === fakeChildId),
				"cataloged member disappeared after dispose",
			);
		});

		let settleSlow: ((result: SubagentResult) => void) | undefined;
		const disposeSlow = runtime.registerProvider({
			name: "slow",
			capabilities: fakeProvider().capabilities,
			inheritsParentContext: false,
			async start({ sessionId }) {
				return {
					id: sessionId,
					result: new Promise<SubagentResult>((resolve) => {
						settleSlow = resolve;
					}),
					dispose: async () => {
						settleSlow?.({ output: "", stopReason: "aborted" });
					},
				};
			},
		});

		await check("status widget mounts while a member runs and clears when it settles", async () => {
			const calls: Array<{ key: string; content: unknown; options?: { placement?: string } }> = [];
			const fakeCtx = {
				ui: {
					setWidget: (key: string, content: unknown, options?: { placement?: string }) => {
						calls.push({ key, content, options });
					},
				},
			} as unknown as ExtensionContext;
			const widget = new SubagentStatusWidget(runtime, rootId, fakeCtx);
			const countOf = (list: readonly unknown[]) => list.length;
			widget.start();
			assert(countOf(calls) === 0, "widget mounted with no running work");
			const activation = await runtime.startActivation(rootId, { provider: "slow", prompt: "x", delivery: "caller" });
			assert(countOf(calls) === 1, `expected one mount, got ${countOf(calls)}`);
			assert(calls[0].key === "subagents", `bad widget key ${calls[0].key}`);
			assert(calls[0].options?.placement === "belowEditor", "widget must mount below the editor");
			assert(widget.snapshot().running.length === 1, "snapshot missed the running member");
			const factory = calls[0].content as (tui: unknown, theme: unknown) => { render(width: number): string[] };
			const fakeTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
			const rendered = factory({ requestRender: () => undefined }, fakeTheme).render(120).join("\n");
			assert(rendered.includes("1 running"), `missing running count: ${rendered}`);
			assert(rendered.includes(activation.name), `missing member name: ${rendered}`);
			settleSlow?.({ output: "done", stopReason: "completed" });
			await activation.result;
			assert(countOf(calls) === 2 && calls[1].content === undefined, "widget did not clear after the member settled");
			assert(widget.snapshot().running.length === 0, "snapshot still reports running work");
			widget.dispose();
		});

		await check("status rendering reports idle count, overflow and elapsed time", () => {
			const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
			const rows = Array.from({ length: 8 }, (_, index) => ({
				name: `agent-${index + 1}`,
				provider: "spawn",
				elapsedMs: 62_000,
				activity: "bash rg foo",
			}));
			const text = renderStatusLines({ running: rows, idle: 2 }, theme as never, 100).join("\n");
			assert(text.includes("8 running"), `missing running count: ${text}`);
			assert(text.includes("2 idle"), `missing idle count: ${text}`);
			assert(text.includes("+2 more running"), `missing overflow line: ${text}`);
			assert(text.includes("1:02"), `missing elapsed time: ${text}`);
			assert(renderStatusLines({ running: [], idle: 0 }, theme as never, 100).length === 0, "empty snapshot must render nothing");
		});

		disposeSlow();

		await check("provider removal blocks new starts but keeps registry clean", async () => {
			disposeFake();
			assert(runtime.getProvider("fake") === undefined, "provider still registered");
			await expectError("UNKNOWN_PROVIDER", () =>
				runtime.startActivation(rootId, { provider: "fake", prompt: "x", delivery: "caller", name: "after-removal" }),
			);
		});

		const failed = checks.filter((entry) => !entry.ok);
		for (const entry of checks) {
			console.error(`[selfcheck] ${entry.ok ? "PASS" : "FAIL"} ${entry.name}${entry.detail ? ` :: ${entry.detail}` : ""}`);
		}
		console.error(`[selfcheck] RESULT ${checks.length - failed.length}/${checks.length} passed`);
		if (failed.length > 0) {
			throw new Error(`selfcheck failed: ${failed.map((entry) => entry.name).join(", ")}`);
		}
	});
}
