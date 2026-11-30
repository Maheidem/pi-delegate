/**
 * Event-card renderer tests — the shared "event card" block for
 * middle-of-run informational messages (progress / goal-wait / delegate
 * start / terminal messages). Width safety at the same widths as the
 * panels, bold accent label on the header band, dimmed body, and the
 * headless plain-text fallback.
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";

import { eventCardLines, eventCardSpec, EventCard } from "../extensions/ui/event-card.ts";

// Identity-ish fake theme (ANSI-free so width math is exact) — tracks what
// colors the renderer asks for.
function fakeTheme() {
	const asks: Record<string, string> = {};
	const theme = {
		fg: (kind: string, s: string) => {
			asks[kind] = (asks[kind] ?? "") + s;
			return s;
		},
		bold: (s: string) => s,
		bg: (kind: string, s: string) => {
			asks[`bg:${kind}`] = (asks[`bg:${kind}`] ?? "") + s;
			return s;
		},
	} as never;
	return { theme, asks };
}

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const widths = [80, 62, 20, 1];

test("event-card: renders a rounded box with the label in the header band and dimmed body", () => {
	const { theme, asks } = fakeTheme();
	const lines = eventCardLines(theme, 80, {
		label: "? background del_abcdef0123: asks (topic)",
		bodyLines: ["", "the body line", "second body line"],
	});
	// top border, body rows, bottom border — at least the frame.
	assert.ok(lines.length >= 3, `expected at least frame rows, got ${lines.length}`);
	assert.ok(strip(lines[0]!).startsWith("╭") && strip(lines[0]!).endsWith("╮"), "rounded top border");
	assert.ok(strip(lines[lines.length - 1]!).startsWith("╰") && strip(lines[lines.length - 1]!).endsWith("╯"), "rounded bottom border");
	// side bars on body rows
	for (const line of lines.slice(1, -1)) {
		assert.ok(strip(line).startsWith("│") && strip(line).endsWith("│"), `body row keeps side bars: ${strip(line)}`);
	}
	// bold accent label on the header band
	assert.ok(asks["accent"] && asks["accent"].includes("? background del_abcdef0123: asks (topic)"), "bold accent label in the header band");
	// dimmed body text
	assert.ok(asks["dim"] && asks["dim"].includes("the body line") && asks["dim"].includes("second body line"), "dimmed body lines");
	// custom-message background applied to every row (headless kinds render plain)
	assert.ok(asks["bg:customMessageBg"], "card rows get the customMessageBg background");
});

test("event-card: never exceeds the width at 80/62/20/1 (label and long body lines)", () => {
	const { theme } = fakeTheme();
	const longLabel = "? background " + "x".repeat(200);
	const longBody = "y".repeat(200);
	for (const w of widths) {
		const lines = eventCardLines(theme, w, { label: longLabel, bodyLines: [longBody, "second"] });
		assert.ok(lines.length >= 1, `width ${w}: must render at least one line`);
		for (const line of lines) {
			const len = strip(line).length;
			assert.ok(len <= w, `width ${w}: line must not overflow (got ${len}): ${strip(line)}`);
		}
	}
});

test("event-card: empty body still renders the card frame", () => {
	const { theme } = fakeTheme();
	const lines = eventCardLines(theme, 60, { label: "? background d: asks (t)", bodyLines: [] });
	assert.ok(strip(lines[0]!).startsWith("╭") && strip(lines[lines.length - 1]!).startsWith("╰"), "frame renders with no body");
	assert.strictEqual(lines.length, 2);
});

test("event-card: headless fallback renders plain text (no theme)", () => {
	const lines = eventCardLines(undefined, 60, { label: "label", bodyLines: ["one", "two"] });
	assert.deepEqual(lines, ["label", "one", "two"]);
});

test("event-card: degenerate width (1–2) renders the plain label, never empty", () => {
	const { theme } = fakeTheme();
	for (const w of [1, 2]) {
		const lines = eventCardLines(theme, w, { label: "label", bodyLines: ["body"] });
		assert.ok(lines.length >= 1 && strip(lines[0]!).length <= w, `width ${w}: renders a clipped label`);
	}
});

test("event-card: eventCardSpec splits label (first line) from body (rest)", () => {
	const spec = eventCardSpec("? background d: asks (t)\n\nbody line one\nbody line two");
	assert.deepEqual(spec, {
		label: "? background d: asks (t)",
		bodyLines: ["", "body line one", "body line two"],
	});
	// empty text yields no spec
	assert.equal(eventCardSpec(""), undefined);
	assert.equal(eventCardSpec("\n\n"), undefined);
});

test("event-card: EventCard component renders the same lines (stateless)", () => {
	const { theme } = fakeTheme();
	const spec = { label: "label", bodyLines: ["body"] };
	const card = new EventCard(theme, spec);
	assert.deepEqual(card.render(60), eventCardLines(theme, 60, spec));
});
