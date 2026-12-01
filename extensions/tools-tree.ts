/**
 * Tools tree — the hierarchy of a tools allowlist, read from the names.
 *
 * No configuration: the structure is IN the tool names. MCP tools register as
 * `mcp__<server>__<tool>`, so they group by server; everything else is built-in.
 * Three levels in the picker:
 *
 *   top     (role ceiling) · built-in · mcp (all servers) · one group per server
 *   middle  the tools inside the group the cursor opened
 *
 * Every group is selectable and means "all of my tools". Pi-free: pure data.
 */

export interface ToolsGroup {
	kind: "group";
	id: string;
	label: string;
	tools: string[];
}

export interface ToolsTree {
	/** Top-level groups in display order: built-in, then mcp (all), then one per server. */
	top: ToolsGroup[];
}

/** `mcp__<server>__<tool>`; the server may contain underscores (`browser_pessoal`). */
const MCP_NAME = /^mcp__([a-z0-9]+(?:_[a-z0-9]+)*?)__(.+)$/i;

/**
 * Build the tree from the full list of tool names the parent registers.
 * Order is stable (first-seen); a server with a single tool still gets a group.
 */
export function buildToolsTree(all: readonly string[]): ToolsTree {
	const servers = new Map<string, string[]>();
	const builtin: string[] = [];
	for (const name of all) {
		const m = MCP_NAME.exec(name);
		if (m) {
			const list = servers.get(m[1] ?? ""); // m[1] is the server name (the regex has that group)
			if (list) list.push(name);
			else servers.set(m[1] ?? "", [name]);
		} else {
			builtin.push(name);
		}
	}
	const perServer: ToolsGroup[] = [...servers.entries()].map(([server, tools]) => ({ kind: "group", id: `mcp__${server}`, label: `mcp__${server}`, tools }));
	const mcpAll: ToolsGroup[] = perServer.length ? [{ kind: "group", id: "mcp", label: "mcp (all servers)", tools: perServer.flatMap((g) => g.tools) }] : [];
	const builtIn: ToolsGroup[] = builtin.length ? [{ kind: "group", id: "builtin", label: "built-in", tools: builtin }] : [];
	return { top: [...builtIn, ...mcpAll, ...perServer] };
}

/** Ids of the groups the tool belongs to (its server and `mcp` for MCP tools; `builtin` otherwise). */
export function groupsOfTool(tree: ToolsTree, tool: string): string[] {
	return tree.top.filter((g) => g.tools.includes(tool)).map((g) => g.id);
}

/** The narrowest group a tool belongs to: its server for MCP tools, `builtin` otherwise, else the first match. */
export function specificGroupOfTool(tree: ToolsTree, tool: string): ToolsGroup | undefined {
	const hits = tree.top.filter((g) => g.tools.includes(tool));
	// prefer the group with the fewest tools (the server over 'mcp (all)')
	return hits.sort((a, b) => a.tools.length - b.tools.length)[0];
}

/**
 * How a group shows its mark from the set of checked tools:
 *   "on" all its tools checked · "partial" some · "off" none.
 */
export function groupMark(tools: readonly string[], checked: ReadonlySet<string>): "on" | "partial" | "off" {
	// count, never short-circuit on order: [unchecked, checked] is "partial" too
	let n = 0;
	for (const t of tools) if (checked.has(t)) n++;
	if (n === 0 || tools.length === 0) return "off";
	return n === tools.length ? "on" : "partial";
}

/** Short cell text for the Advanced row: a few names, then "+n". */
export function toolsSummary(tools: readonly string[] | undefined): string {
	if (!tools) return "(role ceiling)";
	if (tools.length === 0) return "(none — handoff only)";
	if (tools.length <= 3) return tools.join(", ");
	return `${tools.slice(0, 2).join(", ")} +${tools.length - 2}`;
}
