/**
 * Live TUI status widget.
 *
 * A single widget below the editor lists the running members of this tree.
 * It appears on the first `subagent/start` and clears itself once every member
 * has settled, so an idle session shows nothing. Each row carries the member's
 * path, provider, elapsed time and current activity (last tool call or a tail
 * of streamed text).
 */

import type { Component, TUI } from "@earendil-works/pi-tui";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { MemberRecord, SubagentRuntime } from "./runtime.ts";

export const STATUS_WIDGET_KEY = "subagents";
const MAX_ROWS = 6;
const TICK_MS = 500;

/** One rendered row of the widget. */
export interface StatusRow {
	name: string;
	provider: string;
	elapsedMs: number;
	activity: string;
}

/** What the widget should show right now. */
export interface StatusSnapshot {
	/** Members that are starting or running, oldest first. */
	running: StatusRow[];
	/** Resident members that are not running. */
	idle: number;
}

/** `m:ss` for sub-hour durations, `h:mm:ss` beyond. */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const seconds = total % 60;
	const minutes = Math.floor(total / 60) % 60;
	const hours = Math.floor(total / 3600);
	const pad = (value: number) => String(value).padStart(2, "0");
	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/** Render the widget lines. Pure so it can be tested and previewed outside the TUI. */
export function renderStatusLines(
	snapshot: StatusSnapshot,
	theme: Pick<Theme, "fg" | "bold">,
	width: number,
	maxRows = MAX_ROWS,
): string[] {
	if (snapshot.running.length === 0) return [];
	const header = [`▌ subagents`, `${snapshot.running.length} running`];
	if (snapshot.idle > 0) header.push(`${snapshot.idle} idle`);
	const lines = [theme.fg("accent", header.join(" · "))];
	const shown = snapshot.running.slice(0, maxRows);
	for (const row of shown) {
		const elapsed = formatElapsed(row.elapsedMs);
		const fixed = row.name.length + row.provider.length + elapsed.length + 9;
		const budget = Math.max(16, width - fixed);
		const activity =
			row.activity.length > budget ? `${row.activity.slice(0, Math.max(8, budget - 1))}…` : row.activity;
		lines.push(
			`  ${theme.fg("accent", "●")} ${theme.bold(row.name)} ${theme.fg("dim", `· ${row.provider} · ${elapsed}`)} ${theme.fg("muted", activity)}`,
		);
	}
	const hidden = snapshot.running.length - shown.length;
	if (hidden > 0) {
		lines.push(theme.fg("dim", `  … +${hidden} more running · /agents shows the full tree`));
	}
	return lines;
}

/** Component backed by the live runtime snapshot. */
class StatusComponent implements Component {
	constructor(
		private readonly widget: SubagentStatusWidget,
		private readonly theme: Theme,
	) {}

	render(width: number): string[] {
		return renderStatusLines(this.widget.snapshot(), this.theme, width);
	}

	invalidate(): void {
		// The widget reads the runtime on every render, so there is no cached state.
	}
}

/** Mounts and clears the widget for one root session. */
export class SubagentStatusWidget {
	private mounted = false;
	private ticker?: ReturnType<typeof setInterval>;
	private tui?: TUI;
	private readonly offs: Array<() => void> = [];
	private disposed = false;

	constructor(
		private readonly runtime: SubagentRuntime,
		private readonly rootId: string,
		private readonly ctx: ExtensionContext,
	) {}

	/** Start observing lifecycle events; mounts the widget if work is already running. */
	start(): void {
		this.offs.push(this.runtime.on("subagent/start", () => this.sync()));
		this.offs.push(this.runtime.on("subagent/end", () => this.sync()));
		this.sync();
	}

	snapshot(): StatusSnapshot {
		const running = this.runtime.activeDescendants(this.rootId);
		const resident = this.runtime.residentDescendants(this.rootId);
		return {
			running: running.map((member: MemberRecord) => ({
				name: this.runtime.pathOf(member.sessionId) ?? member.name ?? member.sessionId,
				provider: member.provider,
				elapsedMs: Date.now() - (member.startedAt ?? Date.now()),
				activity: member.activity ?? (member.mode === "external" ? "external run" : "starting…"),
			})),
			idle: Math.max(0, resident.length - running.length),
		};
	}

	private sync(): void {
		if (this.disposed) return;
		const { running } = this.snapshot();
		if (running.length === 0) {
			this.unmount();
			return;
		}
		if (!this.mounted) {
			this.ctx.ui.setWidget(
				STATUS_WIDGET_KEY,
				(tui, theme) => {
					this.tui = tui;
					return new StatusComponent(this, theme);
				},
				{ placement: "belowEditor" },
			);
			this.mounted = true;
		}
		if (!this.ticker) {
			this.ticker = setInterval(() => this.tui?.requestRender(), TICK_MS);
		}
		this.tui?.requestRender();
	}

	private unmount(): void {
		if (this.ticker) {
			clearInterval(this.ticker);
			this.ticker = undefined;
		}
		if (this.mounted) {
			this.ctx.ui.setWidget(STATUS_WIDGET_KEY, undefined);
			this.mounted = false;
			this.tui = undefined;
		}
	}

	dispose(): void {
		this.disposed = true;
		for (const off of this.offs) off();
		this.offs.length = 0;
		this.unmount();
	}
}
