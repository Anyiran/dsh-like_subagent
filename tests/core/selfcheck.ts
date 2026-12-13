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
			const assistantText = { role: "assistant", content: [{ type: "text", text: "done" }] };
			const assistantCall = {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "subagent_run", arguments: {} }],
			};
			const toolResult = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "subagent_run",
				content: [{ type: "text", text: "ok" }],
			};
			const dangling = completedTurnSeed([user, assistantCall] as never[]);
			assert(dangling.length === 1, `dangling tool call survived the trim: ${dangling.length} messages`);
			const complete = completedTurnSeed([user, assistantCall, toolResult, assistantCall] as never[]);
			assert(complete.length === 3, `in-turn prefix trimmed below its tool result: ${complete.length} messages`);
			assert((complete[2] as { role?: string }).role === "toolResult", "trimmed seed must end at the completed tool result");
			const untouched = completedTurnSeed([user, assistantText] as never[]);
			assert(untouched.length === 2, "a finished turn must not be modified");
		});

		await check("root is lead and has no parent", () => {
			const names = runtime.namesOf(rootId);
			assert(names.self === "lead", `root self name ${names.self}`);
			assert(names.parent === undefined, "root must not have a parent name");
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

		await check("control authority: siblings cannot control each other, the root can", async () => {
			const first = await runtime.startActivation(rootId, { provider: "fake", prompt: "noop", delivery: "caller" });
			const second = await runtime.startActivation(rootId, { provider: "fake", prompt: "noop", delivery: "caller" });
			await first.result;
			await second.result;
			const read = await runtime.waitMember(second.childId);
			assert(read.output === "FAKE", "a sibling must be able to read another branch's settled result");
			await expectError("UNAUTHORIZED", () =>
				runtime.interrupt(second.childId, { kind: "ancestor", sessionId: first.childId }),
			);
			await runtime.interrupt(second.childId, { kind: "ancestor", sessionId: rootId });
			await runtime.interrupt(second.childId, { kind: "user" });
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
