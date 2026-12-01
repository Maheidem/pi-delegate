/**
 * Journey player — drives the REAL components with REAL keys.
 *
 * One `Session` = one walk through the prototype. It owns whichever component
 * is on screen (dashboard · advanced · model picker · thinking picker · text
 * editor) and routes each key the way `extensions/index.ts` does:
 *
 *   dashboard ──c / enter on 'Configure advanced…'──▶ advanced
 *   advanced  ──enter on Child model ──▶ model picker ──(pick)──▶ advanced (same row)
 *   advanced  ──enter on Child thinking ──▶ thinking picker ──(pick)──▶ advanced
 *   advanced  ──enter on a text row ──▶ inline editor (the panel's own)
 *   esc anywhere goes back one level
 *
 * A "screen" in the prototype is therefore not a picture — it is the state of
 * the real component after a real key sequence.
 */
import { SettingsPanel } from "@maheidem/pi-panel-kit";
import { ModelPickerComponent, modelPickerOptions, INHERIT_VALUE, TYPE_VALUE } from "../extensions/ui/model-picker.ts";
import { dashboardSnapshot } from "../extensions/dashboard-snapshot.ts";
import { formatDuration } from "../extensions/config.ts";
import { MODELS, PARENT_TOOLS, dashboardDeps } from "./fake-app.mjs";

export const COLS = 100;
export const ROWS = 30;

export function createKeybindings() {
	// pi's defaults for the keys the panels use (tui.select.*), resolved the
	// same way pi resolves them: up/k, down/j, confirm=enter/space, cancel=esc.
	// pi's signature is matches(data, action) — the ACTION is the second argument.
	const BY_ACTION = {
		"tui.select.up": ["\x1b[A", "\x1bOA", "k"],
		"tui.select.down": ["\x1b[B", "\x1bOB", "j"],
		"tui.select.confirm": ["\r", "\n", " ", "\x1bOM"],
		"tui.select.cancel": ["\x1b", "\x1b[Z"],
	};
	const matches = (data, action) => (BY_ACTION[action] ?? []).includes(data);
	// matchesKey(data, "k") compares against a single KEY name (what pi-tui's keys.ts names them)
	const matchesKey = (data, key) => ({ up: "\x1b[A", down: "\x1b[B", k: "k", j: "j", space: " ", enter: "\r", escape: "\x1b", q: "q" }[key] ?? null) === data;
	return { matches, matchesKey, getKeys: (k) => ({ up: ["↑", "k"], down: ["↓", "j"], confirm: ["enter"], cancel: ["esc"] }[k] ?? []) };
}

export class Session {
	constructor({ theme, app }) {
		this.theme = theme;
		this.app = app;
		this.kb = createKeybindings();
		this.screen = "dashboard"; // dashboard | advanced | model-picker | thinking-picker
		this.advancedCursor = undefined; // row key the Advanced panel re-opens on
		this.flash = null; // last result message (e.g. "Child model: zai/glm-5.2")
		this.history = []; // { screen, key, label } — the path walked so far
		this.modelPicker = null;
		this.thinkingPicker = null;
		this.pendingText = null; // { field, title } when 'Type a model…' / a text row is being edited
		this.textValue = "";
		this.rebuild();
	}

	// ---- real components ---------------------------------------------------
	rebuild() {
		if (this.screen === "dashboard") {
			const deps = dashboardDeps(this.app);
			this.panel = new SettingsPanel({
				theme: this.theme,
				keybindings: this.kb,
				snapshot: () => dashboardSnapshot(deps, "/project"),
				apply: (_key, _raw) => null,
				activate: (key) => ({ kind: "close", action: key }),
				requestRender: () => {},
				done: (r) => this.onPanelDone(r),
			});
		} else if (this.screen === "advanced") {
			const child = this.app.projectChildConfig("/project");
			const c = this.app.panelConfig();
			const rows = [
				{ key: "cfg:user:queueLimit", label: "Queue limit", value: String(c.queueLimit), rawValue: String(c.queueLimit), kind: "input", inputHint: "concurrent calls that wait (1–10)" },
				{ key: "cfg:user:stuckToolTimeoutMs", label: "Stuck-tool watchdog", value: "hard (default)", rawValue: "", kind: "input", inputHint: "idle budget while a tool runs; leave hard blank to inherit" },
				{ key: "cfg:user:killGraceMs", label: "Kill grace", value: formatDuration(c.killGraceMs), rawValue: String(c.killGraceMs), kind: "input", inputHint: "SIGTERM→SIGKILL grace" },
				{ key: "cfg:user:handoffGraceMs", label: "Handoff grace", value: formatDuration(c.handoffGraceMs), rawValue: String(c.handoffGraceMs), kind: "input", inputHint: "wait for final handoff after a kill" },
				{ key: "cfg:user:handoffEnforceTimeoutMs", label: "Handoff enforce", value: formatDuration(c.handoffEnforceTimeoutMs), rawValue: String(c.handoffEnforceTimeoutMs), kind: "input", inputHint: "re-prompt until a schema handoff lands" },
				{ key: "cfg:user:maxTaskBytes", label: "Max task bytes", value: String(c.maxTaskBytes), rawValue: String(c.maxTaskBytes), kind: "input" },
				{ key: "cfg:user:maxResultBytes", label: "Max result bytes", value: String(c.maxResultBytes), rawValue: String(c.maxResultBytes), kind: "input" },
				{ key: "cfg:user:updateThrottleMs", label: "Update throttle", value: formatDuration(c.updateThrottleMs), rawValue: String(c.updateThrottleMs), kind: "input", inputHint: "live update cadence" },
				{ key: "info:defaultRole", label: "Default role", value: c.defaultRole, kind: "info" },
				{ key: "exec-default-toggle", label: "Execution default", value: c.defaultExecution, kind: "action" },
				{ key: "progress-toggle", label: "Progress reports", value: c.progressReports.enabled ? "on" : "off", kind: "action" },
				{ key: "info:retention", label: "Retention", value: `${c.maxRuns} runs · ${c.maxRunAgeDays}d`, kind: "info" },
			];
			const childRows = [
				{ key: "child-model-picker", label: "Child model", value: child?.model ?? "(inherited)", kind: "action" },
				{ key: "child-thinking-picker", label: "Child thinking", value: child?.thinking ?? "(inherited)", kind: "action" },
				{ key: "child-tools-picker", label: "Child tools", value: toolsSummary(child?.tools), kind: "action" },
				{ key: "cfg:child:context", label: "Child context", value: child?.context ?? "standard", rawValue: child?.context ?? "", kind: "input", inputHint: "standard | minimal — blank clears" },
				{ key: "cfg:child:trustProject", label: "Child project trust", value: child?.trustProject === undefined ? "(parent: approved)" : child.trustProject ? "approved" : "declined", rawValue: child?.trustProject === undefined ? "" : String(child.trustProject), kind: "input", inputHint: "true | false — blank clears" },
			];
			this.panel = new SettingsPanel({
				theme: this.theme,
				keybindings: this.kb,
				initialKey: this.advancedCursor,
				snapshot: () => ({
					title: "Advanced configuration",
					summaryLines: ["User-wide: ~/.pi/agent/delegate/config.json · Child: project overlay (.pi/delegate/config.json)", "Esc or any action returns to Delegation", ...(this.flash ? [this.flash] : [])],
					sections: [{ title: "Knobs", rows }, { title: "Child — project scope (.pi/delegate/config.json)", rows: childRows }],
				}),
				apply: (key, raw) => {
					const m = /^cfg:child:(context|trustProject)$/.exec(key);
					if (m) {
						const err = this.app.patchProjectChildConfig("/project", m[1], raw);
						if (!err) this.flash = `${keyLabel(childRows, key)}: ${raw || "(cleared)"}`;
						return err;
					}
					this.flash = "(user knobs are not editable in the prototype)";
					return null;
				},
				activate: (key) => {
					if (key === "child-model-picker" || key === "child-thinking-picker" || key === "child-tools-picker") return { kind: "close", action: key };
					if (key === "exec-default-toggle" || key === "progress-toggle") return { kind: "none" };
					return { kind: "close", action: "advanced-done" };
				},
				requestRender: () => {},
				done: (r) => this.onPanelDone(r),
			});
		}
	}

	// ---- the path logic (mirrors index.ts) --------------------------------
	onPanelDone(result) {
		const action = result?.action;
		if (this.screen === "dashboard") {
			if (action === "configure-advanced" || action === "c") {
				this.screen = "advanced";
				this.advancedCursor = undefined;
				this.flash = null;
			}
			// other dashboard actions (run, peek, doctor…) are outside this journey
		} else if (this.screen === "advanced") {
			if (action === "child-model-picker") {
				this.advancedCursor = "child-model-picker";
				this.screen = "model-picker";
				this.modelPicker = new ModelPickerComponent({ requestRender() {} }, modelPickerOptions(MODELS), this.app.projectChildConfig("/project")?.model, {
					theme: this.theme,
					onSelect: (v) => this.pickModel(v),
					onCancel: () => this.backToAdvanced(),
				});
			} else if (action === "child-tools-picker") {
				this.advancedCursor = "child-tools-picker";
				this.screen = "tools-picker";
				this.toolsPicker = new ToolsPicker(this.theme, PARENT_TOOLS, this.app.projectChildConfig("/project")?.tools, (tools) => this.pickTools(tools), () => this.backToAdvanced());
			} else if (action === "child-thinking-picker") {
				this.advancedCursor = "child-thinking-picker";
				this.screen = "thinking-picker";
				this.thinkingPicker = new ThinkingPicker(this.theme, this.app.projectChildConfig("/project")?.thinking, (v) => this.pickThinking(v), () => this.backToAdvanced());
			} else {
				this.screen = "dashboard";
				this.flash = null;
			}
		}
		this.rebuild();
	}

	pickModel(value) {
		if (value === TYPE_VALUE) {
			// free-text escape: the real flow opens ctx.ui.editor; here an inline prompt
			const typed = globalThis.__prototypeTypedModel ?? "";
			this.apply("Child model", "model", typed);
			return;
		}
		this.apply("Child model", "model", value === INHERIT_VALUE ? "" : value);
	}

	pickTools(tools) {
		// tools === undefined → "(role ceiling)": the project pin is cleared
		const err = this.app.patchProjectChildConfig("/project", "tools", tools === undefined ? "" : tools.join(", "));
		this.flash = err ? err : `Child tools: ${tools === undefined ? "(role ceiling)" : tools.length ? tools.join(", ") : "(none — handoff only)"}`;
		this.screen = "advanced";
		this.rebuild();
	}

	pickThinking(level) {
		this.apply("Child thinking", "thinking", level === INHERIT_VALUE ? "" : level);
	}

	apply(label, field, raw) {
		const err = this.app.patchProjectChildConfig("/project", field, raw);
		this.flash = err ? err : `${label}: ${raw || "(inherited)"}`;
		this.screen = "advanced";
		this.rebuild();
	}

	backToAdvanced() {
		this.screen = "advanced";
		this.rebuild();
	}

	// ---- keys --------------------------------------------------------------
	key(data, label) {
		this.history.push({ screen: this.screen, key: label ?? JSON.stringify(data) });
		if (this.screen === "model-picker") { this.modelPicker.handleInput(data); return; }
		if (this.screen === "thinking-picker") { this.thinkingPicker.handleInput(data); return; }
		if (this.screen === "tools-picker") { this.toolsPicker.handleInput(data); return; }
		this.panel.handleInput(data);
	}

	// ---- render ------------------------------------------------------------
	lines() {
		if (this.screen === "model-picker") return this.modelPicker.render(COLS);
		if (this.screen === "thinking-picker") return this.thinkingPicker.render(COLS);
		if (this.screen === "tools-picker") return this.toolsPicker.render(COLS);
		return this.panel.render(COLS);
	}
}

function toolsSummary(tools) {
	if (!tools) return "(role ceiling)";
	return tools.length === 0 ? "(none — handoff only)" : tools.length <= 3 ? tools.join(", ") : `${tools.slice(0, 2).join(", ")} +${tools.length - 2}`;
}

/**
 * Tools picker — MULTI-select (the model/thinking pickers are single-value, so
 * pi's SelectList does not fit). Same grid, same keys: ↑↓ move · space toggles ·
 * enter confirms the set · esc cancels · type to filter. "(role ceiling)" is the
 * first entry: choosing it CLEARS the project pin (the child gets the role's tools).
 * The child always keeps `handoff` (and `ask_parent` in background) — shown as a
 * fixed line, not a choice, because it is not one.
 */
/**
 * Build the tools tree from tool names — no configuration, the structure is
 * IN the names: `mcp__<server>__<tool>` groups by server, everything else is
 * "built-in". Three levels:
 *   top    · (role ceiling) · built-in · mcp (all servers) · mcp__firecrawl · mcp__reddit …
 *   middle · the tools of the chosen group
 *   leaf   · a single tool
 * Every group is selectable and means "all of my tools".
 */
export function buildToolsTree(all) {
	const servers = new Map(); // server → [tool]
	const builtin = [];
	for (const name of all) {
		const m = /^mcp__([a-z0-9]+(?:_[a-z0-9]+)*?)__(.+)$/.exec(name);
		if (m) {
			if (!servers.has(m[1])) servers.set(m[1], []);
			servers.get(m[1]).push(name);
		} else builtin.push(name);
	}
	const mcpGroups = [...servers.entries()].map(([server, tools]) => ({ kind: "group", id: `mcp__${server}`, label: `mcp__${server}`, tools }));
	const mcpAll = mcpGroups.length ? [{ kind: "group", id: "mcp", label: "mcp  (all servers)", tools: mcpGroups.flatMap((g) => g.tools) }] : [];
	const builtinGroup = builtin.length ? [{ kind: "group", id: "builtin", label: "built-in", tools: builtin }] : [];
	return { top: [...builtinGroup, ...mcpAll, ...mcpGroups] };
}

/**
 * Tools picker — MULTI-select, three levels (tree view).
 *
 *   top    groups: (role ceiling) · built-in · mcp (all) · one per MCP server
 *   middle the tools inside the group the cursor opened (→ enter)
 *
 * Keys: ↑↓ move · space toggles the row (a group = all its tools) · enter opens a
 * group / goes up from "↩" / confirms the set on a tool · esc one level up, then
 * cancel · typing searches TOOLS across the whole tree (groups hidden meanwhile).
 *
 * Marks: ✓ fully on · ◐ some of the group's tools on · blank off.
 * "(role ceiling)" on = nothing selected (no project pin; the child gets the role's tools).
 */
class ToolsPicker {
	constructor(theme, all, selected, onConfirm, onCancel) {
		this.theme = theme;
		this.tree = buildToolsTree(all);
		this.onConfirm = onConfirm;
		this.onCancel = onCancel;
		this.checked = new Set(selected ?? []);
		this.filter = "";
		this.path = []; // expanded group ids (one level deep): ["mcp__reddit"]
		const first = (selected ?? [])[0];
		this.index = 0;
		if (first) {
			const g = this.tree.top.find((x) => x.tools.includes(first));
			if (g) this.path = [g.id];
		}
	}
	group() { return this.path.length ? this.tree.top.find((g) => g.id === this.path[0]) : undefined; }
	options() {
		if (!this.path.length) {
			return [{ kind: "ceiling", id: "ceiling", label: "(role ceiling)  the role's tools · no project pin", tools: [] }, ...this.tree.top];
		}
		const g = this.group();
		const back = { kind: "back", id: "..", label: `↩ ${g.label}`, tools: g.tools };
		return [back, ...g.tools.map((t) => ({ kind: "tool", id: t, label: t, tools: [t] }))];
	}
	visible() {
		const f = this.filter.toLowerCase();
		if (!f) return this.options();
		return this.tree.top
			.flatMap((g) => g.tools)
			.filter((t) => t.toLowerCase().includes(f))
			.map((t) => ({ kind: "tool", id: t, label: t, tools: [t] }));
	}
	current() { return this.visible()[this.index]; }
	isOn(o) {
		if (o.kind === "ceiling") return this.checked.size === 0;
		return o.tools.length > 0 && o.tools.every((t) => this.checked.has(t));
	}
	isPartial(o) { return o.kind !== "ceiling" && !this.isOn(o) && o.tools.some((t) => this.checked.has(t)); }
	setGroup(o, on) { for (const t of o.tools) { if (on) this.checked.add(t); else this.checked.delete(t); } }
	/** Collapse to the top level, cursor on the group we came from (never on "(role ceiling)" by accident). */
	up() {
		const from = this.path[0];
		this.path = [];
		const i = this.options().findIndex((o) => o.id === from);
		this.index = i >= 0 ? i : 0;
	}
	handleInput(data) {
		const kb = createKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.path.length && !this.filter) this.up(); else this.onCancel();
			return;
		}
		if (data === "\x1b[Z") { if (this.path.length) this.up(); return; } // shift+tab collapses
		const v = this.visible();
		if (kb.matches(data, "tui.select.up")) this.index = (this.index - 1 + v.length) % v.length;
		else if (kb.matches(data, "tui.select.down")) this.index = (this.index + 1) % v.length;
		else if (data === " " || data === "x") {
			const c = this.current();
			if (!c) return;
			if (c.kind === "ceiling") this.checked.clear();
			else if (c.kind === "back") this.up();
			else this.setGroup(c, !this.isOn(c));
		} else if (kb.matches(data, "tui.select.confirm")) {
			const c = this.current();
			if (!c) return;
			if (c.kind === "back") return this.up();
			if (c.kind === "group" && !this.filter) { this.path = [c.id]; this.index = this.options().findIndex((o) => o.kind === "tool"); if (this.index < 0) this.index = 0; return; } // drill down → first tool
			if (c.kind === "ceiling") return this.onConfirm(undefined);
			return this.onConfirm([...this.checked]);
		} else if (data === "\x7f") this.filter = this.filter.slice(0, -1);
		else if (data.length === 1 && data >= " ") { this.filter += data; this.index = 0; }
	}
	render(width) {
		const t = this.theme;
		const v = this.visible();
		const n = this.checked.size;
		const out = [];
		const where = this.filter ? `  search: ${this.filter}` : this.path.length ? `  ${this.path[0]} ›` : "";
		out.push(t.fg("accent", `Child tools${where}`));
		out.push(t.fg("muted", `${n} selected · space toggles · enter opens a group / confirms · esc ${this.path.length ? "up" : "cancels"}`));
		out.push("");
		v.forEach((o, i) => {
			const cur = i === this.index;
			const mark = this.isPartial(o) ? t.fg("warning", "◐ ") : this.isOn(o) ? t.fg("success", "✓ ") : t.fg("muted", "  ");
			const label = o.kind === "group" ? `${o.label}${" ".repeat(Math.max(2, 22 - o.label.length))}${t.fg("muted", `${o.tools.length} tools`)}` : o.label;
			out.push((cur ? t.fg("accent", "→ ") : "  ") + mark + (cur ? t.fg("accent", label) : o.kind === "back" ? t.fg("muted", label) : label));
		});
		if (!v.length) out.push(t.fg("muted", "  (no match) — esc cancel · backspace to edit"));
		out.push("");
		out.push(t.fg("muted", "  always available to the child (not a choice): handoff · ask_parent (background)"));
		return out;
	}
}
function keyLabel(rows, key) {
	return rows.find((r) => r.key === key)?.label ?? key;
}

/**
 * Thinking picker — pi's `ThinkingSelectorComponent` is the real widget, but it
 * reaches for pi's global theme and keybindings at import time. For the
 * prototype we host the SAME structure (title · search · SelectList · hints)
 * with an injected theme, so it renders headlessly with true colours.
 * Marked as such in the UI: "same widget, injected theme".
 */
class ThinkingPicker {
	constructor(theme, current, onSelect, onCancel) {
		this.items = [INHERIT_VALUE, "off", "minimal", "low", "medium", "high", "xhigh", "max"];
		this.index = Math.max(0, this.items.indexOf(current ?? INHERIT_VALUE));
		this.theme = theme;
		this.onSelect = onSelect;
		this.onCancel = onCancel;
		this.filter = "";
	}
	handleInput(data) {
		const kb = createKeybindings();
		if (kb.matches(data, "tui.select.cancel")) return this.onCancel();
		if (kb.matches(data, "tui.select.up")) this.index = (this.index - 1 + this.items.length) % this.items.length;
		else if (kb.matches(data, "tui.select.down")) this.index = (this.index + 1) % this.items.length;
		else if (kb.matches(data, "tui.select.confirm")) return this.onSelect(this.items[this.index]);
		else if (data === "\x7f") this.filter = this.filter.slice(0, -1);
		else if (data.length === 1 && data >= " ") this.filter += data;
	}
	visible() {
		const f = this.filter.toLowerCase();
		return f ? this.items.filter((i) => i.includes(f)) : this.items;
	}
	render(width) {
		const t = this.theme;
		const vis = this.visible();
		const sel = vis.indexOf(this.items[this.index]);
		const out = [];
		out.push(t.fg("accent", `Thinking Level${this.filter ? `  (filter: ${this.filter})` : ""}`));
		out.push("");
		vis.forEach((item, i) => {
			const cur = i === sel;
			const label = item === INHERIT_VALUE ? "(inherited)" : item;
			const desc = item === INHERIT_VALUE ? "follow the parent's thinking" : DESCS[item];
			out.push(`${cur ? t.fg("accent", "→ ✓ " + label) : "  " + label}${" ".repeat(Math.max(1, 18 - label.length - (cur ? 4 : 2)))}${t.fg("muted", desc)}`);
		});
		out.push("");
		out.push(t.fg("muted", "  ↑/↓ move · enter select · esc cancel · type to filter"));
		return out;
	}
}
const DESCS = { off: "No reasoning", minimal: "Very brief reasoning (~1k tokens)", low: "Light reasoning (~2k tokens)", medium: "Moderate reasoning (~8k tokens)", high: "Deep reasoning (~16k tokens)", xhigh: "Extra-high reasoning (~32k tokens)", max: "Maximum reasoning" };

export { INHERIT_VALUE, TYPE_VALUE };
