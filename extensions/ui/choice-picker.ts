/**
 * Choice picker — single-select over a CLOSED vocabulary (context, trust).
 *
 * Same grid and keys as the model picker. The first row is the default and
 * clears the project pin: "back to the default" is a visible choice, never
 * "blank the text". Shows words (`approved`), stores values (`true`).
 *
 * Host contract identical to the model picker (theme + keybindings injected).
 */
import { Container, type Focusable, type TUI, type KeybindingsManager } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

export interface Choice {
	/** What the config stores (`"minimal"`, `"true"`). */
	value: string;
	/** What the user reads (`approved`). Defaults to `value`. */
	label?: string;
	desc: string;
}

export interface ChoiceSpec {
	title: string;
	/** Label of the default row (e.g. `standard`, `(parent)`). */
	defaultLabel: string;
	defaultDesc: string;
	choices: Choice[];
}

/** Result value for the default row (clear the pin) — distinct from cancel (`undefined`). */
export const DEFAULT_CHOICE = "__default__";

export interface ChoicePickerHost {
	theme: Theme;
	keybindings: KeybindingsManager;
	/** Called with the chosen value, or DEFAULT_CHOICE for the default row (clear the pin). */
	onSelect: (value: string) => void;
	onCancel: () => void;
}

export class ChoicePickerComponent extends Container implements Focusable {
	readonly capturesViewportInput = true;
	private _focused = false;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly spec: ChoiceSpec;
	private readonly host: ChoicePickerHost;
	private index: number;

	constructor(_tui: TUI, spec: ChoiceSpec, current: string | boolean | undefined, host: ChoicePickerHost) {
		super();
		this.theme = host.theme;
		this.keybindings = host.keybindings;
		this.spec = spec;
		this.host = host;
		const cur = current === undefined ? undefined : String(current);
		const i = cur === undefined ? -1 : spec.choices.findIndex((c) => c.value === cur);
		this.index = i >= 0 ? 1 + i : 0;
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
	}

	private rows(): Array<{ value: string; label: string; desc: string }> {
		return [
			{ value: DEFAULT_CHOICE, label: this.spec.defaultLabel, desc: this.spec.defaultDesc },
			...this.spec.choices.map((c) => ({ value: c.value, label: c.label ?? c.value, desc: c.desc })),
		];
	}

	handleInput(data: string): void {
		const kb = this.keybindings;
		const n = this.rows().length;
		if (kb.matches(data, "tui.select.cancel")) return this.host.onCancel();
		if (kb.matches(data, "tui.select.up")) this.index = (this.index - 1 + n) % n;
		else if (kb.matches(data, "tui.select.down")) this.index = (this.index + 1) % n;
		else if (kb.matches(data, "tui.select.confirm")) this.host.onSelect(this.rows()[this.index]?.value);
	}

	render(_width: number): string[] {
		const t = this.theme;
		const rows = this.rows();
		const w = Math.min(24, Math.max(...rows.map((r) => r.label.length)));
		const out = [t.fg("accent", this.spec.title), t.fg("muted", "↑/↓ move · enter select · esc cancel"), ""];
		const curValue = this.rows()[this.index]?.value;
		rows.forEach((r, i) => {
			const cur = i === this.index;
			// → = cursor, ✓ = the current pin (same convention as the model picker); the default row is not "the pin"
			const isCurrent = r.value !== DEFAULT_CHOICE && r.value === curValue;
			const line = `${cur ? "→ " : "  "}${isCurrent ? "✓ " : "  "}${r.label.padEnd(w)}  ${t.fg("muted", r.desc)}`;
			out.push(cur ? t.fg("accent", line) : line);
		});
		return out;
	}
	invalidate(): void {
		// nothing cached
	}
}
