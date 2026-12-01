/**
 * Dashboard snapshot — rendered headlessly from fake state through the REAL
 * SettingsPanel. This is the render the HTML prototype uses, and the first
 * unit test the dashboard has ever had (it was a closure in index.ts).
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import { dashboardSnapshot, type DashboardDeps } from "../extensions/dashboard-snapshot.ts";
import { SettingsPanel } from "@maheidem/pi-panel-kit";
import type { Theme } from "@earendil-works/pi-coding-agent";

const identityTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as Theme;
const noKeys = { matches: () => false, matchesKey: () => false, getKeys: () => [] } as never;

function fakeDeps(over: Partial<DashboardDeps["app"]> & { status?: Partial<import("../extensions/types.ts").DelegateStatus> } = {}): DashboardDeps {
	const status = {
		modeEnabled: false,
		activeTools: ["read", "bash"],
		activeRun: null,
		lastRun: null,
		defaultRole: "general",
		timeouts: { hardMs: 7_200_000, inactivityTimeoutMs: 3_600_000, source: "user", userHardMs: 7_200_000, userInactivityMs: 3_600_000 },
		...over.status,
	};
	return {
		app: {
			getStatus: () => status as never,
			getActiveRunStream: () => null,
			queuedRunCount: () => 0,
			queueLimit: () => 3,
			backgroundLimit: () => 3,
			backgroundRecentRuns: () => [],
			projectChildConfig: () => undefined,
			...over,
		},
		activeTools: ["read", "bash"],
		backgroundLiveViews: () => [],
		pendingQuestions: () => [],
		version: "0.13.0",
		now: 1_000_000,
	};
}

function render(deps: DashboardDeps, width = 100, projectRoot = "/p"): string {
	const snap = dashboardSnapshot(deps, projectRoot);
	const panel = new SettingsPanel({ theme: identityTheme, keybindings: noKeys, snapshot: () => snap, apply: () => null, activate: () => ({ kind: "none" }), requestRender: () => {}, done: () => {} });
	return panel.render(width).join("\n");
}

test("dashboard: idle, no pins — the sections the owner walks, in order", () => {
	const snap = dashboardSnapshot(fakeDeps(), "/p");
	assert.equal(snap.title, "Delegation");
	assert.deepEqual(snap.summaryLines, ["Delegate v0.13.0 · mode normal", "Idle     no active run"]);
	assert.deepEqual(snap.sections.map((s) => s.title), ["Actions", "Child (project pins)", "Timeouts (base)"]);
	const child = snap.sections.find((s) => s.title === "Child (project pins)")!;
	assert.deepEqual(child.rows.map((r) => r.value), ["(inherited)", "(inherited)", "(role ceiling)", "standard", "(parent)"]);
	assert.ok(child.rows.every((r) => r.kind === "info"), "dashboard child rows are read-only (the picker lives in Advanced)");
});

test("dashboard: project pins show on the Child section", () => {
	const deps = fakeDeps({ projectChildConfig: () => ({ model: "zai/glm-5.2", thinking: "high", tools: ["read"], context: "minimal", trustProject: false }) });
	const child = dashboardSnapshot(deps, "/p").sections.find((s) => s.title === "Child (project pins)")!;
	assert.deepEqual(child.rows.map((r) => r.value), ["zai/glm-5.2", "high", "read", "minimal", "declined"]);
	// long MCP allowlists use the short "+n" cell — the full list overflowed the panel frame (found in the live capture)
	const many = ["mcp__browser_pessoal__click", "mcp__browser_pessoal__dialog", "mcp__browser_pessoal__drag", "mcp__browser_pessoal__eval_js", "mcp__browser_pessoal__fill"];
	const d2 = fakeDeps({ projectChildConfig: () => ({ tools: many }) });
	assert.equal(dashboardSnapshot(d2, "/p").sections.find((s) => s.title === "Child (project pins)")!.rows.find((r) => r.key === "child-tools")!.value, "mcp__browser_pessoal__click, mcp__browser_pessoal__dialog +3");
});

test("dashboard: configure-advanced is an action; 'c' is its shortcut; disabled rows follow run state", () => {
	const snap = dashboardSnapshot(fakeDeps(), "/p");
	const actions = snap.sections.find((s) => s.title === "Actions")!;
	assert.ok(actions.rows.some((r) => r.key === "configure-advanced" && r.kind === "action"));
	assert.ok(snap.shortcuts?.some((s) => s.key === "c" && s.action === "configure-advanced"));
	assert.equal(actions.rows.find((r) => r.key === "cancel")?.disabled, true, "cancel disabled with no active run");
	assert.equal(actions.rows.find((r) => r.key === "peek")?.disabled, true, "peek disabled with no run at all");
});

test("dashboard: live run section renders with the injected clock (deterministic)", () => {
	const deps = fakeDeps({
		status: { activeRun: { runId: "del_abcdefgh1234", role: "research", startedAt: "t" } },
	});
	deps.app.getActiveRunStream = () => ({
		update: { role: "research", phase: "tool:grep", elapsedMs: 144_000, model: "zai/glm-5-turbo", openTools: ["grep"], usage: { input: 40, output: 12 } } as never,
		events: [{ seq: 1, atMs: 1_000_000 - 5_000, kind: "tool_start", text: "▶ grep /x" }] as never,
		queue: 0,
		hardMs: 7_200_000,
	});
	const snap = dashboardSnapshot(deps, "/p");
	assert.equal(snap.sections[0]!.title, "Live");
	assert.match(snap.sections[0]!.rows[0]!.value, /tool:grep · glm-5-turbo/);
	assert.match(snap.summaryLines?.[1] ?? "", /Active\s+glm-5-turbo/);
	const out = render(deps);
	assert.match(out, /Delegation/);
	assert.match(out, /tool:grep/);
});

test("dashboard: background runs section with steer + answer rows", () => {
	const deps = fakeDeps({ backgroundRecentRuns: () => [{ runId: "del_20261201T113053Z_b9149355", role: "research", state: "failed", durationMs: 0 }] });
	deps.backgroundLiveViews = () => [{ runId: "del_20261201T124902Z_675f5038", role: "research", description: "What is the best", phase: "tool:read", elapsedMs: 177_000, openTools: ["read"] }];
	deps.pendingQuestions = () => [{ runId: "del_20261201T124902Z_675f5038", topic: "choice", askedAt: "t" }];
	const bg = dashboardSnapshot(deps, "/p").sections.find((s) => s.title === "Background runs")!;
	assert.deepEqual(bg.rows.map((r) => r.key), ["bg-del_20261201T124902Z_675f5038", "bg-send-del_20261201T124902Z_675f5038", "bg-last-del_20261201T113053Z_b9149355", "bg-answer-del_20261201T124902Z_675f5038", "bg-slots"]);
	assert.equal(bg.rows[1]!.kind, "action", "steer is an action row");
});

test("dashboard: strict mode and a corrupt project file are shown honestly", () => {
	const deps = fakeDeps({ status: { modeEnabled: true, timeouts: { hardMs: 1, inactivityMs: 1, source: "user", userHardMs: 1, userInactivityMs: 1, projectCorrupt: true } as never } });
	const snap = dashboardSnapshot(deps, "/p");
	assert.match(snap.summaryLines?.[0] ?? "", /strict \(delegate-only\)/);
	const t = snap.sections.find((s) => s.title === "Timeouts (base)")!;
	assert.ok(t.rows.some((r) => r.key === "project-corrupt" && r.valueStyle === "warning"));
	assert.ok(snap.sections.find((s) => s.title === "Actions")!.rows.some((r) => r.label === "Disable strict mode"));
});
