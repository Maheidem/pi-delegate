/**
 * TalkView — the conversation surface (approved in the HTML prototype).
 * The spec that matters most here is the RENDER CONTRACT: exactly TALK_ROWS
 * lines every frame, at any width, or pi smears the composer. Headless: theme
 * and keybindings injected.
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import { TalkView, spliceTurns, steersToTurns, TALK_ROWS, type TalkViewHost, type TalkViewState, type TalkTurn } from "../extensions/ui/talk-view.ts";
import type { SteerRecord } from "../extensions/types.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as Theme;
const kb = {
	matches: (data: string, action: string) =>
		({ "tui.select.cancel": ["\x1b"], "tui.select.up": ["\x1b[A"], "tui.select.down": ["\x1b[B"] }[action] ?? []).includes(data),
	matchesKey: () => false,
	getKeys: () => [],
} as never;

const FEED = ["+1s ▶ bash npm test", "+2s ✓ bash ok", "+3s ✎ I'll check the config", "+4s ▣ handoff"];

function state(over: Partial<TalkViewState> = {}): TalkViewState {
	return { runId: "del_20261201T124902Z_675f5038", role: "research", model: "zai/glm-5-turbo", elapsedMs: 144_000, feedLines: [...FEED], turns: [], live: true, ...over };
}

function harness(events: string[], st: TalkViewState, sendResult: { ok: true } | { ok: false; error: string } = { ok: true }) {
	const view = new TalkView({
		theme,
		keybindings: kb,
		state: () => st,
		onSend: (text) => { events.push(`send:${text}`); return sendResult; },
		onClose: () => events.push("close"),
		onCancel: () => events.push("cancel"),
	} satisfies TalkViewHost as TalkViewHost);
	return view;
}

const plain = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));

// ── the render contract ────────────────────────────────────────────────────
test("talk-view: renders EXACTLY TALK_ROWS lines at widths 100 / 40 / 20 — the fixed-frame contract", () => {
	const v = harness([], state());
	for (const w of [100, 40, 20]) {
		const lines = plain(v.render(w));
		assert.equal(lines.length, TALK_ROWS, `width ${w}: ${lines.length} lines`);
		assert.equal(lines[0]!.startsWith("╭─ Talking "), true, `width ${w}: top border with the title`);
		assert.equal(lines.at(-1)!.startsWith("╰"), true, `width ${w}: bottom border`);
		for (const l of lines) assert.ok(l.length <= w, `width ${w}: line clipped (${JSON.stringify(l)})`);
	}
	assert.equal(TALK_ROWS, 24);
});

test("talk-view: height does not change as the feed grows or the state flips — the smear guard", () => {
	const heights = new Set<number>();
	for (const feed of [[], FEED.slice(0, 1), FEED, Array.from({ length: 80 }, (_, i) => `+${i}s ▶ tool ${i}`)]) {
		heights.add(plain(harness([], state({ feedLines: feed })).render(80)).length);
	}
	heights.add(plain(harness([], state({ live: false, state: "succeeded" })).render(80)).length);
	heights.add(plain(harness([], state({ cancelled: true })).render(80)).length);
	assert.deepEqual([...heights], [TALK_ROWS]);
});

test("talk-view: one space of inner padding on every body line; right border aligned", () => {
	const lines = plain(harness([], state()).render(60));
	for (const l of lines.slice(1, -1)) {
		assert.ok(l.startsWith("│ ") && l.endsWith(" │"), `padding: ${JSON.stringify(l)}`);
		assert.equal(l.length, 60, `aligned: ${JSON.stringify(l)}`);
	}
});

// ── the timeline ───────────────────────────────────────────────────────────
test("spliceTurns: live turns are spliced at their exact index, in order", () => {
	const turns: TalkTurn[] = [
		{ source: "user", text: "stop hunting the MCP", afterFeedIndex: 2 },
		{ source: "model", text: "use local evidence", afterFeedIndex: 2 },
		{ source: "user", text: "thanks", afterFeedIndex: 4 },
	];
	const out = spliceTurns(FEED, turns);
	assert.deepEqual(out, [FEED[0], FEED[1], "▸ you: stop hunting the MCP", "▸ model: use local evidence", FEED[2], FEED[3], "▸ you: thanks"]);
});

test("spliceTurns: receipt steers are placed by timestamp against the feed's +Ns stamps", () => {
	const startMs = Date.parse("2026-12-01T12:00:00.000Z");
	const recs: SteerRecord[] = [
		{ seq: 1, at: new Date(startMs + 2_500).toISOString(), message: "first", source: "user", bytes: 5 },
		{ seq: 2, at: new Date(startMs + 9_000).toISOString(), message: "after all", source: "model", bytes: 9 },
	];
	const out = spliceTurns(FEED, recs, { startMs });
	// +2.5s is AFTER the +2s line and before +3s — the stamp orders it there
	assert.deepEqual(out, [FEED[0], FEED[1], "▸ you: first", FEED[2], FEED[3], "▸ model: after all"]);
	// without a start, receipt turns follow the feed (never mis-ordered)
	assert.deepEqual(spliceTurns(FEED, recs), [...FEED, "▸ you: first", "▸ model: after all"]);
	assert.deepEqual(spliceTurns(FEED, []), FEED, "no turns → the feed itself");
});

test("steersToTurns: a receipt turn lands after the feed", () => {
	assert.deepEqual(steersToTurns([{ seq: 1, at: "t", message: "hi", source: "user", bytes: 2 }]), [{ source: "user", text: "hi", afterFeedIndex: Number.MAX_SAFE_INTEGER }]);
});

test("talk-view: your turns render in the timeline as '▸ you:' and the follow window shows the end", () => {
	const v = harness([], state({ turns: [{ source: "user", text: "use local evidence", afterFeedIndex: 2 }] }));
	const body = plain(v.render(80)).join("\n");
	const iFeed0 = body.indexOf(FEED[0]!), iTurn = body.indexOf("▸ you: use local evidence"), iFeed2 = body.indexOf(FEED[2]!);
	assert.ok(iFeed0 >= 0 && iTurn > iFeed0 && iFeed2 > iTurn, "turn sits between the feed lines it arrived between");
	assert.match(body, /you 1/, "the header counts your turns");
});

test("talk-view: the window follows the end and ↑ scrolls back, f re-follows", () => {
	const long = Array.from({ length: 60 }, (_, i) => `+${i}s ▶ tool ${i}`);
	const v = harness([], state({ feedLines: long }));
	let body = plain(v.render(80));
	assert.ok(body.some((l) => l.includes("tool 59")), "following: the newest line is visible");
	assert.ok(!body.some((l) => l.includes("tool 0")), "…and the oldest is not");
	v.handleInput("\x1b[A"); v.handleInput("\x1b[A");
	body = plain(v.render(80));
	assert.ok(!body.some((l) => l.includes("tool 59")), "scrolled: the newest line left the window");
	assert.ok(body.some((l) => l.includes("↑")), "the hint shows the scroll position");
	v.handleInput("f");
	body = plain(v.render(80));
	assert.ok(body.some((l) => l.includes("tool 59")), "f: following again");
});

// ── honest header ──────────────────────────────────────────────────────────
test("talk-view: header says running / finishing / the terminal state — never 'finished' while live", () => {
	assert.match(plain(harness([], state()).render(80))[1]!, /running 2m 24s/); // formatDuration's spacing
	assert.match(plain(harness([], state({ cancelled: true })).render(80))[1]!, /finishing/);
	assert.match(plain(harness([], state({ live: false, state: "failed" })).render(80))[1]!, /failed/);
	assert.doesNotMatch(plain(harness([], state()).render(80))[1]!, /finished/);
});

test("talk-view: a pending child question is a line in the timeline", () => {
	const body = plain(harness([], state({ pendingQuestion: "choice" })).render(80)).join("\n");
	assert.match(body, /\? question pending \(choice\)/);
});

// ── keys ───────────────────────────────────────────────────────────────────
test("talk-view: typing builds a draft; enter sends the trimmed text and clears it", () => {
	const ev: string[] = [];
	const v = harness(ev, state());
	for (const ch of "  stop it ") v.handleInput(ch);
	assert.match(plain(v.render(80)).join("\n"), /»\s+stop it ▏/, "draft with the cursor");
	v.handleInput("\r");
	assert.deepEqual(ev, ["send:stop it"]);
	assert.doesNotMatch(plain(v.render(80)).join("\n"), /stop it/, "draft cleared after a send");
});

test("talk-view: empty enter does nothing; enter when the run is not live does nothing", () => {
	const ev: string[] = [];
	const v = harness(ev, state());
	v.handleInput("\r");
	const dead = harness(ev, state({ live: false }));
	for (const ch of "x") dead.handleInput(ch);
	dead.handleInput("\r");
	assert.deepEqual(ev, [], "no send, and no draft could even be typed");
});

test("talk-view: esc discards the draft first, then disarms a cancel, then closes", () => {
	const ev: string[] = [];
	const v = harness(ev, state());
	v.handleInput("a");
	v.handleInput("\x1b"); // → draft discarded
	assert.deepEqual(ev, []);
	v.handleInput("x"); // arm
	assert.match(plain(v.render(80)).join("\n"), /CONFIRM cancel/);
	v.handleInput("\x1b"); // → disarm
	assert.deepEqual(ev, []);
	v.handleInput("\x1b"); // → close
	assert.deepEqual(ev, ["close"]);
});

test("talk-view: x arms cancel only with an empty draft; a second x cancels", () => {
	const ev: string[] = [];
	const v = harness(ev, state());
	v.handleInput("x"); v.handleInput("x");
	assert.deepEqual(ev, ["cancel"]);
	const w = harness(ev, state());
	for (const ch of "exact") w.handleInput(ch);
	w.handleInput("x");
	assert.deepEqual(ev, ["cancel"], "an x inside a message is a character, never a cancel");
});

test("talk-view: a rejected send flashes the runner's error and KEEPS the draft (shown again once the flash expires)", () => {
	const ev: string[] = [];
	const v = harness(ev, state(), { ok: false, error: "run is no longer live" });
	for (const ch of "hello") v.handleInput(ch);
	v.handleInput("\r");
	assert.deepEqual(ev, ["send:hello"], "the send was attempted");
	// During the 3 s flash the error owns the input row…
	assert.match(plain(v.render(80)).join("\n"), /» run is no longer live/);
	// …and the draft is still there underneath: expire the flash by moving the clock.
	const realNow = Date.now;
	Date.now = () => realNow() + 4000;
	try {
		const body = plain(v.render(80)).join("\n");
		assert.match(body, /» hello▏/, "the draft is preserved for a retry (cursor glued to the text)");
		assert.doesNotMatch(body, /run is no longer live/, "the flash expired");
	} finally {
		Date.now = realNow;
	}
	// A retry sends the SAME text — nothing was lost.
	v.handleInput("\r");
	assert.deepEqual(ev, ["send:hello", "send:hello"]);
});

test("talk-view: when the run is not live the input row says so and typing is ignored", () => {
	const v = harness([], state({ live: false, state: "succeeded" }));
	v.handleInput("a");
	const body = plain(v.render(80)).join("\n");
	assert.match(body, /run finished — esc to continue/);
	assert.doesNotMatch(body, /» a/);
});
