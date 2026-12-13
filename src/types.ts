/**
 * Subagent subsystem types.
 *
 * This file mirrors the contract of `docs/subsystems/subagent` in the DSH
 * harness, adapted to pi: an `AgentSession` plays the role of a host `Agent`,
 * and `ExtensionAPI` is the per-session control surface the host hands to an
 * extension.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai/compat";
import type {
	AgentSession,
	ExtensionAPI,
	ExtensionContext,
	ModelRegistry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

/** The read-only slice of a session manager that catalog and fork work needs. */
export type MemberSessionManager = Pick<
	SessionManager,
	"getEntries" | "getSessionId" | "getSessionFile" | "getCwd" | "getBranch" | "buildContextEntries"
>;
import type { Message } from "@earendil-works/pi-ai";

/** Why a subagent run ended. Mirrors the harness turn-end vocabulary. */
export type SubagentStopReason = "completed" | "aborted" | "error" | "max-tokens" | "refusal";

/** Terminal outcome of one subagent execution. */
export interface SubagentResult {
	/** The child's last non-empty assistant text (empty string when it produced none). */
	readonly output: string;
	/** Provider-authored detail about a non-`completed` result. Never carries file contents or credentials. */
	readonly diagnostic?: string;
	/** Why the run ended. A non-`completed` reason means `output` may be partial. */
	readonly stopReason: SubagentStopReason;
	/** Wall-clock duration of the run in milliseconds. */
	readonly durationMs?: number;
}

/** Current concurrency capacity of one subagent tree; observing it reserves no slots. */
export interface SubagentCapacity {
	/** Occupied slots, including starting, resident, and stopping children; excludes the root. */
	readonly running: number;
	/** Configured maximum; running may exceed it after the limit is lowered. */
	readonly limit: number;
}

/** Start-time options supported by a registered backend. */
export interface SubagentCapabilities {
	/** Accepts host-Agent model / reasoning-effort overrides. */
	readonly agentOptions: boolean;
	/** Supports selecting a preset independently of the parent's composition. */
	readonly agentPreset: boolean;
	/** Supports an object JSON Schema for structured output. */
	readonly outputSchema: boolean;
	/** Supports an absolute delegation-depth cap. */
	readonly depthLimit: boolean;
}

/** Host-Agent style overrides for a child. */
export interface SubagentAgentOptions {
	/** `provider/modelId` or a bare model id resolved against the parent's catalog. */
	readonly model?: string;
	readonly thinkingLevel?: ThinkingLevel;
}

/** Provider-facing request with an absolute directory selected before startup. */
export interface ResolvedSubagentStartRequest {
	/** Absolute child directory captured from the parent or explicit request. */
	readonly cwd: string;
	/** The spawning member's session id. */
	readonly parentId: string;
	/** Reserved durable child identity, chosen by the manager. */
	readonly sessionId: string;
	/** Delegation depth of the child (root = 0). */
	readonly depth: number;
	/** The initial task. */
	readonly prompt: string;
	/** Optional host-Agent overrides. */
	readonly agentOptions?: SubagentAgentOptions;
	/** Optional absolute delegation-depth cap. */
	readonly maxDepth?: number;
	/** Cancellation before publication. */
	readonly signal?: AbortSignal;
}

/** What the continuation manager asks a provider for while materializing a local child's FIRST activation. */
export interface ContinuableCreateRequest {
	/** Absolute initial directory captured before provider preparation. */
	readonly cwd: string;
	/** The reserved durable child session id, for provider diagnostics. */
	readonly sessionId: string;
	/** The delegating parent member. */
	readonly parent: SubagentMember;
	/** Caller cancellation, which owns preparation until the task is accepted. */
	readonly signal?: AbortSignal;
}

/** A provider's detached contribution to one continuable child's creation. Data, never a capability. */
export interface ContinuableCreateSpec {
	/**
	 * Unmodified completed-turn prefix of the parent's transcript, used as the fork cut.
	 * Absent for a fresh child.
	 */
	readonly seed?: readonly Message[];
	/** Optional system prompt override supplied by an agent preset. */
	readonly systemPrompt?: string;
	/** Optional tool allowlist supplied by an agent preset. */
	readonly tools?: readonly string[];
	/** Optional model reference supplied by an agent preset. */
	readonly model?: string;
}

/** Backend execution handle owned directly by the activation registry. */
export interface SubagentRun {
	/** Provider-minted id, unique across all parents and providers in this runtime. */
	readonly id: string;
	/**
	 * Resolves with the child's terminal result. Does not reject on a child-level failure: a
	 * model/transport failure resolves with `stopReason: 'error'`.
	 */
	readonly result: Promise<SubagentResult>;
	/** Cancel remaining work, reach child quiescence, and release resources. Idempotent. */
	dispose(): Promise<void>;
}

/** One registered transport for running child agents. */
export interface SubagentProvider {
	/** Unique registry name (e.g. `spawn`, `fork`). */
	readonly name: string;
	/** The start-time features this provider supports. */
	readonly capabilities: SubagentCapabilities;
	/**
	 * Whether the child sees the parent's completed-turn prefix. Descriptive, not a validated
	 * start capability: model-facing wording derives from it.
	 */
	readonly inheritsParentContext: boolean;
	/** Establish one external execution and return its owned handle. */
	start?(request: ResolvedSubagentStartRequest): Promise<SubagentRun>;
	/**
	 * Contribute the detached creation inputs that distinguish this provider's continuable
	 * children. Method presence selects local (in-process) activation execution.
	 */
	prepareContinuable?(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec>;
}

/** One managed child execution and its result delivery policy. */
export interface SubagentActivationSpec {
	/** Registered backend to use. */
	readonly provider: string;
	/** Short task label retained in cataloged child membership. */
	readonly label?: string;
	/**
	 * Requested name, unique among the parent's children: 1-32 lower-case letters, digits, or
	 * hyphens starting with a letter, other than `lead`. Omission selects the first free `agent-N`.
	 */
	readonly name?: string;
	/** Optional reserved identity for a local child. */
	readonly childId?: string;
	/** Initial directory; relative paths resolve against the parent's current directory. */
	readonly cwd?: string;
	/** Independent preset id; requires a provider that does not inherit parent context. */
	readonly agentPreset?: string;
	/** Host-Agent overrides. */
	readonly agentOptions?: SubagentAgentOptions;
	/** Optional absolute delegation-depth cap. */
	readonly maxDepth?: number;
	/** The initial task. */
	readonly prompt: string;
	/** Cancellation before publication; callers own later cancellation through dispose. */
	readonly signal?: AbortSignal;
	/** Parent delivery notifies the model; caller delivery only returns the result. */
	readonly delivery: "parent" | "caller";
}

/** A managed execution; disposal addresses this exact activation, never a later resume. */
export interface SubagentActivation {
	/** Stable identity of the child. */
	readonly childId: string;
	/** Model-facing name: slash-separated names from the root, or the session id. */
	readonly name: string;
	/** Execution result after teardown settles and notifications are sent. */
	readonly result: Promise<SubagentResult>;
	/** Stop and release only this activation. */
	dispose(): Promise<void>;
}

/** Model-facing names of one live tree member and its direct creator. */
export interface SubagentMemberNames {
	/** `lead` for the root, the slash-separated path for a named descendant, otherwise the session id. */
	readonly self: string;
	/** The direct creator's name by the same rule; absent for the root. */
	readonly parent?: string;
}

/** Authority under which a child control operation is admitted. */
export type SubagentAuthority = { readonly kind: "user" } | { readonly kind: "ancestor"; readonly sessionId: string };

/** Durable catalog entry owned by the parent session. */
export interface SubagentCatalogEntry {
	childId: string;
	parentId: string;
	name: string;
	depth: number;
	provider: string;
	mode: "local" | "external" | "unknown";
	label?: string;
	cwd: string;
	sessionFile?: string;
	createdAt: string;
	inheritsParentContext: boolean;
	/** Preset used at creation, so a resume keeps the same composition. */
	agentPreset?: string;
}

/** Live execution status of a tree member. Never describes task completion. */
export type SubagentMemberStatus = "starting" | "running" | "inactive" | "stopping" | "closed";

/** One live or cataloged tree member. */
export interface SubagentMember {
	sessionId: string;
	parentId?: string;
	name?: string;
	depth: number;
	isRoot: boolean;
	provider: string;
	mode: "local" | "external" | "unknown";
	label?: string;
	cwd: string;
	createdAt: string;
	sessionFile?: string;
	status: SubagentMemberStatus;
	model?: string;
	inheritsParentContext: boolean;
	/** Control surface of the session this member belongs to. Absent for external members. */
	pi?: ExtensionAPI;
	session?: AgentSession;
	sessionManager?: MemberSessionManager;
	/** Latest context observed from a tool call in this session. */
	ctx?: ExtensionContext;
	modelRegistry?: ModelRegistry;
	currentModel?: Model<any>;
	currentThinking?: ThinkingLevel;
	lastResult?: SubagentResult;
	abortRequested?: boolean;
	/** Wall-clock start of the current run, for elapsed display. */
	startedAt?: number;
	/** Human-readable current activity (tool call or streaming text tail). */
	activity?: string;
	activityAt?: number;
	/** Turns/tool calls observed in the current run. */
	steps?: number;
	/** Rolling tail of streamed assistant text. */
	textTail?: string;
	/** Detaches the child session event listener. */
	activityOff?: () => void;
}

/** One catalog descendant with its direct parent and edge distance from the requested root. */
export interface SubagentDescendantListEntry extends SubagentMember {
	/** Slash-separated names from the requested root; absent when this child or an ancestor below the root has no name. */
	path?: string;
}

/** Options for one model-authored message within a subagent tree. */
export interface SubagentSendMessageOptions {
	readonly signal?: AbortSignal;
	/** `steer` targets a running member; `queue` waits for its turn; `auto` decides from status. */
	readonly mode?: "auto" | "steer" | "queue";
}

/** Receipt for an accepted message. */
export interface SubagentSendMessageReceipt {
	readonly childId: string;
	readonly delivery: "steer" | "turn" | "resumed";
	readonly resumed: boolean;
}

/** Complete human-selected model choice for a continuable child. */
export interface SubagentSelectModelRequest {
	readonly childSessionId: string;
	readonly model: string;
	readonly thinkingLevel?: ThinkingLevel;
}

/** Choice returned after the child's persistence barrier confirms it. */
export interface SubagentSelectModelReceipt {
	readonly selected: string;
}

/** A single delegation request from the model-facing tool. */
export interface SubagentTaskRequest {
	readonly task: string;
	readonly provider?: string;
	readonly name?: string;
	readonly agent?: string;
	readonly label?: string;
	readonly cwd?: string;
	readonly model?: string;
	readonly thinking?: ThinkingLevel;
	readonly tools?: readonly string[];
	readonly maxDepth?: number;
}

/** Error codes surfaced through {@link SubagentError}. */
export type SubagentErrorCode =
	| "UNKNOWN_PROVIDER"
	| "UNSUPPORTED_CAPABILITY"
	| "INVALID_NAME"
	| "NAME_TAKEN"
	| "AGENT_NAME_NOT_FOUND"
	| "MAX_DEPTH_EXCEEDED"
	| "AT_CAPACITY"
	| "UNAUTHORIZED"
	| "NOT_RESUMABLE"
	| "OUTSIDE_TREE";

/** Typed error for every rejected subagent operation. */
export class SubagentError extends Error {
	constructor(
		readonly code: SubagentErrorCode,
		message: string,
	) {
		super(message);
		this.name = "SubagentError";
	}
}
