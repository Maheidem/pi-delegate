/**
 * Fake application state for the prototype — the exact surface the dashboard
 * and the Advanced panel read. No pi process, no model, no config writes.
 *
 * Everything here is plain data so a journey is reproducible: the same keys
 * always produce the same screens.
 */
import { dashboardSnapshot } from "../extensions/dashboard-snapshot.ts";

// Ferramentas registradas na sessão do PAI — é desse conjunto que o filho pode
// receber. Nomes reais de extensões/MCP (mcp__<server>__<tool>) para o picker
// mostrar o caso que importa: muitas opções, impossível digitar de memória.
export const PARENT_TOOLS = [
	"read", "write", "edit", "bash", "grep", "find", "ls",
	"delegate", "delegate_status",
	"mcp__firecrawl__firecrawl_search", "mcp__firecrawl__firecrawl_scrape", "mcp__firecrawl__firecrawl_map",
	"mcp__reddit__search", "mcp__reddit__get_post", "mcp__reddit__get_comments",
	"mcp__nextcloud__nc_webdav_read_file", "mcp__nextcloud__nc_webdav_write_file",
	"mcp__browser_pessoal__open", "mcp__browser_pessoal__snapshot",
];

export const MODELS = [
	{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
	{ provider: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
	{ provider: "local-mac", id: "Qwen3.8-27B", name: "Qwen 3.8 27B" },
	{ provider: "zai", id: "glm-5-turbo", name: "GLM-5-Turbo" },
	{ provider: "zai", id: "glm-5.2", name: "GLM-5.2" },
	{ provider: "zai", id: "glm-5.3", name: "GLM-5.3" },
];

/**
 * A child that is "running" in the prototype — seeded with REAL activity lines
 * from this morning's research run (seed-feed.json), so the talk screen shows
 * what a child actually looks like while it works. Replies are canned but
 * honest about being canned: the prototype has no model.
 */
export function createFakeLiveRun() {
	const feed = JSON.parse((globalThis).__seedFeed ?? "[]");
	return {
		runId: "del_20261201T124902Z_675f5038",
		role: "research",
		model: "zai/glm-5-turbo",
		startedAt: Date.now(),
		feed: [...feed],
		turns: [], // { who, text, afterFeedIndex }
		draft: "",
		flash: undefined,
		cancelled: false,
	};
}

export function createFakeApp() {
	// ---- project child config (what the pickers write) ---------------------
	const project = { child: {} };

	const app = {
		getStatus(_tools, _projectRoot) {
			return {
				modeEnabled: false,
				activeTools: ["read", "bash", "grep"],
				activeRun: null,
				lastRun: null,
				defaultRole: "general",
				timeouts: { hardMs: 7_200_000, inactivityMs: 3_600_000, source: "user", userHardMs: 7_200_000, userInactivityMs: 3_600_000 },
			};
		},
		getActiveRunStream: () => null,
		queuedRunCount: () => 0,
		queueLimit: () => 3,
		backgroundLimit: () => 3,
		backgroundRecentRuns: () => [],
		projectChildConfig: () => (Object.keys(project.child).length ? { ...project.child } : undefined),

		// ---- Advanced panel (the knobs section is static data) ----------------
		panelConfig: () => ({ queueLimit: 3, stuckToolTimeoutMs: null, killGraceMs: 5_000, handoffGraceMs: 90_000, handoffEnforceTimeoutMs: 60_000, maxTaskBytes: 32_768, maxResultBytes: 51_200, updateThrottleMs: 100, defaultRole: "general", defaultExecution: "background", maxRuns: 50, maxRunAgeDays: 30, progressReports: { enabled: true } }),
		patchProjectChildConfig(_root, field, raw) {
			const v = (raw ?? "").trim();
			if (field === "context" && v && v !== "standard" && v !== "minimal") return `context must be "standard" or "minimal".`;
			if (field === "trustProject" && v && v !== "true" && v !== "false") return `trustProject must be "true" or "false".`;
			if (field === "tools") {
				const tools = v ? v.split(",").map((t) => t.trim()).filter(Boolean) : [];
				const bad = tools.find((t) => !/^[A-Za-z0-9_.:-]+$/.test(t));
				if (bad) return `tools: '${bad}' is not a valid tool name (letters, numbers, . _ - : only).`;
				if (tools.length) project.child.tools = tools; else delete project.child.tools;
				return null;
			}
			if (v === "") delete project.child[field];
			else if (field === "trustProject") project.child[field] = v === "true";
			else project.child[field] = v;
			return null;
		},
	};
	return { app, project };
}

export function dashboardDeps(app, version = "0.13.0") {
	return {
		app,
		activeTools: PARENT_TOOLS,
		backgroundLiveViews: () => [],
		pendingQuestions: () => [],
		version,
		now: 1_700_000_000_000,
	};
}

export { dashboardSnapshot };
