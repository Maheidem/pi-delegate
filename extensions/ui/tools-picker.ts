/**
 * Tools picker — MULTI-select over the tools tree, three levels.
 *
 *   top     (role ceiling) · built-in · mcp (all servers) · one group per server
 *   middle  ↩ back · the tools of the group the cursor opened
 *
 * Keys   ↑↓ move · space toggles the row (a group = ALL its tools) · enter opens a
 *        group / goes up from ↩ / confirms the set on a tool · esc one level up,
 *        then cancel · typing searches TOOLS across the tree (groups hidden meanwhile).
 * Marks  ✓ fully on · ◐ some of the group's tools on · blank off.
 *        "(role ceiling)" on = nothing selected → no project pin (the child gets
 *        the role's tools).
 *
 * Same host contract as the model picker (theme injected → testable headless).
 */
import { buildToolsTree, groupMark, specificGroupOfTool, type ToolsGroup } from "../tools-tree.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Focusable, type TUI, type KeybindingsManager } from "@earendil-works/pi-tui";
import { Container } from "@earendil-works/pi-tui";

export interface ToolsPickerHost {
	theme: Theme;
	/** pi's keybindings, injected by the adapter (the same object the panels get) — testable headless. */
	keybindings: KeybindingsManager;
	/** Called with the confirmed set, or `undefined` for "(role ceiling)" (clear the pin). */
	onConfirm: (tools: string[] | undefined) => void;
	onCancel: () => void;
}

type Row =
	| { kind: "ceiling"; id: "ceiling"; tools: string[] }
	| (ToolsGroup & { kind: "group" })
	| { kind: "back"; id: ".."; label: string; tools: string[] }
	| { kind: "tool"; id: string; label: string; tools: string[] };

export class ToolsPickerComponent extends Container implements Focusable {
	readonly capturesViewportInput = true;
	private _focused = false;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly tree: ReturnType<typeof buildToolsTree>;
	private readonly host: ToolsPickerHost;
	private readonly checked = new Set<string>();
	private filter = "";
	/** Expanded group id (one level deep). Empty = top level. */
	private path: string[] = [];
	private index = 0;

	constructor(_tui: TUI, allTools: readonly string[], selected: readonly string[] | undefined, host: ToolsPickerHost) {
		super();
		this.theme = host.theme;
		this.keybindings = host.keybindings;
		this.host = host;
		this.tree = buildToolsTree(allTools);
		for (const t of selected ?? []) this.checked.add(t);
		// reopen inside the most specific group of the first checked tool (its server, not 'mcp (all)')
		const first = (selected ?? [])[0];
		if (first) {
			const g = specificGroupOfTool(this.tree, first);
			if (g) this.path = [g.id];
		}
		this.index = this.initialIndex();
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
	}

	// ---- rows -----------------------------------------------------------------
	private initialIndex(): number {
		const rows = this.options();
		const i = rows.findIndex((r) => r.kind === "tool" && this.checked.has(r.id));
		return i >= 0 ? i : 0;
	}
	private options(): Row[] {
		if (this.filter) {
			const f = this.filter.toLowerCase();
			return this.tree.top
				.flatMap((g) => g.tools)
				.filter((t) => t.toLowerCase().includes(f))
				.map((t) => ({ kind: "tool" as const, id: t, label: t, tools: [t] }));
		}
		if (!this.path.length) {
			return [{ kind: "ceiling", id: "ceiling", tools: [] }, ...this.tree.top];
		}
		const g = this.tree.top.find((x) => x.id === this.path[0]);
		if (!g) return [{ kind: "ceiling", id: "ceiling", tools: [] }, ...this.tree.top];
		const back: Row = { kind: "back", id: "..", label: `↩ ${g.label}`, tools: g.tools };
		return [back, ...g.tools.map((t): Row => ({ kind: "tool", id: t, label: t, tools: [t] }))];
	}
	private current(): Row | undefined {
		return this.options()[this.index];
	}
	private markOf(r: Row): "on" | "partial" | "off" {
		if (r.kind === "ceiling") return this.checked.size === 0 ? "on" : "off";
		return groupMark(r.tools, this.checked); // groups, the ↩ row (its group's tools) and tools
	}
	private setRow(r: Row, on: boolean): void {
		for (const t of r.tools) {
			if (on) this.checked.add(t);
			else this.checked.delete(t);
		}
	}
	/** Collapse to the top, cursor on the group we came from — never on "(role ceiling)". */
	private up(): void {
		const from = this.path[0];
		this.path = [];
		this.filter = "";
		const i = this.options().findIndex((o) => o.id === from);
		this.index = i >= 0 ? i : 0;
	}

	// ---- input ----------------------------------------------------------------
	handleInput(data: string): void {
		const kb = this.keybindings;
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.path.length && !this.filter) this.up();
			else this.host.onCancel();
			return;
		}
		const rows = this.options();
		const n = Math.max(1, rows.length);
		if (kb.matches(data, "tui.select.up")) this.index = (this.index - 1 + n) % n;
		else if (kb.matches(data, "tui.select.down")) this.index = (this.index + 1) % n;
		else if (data === " " || data === "x") {
			const r = this.current();
			if (!r) return;
			if (r.kind === "ceiling") this.checked.clear();
			else if (r.kind === "back") this.up();
			else this.setRow(r, this.markOf(r) !== "on");
		} else if (kb.matches(data, "tui.select.confirm")) {
			const r = this.current();
			if (!r) return;
			if (r.kind === "back") return this.up();
			if (r.kind === "group" && !this.filter) {
				this.path = [r.id];
				this.index = this.options().findIndex((o) => o.kind === "tool");
				if (this.index < 0) this.index = 0;
				return;
			}
			if (r.kind === "ceiling") return this.host.onConfirm(undefined);
			return this.host.onConfirm([...this.checked]);
		} else if (data === "\x7f" || data === "\b") {
			this.filter = this.filter.slice(0, -1);
			this.index = 0;
		} else if (data.length === 1 && data >= " " && data !== "\x7f") {
			this.filter += data;
			this.index = 0;
		}
	}

	// ---- render ---------------------------------------------------------------
	render(_width: number): string[] {
		const t = this.theme;
		const rows = this.options();
		const out: string[] = [];
		const where = this.filter ? `  search: ${this.filter}` : this.path.length ? `  ${this.path[0]} ›` : "";
		out.push(t.fg("accent", `Child tools${where}`));
		out.push(t.fg("muted", `${this.checked.size} selected · space toggles · enter opens a group / confirms · esc ${this.path.length ? "up" : "cancels"}`));
		out.push("");
		const nameW = Math.min(40, Math.max(10, ...rows.map((r) => (r.kind === "group" ? r.label.length : 0))));
		rows.forEach((r, i) => {
			const cur = i === this.index;
			const m = this.markOf(r);
			const mark = m === "partial" ? t.fg("warning", "◐ ") : m === "on" ? t.fg("success", "✓ ") : t.fg("muted", "  ");
			let label: string;
			if (r.kind === "group") label = `${r.label.padEnd(nameW)}${t.fg("muted", `  ${r.tools.length} tools`)}`;
			else label = r.kind === "ceiling" ? "(role ceiling)  the role's tools · no project pin" : r.label;
			const body = cur ? t.fg("accent", label) : r.kind === "back" || r.kind === "ceiling" ? t.fg("muted", label) : label;
			out.push((cur ? t.fg("accent", "→ ") : "  ") + mark + body);
		});
		if (!rows.length) out.push(t.fg("muted", "  (no match) — esc cancel · backspace to edit"));
		out.push("");
		out.push(t.fg("muted", "  always available to the child (not a choice): handoff · ask_parent (background)"));
		return out;
	}
	invalidate(): void {
		// nothing cached to invalidate; the rows are rebuilt on every render
	}
}

/** Re-export for callers that need the summary cell. */
export { toolsSummary } from "../tools-tree.ts";
