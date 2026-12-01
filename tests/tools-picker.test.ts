/**
 * Tools picker (three-level tree) + choice picker — the behaviours agreed in
 * the prototype, as executable spec. Headless: theme and keybindings injected.
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import { ToolsPickerComponent } from "../extensions/ui/tools-picker.ts";
import { ChoicePickerComponent, DEFAULT_CHOICE } from "../extensions/ui/choice-picker.ts";
import { buildToolsTree, groupMark, toolsSummary } from "../extensions/tools-tree.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as Theme;
const kb = {
	matches: (data: string, action: string) =>
		({ "tui.select.up": ["\x1b[A"], "tui.select.down": ["\x1b[B"], "tui.select.confirm": ["\r"], "tui.select.cancel": ["\x1b"] }[action] ?? []).includes(data),
	matchesKey: () => false,
	getKeys: () => [],
} as never;

const ALL = ["read", "bash", "grep", "mcp__firecrawl__firecrawl_search", "mcp__firecrawl__firecrawl_scrape", "mcp__reddit__search", "mcp__reddit__get_post", "mcp__browser_pessoal__open"];
const text = (c: { render(w: number): string[] }) => c.render(100).join("\n");

function toolsHost(events: string[]) {
	return { theme, keybindings: kb, onConfirm: (t: string[] | undefined) => events.push(`confirm:${t === undefined ? "ceiling" : t.join(",")}`), onCancel: () => events.push("cancel") };
}

// ── tools tree (pure) ───────────────────────────────────────────────────────
test("tools-tree: groups by server from the names; multi-underscore servers stay whole", () => {
	const tree = buildToolsTree(ALL);
	assert.deepEqual(tree.top.map((g) => g.id), ["builtin", "mcp", "mcp__firecrawl", "mcp__reddit", "mcp__browser_pessoal"]);
	assert.deepEqual(tree.top.find((g) => g.id === "mcp__browser_pessoal")!.tools, ["mcp__browser_pessoal__open"]);
	assert.equal(tree.top.find((g) => g.id === "mcp")!.tools.length, 5, "mcp (all) spans every server");
	assert.deepEqual(buildToolsTree(["read"]).top.map((g) => g.id), ["builtin"], "no MCP → no mcp groups");
	assert.deepEqual(buildToolsTree([]).top, []);
});

test("tools-tree: groupMark on/partial/off; a half-checked 'mcp (all)' is partial", () => {
	const on = new Set(["mcp__firecrawl__firecrawl_search", "mcp__firecrawl__firecrawl_scrape"]);
	assert.equal(groupMark(["a", "b"], new Set(["a", "b"])), "on");
	assert.equal(groupMark(["a", "b"], new Set(["a"])), "partial");
	assert.equal(groupMark(["a", "b"], new Set()), "off");
	assert.equal(groupMark([], new Set()), "off");
	assert.equal(groupMark(["a", "b"], new Set(["b"])), "partial", "order must not matter: unchecked-then-checked is partial too");
	const tree = buildToolsTree(ALL);
	assert.equal(groupMark(tree.top.find((g) => g.id === "mcp__firecrawl")!.tools, on), "on");
	assert.equal(groupMark(tree.top.find((g) => g.id === "mcp")!.tools, on), "partial");
	assert.equal(groupMark(tree.top.find((g) => g.id === "mcp__reddit")!.tools, on), "off");
});

test("tools-tree: toolsSummary cell text", () => {
	assert.equal(toolsSummary(undefined), "(role ceiling)");
	assert.equal(toolsSummary([]), "(none — handoff only)");
	assert.equal(toolsSummary(["a", "b"]), "a, b");
	assert.equal(toolsSummary(["a", "b", "c", "d"]), "a, b +2");
});

// ── tools picker (component) ────────────────────────────────────────────────
test("tools picker: top level shows groups, not tools; ceiling is on when nothing is checked", () => {
	const p = new ToolsPickerComponent({} as never, ALL, undefined, toolsHost([]));
	const out = text(p);
	assert.match(out, /built-in\s+3 tools/);
	assert.match(out, /mcp \(all servers\)\s+5 tools/);
	assert.match(out, /mcp__firecrawl\s+2 tools/);
	assert.doesNotMatch(out, /\smcp__reddit__search/, "tools are not listed at the top level");
	assert.match(out, /✓ \(role ceiling\)/);
});

test("tools picker: space on 'mcp (all servers)' checks every MCP tool; every server shows ✓", () => {
	const ev: string[] = [];
	const p = new ToolsPickerComponent({} as never, ALL, undefined, toolsHost(ev));
	p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); // → mcp (all servers)  [ceiling, builtin, mcp]
	p.handleInput(" ");
	const out = text(p);
	assert.match(out, /✓ mcp \(all servers\)/);
	assert.match(out, /✓ mcp__firecrawl/);
	assert.match(out, /✓ mcp__reddit/);
	assert.match(out, /✓ mcp__browser_pessoal/);
	assert.match(out, /5 selected/);
});

test("tools picker: drill-down lands on the FIRST tool; unchecking it makes the group and 'mcp (all)' ◐", () => {
	const ev: string[] = [];
	const p = new ToolsPickerComponent({} as never, ALL, undefined, toolsHost(ev));
	p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput(" "); // mcp (all) ✓
	p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput("\r"); // → mcp__reddit, enter
	let out = text(p);
	assert.match(out, /mcp__reddit ›/);
	assert.match(out, /→\s*✓ mcp__reddit__search/, "cursor on the first TOOL, not on ↩");
	p.handleInput(" "); // uncheck search
	out = text(p);
	assert.match(out, /◐ ↩ mcp__reddit/, "the ↩ row carries the group's partial mark");
	assert.doesNotMatch(out, /→\s*✓ mcp__reddit__search/);
	p.handleInput("\x1b"); // esc → up
	out = text(p);
	assert.match(out, /◐ mcp \(all servers\)/, "partial propagates up to 'mcp (all)'");
	assert.match(out, /◐ mcp__reddit/);
	assert.match(out, /✓ mcp__firecrawl/, "untouched servers stay on");
});

test("tools picker: esc from a group returns the cursor to THAT group, never to (role ceiling)", () => {
	const ev: string[] = [];
	const p = new ToolsPickerComponent({} as never, ALL, undefined, toolsHost(ev));
	p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput("\r"); // → mcp__reddit
	assert.match(text(p), /mcp__reddit ›/);
	p.handleInput("\x1b");
	const out = text(p);
	assert.match(out, /→\s*mcp__reddit\s+2 tools/, "cursor back on the originating group");
	assert.doesNotMatch(out, /→ ✓ \(role ceiling\)/);
});

test("tools picker: enter on a tool confirms the checked set", () => {
	const ev: string[] = [];
	const p = new ToolsPickerComponent({} as never, ALL, ["read", "mcp__reddit__search"], toolsHost(ev));
	p.handleInput("\r"); // opened inside builtin (first checked = read), cursor on 'read'
	assert.deepEqual(ev, ["confirm:read,mcp__reddit__search"]);
});

test("tools picker: enter on (role ceiling) confirms 'ceiling' (clear the pin)", () => {
	const ev: string[] = [];
	const p = new ToolsPickerComponent({} as never, ALL, undefined, toolsHost(ev));
	p.handleInput("\r"); // cursor starts on the ceiling row
	assert.deepEqual(ev, ["confirm:ceiling"]);
});

test("tools picker: esc at the top level cancels; esc inside a group only goes up", () => {
	const ev: string[] = [];
	const p = new ToolsPickerComponent({} as never, ALL, undefined, toolsHost(ev));
	p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput("\r"); // inside mcp__firecrawl
	p.handleInput("\x1b"); // up
	assert.deepEqual(ev, [], "esc inside a group does NOT cancel");
	p.handleInput("\x1b"); // at the top now → cancel
	assert.deepEqual(ev, ["cancel"]);
});

test("tools picker: typing searches TOOLS across the tree; groups are hidden; backspace restores", () => {
	const p = new ToolsPickerComponent({} as never, ALL, undefined, toolsHost([]));
	for (const ch of "fire") p.handleInput(ch);
	let out = text(p);
	assert.match(out, /search: fire/);
	assert.match(out, /mcp__firecrawl__firecrawl_search/);
	assert.doesNotMatch(out, /mcp__reddit/);
	assert.doesNotMatch(out, /built-in/, "no groups while filtering");
	p.handleInput("\x7f"); p.handleInput("\x7f"); p.handleInput("\x7f"); p.handleInput("\x7f");
	out = text(p);
	assert.match(out, /built-in\s+3 tools/);
});

test("tools picker: checked state is offered to confirm only via enter; reopen lands inside the group of the first checked tool", () => {
	const ev: string[] = [];
	const p = new ToolsPickerComponent({} as never, ALL, ["mcp__reddit__get_post", "read"], toolsHost(ev));
	assert.match(text(p), /mcp__reddit ›/, "opened inside the group of the first checked tool");
	assert.match(text(p), /→\s*✓ mcp__reddit__get_post/, "cursor on the first CHECKED tool in that group");
	p.handleInput("\r");
	assert.deepEqual(ev, ["confirm:mcp__reddit__get_post,read"]);
});

// ── choice picker (context / trust) ─────────────────────────────────────────
const CONTEXT = { title: "Child context", defaultLabel: "standard", defaultDesc: "default · skills, templates, themes", choices: [{ value: "minimal", desc: "none of them" }] };
const TRUST = { title: "Child project trust", defaultLabel: "(parent)", defaultDesc: "default · same as your session", choices: [{ value: "true", label: "approved", desc: "trust" }, { value: "false", label: "declined", desc: "do not trust" }] };

function choiceHost(events: string[]) {
	return { theme, keybindings: kb, onSelect: (v: string) => events.push(`select:${v === DEFAULT_CHOICE ? "default" : v}`), onCancel: () => events.push("cancel") };
}

test("choice picker: context lists 'standard' ONCE (it is the default) plus minimal; default clears", () => {
	const ev: string[] = [];
	const p = new ChoicePickerComponent({} as never, CONTEXT, undefined, choiceHost(ev));
	const out = text(p);
	assert.equal((out.match(/standard/g) ?? []).length, 1, "no duplicate 'standard' row");
	assert.match(out, /→\s+standard/, "cursor on the default row when nothing is pinned");
	p.handleInput("\x1b[B"); p.handleInput("\r");
	assert.deepEqual(ev, ["select:minimal"]);
	const q = new ChoicePickerComponent({} as never, CONTEXT, "minimal", choiceHost(ev));
	assert.match(text(q), /→ ✓ minimal/, "with a pin, the cursor opens on it and ✓ marks the current value");
	q.handleInput("\r"); // → confirms it
	assert.equal(ev.at(-1), "select:minimal");
	q.handleInput("\x1b[A"); q.handleInput("\r"); // ↑ to the default row
	assert.equal(ev.at(-1), "select:default");
});

test("choice picker: trust shows approved/declined, stores true/false; (parent) clears", () => {
	const ev: string[] = [];
	let p = new ChoicePickerComponent({} as never, TRUST, undefined, choiceHost(ev));
	const out = text(p);
	assert.match(out, /\(parent\)/);
	assert.match(out, /approved/);
	assert.match(out, /declined/);
	assert.doesNotMatch(out, /\btrue\b|\bfalse\b/, "words, not booleans, on screen");
	p.handleInput("\x1b[B"); p.handleInput("\x1b[B"); p.handleInput("\r");
	assert.deepEqual(ev, ["select:false"]);
	p = new ChoicePickerComponent({} as never, TRUST, false, choiceHost(ev));
	assert.match(text(p), /→ ✓ declined/, "reopen lands on the current value");
	p.handleInput("\x1b[A"); p.handleInput("\x1b[A"); p.handleInput("\r"); // wrap: declined → approved → (parent)
	assert.equal(ev.at(-1), "select:default");
	p.handleInput("\x1b");
	assert.equal(ev.at(-1), "cancel");
});
