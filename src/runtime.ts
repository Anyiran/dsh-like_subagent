/**
 * SubagentRuntime - the manager behind the subagent tree.
 *
 * One runtime exists per pi process. Every session that hosts this extension
 * registers itself as a tree member: a root session registers as `lead`, and
 * each in-process child registers during creation. Providers own transport;
 * this manager owns identity, capacity, catalog, naming, messaging, cancellation
 * and disposal.
 */

import { randomUUID } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentScope } from "./agents.ts";
import { findAgent } from "./agents.ts";
import { createLocalChildSession } from "./providers.ts";
import {
	SubagentError,
	type ContinuableCreateSpec,
	type SubagentActivation,
	type SubagentActivationSpec,
	type SubagentAgentOptions,
	type SubagentAuthority,
	type SubagentCapacity,
	type SubagentCatalogEntry,
	type SubagentDescendantListEntry,
	type SubagentMember,
	type SubagentMemberNames,
	type SubagentProvider,
	type SubagentResult,
	type SubagentRun,
	type SubagentSelectModelReceipt,
	type SubagentSelectModelRequest,
	type SubagentSendMessageOptions,
	type SubagentSendMessageReceipt,
	type MemberSessionManager,
	type SubagentStopReason,
} from "./types.ts";

export const CATALOG_ENTRY_TYPE = "subagent-catalog";
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED_NAMES = new Set(["lead"]);

/** Runtime-level events. */
export interface SubagentRuntimeEvents {
	"subagent/start": { childId: string; parentId: string; name: string; provider: string; mode: string };
	"subagent/end": { childId: string; parentId: string; name: string; stopReason: SubagentStopReason };
	"subagent/provider-added": { name: string };
	"subagent/provider-removed": { name: string };
}

type Listener<K extends keyof SubagentRuntimeEvents> = (payload: SubagentRuntimeEvents[K]) => void;

/** Options for one runtime instance. */
export interface SubagentRuntimeOptions {
	/** Maximum resident children per tree. Default 8 (override with PI_SUBAGENT_LIMIT). */
	limit?: number;
	/** Default delegation-depth cap for children. */
	maxDepth?: number;
	/** Where agent presets are discovered from. Default `user`. */
	agentScope?: AgentScope;
	/** Exploratory tool calls without subagent_run before a proactive nudge. 0 disables. */
	nudgeAfter?: number;
}

/** Registered execution state for one tree member. */
export interface MemberRecord extends SubagentMember {
	/** Settlement of the member's current run. */
	settled?: Promise<SubagentResult>;
	/** Same promise, never rejecting. */
	outcome?: Promise<SubagentResult>;
	disposal?: Promise<void>;
	run?: SubagentRun;
}

/** Inputs for {@link SubagentRuntime.buildMember}. */
export interface MemberSeed {
	sessionId: string;
	parentId: string;
	name: string;
	depth: number;
	cwd: string;
	provider: string;
	mode: "local" | "external" | "unknown";
	label?: string;
	inheritsParentContext: boolean;
}

export class SubagentRuntime {
	readonly limit: number;
	readonly maxDepth?: number;
	readonly agentScope: AgentScope;
	readonly nudgeAfter: number;

	private readonly members = new Map<string, MemberRecord>();
	private readonly providers = new Map<string, SubagentProvider>();
	private readonly catalogs = new Map<string, SubagentCatalogEntry[]>();
	private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();

	constructor(options: SubagentRuntimeOptions = {}) {
		const envLimit = Number(process.env.PI_SUBAGENT_LIMIT);
		this.limit = options.limit ?? (Number.isFinite(envLimit) && envLimit > 0 ? Math.floor(envLimit) : 8);
		this.maxDepth = options.maxDepth;
		this.agentScope = options.agentScope ?? "user";
		const rawNudgeAfter = process.env.PI_SUBAGENT_NUDGE_AFTER;
		const envNudgeAfter = rawNudgeAfter ? Number(rawNudgeAfter) : Number.NaN;
		this.nudgeAfter =
			options.nudgeAfter ??
			(Number.isFinite(envNudgeAfter) && envNudgeAfter >= 0 ? Math.floor(envNudgeAfter) : 4);
	}

	// ---------------------------------------------------------------- providers

	registerProvider(provider: SubagentProvider): () => void {
		if (!provider.start && !provider.prepareContinuable) {
			throw new SubagentError(
				"UNSUPPORTED_CAPABILITY",
				`Provider "${provider.name}" implements neither start() nor prepareContinuable().`,
			);
		}
		this.providers.set(provider.name, provider);
		this.emit("subagent/provider-added", { name: provider.name });
		return () => {
			if (this.providers.get(provider.name) !== provider) return;
			this.providers.delete(provider.name);
			this.emit("subagent/provider-removed", { name: provider.name });
		};
	}

	getProvider(name: string): SubagentProvider | undefined {
		return this.providers.get(name);
	}

	listProviders(): SubagentProvider[] {
		return [...this.providers.values()];
	}

	// ------------------------------------------------------------------- events

	on<K extends keyof SubagentRuntimeEvents>(event: K, listener: Listener<K>): () => void {
		let set = this.listeners.get(event);
		if (!set) {
			set = new Set();
			this.listeners.set(event, set);
		}
		const wrapped = listener as (payload: unknown) => void;
		set.add(wrapped);
		return () => set?.delete(wrapped);
	}

	private emit<K extends keyof SubagentRuntimeEvents>(event: K, payload: SubagentRuntimeEvents[K]): void {
		const set = this.listeners.get(event);
		if (!set) return;
		for (const listener of [...set]) {
			try {
				listener(payload);
			} catch {
				// Listener failures never break lifecycle bookkeeping.
			}
		}
	}

	// ------------------------------------------------------------------ members

	/** Register the root session (`lead`) of a tree. */
	registerRoot(input: {
		sessionId: string;
		pi: SubagentMember["pi"];
		cwd: string;
		sessionManager: MemberSessionManager;
	}): MemberRecord {
		const existing = this.members.get(input.sessionId);
		if (existing) {
			existing.pi = input.pi;
			existing.sessionManager = input.sessionManager;
			existing.cwd = input.cwd;
			this.loadCatalog(input.sessionId, input.sessionManager);
			return existing;
		}
		const node: MemberRecord = {
			sessionId: input.sessionId,
			depth: 0,
			isRoot: true,
			provider: "root",
			mode: "local",
			cwd: input.cwd,
			createdAt: new Date().toISOString(),
			status: "inactive",
			inheritsParentContext: true,
			pi: input.pi,
			sessionManager: input.sessionManager,
		};
		this.members.set(node.sessionId, node);
		this.loadCatalog(node.sessionId, input.sessionManager);
		return node;
	}

	/** Register an in-process child. Called by the child extension during creation. */
	registerChild(node: MemberRecord, pi: SubagentMember["pi"], sessionManager?: MemberSessionManager): void {
		node.pi = pi;
		node.sessionManager = sessionManager ?? node.sessionManager;
		this.members.set(node.sessionId, node);
	}

	/** Build the skeleton a child extension registers itself with. */
	buildMember(seed: MemberSeed): MemberRecord {
		return {
			sessionId: seed.sessionId,
			parentId: seed.parentId,
			name: seed.name,
			depth: seed.depth,
			isRoot: false,
			provider: seed.provider,
			mode: seed.mode,
			label: seed.label,
			cwd: seed.cwd,
			createdAt: new Date().toISOString(),
			status: "starting",
			inheritsParentContext: seed.inheritsParentContext,
		};
	}

	getMember(sessionId: string): SubagentMember | undefined {
		return this.members.get(sessionId);
	}

	requireMember(sessionId: string): MemberRecord {
		const node = this.members.get(sessionId);
		if (!node) {
			throw new SubagentError("OUTSIDE_TREE", `Session ${sessionId} is not a live member of a subagent tree.`);
		}
		return node;
	}

	/** Refresh the host context observed by the calling session. */
	observeContext(sessionId: string, ctx: ExtensionContext): MemberRecord {
		const node = this.requireMember(sessionId);
		node.ctx = ctx;
		node.modelRegistry = ctx.modelRegistry;
		node.currentModel = ctx.model;
		node.currentThinking = ctx.thinkingLevel;
		if (node.isRoot) {
			node.sessionManager = ctx.sessionManager;
			node.cwd = ctx.cwd;
		}
		return node;
	}

	rootOf(sessionId: string): string {
		let node = this.requireMember(sessionId);
		const seen = new Set<string>();
		while (node.parentId) {
			if (seen.has(node.sessionId)) break;
			seen.add(node.sessionId);
			const parent = this.members.get(node.parentId);
			if (!parent) return node.parentId;
			node = parent;
		}
		return node.sessionId;
	}

	// -------------------------------------------------------------------- names

	namesOf(sessionId: string): SubagentMemberNames {
		const node = this.requireMember(sessionId);
		const parent = node.parentId ? this.members.get(node.parentId) : undefined;
		return {
			self: this.displayName(sessionId),
			parent: parent ? this.displayName(parent.sessionId) : undefined,
		};
	}

	/** Full model-facing name: `lead`, a slash path of names, or the session id. */
	displayName(sessionId: string): string {
		const node = this.members.get(sessionId);
		if (node?.isRoot) return "lead";
		return this.pathOf(sessionId) ?? sessionId;
	}

	/** Slash-separated names from the root, or undefined when a creator below the root is unnamed. */
	pathOf(sessionId: string): string | undefined {
		const names: string[] = [];
		let current = this.members.get(sessionId);
		const seen = new Set<string>();
		while (current && !current.isRoot) {
			if (seen.has(current.sessionId)) return undefined;
			seen.add(current.sessionId);
			if (!current.name) return undefined;
			names.unshift(current.name);
			current = current.parentId ? this.members.get(current.parentId) : undefined;
		}
		if (!current) return undefined;
		return names.length > 0 ? names.join("/") : undefined;
	}

	/** Resolve `lead`, a slash path, or a session id within the caller's tree. */
	resolveName(callerId: string, name: string, signal?: AbortSignal): string {
		signal?.throwIfAborted();
		const root = this.rootOf(callerId);
		if (name === "lead") return root;
		if (name.includes("/")) {
			let current = root;
			for (const part of name.split("/")) {
				const child = this.childrenOf(current).find((member) => member.name === part);
				if (!child) {
					throw new SubagentError("AGENT_NAME_NOT_FOUND", `No member at path "${name}".`);
				}
				current = child.sessionId;
			}
			return current;
		}
		for (const member of this.members.values()) {
			if (member.isRoot) continue;
			if (this.pathOf(member.sessionId) === name) return member.sessionId;
		}
		const catalogedById = this.findCataloged(name);
		if (catalogedById) return catalogedById.entry.childId;
		const catalogedByName = this.findCatalogedByName(name, root);
		if (catalogedByName) return catalogedByName;
		// A single token that is not a name may be a session id; a slash path never is.
		return name;
	}

	// ------------------------------------------------------------------- status

	/** Members of one tree that are starting or running right now, oldest first. */
	activeDescendants(rootId: string): MemberRecord[] {
		const root = this.rootOf(rootId);
		return [...this.members.values()]
			.filter((member) => !member.isRoot)
			.filter((member) => member.status === "running" || member.status === "starting")
			.filter((member) => {
				try {
					return this.rootOf(member.sessionId) === root;
				} catch {
					return false;
				}
			})
			.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
	}

	/** Resident members (running plus idle) of one tree, excluding the root. */
	residentDescendants(rootId: string): MemberRecord[] {
		const root = this.rootOf(rootId);
		return [...this.members.values()]
			.filter((member) => !member.isRoot && member.status !== "closed")
			.filter((member) => {
				try {
					return this.rootOf(member.sessionId) === root;
				} catch {
					return false;
				}
			});
	}

	// ----------------------------------------------------------------- capacity

	capacityOf(sessionId: string): SubagentCapacity {
		const root = this.rootOf(sessionId);
		let running = 0;
		for (const member of this.members.values()) {
			if (member.isRoot || member.status === "closed") continue;
			if (this.rootOf(member.sessionId) !== root) continue;
			running += 1;
		}
		return { running, limit: this.limit };
	}

	// ------------------------------------------------------------------- catalog

	loadCatalog(parentId: string, sessionManager: Pick<SessionManager, "getEntries">): void {
		const entries: SubagentCatalogEntry[] = [];
		for (const raw of sessionManager.getEntries()) {
			const entry = raw as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== CATALOG_ENTRY_TYPE) continue;
			const data = entry.data as SubagentCatalogEntry | undefined;
			if (!data || typeof data.childId !== "string") continue;
			entries.push({ ...data, parentId: data.parentId ?? parentId });
		}
		if (entries.length > 0) this.catalogs.set(parentId, entries);
	}

	/** Children of one member: live records first, then catalog-only members. */
	childrenOf(parentId: string): SubagentMember[] {
		const live = [...this.members.values()].filter((member) => !member.isRoot && member.parentId === parentId);
		const liveIds = new Set(live.map((member) => member.sessionId));
		const cataloged = (this.catalogs.get(parentId) ?? [])
			.filter((entry) => !liveIds.has(entry.childId))
			.map((entry) => this.memberFromCatalog(entry));
		return [...live, ...cataloged];
	}

	private memberFromCatalog(entry: SubagentCatalogEntry): SubagentMember {
		return {
			sessionId: entry.childId,
			parentId: entry.parentId,
			name: entry.name,
			depth: entry.depth,
			isRoot: false,
			provider: entry.provider,
			mode: entry.mode,
			label: entry.label,
			cwd: entry.cwd,
			createdAt: entry.createdAt,
			sessionFile: entry.sessionFile,
			status: "inactive",
			inheritsParentContext: entry.inheritsParentContext,
		};
	}

	private findCataloged(childId: string): { entry: SubagentCatalogEntry; parentId: string } | undefined {
		for (const [parentId, entries] of this.catalogs) {
			const entry = entries.find((candidate) => candidate.childId === childId);
			if (entry) return { entry, parentId };
		}
		for (const member of this.members.values()) {
			const manager = member.sessionManager;
			if (!manager) continue;
			this.loadCatalog(member.sessionId, manager);
			const entry = (this.catalogs.get(member.sessionId) ?? []).find((candidate) => candidate.childId === childId);
			if (entry) return { entry, parentId: member.sessionId };
		}
		return undefined;
	}

	private findCatalogedByName(name: string, rootId: string): string | undefined {
		const visited = new Set<string>([rootId]);
		let frontier = [rootId];
		while (frontier.length > 0) {
			const next: string[] = [];
			for (const parentId of frontier) {
				for (const entry of this.catalogs.get(parentId) ?? []) {
					if (visited.has(entry.childId)) continue;
					visited.add(entry.childId);
					if (entry.name === name) return entry.childId;
					next.push(entry.childId);
				}
			}
			frontier = next;
		}
		return undefined;
	}

	private recordCatalog(entry: SubagentCatalogEntry): void {
		const list = this.catalogs.get(entry.parentId) ?? [];
		const index = list.findIndex((candidate) => candidate.childId === entry.childId);
		if (index >= 0) list[index] = entry;
		else list.push(entry);
		this.catalogs.set(entry.parentId, list);
		const parent = this.members.get(entry.parentId);
		try {
			parent?.pi?.appendEntry(CATALOG_ENTRY_TYPE, entry);
		} catch {
			// Catalog persistence is best effort; the live record still works.
		}
	}

	/** Recursively list reachable members in stable pre-order. */
	async listDescendants(
		rootSessionId: string,
		options: { includeInactive?: boolean } = {},
	): Promise<SubagentDescendantListEntry[]> {
		const rows: SubagentDescendantListEntry[] = [];
		const visited = new Set<string>([rootSessionId]);
		const walk = (parentId: string, prefix: string, chainNamed: boolean, includeInactive: boolean) => {
			for (const member of this.childrenOf(parentId)) {
				if (visited.has(member.sessionId)) continue;
				visited.add(member.sessionId);
				const path =
					chainNamed && member.name ? (prefix ? `${prefix}/${member.name}` : member.name) : undefined;
				rows.push({ ...member, path });
				if (member.mode === "external") continue;
				if (member.status === "inactive") {
					if (!includeInactive) continue;
					this.ensureCatalogLoaded(member);
				}
				walk(member.sessionId, path ?? prefix, chainNamed && Boolean(member.name), includeInactive);
			}
		};
		walk(rootSessionId, "", true, options.includeInactive ?? true);
		return rows;
	}

	/** Whether a (possibly offline) member id sits under a given root, using live records and catalogs. */
	private isWithinRoot(memberId: string, rootId: string): boolean {
		let current: string | undefined = memberId;
		const seen = new Set<string>();
		while (current) {
			if (current === rootId) return true;
			if (seen.has(current)) return false;
			seen.add(current);
			const live = this.members.get(current);
			const cataloged: { entry: SubagentCatalogEntry } | undefined = live ? undefined : this.findCataloged(current);
			current = live?.parentId ?? cataloged?.entry.parentId;
		}
		return false;
	}

	private ensureCatalogLoaded(member: SubagentMember): void {
		if (this.catalogs.has(member.sessionId) || !member.sessionFile) return;
		try {
			// Lazy read of a durable child catalog; never resumes the session.
			this.loadCatalog(member.sessionId, SessionManager.open(member.sessionFile));
		} catch {
			// An unreadable catalog only hides that branch.
		}
	}

	// ------------------------------------------------------------------- lookup

	private modelsOf(node: MemberRecord | undefined): Model<any>[] {
		if (!node) return [];
		if (node.modelRegistry) return [...node.modelRegistry.getAvailable()];
		if (node.session) return [...node.session.modelRuntime.getAvailableSnapshot()];
		const parent = node.parentId ? this.members.get(node.parentId) : undefined;
		return this.modelsOf(parent);
	}

	resolveModel(node: MemberRecord | undefined, ref: string | undefined): Model<any> | undefined {
		if (!ref) return node?.currentModel ?? node?.session?.model;
		const models = this.modelsOf(node);
		return (
			models.find((model) => `${model.provider}/${model.id}` === ref) ??
			models.find((model) => model.id === ref) ??
			models.find((model) => model.id.toLowerCase() === ref.toLowerCase())
		);
	}

	listModels(node: MemberRecord): string[] {
		return this.modelsOf(node).map((model) => `${model.provider}/${model.id}`);
	}

	// --------------------------------------------------------------- activation

	async startActivation(parentId: string, spec: SubagentActivationSpec): Promise<SubagentActivation> {
		const parent = this.requireMember(parentId);
		const provider = this.providers.get(spec.provider);
		if (!provider) {
			throw new SubagentError("UNKNOWN_PROVIDER", `No subagent provider named "${spec.provider}".`);
		}
		this.validateRequest(provider, spec);

		const cwd = spec.cwd ? resolvePath(parent.cwd, spec.cwd) : parent.cwd;
		const depth = parent.depth + 1;
		const maxDepth = spec.maxDepth ?? this.maxDepth;
		if (maxDepth !== undefined && depth > maxDepth) {
			throw new SubagentError(
				"MAX_DEPTH_EXCEEDED",
				`Delegation depth ${depth} exceeds the configured cap ${maxDepth}. Finish this task yourself.`,
			);
		}

		const capacity = this.capacityOf(parent.sessionId);
		if (capacity.running >= capacity.limit) {
			throw new SubagentError(
				"AT_CAPACITY",
				`The subagent tree already has ${capacity.running}/${capacity.limit} resident children. Wait for one to settle or close it with subagent_close.`,
			);
		}

		const preset = spec.agentPreset ? this.requirePreset(parent.cwd, spec.agentPreset) : undefined;
		const name = this.allocateName(parent.sessionId, spec.name);
		const childId = spec.childId ?? randomUUID();

		const node = this.buildMember({
			sessionId: childId,
			parentId: parent.sessionId,
			name,
			depth,
			cwd,
			provider: provider.name,
			mode: provider.start ? "external" : "local",
			label: spec.label,
			inheritsParentContext: provider.inheritsParentContext,
		});
		this.members.set(childId, node);

		const entry: SubagentCatalogEntry = {
			childId,
			parentId: parent.sessionId,
			name,
			depth,
			provider: provider.name,
			mode: node.mode,
			label: spec.label,
			cwd,
			createdAt: node.createdAt,
			inheritsParentContext: provider.inheritsParentContext,
			agentPreset: preset?.name,
		};

		const rootSessionId = this.rootOf(parent.sessionId);
		try {
			if (provider.prepareContinuable) {
				const prepared: ContinuableCreateSpec = await provider.prepareContinuable({
					cwd,
					sessionId: childId,
					parent,
					signal: spec.signal,
				});
				const model = this.resolveModel(parent, spec.agentOptions?.model ?? preset?.model);
				const session = await createLocalChildSession(this, node, {
					rootSessionId,
					seed: prepared.seed,
					preset,
					model,
					thinkingLevel: spec.agentOptions?.thinkingLevel,
					inheritedTools: parent.pi?.getActiveTools() ?? [],
					systemPrompt: prepared.systemPrompt,
					tools: prepared.tools,
				});
				node.session = session;
				node.sessionFile = session.sessionFile;
				node.status = "inactive";
				entry.sessionFile = session.sessionFile;
				node.settled = this.runLocal(node, spec.prompt, spec.signal);
				node.outcome = node.settled;
			} else if (provider.start) {
				const request = {
					cwd,
					parentId: parent.sessionId,
					sessionId: childId,
					depth,
					prompt: spec.prompt,
					agentOptions: spec.agentOptions,
					maxDepth: spec.maxDepth,
					signal: spec.signal,
				};
				await this.attachExternal(node, provider, request);
			}
		} catch (error) {
			this.members.delete(childId);
			throw error;
		}

		this.recordCatalog(entry);
		this.emit("subagent/start", {
			childId,
			parentId: parent.sessionId,
			name,
			provider: provider.name,
			mode: node.mode,
		});

		const outcome = node.outcome ?? Promise.resolve<SubagentResult>({ output: "", stopReason: "completed" });
		if (spec.delivery === "parent") {
			void outcome.then((result) => this.notifyParent(childId, result));
		}

		return {
			childId,
			name: this.displayName(childId),
			result: outcome,
			dispose: () => this.disposeMember(childId),
		};
	}

	private validateRequest(provider: SubagentProvider, spec: SubagentActivationSpec): void {
		const required: Array<[boolean, keyof SubagentProvider["capabilities"]]> = [
			[Boolean(spec.agentOptions), "agentOptions"],
			[Boolean(spec.agentPreset), "agentPreset"],
			[spec.maxDepth !== undefined, "depthLimit"],
		];
		for (const [requested, capability] of required) {
			if (requested && !provider.capabilities[capability]) {
				throw new SubagentError(
					"UNSUPPORTED_CAPABILITY",
					`Provider "${provider.name}" does not support ${String(capability)}.`,
				);
			}
		}
		if (spec.agentPreset && provider.inheritsParentContext) {
			throw new SubagentError(
				"UNSUPPORTED_CAPABILITY",
				`Provider "${provider.name}" inherits parent context, so it cannot accept an independent agent preset.`,
			);
		}
		if (spec.name) this.validateName(spec.name);
	}

	private validateName(name: string): void {
		if (!NAME_RE.test(name) || RESERVED_NAMES.has(name)) {
			throw new SubagentError(
				"INVALID_NAME",
				`Invalid agent name "${name}": use 1-32 lower-case letters, digits, or hyphens starting with a letter, other than "lead".`,
			);
		}
	}

	private allocateName(parentId: string, requested?: string): string {
		const used = new Set(this.childrenOf(parentId).map((member) => member.name));
		if (requested) {
			if (used.has(requested)) throw new SubagentError("NAME_TAKEN", `"${requested}" is already a child of this agent.`);
			return requested;
		}
		for (let index = 1; index < 1000; index += 1) {
			const candidate = `agent-${index}`;
			if (!used.has(candidate)) return candidate;
		}
		throw new SubagentError("NAME_TAKEN", "No free agent-N name remains under this agent.");
	}

	private requirePreset(cwd: string, name: string) {
		const preset = findAgent(cwd, name, this.agentScope);
		if (!preset) throw new SubagentError("AGENT_NAME_NOT_FOUND", `No agent preset named "${name}".`);
		return preset;
	}

	private async attachExternal(
		node: MemberRecord,
		provider: SubagentProvider,
		request: Parameters<NonNullable<SubagentProvider["start"]>>[0],
	): Promise<void> {
		const run = await provider.start!(request);
		node.run = run;
		node.status = "running";
		node.startedAt = Date.now();
		node.activity = "external run";
		const settled = run.result.then(
			(result) => result,
			(error: unknown) => toErrorResult(error),
		);
		node.settled = settled;
		node.outcome = settled.then((result) => {
			node.lastResult = result;
			node.status = "closed";
			this.emit("subagent/end", {
				childId: node.sessionId,
				parentId: node.parentId ?? "",
				name: node.name ?? node.sessionId,
				stopReason: result.stopReason,
			});
			return result;
		});
	}

	/** Track a local child's live activity for the host status widget. */
	private observeActivity(node: MemberRecord): void {
		const session = node.session;
		if (!session || node.activityOff) return;
		node.activityOff = session.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				node.activity = describeTool(event.toolName, event.args);
				node.steps = (node.steps ?? 0) + 1;
				node.activityAt = Date.now();
				return;
			}
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				node.textTail = `${node.textTail ?? ""}${event.assistantMessageEvent.delta}`.slice(-160);
				const tail = node.textTail.replace(/\s+/g, " ").trim();
				if (tail) node.activity = `✍ ${tail.slice(-70)}`;
				node.activityAt = Date.now();
				return;
			}
			if (event.type === "agent_settled") {
				node.activity = undefined;
			}
		});
	}

	/** Start (or continue) a local child's run and capture its terminal result. */
	async runLocal(node: MemberRecord, prompt: string, signal?: AbortSignal): Promise<SubagentResult> {
		const session = node.session;
		if (!session) throw new SubagentError("UNSUPPORTED_CAPABILITY", "Local child has no session.");
		const startedAt = Date.now();
		node.status = "running";
		node.startedAt = startedAt;
		node.textTail = "";
		node.activity = undefined;
		this.observeActivity(node);
		let result: SubagentResult;
		try {
			if (node.abortRequested) throw new Error("aborted before start");
			if (signal?.aborted) throw signal.reason ?? new Error("aborted");
			await session.prompt(prompt, { expandPromptTemplates: false });
			result = this.localResult(node, startedAt, undefined);
		} catch (error) {
			result = this.localResult(node, startedAt, error);
		}
		node.lastResult = result;
		node.status = "inactive";
		this.emit("subagent/end", {
			childId: node.sessionId,
			parentId: node.parentId ?? "",
			name: node.name ?? node.sessionId,
			stopReason: result.stopReason,
		});
		return result;
	}

	private localResult(node: MemberRecord, startedAt: number, error: unknown): SubagentResult {
		const session = node.session;
		if (!session) return { output: "", stopReason: "error", diagnostic: "session unavailable" };
		const output = session.getLastAssistantText() ?? "";
		const last = [...session.messages].reverse().find((message) => message.role === "assistant") as
			| { stopReason?: string; errorMessage?: string }
			| undefined;
		const durationMs = Date.now() - startedAt;
		if (error !== undefined) {
			const aborted =
				node.abortRequested === true ||
				last?.stopReason === "aborted" ||
				(error instanceof Error && (error.name === "AbortError" || /\babort/i.test(error.message)));
			return {
				output,
				stopReason: aborted ? "aborted" : "error",
				diagnostic: truncateDiagnostic(error instanceof Error ? error.message : String(error)),
				durationMs,
			};
		}
		switch (last?.stopReason) {
			case "length":
				return { output, stopReason: "max-tokens", diagnostic: "The child hit its token ceiling.", durationMs };
			case "aborted":
				return { output, stopReason: "aborted", diagnostic: "The child was cancelled.", durationMs };
			case "error":
				return {
					output,
					stopReason: "error",
					diagnostic: truncateDiagnostic(last.errorMessage ?? "The child failed."),
					durationMs,
				};
			default:
				return { output, stopReason: "completed", durationMs };
		}
	}

	private notifyParent(childId: string, result: SubagentResult): void {
		const node = this.members.get(childId);
		if (!node?.parentId) return;
		const parent = this.members.get(node.parentId);
		if (!parent?.pi) return;
		const summary = `Subagent ${this.displayName(childId)} ${result.stopReason}${result.diagnostic ? `: ${result.diagnostic}` : ""}`;
		try {
			parent.pi.sendMessage(
				{
					customType: "subagent-settled",
					content: `${summary}\n\n${clip(result.output, 8000)}`,
					display: true,
					details: { childId, name: this.displayName(childId), stopReason: result.stopReason },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} catch {
			// Parent delivery is best effort; the result remains available through wait/list.
		}
	}

	// ----------------------------------------------------------------- messaging

	async sendMessage(
		senderId: string,
		targetRef: string,
		content: string,
		options: SubagentSendMessageOptions = {},
	): Promise<SubagentSendMessageReceipt> {
		options.signal?.throwIfAborted();
		this.requireMember(senderId);
		const rootId = this.rootOf(senderId);
		const targetId = this.resolveName(senderId, targetRef, options.signal);
		if (targetId === senderId) {
			throw new SubagentError("UNAUTHORIZED", "A member cannot message itself.");
		}
		if (targetId === rootId) {
			throw new SubagentError("UNAUTHORIZED", "Subagent tools cannot message the tree root.");
		}
		const liveTarget = this.members.get(targetId);
		if (liveTarget && this.rootOf(targetId) !== rootId) {
			throw new SubagentError("OUTSIDE_TREE", `${targetRef} belongs to a different subagent tree.`);
		}
		let target = liveTarget;
		let resumed = false;
		if (!target || target.status === "closed") {
			target = await this.resumeMember(targetId, rootId);
			resumed = true;
		}
		if (target.mode === "external") {
			throw new SubagentError("NOT_RESUMABLE", `${targetRef} is an external execution and rejects further input.`);
		}
		if (!target.session) {
			throw new SubagentError("NOT_RESUMABLE", `${targetRef} has no resumable local session.`);
		}
		const session = target.session;
		const wantsSteer = options.mode === "steer" || (options.mode !== "queue" && session.isStreaming);
		if (wantsSteer && session.isStreaming) {
			session.steer(content);
			return { childId: target.sessionId, delivery: "steer", resumed };
		}
		target.abortRequested = false;
		target.settled = this.runLocal(target, content, options.signal);
		target.outcome = target.settled;
		return { childId: target.sessionId, delivery: "turn", resumed };
	}

	async interrupt(targetId: string, authority: SubagentAuthority, scope: "agent" | "tree" = "agent"): Promise<void> {
		const target = this.members.get(targetId);
		if (!target) return;
		this.authorizeTarget(target, authority);
		if (scope === "tree") {
			for (const member of [...this.members.values()]) {
				if (member.isRoot || member.sessionId === targetId) continue;
				// "tree" means this target's own subtree, never its siblings or ancestors.
				// Restricting the walk also means an authorized ancestor's tree interrupt
				// cannot silently reach members outside the branch where that ancestor
				// received authority.
				if (!this.isDescendantOf(member.sessionId, targetId)) continue;
				await this.interruptOne(member).catch(() => undefined);
			}
		}
		await this.interruptOne(target);
	}

	private async interruptOne(member: MemberRecord): Promise<void> {
		member.abortRequested = true;
		const session = member.session;
		if (session) {
			// A freshly started child may still be in prompt preflight, so wait briefly for
			// the run to become observable before cancelling. An already idle member is a
			// no-op: its parked activation stays resumable.
			for (let attempt = 0; attempt < 40 && !session.isStreaming; attempt += 1) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			if (session.isStreaming) await session.abort();
		}
		if (member.run && !session) {
			await member.run.dispose().catch(() => undefined);
		}
	}

	private authorizeTarget(target: MemberRecord, authority: SubagentAuthority): void {
		if (authority.kind === "user") return;
		const authorityMember = this.members.get(authority.sessionId);
		if (!authorityMember) throw new SubagentError("UNAUTHORIZED", "The authority session is not live.");
		if (this.rootOf(authority.sessionId) !== this.rootOf(target.sessionId)) {
			throw new SubagentError("UNAUTHORIZED", "The authority and the target belong to different subagent trees.");
		}
		// The root owns every member of its tree, including cold-resumed members whose
		// creation ancestors are offline.
		if (authorityMember.isRoot) return;
		// Self is not an ancestor. Start at the target's creator so messaging-only
		// members cannot use interrupt, close or re-route on themselves either.
		let current: MemberRecord | undefined = target.parentId ? this.members.get(target.parentId) : undefined;
		while (current) {
			if (current.sessionId === authority.sessionId) return;
			current = current.parentId ? this.members.get(current.parentId) : undefined;
		}
		throw new SubagentError("UNAUTHORIZED", "Only the user or a creation ancestor may control this subagent.");
	}

	/** Walk direct creator links using live records only. */
	private isDescendantOf(candidateId: string, ancestorId: string): boolean {
		let current = this.members.get(candidateId)?.parentId;
		const seen = new Set<string>();
		while (current && !seen.has(current)) {
			if (current === ancestorId) return true;
			seen.add(current);
			current = this.members.get(current)?.parentId;
		}
		return false;
	}

	/** Authorize and dispose one live member. Its catalog entry stays discoverable. */
	async closeMember(childId: string, authority: SubagentAuthority): Promise<void> {
		const target = this.members.get(childId);
		if (!target) return;
		this.authorizeTarget(target, authority);
		await this.disposeMember(childId);
	}

	// ------------------------------------------------------------- model select

	async selectModel(
		request: SubagentSelectModelRequest,
		authority: SubagentAuthority,
	): Promise<SubagentSelectModelReceipt> {
		const target = this.members.get(request.childSessionId);
		if (!target) throw new SubagentError("NOT_RESUMABLE", "The target is not a live continuable child.");
		this.authorizeTarget(target, authority);
		if (!target.session) throw new SubagentError("NOT_RESUMABLE", "The target has no local session.");
		const model = this.resolveModel(target, request.model);
		if (!model) throw new SubagentError("UNSUPPORTED_CAPABILITY", `Unknown model "${request.model}".`);
		await target.session.setModel(model);
		if (request.thinkingLevel) target.session.setThinkingLevel(request.thinkingLevel);
		target.currentModel = model;
		if (request.thinkingLevel) target.currentThinking = request.thinkingLevel;
		return { selected: `${model.provider}/${model.id}` };
	}

	// ------------------------------------------------------------------ resume

	async resumeMember(childId: string, rootId: string): Promise<MemberRecord> {
		const existing = this.members.get(childId);
		if (existing) return existing;
		const found = this.findCataloged(childId);
		if (!found) throw new SubagentError("OUTSIDE_TREE", "No cataloged member matches that reference.");
		const { entry } = found;
		if (entry.mode !== "local" || !entry.sessionFile) {
			throw new SubagentError("NOT_RESUMABLE", `${entry.name} has no durable session to resume.`);
		}
		if (!this.isWithinRoot(entry.parentId, rootId)) {
			throw new SubagentError("OUTSIDE_TREE", `${entry.name} belongs to a different subagent tree.`);
		}
		const provider = this.providers.get(entry.provider);
		if (!provider?.prepareContinuable) {
			throw new SubagentError("NOT_RESUMABLE", `Provider "${entry.provider}" cannot resume ${entry.name}.`);
		}
		const node = this.buildMember({
			sessionId: entry.childId,
			parentId: entry.parentId,
			name: entry.name,
			depth: entry.depth,
			cwd: entry.cwd,
			provider: entry.provider,
			mode: "local",
			label: entry.label,
			inheritsParentContext: entry.inheritsParentContext,
		});
		this.members.set(childId, node);
		try {
			const session = await createLocalChildSession(this, node, {
				resumeFrom: entry.sessionFile,
				rootSessionId: rootId,
			});
			node.session = session;
			node.sessionFile = session.sessionFile;
			node.status = "inactive";
		} catch (error) {
			this.members.delete(childId);
			throw error;
		}
		return node;
	}

	// ----------------------------------------------------------------- disposal

	/** Dispose one member and, first, every descendant below it. */
	async disposeMember(childId: string): Promise<void> {
		const node = this.members.get(childId);
		if (!node) return;
		if (node.disposal) return node.disposal;
		node.status = "stopping";
		node.disposal = (async () => {
			for (const child of [...this.members.values()]) {
				if (child.parentId === childId && !child.isRoot) {
					await this.disposeMember(child.sessionId);
				}
			}
			try {
				node.activityOff?.();
				node.activityOff = undefined;
				if (node.session) {
					node.abortRequested = true;
					try {
						await node.session.abort();
					} catch {
						// The run may have ended between the check and the abort.
					}
					node.session.dispose();
				}
				if (node.run) await node.run.dispose();
			} finally {
				this.members.delete(childId);
				this.emit("subagent/end", {
					childId,
					parentId: node.parentId ?? "",
					name: node.name ?? childId,
					stopReason: "aborted",
				});
			}
		})();
		return node.disposal;
	}

	/** Stop all children of the given roots, child-first, then await cleanup. */
	async drainDescendants(rootIds: readonly string[]): Promise<void> {
		const errors: unknown[] = [];
		for (const rootId of rootIds) {
			const descendants = [...this.members.values()]
				.filter((member) => !member.isRoot)
				.filter((member) => {
					try {
						return this.rootOf(member.sessionId) === this.rootOf(rootId);
					} catch {
						return false;
					}
				})
				.sort((a, b) => b.depth - a.depth);
			for (const member of descendants) {
				try {
					await this.disposeMember(member.sessionId);
				} catch (error) {
					errors.push(error);
				}
			}
		}
		if (errors.length > 0) {
			throw new AggregateError(errors, "Some subagent branches failed to shut down.");
		}
	}

	/** Join progressing subagent tree work for its root. Idle resident members do not delay the host. */
	async waitForTreeWork(rootId: string, signal?: AbortSignal): Promise<boolean> {
		const root = this.rootOf(rootId);
		let joined = false;
		for (let pass = 0; pass < 1200; pass += 1) {
			signal?.throwIfAborted();
			const active: MemberRecord[] = [];
			let pending = false;
			for (const member of this.members.values()) {
				if (member.isRoot) continue;
				let memberRoot: string;
				try {
					memberRoot = this.rootOf(member.sessionId);
				} catch {
					continue;
				}
				if (memberRoot !== root) continue;
				if (member.session?.isStreaming) active.push(member);
				else if (member.status === "starting" || member.status === "running") pending = true;
			}
			if (active.length === 0 && !pending) return joined;
			joined = true;
			if (active.length > 0) {
				await Promise.all(active.map((member) => member.session!.waitForIdle().catch(() => undefined)));
			} else {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		}
		return joined;
	}

	/** Await one live member's current settlement, or its last known result. */
	async waitMember(sessionId: string, timeoutMs?: number): Promise<SubagentResult> {
		const member = this.members.get(sessionId);
		if (!member) throw new SubagentError("OUTSIDE_TREE", "That member is not live.");
		if (member.session?.isStreaming && member.settled) return withTimeout(member.settled, timeoutMs);
		if (member.status === "starting" && member.settled) return withTimeout(member.settled, timeoutMs);
		if (member.lastResult) return member.lastResult;
		if (member.settled) return withTimeout(member.settled, timeoutMs);
		return { output: "", stopReason: "completed" };
	}
}

/** Compact one tool call for the status widget. */
export function describeTool(toolName: string, args: unknown): string {
	const input = (args ?? {}) as Record<string, unknown>;
	const firstString = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const value = input[key];
			if (typeof value === "string" && value.trim()) return value;
		}
		return undefined;
	};
	let detail: string | undefined;
	switch (toolName) {
		case "bash":
		case "powershell":
			detail = firstString("command");
			break;
		case "read":
		case "write":
		case "edit":
		case "ls":
		case "find":
			detail = firstString("file_path", "path");
			break;
		case "grep":
			detail = firstString("pattern", "query");
			break;
		case "subagent_run": {
			const tasks = Array.isArray(input.tasks) ? input.tasks.length : undefined;
			detail = tasks ? `${tasks} task(s)` : undefined;
			break;
		}
		default:
			detail = firstString("description", "query", "target", "name");
	}
	const compact = (detail ?? "").replace(/\s+/g, " ").trim().slice(0, 64);
	return compact ? `${toolName} ${compact}` : toolName;
}

function toErrorResult(error: unknown): SubagentResult {
	return {
		output: "",
		stopReason: "error",
		diagnostic: truncateDiagnostic(error instanceof Error ? error.message : String(error)),
	};
}

export function truncateDiagnostic(text: string): string {
	const limit = 4096;
	if (Buffer.byteLength(text, "utf8") <= limit) return text;
	let slice = text;
	while (Buffer.byteLength(slice, "utf8") > limit) slice = slice.slice(0, Math.floor(slice.length * 0.9));
	return `${slice}...`;
}

export function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n\n[... ${text.length - limit} characters truncated]`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs?: number): Promise<T> {
	if (!timeoutMs || timeoutMs <= 0) return promise;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<T>((_resolve, reject) => {
		// Keep the timer referenced: an unref'd deadline cannot fire in an otherwise
		// idle process, so the wait would end silently instead of rejecting.
		timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	return Promise.race([promise, deadline]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

let defaultRuntime: SubagentRuntime | undefined;

/** The process-wide runtime shared by the root session and every in-process child. */
export function getDefaultRuntime(options?: SubagentRuntimeOptions): SubagentRuntime {
	if (!defaultRuntime) defaultRuntime = new SubagentRuntime(options);
	return defaultRuntime;
}
