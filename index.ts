/**
 * Subagent subsystem for pi.
 *
 * Follows the DSH subagent contract: a provider registry, managed activations
 * with a durable parent-owned catalog, model-facing names rooted at `lead`,
 * same-tree messaging/steering, interruption, model re-routing, and
 * child-before-parent teardown.
 *
 * Load it with:
 *   pi -e /path/to/dsh-like_subagent
 *
 * Every in-process child loads the same extension bound to its own identity, so
 * nested delegation shares one runtime and one tree.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "./src/agents.ts";
import { registerDelegationGuidance } from "./src/guidance.ts";
import { SUBAGENT_TOOL_NAMES } from "./src/names.ts";
import { createForkProvider, createSpawnProvider } from "./src/providers.ts";
import { getDefaultRuntime } from "./src/runtime.ts";
import { registerSubagentTools } from "./src/tools.ts";
import { SubagentStatusWidget } from "./src/ui.ts";

const NAME_MAX_DEPTH = "PI_SUBAGENT_MAX_DEPTH";
const NAME_LIMIT = "PI_SUBAGENT_LIMIT";

function readLimit(): number | undefined {
	const raw = process.env[NAME_LIMIT];
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function readMaxDepth(): number | undefined {
	const raw = process.env[NAME_MAX_DEPTH];
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export default function subagentExtension(pi: ExtensionAPI): void {
	const runtime = getDefaultRuntime({
		limit: readLimit(),
		maxDepth: readMaxDepth(),
		agentScope: (process.env.PI_SUBAGENT_AGENT_SCOPE as "user" | "project" | "both" | undefined) ?? "user",
	});

	// Providers are registered once per process; a reload re-registers them and the
	// disposers below keep the registry consistent.
	const disposers = [runtime.registerProvider(createSpawnProvider()), runtime.registerProvider(createForkProvider())];

	// Tools are registered once per extension instantiation, so a `/new` or `/resume`
	// reload never double-registers a name. The calling member is derived from the
	// tool context at execution time.
	registerSubagentTools(pi, runtime);
	registerDelegationGuidance(pi, runtime);

	let widget: SubagentStatusWidget | undefined;

	pi.on("session_start", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		runtime.registerRoot({
			sessionId,
			pi,
			cwd: ctx.cwd,
			sessionManager: ctx.sessionManager,
		});
		widget?.dispose();
		widget = undefined;
		// The live widget is a component factory, which only the TUI renders; RPC
		// accepts string arrays only, so RPC clients use /agents instead.
		if (ctx.mode !== "tui") return;
		if (!runtime.getMember(sessionId)?.isRoot) return;
		widget = new SubagentStatusWidget(runtime, sessionId, ctx);
		widget.start();
	});

	// Host-side join: a settled root turn still waits for running tree work, so a
	// fire-and-forget delegation is not cut off by the host exiting (print mode).
	pi.on("agent_settled", async (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const member = runtime.getMember(sessionId);
		if (!member?.isRoot) return;
		try {
			await runtime.waitForTreeWork(sessionId);
		} catch {
			// Settlement must not fail because a branch is gone.
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const member = runtime.getMember(sessionId);
		if (!member?.isRoot) return;
		try {
			await runtime.drainDescendants([sessionId]);
		} catch {
			// Shutdown must not throw; remaining children die with the process.
		}
	});

	pi.registerCommand("agents", {
		description: "Show the subagent tree, its capacity and available agent presets",
		handler: async (_args, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			const runtimeMember = runtime.getMember(sessionId);
			if (!runtimeMember) {
				ctx.ui.notify("Subagent runtime is not ready in this session.", "warning");
				return;
			}
			runtime.observeContext(sessionId, ctx);
			const rootId = runtime.rootOf(sessionId);
			const capacity = runtime.capacityOf(rootId);
			const members = await runtime.listDescendants(rootId, { includeInactive: true });
			const presets = discoverAgents(ctx.cwd, runtime.agentScope);
			const lines = [`Subagent tree: ${capacity.running}/${capacity.limit} resident`];
			if (members.length === 0) {
				lines.push("  (no subagents yet)");
			} else {
				for (const member of members) {
					const indent = "  ".repeat(member.depth);
					const flags = [member.status, member.provider];
					if (member.label) flags.push(member.label);
					lines.push(`${indent}- ${member.path ?? member.name ?? member.sessionId} [${flags.join(" | ")}]`);
				}
			}
			lines.push("");
			lines.push(
				presets.length > 0
					? `Agent presets (${runtime.agentScope}): ${presets.map((preset) => preset.name).join(", ")}`
					: `Agent presets (${runtime.agentScope}): none`,
			);
			lines.push(`Providers: ${runtime.listProviders().map((provider) => provider.name).join(", ") || "none"}`);
			lines.push(`Tools: ${SUBAGENT_TOOL_NAMES.join(", ")}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_shutdown", () => {
		widget?.dispose();
		widget = undefined;
		for (const dispose of disposers) dispose();
	});
}
