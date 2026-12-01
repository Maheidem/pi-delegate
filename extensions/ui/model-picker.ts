/**
 * Child model picker — the same list widget pi's own /model selector is
 * built on (`SelectList` + a fuzzy search `Input`), driven by the extension.
 *
 * Why not pi's `ModelSelectorComponent` directly: its constructor needs the
 * session's `ModelRuntime`, which the extension context does not expose
 * (`ctx.modelRegistry` keeps it private). The list, the search and the
 * keys are the same; the model set comes from `ctx.modelRegistry.getAvailable()`.
 *
 * Entries:
 *   - `(inherited)`   clears the project pin — the child follows the parent
 *   - one per available model (`provider/id`), the current pin preselected
 *   - `Type a model…` free-text for a custom `provider/id` not in the list
 */
import { Container, Input, SelectList, Spacer, Text, getKeybindings, type Focusable, type SelectItem, type SelectListTheme, type TUI } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

export const INHERIT_VALUE = "__inherited__";
export const TYPE_VALUE = "__type__";

export interface ModelPickerOption {
	value: string;
	label: string;
	description?: string;
}

export interface ModelPickerHost {
	theme: Theme;
	/** Called with the chosen value: a `provider/id`, INHERIT_VALUE, or TYPE_VALUE. */
	onSelect: (value: string) => void;
	onCancel: () => void;
}

const LIST_LAYOUT = { minPrimaryColumnWidth: 16, maxPrimaryColumnWidth: 44 };

export class ModelPickerComponent extends Container implements Focusable {
	readonly capturesViewportInput = true;
	private _focused = false;
	private searchInput: Input;
	private list: SelectList;
	private listIndex: number;
	private readonly allItems: SelectItem[];
	private readonly host: ModelPickerHost;

	constructor(_tui: TUI, options: ModelPickerOption[], current: string | undefined, host: ModelPickerHost) {
		super();
		this.host = host;
		const t = host.theme;
		this.allItems = [
			{ value: INHERIT_VALUE, label: `${!current ? "✓ " : "  "}(inherited)`, description: "follow the parent's model" },
			...options.map((o) => ({ value: o.value, label: `${o.value === current ? "✓ " : "  "}${o.label}`, description: o.description })),
			{ value: TYPE_VALUE, label: "  Type a model…", description: "custom provider/id" },
		];

		this.addChild(new Text(t.fg("accent", t.bold("Child model")), 0, 0));
		this.addChild(new Spacer(1));
		this.searchInput = new Input();
		this.searchInput.onSubmit = () => this.list.handleInput("\r");
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));
		this.list = this.buildList(this.allItems, current ?? INHERIT_VALUE);
		this.listIndex = this.children.length;
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(t.fg("dim", "  ↑/↓ move · enter select · esc cancel · type to search"), 0, 0));
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	/** Same colours pi's own selectors use, but from the theme handed to the factory (no global). */
	private listTheme(): SelectListTheme {
		const t = this.host.theme;
		return {
			selectedPrefix: (text) => t.fg("accent", text),
			selectedText: (text) => t.fg("accent", text),
			description: (text) => t.fg("muted", text),
			scrollInfo: (text) => t.fg("muted", text),
			noMatch: (text) => t.fg("muted", text),
		};
	}

	private buildList(items: SelectItem[], preselect: string): SelectList {
		const list = new SelectList(items, Math.max(1, Math.min(items.length, 14)), this.listTheme(), LIST_LAYOUT);
		const index = items.findIndex((i) => i.value === preselect);
		if (index !== -1) list.setSelectedIndex(index);
		list.onSelect = (item) => this.host.onSelect(item.value);
		list.onCancel = () => this.host.onCancel();
		return list;
	}

	private applyFilter(query: string): void {
		const q = query.trim().toLowerCase();
		const filtered = q
			? this.allItems.filter((i) => i.label.toLowerCase().includes(q) || (i.description ?? "").toLowerCase().includes(q))
			: this.allItems;
		const selected = this.list.getSelectedItem()?.value;
		// An empty result keeps an inert row so the list still renders and esc still works.
		const next = this.buildList(filtered.length ? filtered : [{ value: "", label: "  (no match)", description: "" }], selected ?? "");
		next.onSelect = (item) => {
			if (item.value) this.host.onSelect(item.value);
		};
		this.children[this.listIndex] = next;
		this.list = next;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const isNav =
			kb.matches(keyData, "tui.select.up") ||
			kb.matches(keyData, "tui.select.down") ||
			kb.matches(keyData, "tui.select.confirm") ||
			kb.matches(keyData, "tui.select.cancel");
		if (isNav) {
			this.list.handleInput(keyData);
			return;
		}
		const before = this.searchInput.getValue();
		this.searchInput.handleInput(keyData);
		const after = this.searchInput.getValue();
		if (after !== before) this.applyFilter(after);
	}

	invalidate(): void {
		this.searchInput.invalidate?.();
		this.list.invalidate();
	}
}
/**
 * Build the picker's option list from the registry's available models.
 * Pure (no pi imports) so it is unit-testable.
 */
export function modelPickerOptions(available: ReadonlyArray<{ provider: string; id: string; name?: string }>): ModelPickerOption[] {
	return available
		.map((m) => ({
			value: `${m.provider}/${m.id}`,
			label: `${m.provider}/${m.id}`,
			description: m.name && m.name !== m.id ? m.name : undefined,
		}))
		.sort((a, b) => a.value.localeCompare(b.value));
}
