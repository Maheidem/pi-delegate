/**
 * delegate — TalkView: "enter a running child and talk to it".
 *
 * The conversation surface approved in the HTML prototype: the child's
 * activity feed with the parent's steering messages spliced in where they
 * arrived (`▸ you: …`), one input row pinned at the bottom, inside the
 * canonical frame (rounded box, accent title band, one space of inner
 * padding).
 *
 * RENDER CONTRACT (inherited from RunningView): this runs as an inline
 * `ctx.ui.custom` component and REPLACES the composer. pi sizes the composer
 * from whatever the component returns — `render(width)` gets no height — so
 * the only way to keep the frame stable is a CONSTANT height every frame
 * (TALK_ROWS). The view pads with blank lines above the input and hard-clips,
 * colors ONLY inner text (never the border/padding structure), and recomputes
 * the frame per render (never cached across widths).
 *
 * Mechanism is not new: `onSend` is the host's steer (`follow_up` on the
 * child's stdin). What is new is the surface and the turn timeline.
 */
import { truncateToWidth, visibleWidth, matchesKey, type Component } from "@earendil-works/pi-tui";
import type { Theme, KeybindingsManager, ThemeColor } from "@earendil-works/pi-coding-agent";
import { shortModel } from "@maheidem/pi-panel-kit";
import { formatDuration } from "../config.ts";
import type { ChildLiveState, RunTerminalState, SteerRecord } from "../types.ts";

/** One parent message in the timeline. */
/** One parent message at an exact position in the live timeline. */
export interface TalkTurn {
	source: SteerRecord["source"];
	text: string;
	/** Index into `feedLines`: the turn arrived BEFORE this feed line (feedLines.length = after all). */
	afterFeedIndex: number;
}

export interface TalkViewState {
	runId: string;
	role: string;
	model?: string;
	childLive?: ChildLiveState;
	elapsedMs: number;
	hardMs?: number;
	/** Pre-formatted feed lines from `renderFeedEvents` (newest last) — the SAME lines the panel/peek show. */
	feedLines: string[];
	/** The parent's messages, in order. */
	turns: TalkTurn[];
	/** True while the run is live (input enabled). */
	live: boolean;
	/** True once a cancel was requested (header says "finishing"). */
	cancelled?: boolean;
	/** Terminal state once the run ended (header). The product's union — never a copy. */
	state?: RunTerminalState;
	/** A pending child question (background runs) — shown as a line; answered elsewhere. */
	pendingQuestion?: string;
}

export interface TalkViewHost {
	theme: Theme;
	keybindings: KeybindingsManager;
	state(): TalkViewState;
	/** Enter in the input row → steer the child. Returns the runner's result. */
	onSend(text: string): { ok: true } | { ok: false; error: string };
	/** Esc with nothing to discard/disarm → back to the panel / dashboard. */
	onClose(): void;
	/** x twice with an empty draft → cancel the run. */
	onCancel(): void;
}

/**
 * Constant height. The composer is sized from this component's output, so a
 * constant is the only fixed-frame guarantee (RunningView uses 9; a readable
 * conversation needs more). 24 fits a 27-line terminal with room above; on a
 * shorter terminal pi clips the top — the header/input/hint stay visible.
 */
export const TALK_ROWS = 24;

/** Frame chrome: top border, header, blank above input, input, hint, bottom. */
const CHROME_ROWS = 6;
/** Timeline rows visible at once. */
const CONTENT_ROWS = TALK_ROWS - CHROME_ROWS;

const ERROR_FLASH_MS = 3000;

/**
 * The one timeline both the talk screen and `/delegate peek` render: the feed
 * lines with the parent's turns spliced in where they arrived. Turns render as
 * `▸ you: …` (accent) or `▸ model: …` (dim). Pure.
 *
 * Live (the talk screen): the host records each turn's exact `afterFeedIndex`.
 * From a receipt (peek, background): `SteerRecord[]` carries no feed index, so
 * the turns are placed by their timestamp against each feed line's `+Ns` stamp
 * (`startMs` = the feed window's start); without `startMs` they follow the feed.
 */
export function spliceTurns(feedLines: readonly string[], turns: readonly (TalkTurn | SteerRecord)[], opts: { startMs?: number } = {}): string[] {
	if (turns.length === 0) return [...feedLines];
	const isTurn = (t: TalkTurn | SteerRecord): t is TalkTurn => "afterFeedIndex" in t;
	const labelOf = (t: TalkTurn | SteerRecord) => `▸ ${t.source === "model" ? "model" : "you"}: ${isTurn(t) ? t.text : t.message}`;
	const out: string[] = [];
	if (turns.length > 0 && isTurn(turns[0] as (TalkTurn | SteerRecord))) {
		const turnsOnly = turns.filter(isTurn);
		const sorted = [...turnsOnly].sort((a, b) => a.afterFeedIndex - b.afterFeedIndex);
		let ti = 0;
		for (let i = 0; i <= feedLines.length; i++) {
			while (ti < sorted.length && (sorted[ti] as TalkTurn).afterFeedIndex === i) out.push(labelOf(sorted[ti++] as TalkTurn));
			if (i < feedLines.length) out.push(feedLines[i] ?? "");
		}
		return out;
	}
	const recsOnly = turns.filter((t): t is SteerRecord => !isTurn(t));
	const recs = [...recsOnly].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq);
	const startMs = opts.startMs ?? 0;
	/** `+Ns` or `+NmSSs` → epoch ms since the window start; an unparsable line is the start. */
	const stampOf = (line: string): number => {
		const m = /^\+(\d+)(?:m(\d{2})?s|s)/.exec(line);
		if (!m) return startMs;
		const secs = m[2] !== undefined ? Number(m[1]) * 60 + Number(m[2]) : Number(m[1]);
		return startMs + secs * 1000;
	};
	// Without a start there is no way to order turns against the feed: they FOLLOW it
	// (a receipt alone carries no feed timing). Never lead — a turn cannot precede
	// the activity it is responding to.
	if (startMs <= 0) return [...feedLines, ...recs.map(labelOf)];
	let ti = 0;
	for (let i = 0; i <= feedLines.length; i++) {
		const lineMs = i < feedLines.length ? stampOf(feedLines[i] ?? "") : Number.POSITIVE_INFINITY;
		while (ti < recs.length && Date.parse((recs[ti] as SteerRecord).at) <= lineMs) out.push(labelOf(recs[ti++] as SteerRecord));
		if (i < feedLines.length) out.push(feedLines[i] ?? "");
	}
	return out;
}

export class TalkView implements Component {
	private readonly host: TalkViewHost;
	private cancelArmed = false;
	private draft = "";
	private lastError: { message: string; at: number } | undefined;
	/** Scroll: lines scrolled up from the end (0 = following). */
	private scrollFromEnd = 0;

	constructor(host: TalkViewHost) {
		this.host = host;
	}

	handleInput(data: string): void {
		const kb = this.host.keybindings;
		const s = this.host.state();
		const isCancelKey = (kb?.matches?.(data, "tui.select.cancel") ?? false) || matchesKey(data, "escape");
		if (isCancelKey) {
			// The first esc never destroys anything: draft, then a armed cancel, then leave.
			if (this.draft.length > 0) {
				this.draft = "";
				this.invalidate();
				return;
			}
			if (this.cancelArmed) {
				this.cancelArmed = false;
				this.invalidate();
				return;
			}
			this.host.onClose();
			return;
		}
		if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
			if (this.draft.length > 0) {
				this.draft = this.draft.slice(0, -1);
				this.invalidate();
			}
			return;
		}
		if (matchesKey(data, "up")) {
			this.scrollFromEnd = Math.min(this.maxScroll(), this.scrollFromEnd + 1);
			this.invalidate();
			return;
		}
		if (matchesKey(data, "down")) {
			this.scrollFromEnd = Math.max(0, this.scrollFromEnd - 1);
			this.invalidate();
			return;
		}
		if (matchesKey(data, "f") && this.draft.length === 0 && this.scrollFromEnd > 0) {
			this.scrollFromEnd = 0; // re-follow
			this.invalidate();
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const message = this.draft.trim();
			if (!message || !s.live) return;
			const res = this.host.onSend(message);
			if (res.ok) {
				this.draft = "";
				this.lastError = undefined;
				this.scrollFromEnd = 0; // follow your own message
			} else {
				this.lastError = { message: res.error, at: Date.now() };
			}
			this.invalidate();
			return;
		}
		// x arms cancel — only while not composing (an "x" in a message is a char).
		if (this.draft.length === 0 && matchesKey(data, "x")) {
			if (!s.live) return;
			if (this.cancelArmed) this.host.onCancel();
			else {
				this.cancelArmed = true;
				this.invalidate();
			}
			return;
		}
		if (data.length === 1 && data >= " ") {
			if (!s.live) return;
			this.draft += data;
			this.invalidate();
		}
	}

	invalidate(): void {
		// No internal cache: state() is cheap and the host refreshes on its timer.
	}

	private maxScroll(): number {
		return Math.max(0, this.timeline().length - CONTENT_ROWS);
	}

	private timeline(): string[] {
		const s = this.host.state();
		const feed = s.pendingQuestion ? [...s.feedLines, `? question pending (${s.pendingQuestion}) — answer from the dashboard`] : [...s.feedLines];
		return spliceTurns(feed, s.turns);
	}

	render(width: number): string[] {
		const s = this.host.state();
		const theme = this.host.theme;
		const w = Math.max(1, Math.floor(width));
		const inner = Math.max(1, w - 4); // "│ " + " │"

		// Borders stay UNSTYLED so pi's per-frame width/clear math is exact; color
		// is applied to inner text only.
		const title = " Talking ";
		const fill = Math.max(0, w - 2 - title.length - 2);
		const top = truncateToWidth(`╭─${title}${"─".repeat(fill + 1)}╮`, w);
		const bottom = truncateToWidth(`╰${"─".repeat(Math.max(0, w - 2))}╯`, w);
		const pad = (text: string, color?: ThemeColor) => {
			// Truncate to the inner width, THEN pad to it: a short line must still
			// reach the right border or the frame is ragged (found by the alignment test).
			const clipped = truncateToWidth(text, inner);
			const padded = clipped + " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
			const body = color && theme?.fg ? theme.fg(color, padded) : padded;
			return `│ ${body} │`;
		};

		// Header: honest state — never "finished" while the run is live.
		let stateWord: string;
		if (!s.live) stateWord = s.state ?? "finished";
		else if (s.cancelled) stateWord = "finishing";
		else stateWord = "running";
		const childModel = s.childLive?.model ?? s.model;
		const header = [
			s.runId.slice(-12),
			s.role,
			childModel ? shortModel(childModel) : undefined,
			...(s.childLive?.thinking ? [`thinking ${s.childLive.thinking}`] : []),
			...(s.childLive?.isStreaming ? ["streaming"] : []),
			`${stateWord} ${formatDuration(s.elapsedMs)}`,
			...(s.hardMs ? `/ ${formatDuration(s.hardMs)} hard` : []),
			s.turns.length ? `you ${s.turns.length}` : undefined,
		].filter(Boolean).join(" · ");

		// Timeline window: follow (end) unless scrolled.
		const lines = this.timeline();
		const end = Math.max(0, lines.length - this.scrollFromEnd);
		const start = Math.max(0, end - CONTENT_ROWS);
		const window = lines.slice(start, end);
		const more = [start > 0 ? `↑${start}` : "", end < lines.length ? `↓${lines.length - end}` : ""].filter(Boolean).join(" ");

		// Each timeline line colored by its glyph; a "you" turn in accent.
		const rows: string[] = [...Array<string>(Math.max(0, CONTENT_ROWS - window.length)).fill(""), ...window].map((l) => {
			if (!l) return pad("");
			if (l.startsWith("▸ you:")) return pad(l, "accent");
			if (l.startsWith("▸ model:")) return pad(l, "dim");
			if (l.startsWith("✓")) return pad(l, "success");
			if (l.startsWith("✗") || l.startsWith("⚠")) return pad(l, "error");
			if (l.startsWith("▣") || l.startsWith("◉")) return pad(l, "accent");
			if (l.startsWith("?")) return pad(l, "warning");
			return pad(l, "text");
		});

		// Input row: draft + cursor; error flash for 3 s after a rejected send.
		const flash = this.lastError && Date.now() - this.lastError.at < ERROR_FLASH_MS ? this.lastError : undefined;
		let inputText: string;
		let inputColor: ThemeColor = "accent";
		if (flash) {
			inputText = `» ${flash.message}`;
			inputColor = "error";
		} else if (!s.live) {
			inputText = "» run finished — esc to continue";
			inputColor = "dim";
		} else {
			inputText = this.draft.length ? `» ${this.draft}▏` : "» ";
			if (this.draft.length === 0) inputColor = this.cancelArmed ? "error" : "dim";
		}

		let hint: string;
		let hintColor: ThemeColor = "dim";
		if (this.cancelArmed && !flash) {
			hint = "x again: CONFIRM cancel · esc disarm";
			hintColor = "error";
		} else if (this.scrollFromEnd > 0) {
			hint = `↑↓ scroll · f follow · ${more}`;
		} else if (s.live) {
			hint = `enter send · esc back · x cancel run${more ? ` · ${more}` : ""}`;
		} else {
			hint = "esc back";
		}

		const lines_out: string[] = [top, pad(header, "accent"), pad(""), ...rows, pad(inputText, inputColor), pad(hint, hintColor), bottom];

		// Belt-and-braces: hard-clip to exactly TALK_ROWS and to the width.
		const clipped = lines_out.slice(0, TALK_ROWS);
		while (clipped.length < TALK_ROWS) clipped.splice(3, 0, pad(""));
		return clipped.map((l) => (visibleWidth(l) > w ? truncateToWidth(l, w) : l));
	}
}

/** `SteerRecord[]` → `TalkTurn[]` placed after the feed (for a receipt with no feed timing). */
export function steersToTurns(steers: readonly SteerRecord[]): TalkTurn[] {
	return steers.map((t) => ({ source: t.source, text: t.message, afterFeedIndex: Number.MAX_SAFE_INTEGER }));
}
