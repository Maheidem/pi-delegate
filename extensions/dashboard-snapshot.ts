/**
 * Dashboard snapshot — the `/delegate` home panel as pure data.
 *
 * Pi-free on purpose: every input is a value or a narrow reader passed in
 * `deps`, so the same code renders the real panel in pi AND headlessly
 * (unit tests, the HTML prototype). No timers, no process handles, no
 * `Date.now()` — the clock is injected so the live tail is deterministic.
 *
 * Contract: returns a `PanelSnapshot`; performs no writes.
 */
import type { PanelSnapshot, PanelSection, PanelRow } from "@maheidem/pi-panel-kit";
import { shortModel, formatTokens, formatCost, stateGlyph, progressBar, projectValueCell } from "@maheidem/pi-panel-kit";
import { formatDuration } from "./config.ts";
import { renderFeedEvents } from "./transcript-feed.ts";
import { toolsSummary } from "./tools-tree.ts";
import type { BackgroundLiveView } from "./background.ts";
import type { RunStreamUpdate } from "./types.ts";
import type { FeedEvent } from "./transcript-feed.ts";

/** The trust cell: no pin → "(parent)"; a pin → approved/declined. */
function trustWord(trust: boolean | undefined): string {
	if (trust === undefined) return "(parent)";
	return trust ? "approved" : "declined";
}

/** What the dashboard reads. Mirrors the application surface it used to close over. */
export interface DashboardDeps {
	app: {
		getStatus(activeTools: string[] | "degraded", projectRoot?: string): import("./types.ts").DelegateStatus;
		getActiveRunStream(): { update: RunStreamUpdate; events: readonly FeedEvent[]; queue: number; hardMs: number } | null;
		queuedRunCount(): number;
		queueLimit(): number;
		backgroundLimit(): number;
		backgroundRecentRuns(limit?: number): Array<{ runId: string; role: import("./types.ts").RoleName; description?: string; state: import("./types.ts").RunTerminalState; durationMs?: number }>;
		projectChildConfig(projectRoot: string): import("./types.ts").ChildConfig | undefined;
	};
	/** `pi.getActiveTools()` in the adapter; a plain array headlessly. */
	activeTools: string[] | "degraded";
	backgroundLiveViews(): BackgroundLiveView[];
	pendingQuestions(): Array<{ runId: string; topic: string; askedAt: string }>;
	/** `delegateVersion()` in the adapter. */
	version: string;
	/** Injected clock (ms) for the live feed tail. */
	now: number;
}

export function dashboardSnapshot(deps: DashboardDeps, projectRoot?: string): PanelSnapshot {
	const { app, activeTools, backgroundLiveViews, pendingQuestions, version, now } = deps;
	const s = app.getStatus(activeTools, projectRoot);
	const active = s.activeRun;
	const last = s.lastRun;
	const t = s.timeouts;
	const live = app.getActiveRunStream();
	const queued = app.queuedRunCount();

	const summaryLines: string[] = [];
	summaryLines.push(`Delegate v${version} · mode ${s.modeEnabled ? "strict (delegate-only)" : "normal"}`);
	if (active && live) {
		const phaseState = live.update.phase.startsWith("tool:") ? "running" : live.update.phase;
		const g = stateGlyph(phaseState);
		summaryLines.push(`Active   ${shortModel(live.update.model) || live.update.role} ${g.glyph} ${Math.round(live.update.elapsedMs / 1000)}s / ${formatDuration(live.hardMs)}`);
	} else if (active) {
		summaryLines.push(`Active   ${active.role} · ${active.runId.slice(-12)} · starting`);
	} else {
		summaryLines.push(`Idle     no active run`);
	}
	if (queued > 0) summaryLines.push(`Queue    ${queued} waiting (limit ${app.queueLimit()})`);
	if (last) {
		const g = stateGlyph(last.state);
		summaryLines.push(`Last     ${last.role} ${g.glyph} ${g.word}${last.durationMs != null ? ` in ${formatDuration(last.durationMs)}` : ""}`);
	}

	const sections: PanelSection[] = [];

	if (live) {
		const inflight = (live.update.openTools ?? []).slice(0, 3).join(", ");
		const frac = live.hardMs ? Math.min(1, live.update.elapsedMs / live.hardMs) : 0;
		const tail = renderFeedEvents([...live.events], { startMs: now - live.update.elapsedMs, maxChars: 96 }).slice(-3);
		const rows: PanelRow[] = [
			{ key: "live-phase", label: "Phase", value: `${live.update.phase}${live.update.model ? ` · ${shortModel(live.update.model)}` : ""}`, kind: "info", valueStyle: "accent" },
			{ key: "live-progress", label: "Progress", value: progressBar(frac, 24), kind: "info" },
			{ key: "live-tokens", label: "Tokens", value: `↑${formatTokens(live.update.usage?.input)} ↓${formatTokens(live.update.usage?.output)} · ${formatCost(live.update.usage?.cost)}`, kind: "info", valueStyle: "muted" },
			{ key: "live-inflight", label: "In flight", value: inflight || "—", kind: "info" },
		];
		tail.forEach((line, i) => rows.push({ key: `live-tail-${i}`, label: "", value: line, kind: "info", valueStyle: "muted" }));
		sections.push({ title: "Live", rows });
	}

	// R15: background runs section (live + recent terminal).
	{
		const bgLive = backgroundLiveViews();
		const bgRecent = app.backgroundRecentRuns(3);
		if (bgLive.length > 0 || bgRecent.length > 0) {
			const rows: PanelRow[] = [];
			for (const r of bgLive) {
				const g = r.phase ? stateGlyph(r.phase.startsWith("tool:") ? "running" : r.phase) : stateGlyph("starting");
				rows.push({
					key: `bg-${r.runId}`,
					label: `${g.glyph} ${r.role}`,
					value: `${r.description}${r.elapsedMs !== undefined ? ` · ${Math.round(r.elapsedMs / 1000)}s` : ""}${r.openTools?.length ? ` · ⏳ ${r.openTools.slice(0, 2).join(",")}` : ""}${r.detached ? " · branch inactive" : ""}`,
					kind: "info",
				});
				rows.push({
					key: `bg-send-${r.runId}`,
					label: `Send to ${r.runId.slice(-12)}…`,
					value: "steer the live child",
					kind: "action",
				});
			}
			for (const r of bgRecent) {
				const g = stateGlyph(r.state as never);
				rows.push({ key: `bg-last-${r.runId}`, label: `${g.glyph} last`, value: `${r.role} ${g.word}${r.durationMs != null ? ` · ${Math.round(r.durationMs / 1000)}s` : ""} · ${r.runId.slice(-12)}`, kind: "info", valueStyle: "muted" });
			}
			// R19: pending child questions are answerable from the panel.
			for (const q of pendingQuestions()) {
				rows.push({ key: `bg-answer-${q.runId}`, label: `? Answer ${q.runId.slice(-12)}`, value: `child blocked (${q.topic})`, kind: "action" });
			}
			rows.push({ key: "bg-slots", label: "Slots", value: `${bgLive.length}/${app.backgroundLimit()} active`, kind: "info", valueStyle: "muted" });
			sections.push({ title: "Background runs", rows });
		}
	}

	sections.push({
		title: "Actions",
		rows: [
			{ key: "run-general", label: "Run general task…", value: "", kind: "action" },
			{ key: "run-research", label: "Run research task…", value: "", kind: "action" },
			{ key: "peek", label: "Peek live / final detail", value: "", kind: "action", disabled: !active && !last },
			{ key: "cancel", label: "Cancel active run", value: "", kind: "action", disabled: !active },
			{ key: "resume", label: "Resume last run…", value: "", kind: "action", disabled: !last },
			{ key: "strict-toggle", label: s.modeEnabled ? "Disable strict mode" : "Enable strict mode", value: "", kind: "action" },
			{ key: "configure-advanced", label: "Configure advanced…", value: "›", kind: "action" },
			{ key: "doctor", label: "Doctor", value: "", kind: "action" },
			{ key: "paths", label: "Paths", value: "", kind: "action" },
		],
	});

	const child = projectRoot ? app.projectChildConfig(projectRoot) : undefined;
	sections.push({
		title: "Child (project pins)",
		rows: [
			{ key: "child-model", label: "Model", value: child?.model ?? "(inherited)", kind: "info" },
			{ key: "child-thinking", label: "Thinking", value: child?.thinking ?? "(inherited)", kind: "info" },
			// same short cell as the Advanced row: long MCP names overflow the panel frame if listed in full
			{ key: "child-tools", label: "Tools", value: toolsSummary(child?.tools), kind: "info" },
			{ key: "child-context", label: "Context", value: child?.context ?? "standard", kind: "info" },
			{ key: "child-trust", label: "Trust", value: trustWord(child?.trustProject), kind: "info" },
		],
	});

	sections.push({
		title: "Timeouts (base)",
		rows: [
			{ key: "cfg:user:hardTimeoutMs", label: "Hard · user-wide", value: formatDuration(t.userHardMs), rawValue: String(t.userHardMs), kind: "input", inputHint: "e.g. 30m / 2h / 1d — user config" },
			{ key: "cfg:user:inactivityTimeoutMs", label: "Idle · user-wide", value: formatDuration(t.userInactivityMs), rawValue: String(t.userInactivityMs), kind: "input", inputHint: "no-output watchdog; capped at ½ hard" },
			{ key: "cfg:project:hardTimeoutMs", label: "Hard · project", value: projectValueCell(t.projectHardMs, t.userHardMs), rawValue: t.projectHardMs !== undefined ? String(t.projectHardMs) : "", kind: "input", inputHint: `merges into ${t.projectPath ?? ".pi/delegate/config.json"}` },
			...(t.projectCorrupt
				? [{ key: "project-corrupt", label: "Project config", value: "corrupt — user values used", kind: "info" as const, valueStyle: "warning" as const }]
				: []),
		],
	});

	return {
		title: "Delegation",
		summaryLines,
		sections,
		shortcuts: [
			{ key: "r", label: "run", action: "run-general" },
			{ key: "p", label: "peek", action: "peek" },
			{ key: "x", label: "cancel", action: "cancel" },
			{ key: "c", label: "configure", action: "configure-advanced" },
			{ key: "d", label: "doctor", action: "doctor" },
			{ key: "s", label: "status", action: "status" },
		],
		detailLines: active
			? ["live refresh 1s · enter selects · peek / cancel in Actions"]
			: ["enter selects · edit a timeout, or run a task"],
	};
};
