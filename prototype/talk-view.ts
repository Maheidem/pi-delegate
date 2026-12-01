/**
 * TalkView — "enter a running child and talk to it" (the prototype's screen).
 *
 * Two shapes are rendered side by side in the browser so the owner can pick:
 *   full     the whole screen: child header · activity feed · your messages
 *            and the child's replies interleaved · one input row
 *   compact  the dashboard stays on top; a short panel at the bottom carries
 *            the feed tail and the input
 *
 * Design system only: the canonical frame (rounded box, accent title band),
 * the feed glyphs the dashboard/peek already use (▶ tool · ✓ done · ✎ child
 * text), the single input row of RunningView. Steering is the existing
 * primitive (`steer()` → a follow_up record on the child's stdin); what is
 * new here is the surface, not the mechanism.
 *
 * Pi-free: theme + keybindings injected; `onSend(text)` is the steer.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager } from "@earendil-works/pi-tui";
import { visibleWidth, truncateToWidth } from "@earendil-works/pi-tui";

export interface TalkTurn {
	who: "you" | "child";
	text: string;
}

export interface TalkViewState {
	runId: string;
	role: string;
	model?: string;
	elapsedSec: number;
	/** Activity lines, oldest first (already formatted with ▶ ✓ ✎). */
	feed: string[];
	/** The conversation so far, interleaved with the feed by arrival order. */
	turns: Array<TalkTurn & { afterFeedIndex: number }>;
	/** Raw key input of the input row. */
	draft: string;
	/** Flash line under the input (e.g. "sent · queued before the child's next turn"). */
	flash?: string;
	/** Cancelled by the user (x twice) → the run is ending; the feed is still readable. */
	cancelled?: boolean;
}

export interface TalkViewHost {
	theme: Theme;
	keybindings: KeybindingsManager;
	state(): TalkViewState;
	/** Enter in the input row. */
	onSend(text: string): void;
	/** Esc: back to the list (full) / close (compact). */
	onClose(): void;
	/** x (armed twice): cancel the run. */
	onCancelArmed(): void;
}

const INNER = 2; // "│ " + " │"

function boxLines(t: Theme, title: string, inner: string[], width: number): string[] {
	const w = Math.max(20, width);
	const band = ` ${title} `;
	const line = (s: string) => `│${s}${" ".repeat(Math.max(0, w - INNER - visibleWidth(s)))}│`;
	const top = `╭${t.fg("accent", ` ${title} `)}${"─".repeat(Math.max(0, w - visibleWidth(` ${title} `) - 2))}╮`;
	return [top, ...inner.map(line), `╰${"─".repeat(w - 2)}╯`];
}

/** Render the interleaved timeline: feed lines, with your/child turns spliced in where they arrived. */
function timeline(s: TalkViewState, width: number, t: Theme): string[] {
	const out: string[] = [];
	let ti = 0;
		const max = width - INNER - 4; // frame + inner padding + a trailing space
	for (let i = 0; i <= s.feed.length; i++) {
		while (ti < s.turns.length && s.turns[ti]!.afterFeedIndex === i) {
			const turn = s.turns[ti++]!;
			const glyph = turn.who === "you" ? "▸" : "✎";
			const who = turn.who === "you" ? "you: " : "";
			const body = truncateToWidth(`${glyph} ${who}${turn.text.replace(/\n/g, " ")}`, max, "…");
			out.push(turn.who === "you" ? t.fg("accent", body) : body);
		}
		if (i < s.feed.length) out.push(truncateToWidth(s.feed[i]!, max, "…"));
	}
	return out;
}

export class TalkView {
	private readonly host: TalkViewHost;
	private armed = false;
	constructor(host: TalkViewHost) {
		this.host = host;
	}

	handleInput(data: string): "sent" | "close" | "cancel" | "none" {
		const kb = this.host.keybindings;
		const s = this.host.state();
		if (kb.matches(data, "tui.select.cancel") || data === "\x1b") {
			if (this.armed) { this.armed = false; return "none"; } // first esc disarms
			this.host.onClose();
			return "close";
		}
		if (kb.matches(data, "tui.select.confirm") || data === "\r" || data === "\n") {
			const text = s.draft.trim();
			if (!text) return "none";
			this.host.onSend(text);
			return "sent";
		}
		if (data === "\x7f" || data === "\b") return "none"; // draft edits are owned by the host's Input
		if (data === "x" && !s.draft) {
			if (!this.armed) { this.armed = true; return "none"; }
			this.armed = false;
			this.host.onCancelArmed();
			return "cancel";
		}
		return "none";
	}

	/** FULL: the whole screen is the conversation. */
	renderFull(width: number, rows: number): string[] {
		const t = this.host.theme;
		const s = this.host.state();
		const state = s.cancelled ? `finishing ${s.elapsedSec}s` : `running ${s.elapsedSec}s`;
		const head = `${s.runId.slice(-12)} · ${s.role}${s.model ? ` · ${s.model}` : ""} · ${state}`;
		const body: string[] = [];
		body.push(...timeline(s, width, t));
		// fill so the input row sits at the bottom
		const reserved = 6; // header line + blank + input + hint + blank + frame
		const fill = Math.max(0, rows - reserved - body.length);
		for (let i = 0; i < fill; i++) body.push("");
		body.push("");
		const draft = s.draft || "";
		const cursor = this.armed ? "" : "▏";
		body.push(t.fg("accent", `>${draft ? ` ${draft}` : ""}${this.armed ? "" : cursor}`));
		const hint = this.armed
			? t.fg("warning", "x again to cancel this run · esc to disarm")
			: t.fg("muted", s.flash ?? "enter send · esc back to the list · x cancel run · ↑↓ scroll");
		body.push(hint);
		return boxLines(t, ` ▸ ${head} `, body, width);
	}

	/** COMPACT: a short panel — feed tail (5) + the input row; the dashboard stays visible above. */
	renderCompact(width: number, above: string[]): string[] {
		const t = this.host.theme;
		const s = this.host.state();
		const state = s.cancelled ? "finishing" : `running ${s.elapsedSec}s`;
		const head = ` ▸ ${s.runId.slice(-12)} · ${s.role} · ${state} `;
		const feedTail = timeline(s, width, t).slice(-5);
		const body = [...feedTail, "", t.fg("accent", `>${s.draft ? ` ${s.draft}` : "▏"}`), t.fg("muted", this.armed ? "x again to cancel · esc to disarm" : "enter send · esc close")];
		return [...above, "", ...boxLines(t, head, body, width)];
	}
}
