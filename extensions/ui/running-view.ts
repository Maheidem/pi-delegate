/**
 * delegate — live child feed panel for command-driven foreground runs.
 *
 * A window into the running child: identity + budgets header, elapsed-vs-hard
 * progress, in-flight tools, the child's actual provider/model/thinking
 * (live via get_state, else the receipt pin labeled `(pinned)`), and a
 * bounded scrolling feed of the child's activity (tool starts/ends, assistant
 * lines, provider errors, handoff).
 *
 * RENDER CONTRACT (hard-won): this runs as an inline `ctx.ui.custom`
 * component, which REPLACES the composer region while a run is active. The
 * panel MUST render a FIXED number of rows every frame — a height that
 * changes between refreshes smears the previous frame over the input bar.
 * So: constant height, blank-padded, and color ONLY inner text (never the
 * border/padding structure, whose width Pi recomputes every frame).
 * Cancels via Escape or x (armed), enters text via a single input row
 * (enter → steer the child; x → arm cancel). Refresh cadence is owned by
 * the host.
 */

import { truncateToWidth, visibleWidth, matchesKey, type Component } from "@earendil-works/pi-tui";
import type { Theme, KeybindingsManager, ThemeColor } from "@earendil-works/pi-coding-agent";
import { formatDuration, formatTokens, shortModel } from "@maheidem/pi-panel-kit";
import { frameHeight, padToFrame } from "@maheidem/pi-panel-kit";
import type { PanelSnapshot } from "@maheidem/pi-panel-kit";
import type { ChildLiveState, ResolvedChildConfig } from "../types.ts";

export interface RunningViewState {
	runId: string;
	role: string;
	/** Resolved child model ("provider/model") — kept for the head line. */
	model?: string;
	phase: string;
	elapsedMs: number;
	/** Effective hard cap — drives the progress bar. */
	hardMs?: number;
	turns?: number;
	/** Tokens observed so far. */
	tokens?: { input?: number; output?: number };
	/** Tools currently in flight. */
	openTools?: string[];
	/** Pre-formatted feed lines (newest last); the panel slices/pads itself. */
	feedLines: string[];
	/** Live child state from the last answered get_state (best-effort). */
	childLive?: ChildLiveState;
	/** The resolved pin this run was launched with (shown when live is absent). */
	childPinned?: ResolvedChildConfig;
}

export interface RunningViewHost {
	theme: Theme;
	keybindings: KeybindingsManager;
	state(): RunningViewState;
	/** Steer the live child (follow-up message). Absent → input is display-only. */
	onSteer?(message: string): { ok: true } | { ok: false; error: string };
	/** Open the talk screen (the `t` key, with an empty draft). Absent → no `t` hint. */
	onTalk?(): void;
	done(result: { cancelled?: boolean }): void;
}

/**
 * Feed rows inside the fixed frame; the rest are the fixed scaffold. The
 * feed is a windowed content block — newest last, blank-padded on top,
 * ALWAYS exactly FEED_ROWS tall (panel-frame rule: the builder windows the
 * content; the frame never grows). Reduced from 4 to 3 to make room for
 * the child-state line and the input row while keeping PANEL_ROWS at 9.
 */
const FEED_ROWS = 3;

/**
 * Grammar slots the canonical panel-frame has that this composer-inline
 * panel does not render: the navigation line and the bottom border
 * (constructed, then clipped — the composer owns the row below).
 */
const CLIPPED_GRAMMAR_ROWS = 2;

/**
 * Constant panel height, DERIVED from the canonical panel-frame grammar
 * (top + summary ×4 + feed window + message/footer + nav + bottom) minus
 * the clipped slots. Must evaluate to 9: the composer-region component has
 * to render a fixed height every frame (see RENDER CONTRACT above).
 */
const PANEL_ROWS =
	frameHeight({
		title: "",
		sections: [],
		summaryLines: ["", "", "", ""],
		detailLines: Array.from({ length: FEED_ROWS }, () => ""),
	}) - CLIPPED_GRAMMAR_ROWS;

const ERROR_FLASH_MS = 3000;

export class RunningView implements Component {
	private readonly host: RunningViewHost;
	private cancelArmed = false;
	private draft = "";
	private lastError: { message: string; at: number } | undefined;

	constructor(host: RunningViewHost) {
		this.host = host;
	}

	handleInput(data: string): void {
		const kb = this.host.keybindings;
		const isCancelKey =
			(kb?.matches?.(data, "tui.select.cancel") ?? false) ||
			matchesKey(data, "escape") ||
			matchesKey(data, "q");
		if (isCancelKey) {
			// Discard an in-progress draft first — the cancel is destructive
			// to the child, not to the text the user typed.
			if (this.draft.length > 0) {
				this.draft = "";
				this.invalidate();
				return;
			}
			// Cancel is destructive to the child — require a second press.
			if (this.cancelArmed) {
				this.host.done({ cancelled: true });
			} else {
				this.cancelArmed = true;
				this.invalidate();
			}
			return;
		}
		if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
			if (this.draft.length > 0) {
				this.draft = this.draft.slice(0, -1);
				this.invalidate();
			}
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const message = this.draft.trim();
			if (message && this.host.onSteer) {
				const res = this.host.onSteer(message);
				if (res.ok) {
					this.draft = "";
					this.lastError = undefined;
				} else {
					this.lastError = { message: res.error, at: Date.now() };
				}
				this.invalidate();
			}
			return;
		}
		// x arms cancel — but only while the user has not started composing
		// (a message containing "x" is a char, not a cancel gesture).
		if (this.draft.length === 0 && matchesKey(data, "x")) {
			if (this.cancelArmed) {
				this.host.done({ cancelled: true });
			} else {
				this.cancelArmed = true;
				this.invalidate();
			}
			return;
		}
		// t opens the talk screen — only while not composing (a "t" in a message is
		// a character, not a gesture), and only if the host offers it.
		if (this.draft.length === 0 && (data === "t" || data === "T") && this.host.onTalk) {
			this.cancelArmed = false;
			this.host.onTalk();
			return;
		}
		// Printable editing: append the char to the draft.
		if (data.length === 1 && (data >= " ")) {
			this.draft += data;
			this.invalidate();
		}
	}

	invalidate(): void {
		// No internal cache: state() is cheap and host-driven refresh is 1 s.
	}

	private childStateLine(s: RunningViewState): string {
		const live = s.childLive;
		const pinned = s.childPinned;
		if (live?.model) {
			const parts = [`child: ${live.model}`, "(live)"];
			if (live.thinking) parts.push(`thinking ${live.thinking}`);
			if (live.isStreaming) parts.push("streaming");
			return parts.join(" · ");
		}
		if (pinned?.model) {
			const parts = [`child: ${pinned.model}`];
			parts.push(pinned.modelSource === "per-invocation" || pinned.modelSource === "project" ? "(pinned)" : "(inherited)");
			if (pinned.thinking) parts.push(`thinking ${pinned.thinking}`);
			return parts.join(" · ");
		}
		if (s.model) return `child: ${s.model}`;
		return "child: —";
	}

	render(width: number): string[] {
		const s = this.host.state();
		const theme = this.host.theme;
		const w = Math.max(1, Math.floor(width));
		const inner = Math.max(1, w - 4);

		// Borders stay UNSTYLED so Pi's per-frame width/clear math is exact;
		// color is applied to inner text only.
		const title = " Delegating ";
		const fill = Math.max(0, w - 2 - title.length - 2);
		const top = truncateToWidth(`╭─${title}${"─".repeat(fill + 1)}╮`, w);
		const bottom = truncateToWidth(`╰${"─".repeat(Math.max(0, w - 2))}╯`, w);
		const pad = (text: string, color?: ThemeColor) => {
			const body = color && theme?.fg ? theme.fg(color, truncateToWidth(text, inner)) : truncateToWidth(text, inner);
			return `│ ${body} │`;
		};
		const fg = (kind: ThemeColor, text: string) => (theme?.fg ? theme.fg(kind, text) : text);

		// Fixed scaffold rows — always exactly PANEL_ROWS - 2 inner rows.
		const head = [
			s.role,
			s.model ? shortModel(s.model) : undefined,
			formatDuration(s.elapsedMs),
			...(s.turns !== undefined ? [`turn ${s.turns}`] : []),
			...(s.tokens ? [`↑${formatTokens(s.tokens.input)} ↓${formatTokens(s.tokens.output)}`] : []),
		]
			.filter(Boolean)
			.join(" · ");

		let progress = "running…";
		if (s.hardMs && s.hardMs > 0) {
			const frac = Math.min(1, s.elapsedMs / s.hardMs);
			const barWidth = Math.max(4, Math.min(inner - 14, 24));
			const filled = Math.round(frac * barWidth);
			progress = `${"█".repeat(filled)}${"░".repeat(Math.max(0, barWidth - filled))} ${Math.round(frac * 100)}% of ${formatDuration(s.hardMs)} hard`;
		}

		const openTools = s.openTools ?? [];
		const inFlight = openTools.length > 0 ? `in flight: ${openTools.join(", ")}` : "";

		// Feed: newest last, right-aligned in a fixed block (blank-padded on top).
		const feed = s.feedLines.slice(-FEED_ROWS);
		const feedRows: string[] = [...Array<string>(Math.max(0, FEED_ROWS - feed.length)).fill(""), ...feed];

		// Child-state line (live over pinned over inherited).
		const childLine = this.childStateLine(s);
		const childColor: ThemeColor = s.childLive?.model ? "success" : "dim";

		// Input row: draft + hint (and a transient error flash).
		const flash = this.lastError && Date.now() - this.lastError.at < ERROR_FLASH_MS ? this.lastError : undefined;
		let inputText: string;
		let inputColor: ThemeColor = "accent";
		if (flash) {
			inputText = `» ${flash.message}`;
			inputColor = "error";
		} else {
			const hint = this.cancelArmed
				? "ESC/x again: CONFIRM cancel"
				: this.draft.length
					? "enter steer · esc discard"
					: this.host.onTalk
					? "enter steer · t talk · x arm cancel"
					: "enter steer · x arm cancel";
			inputText = this.draft.length ? `» ${this.draft}` : `» ${hint}`;
			if (this.draft.length === 0) inputColor = this.cancelArmed ? "error" : "dim";
		}
		if (this.cancelArmed && !flash) inputColor = "error";

		// In-flight tools are the NORMAL state of a running child, not a
		// problem: amber ("warning") is read by humans as trouble, so this row
		// stays neutral/dim. Reserve "warning" for degraded and "error" for
		// failed (see skills/pi-extension-builder OPERATIONAL-EXTENSIONS.md).
		const inFlightColor: ThemeColor | undefined = openTools.length > 0 ? "dim" : undefined;

		// Fixed scaffold summary rows — always exactly 4 (header, progress,
		// in-flight, child state), the canonical frame's summaryLines slots.
		const summary: Array<[string, ThemeColor?]> = [
			[head],
			[progress, "accent"],
			[inFlight, inFlightColor],
			[childLine, childColor],
		];

		// Frame arithmetic through the canonical helper: the feed window is
		// the grammar's detail block, the input row rides the grammar's
		// message slot. padToFrame is a no-op while the builder invariant holds
		// (window exactly FEED_ROWS) and is the tripwire the moment any slot
		// count drifts.
		const snapshot: PanelSnapshot = {
			title,
			sections: [],
			summaryLines: summary.map(([t]) => t),
			detailLines: feedRows,
		};
		const windowRows = padToFrame(snapshot, PANEL_ROWS + CLIPPED_GRAMMAR_ROWS).detailLines ?? [];

		// Assemble a fixed-height body: header, progress, in-flight, child
		// state, feed block, input row.
		const lines: string[] = [
			top,
			...summary.map(([t, c]) => pad(t, c)),
			...windowRows.map((l) => pad(l, l ? "text" : undefined)),
			pad(inputText, inputColor),
			bottom,
		];

		// Belt-and-braces: hard-clip to the exact height and width. The bottom
		// border is deliberately clipped away (PANEL_ROWS counts it out).
		const clipped = lines.slice(0, PANEL_ROWS);
		while (clipped.length < PANEL_ROWS) clipped.splice(clipped.length - 1, 0, pad(""));
		return clipped.map((l) => (visibleWidth(l) > w ? truncateToWidth(l, w) : l));
	}
}
