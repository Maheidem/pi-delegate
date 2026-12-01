/**
 * Event-card — the shared "event card" block for middle-of-run informational
 * messages (background progress lines, the blocked-waiting question block,
 * delegate start/terminal messages). Every one of them used to render as
 * bare gray text; they now get the same styled treatment as the panels:
 * a rounded box on the custom-message background, a bold accent label on
 * the header band, dimmed body lines. The words are unchanged — only the
 * layout changes; no new text is added or removed.
 *
 * Pure layout (theme-driven): the pure lines function is unit-testable
 * without a Pi session, and the component wrapper is the only Pi-facing
 * piece. Headless fallbacks return plain text — output never disappears.
 */

import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

/**
 * The glyph vocabulary of the feed (transcript-feed.ts), reused on the chat cards'
 * header band: ● running · ✓ done · ✗ failed · ⚠ degraded · ? question ·
 * ▣ handoff · ◉ settled. One language across chat, dashboard and talk screen.
 */
export const EVENT_GLYPHS = {
	running: "●",
	done: "✓",
	failed: "✗",
	degraded: "⚠",
	question: "?",
	note: "ℹ",
	handoff: "▣",
	settled: "◉",
} as const;
export type EventGlyph = (typeof EVENT_GLYPHS)[keyof typeof EVENT_GLYPHS];

export interface EventCardSpec {
	/** Bold header line (e.g. `? background del_abc…: asks (topic)`). */
	label: string;
	/** Body lines, one per row, verbatim (blank lines kept as blank rows). */
	bodyLines: string[];
}

/**
 * Render the card body rows for `width` (never wider than `width`).
 * `theme` may be undefined — headless renderers then get plain text.
 * Returns `[topBorder, ...bodyRows, bottomBorder]` (or just the label when
 * the width is degenerate).
 */
export function eventCardLines(theme: Theme | undefined, width: number, spec: EventCardSpec): string[] {
	const w = Math.max(1, Math.floor(width));
	if (!theme?.fg) return [spec.label, ...spec.bodyLines];
	if (w <= 2) return [truncateToWidth(spec.label, w)];

	const inner = Math.max(1, w - 4); // │ + space on each side
	const bgLine = (line: string): string => {
		const visLen = visibleWidth(line);
		const padded = visLen < w ? line + " ".repeat(w - visLen) : line;
		if (theme.bg) return theme.bg("customMessageBg", truncateToWidth(padded, w));
		return truncateToWidth(padded, w);
	};
	const borderColor = (s: string) => theme.fg("border", s);

	// Header band: rounded corner + bold accent label + tail + rounded corner.
	// The space between the corners is `w - 2` (not `inner`): the label lives
	// on the top border line itself, not inside a side-bar row.
	const label = theme.bold(theme.fg("accent", ` ${spec.label} `));
	const clippedLabel = truncateToWidth(label, Math.max(1, w - 2), "", false);
	const tail = "─".repeat(Math.max(0, w - 2 - visibleWidth(clippedLabel)));
	const top = borderColor("╭") + clippedLabel + borderColor(tail + "╮");
	const bottom = borderColor(`╰${"─".repeat(Math.max(0, w - 2))}╯`);

	const rows: string[] = [bgLine(top)];
	for (const line of spec.bodyLines) {
		const body = theme.fg("dim", truncateToWidth(line, inner - 2));
		const visLen = visibleWidth(body);
		const padded = body + " ".repeat(Math.max(0, inner - visLen));
		rows.push(bgLine(borderColor("│") + " " + padded + " " + borderColor("│")));
	}
	rows.push(bgLine(bottom));
	return rows;
}

/**
 * A one-line event: the accent label alone, on the message background, no box.
 * For frequent low-weight events (progress reports). Width-safe; headless → the label.
 */
export function eventLineLines(theme: Theme | undefined, width: number, label: string): string[] {
	const w = Math.max(1, Math.floor(width));
	if (!theme?.fg) return [truncateToWidth(label, w)];
	const styled = theme.bold(theme.fg("accent", label));
	const line = truncateToWidth(styled, w, "");
	if (theme.bg) return [theme.bg("customMessageBg", line)];
	return [line];
}

/** The compact counterpart of EventCard: same label grammar, one row, no frame. */
export class EventLine implements Component {
	private readonly theme: Theme | undefined;
	private readonly label: string;
	constructor(theme: Theme | undefined, label: string) {
		this.theme = theme;
		this.label = label;
	}
	invalidate(): void {}
	render(width: number): string[] {
		return eventLineLines(this.theme, width, this.label);
	}
}

/**
 * Custom-message component wrapper for the event card. Stateless; `render`
 * is pure so it can be called with any width.
 */
export class EventCard implements Component {
	private readonly theme: Theme | undefined;
	private readonly spec: EventCardSpec;

	constructor(theme: Theme | undefined, spec: EventCardSpec) {
		this.theme = theme;
		this.spec = spec;
	}

	invalidate(): void {}

	render(width: number): string[] {
		return eventCardLines(this.theme, width, this.spec);
	}
}

/**
 * Split a message's text into (label, bodyLines) — the label is the first
 * line, the body is every line after it (blank separator lines kept; the
 * card drops nothing). Returns undefined label/body for empty text.
 */
export function eventCardSpec(text: string): EventCardSpec | undefined {
	const lines = text.split("\n");
	if (lines.length === 0 || lines.every((l) => l.length === 0)) return undefined;
	const label = lines[0] ?? "";
	const bodyLines = lines.slice(1);
	return { label, bodyLines };
}
