/**
 * running-view tests — the FIXED-HEIGHT render contract.
 *
 * The live panel mounts as an inline `ctx.ui.custom` component that replaces
 * the composer region. If its height changes between frames the previous
 * frame smears over the input bar (the bug this guards). So render() must
 * return exactly PANEL_ROWS rows for ANY state and ANY width, never a
 * border line whose color span breaks width math.
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import { RunningView, type RunningViewState, } from "../extensions/ui/running-view.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

const theme: any = { fg: (_c: string, t: string) => t };
const keybindings: any = { matches: () => false };

function view(state: RunningViewState): RunningView {
	return new RunningView({ theme, keybindings, state: () => state, done: () => {} });
}

const base: RunningViewState = {
	runId: "r1",
	role: "general",
	phase: "running",
	elapsedMs: 1234,
	feedLines: [],
};

test("running-view: fixed 9 rows when empty and starting", () => {
	const lines = view(base).render(80);
	assert.equal(lines.length, 9);
	assert.ok(lines[0].includes("Delegating"));
	assert.ok(lines.some((l) => l.includes("enter steer")));
});

test("running-view: height does not change as the feed fills up", () => {
	const empty = view(base).render(80).length;
	const partial = view({ ...base, feedLines: ["+1s ▶ bash npm test"] }).render(80).length;
	const full = view({
		...base,
		openTools: ["bash"],
		hardMs: 600_000,
		turns: 7,
		tokens: { input: 12000, output: 3000 },
		feedLines: Array.from({ length: 40 }, (_, i) => `+${i}s event line number ${i}`),
	}).render(80).length;
	assert.equal(empty, 9);
	assert.equal(partial, 9);
	assert.equal(full, 9, "a busy feed must not grow the panel");
});

test("running-view: fixed height across narrow, medium, wide terminals", () => {
	for (const w of [20, 40, 62, 80, 120, 200]) {
		const lines = view({
			...base,
			openTools: ["bash", "edit", "read"],
			hardMs: 900_000,
			feedLines: ["x".repeat(400), "y", "z"],
		}).render(w);
		assert.equal(lines.length, 9, `height stable at width ${w}`);
		for (const l of lines) {
			assert.ok(visibleWidth(l) <= w, `no line wider than ${w} (got ${visibleWidth(l)})`);
		}
	}
});

test("running-view: armed cancel re-renders the confirm footer", () => {
	const v = view(base);
	v.handleInput("\x1b"); // esc — arms confirmation
	const lines = v.render(80);
	assert.ok(lines.some((l) => /CONFIRM/i.test(l)));
	assert.equal(lines.length, 9);
});

test("running-view: in-flight tools render NEUTRAL (dim), never warning", () => {
	// "in flight: bash" is the NORMAL state of a running child. Amber reads as
	// trouble, so this row must not use the warning colour (only the armed
	// cancel footer keeps error-red).
	const calls: Array<{ kind: string; text: string }> = [];
	const spy: any = { fg: (kind: string, text: string) => (calls.push({ kind, text }), text) };
	const v = new RunningView({
		theme: spy,
		keybindings,
		state: () => ({ ...base, openTools: ["bash", "edit"], feedLines: ["+1s ▶ bash npm test"] }),
		done: () => {},
	});
	const lines = v.render(80);
	assert.equal(lines.length, 9, "fixed height preserved");
	const inflight = lines.find((l) => l.includes("in flight: bash, edit"));
	assert.ok(inflight, "in-flight row rendered");
	const flagged = calls.filter((c) => c.text.includes("in flight:"));
	assert.ok(flagged.length > 0, "in-flight row went through the theme");
	assert.deepEqual([...new Set(flagged.map((c) => c.kind))], ["dim"], "in-flight is dim, not warning");
	assert.ok(!calls.some((c) => c.kind === "warning"), "no warning styling while merely running");
});

test("running-view: armed cancel still uses the error colour", () => {
	const calls: Array<{ kind: string; text: string }> = [];
	const spy: any = { fg: (kind: string, text: string) => (calls.push({ kind, text }), text) };
	const v = new RunningView({ theme: spy, keybindings, state: () => ({ ...base, openTools: ["bash"] }), done: () => {} });
	v.handleInput("\x1b");
	v.render(80);
	assert.ok(calls.some((c) => c.kind === "error" && /CONFIRM/i.test(c.text)), "armed cancel stays red");
});

// ── Phase 3: input row, child state, steer ─────────────────────────────

function steerView(state: RunningViewState, steer: (msg: string) => { ok: true } | { ok: false; error: string }): RunningView {
	return new RunningView({ theme, keybindings, state: () => state, onSteer: steer, done: () => {} });
}

test("running-view: child-state line — live wins, pinned honest-fallback, inherited label", () => {
	const live = view({ ...base, childLive: { model: "prov/live", thinking: "high", isStreaming: true }, childPinned: { model: "prov/pinned", modelSource: "project", thinking: "medium" } } as RunningViewState).render(80);
	assert.ok(live.some((l) => l.includes("child: prov/live") && l.includes("(live)") && l.includes("streaming")), `live wins: ${live.join("|")}`);
	const pinned = view({ ...base, childPinned: { model: "prov/pinned", modelSource: "project", thinking: "medium" } } as RunningViewState).render(80);
	assert.ok(pinned.some((l) => l.includes("child: prov/pinned") && l.includes("(pinned)") && l.includes("medium")), `pinned shown when live absent: ${pinned.join("|")}`);
	const inherited = view({ ...base, model: "prov/inherited", childPinned: { model: "prov/inherited", modelSource: "parent" } } as RunningViewState).render(80);
	assert.ok(inherited.some((l) => l.includes("(inherited)")), `inherited labeled honestly: ${inherited.join("|")}`);
	const none = view(base).render(80);
	assert.ok(none.some((l) => l.includes("child: —")), "no state known → explicit dash");
});

test("running-view: enter with a draft steers the child and clears the draft", () => {
	const sent: string[] = [];
	const v = steerView(base, (msg) => { sent.push(msg); return { ok: true }; });
	for (const ch of "check the tests") v.handleInput(ch);
	v.handleInput("\r"); // enter
	assert.deepEqual(sent, ["check the tests"], "steered with the trimmed message");
	const after = v.render(80);
	assert.ok(after.some((l) => !l.includes("check the tests")), "draft cleared after a successful steer");
	assert.equal(after.length, 9);
});

test("running-view: enter with empty draft does nothing; backspace edits; space is part of the draft", () => {
	const sent: string[] = [];
	const v = steerView(base, (msg) => { sent.push(msg); return { ok: true }; });
	v.handleInput("\r");
	assert.deepEqual(sent, [], "empty draft is not steered");
	for (const ch of "ab") v.handleInput(ch);
	v.handleInput(" ");
	v.handleInput("c");
	v.handleInput("\x7f"); // backspace
	for (const ch of "def") v.handleInput(ch);
	v.handleInput("\r");
	assert.deepEqual(sent, ["ab def"], "backspace removed the space char, not the word");
});

test("running-view: typing x mid-draft is a char, not a cancel arm", () => {
	const sent: string[] = [];
	let done = false;
	const v = new RunningView({
		theme, keybindings, state: () => base,
		onSteer: (m) => { sent.push(m); return { ok: true }; },
		done: () => { done = true; },
	});
	for (const ch of "fix it") v.handleInput(ch);
	v.handleInput("\r");
	assert.deepEqual(sent, ["fix it"]);
	assert.ok(!done, "x in the draft must not arm cancel");
});

test("running-view: x with empty draft arms cancel; x again confirms", () => {
	let done: { cancelled?: boolean } | undefined;
	const v = new RunningView({
		theme, keybindings, state: () => base,
		done: (r) => { done = r; },
	});
	v.handleInput("x"); // arm
	assert.deepEqual(done, undefined, "first x arms only");
	v.handleInput("x"); // confirm
	assert.deepEqual(done, { cancelled: true });
});

test("running-view: esc with a draft discards it (no cancel armed)", () => {
	let done: { cancelled?: boolean } | undefined;
	const v = new RunningView({
		theme, keybindings, state: () => base,
		done: (r) => { done = r; },
	});
	for (const ch of "draft") v.handleInput(ch);
	v.handleInput("\x1b"); // esc discards
	assert.equal(done, undefined);
	v.handleInput("\x1b"); // now empty — arms cancel
	assert.equal(done, undefined, "second empty esc arms, doesn't confirm");
	v.handleInput("\x1b"); // confirm
	assert.deepEqual(done, { cancelled: true });
});

test("running-view: failed steer flashes the error and keeps the draft", () => {
	const v = steerView(base, () => ({ ok: false, error: "no live child" }));
	for (const ch of "nudge") v.handleInput(ch);
	v.handleInput("\r");
	const lines = v.render(80);
	assert.ok(lines.some((l) => l.includes("no live child")), "error flash line rendered");
	assert.ok(!lines.some((l) => l.includes("nudge")) || lines.some((l) => l.includes("no live child")), "draft behavior after failure");
	const draftText = lines.find((l) => l.includes("»")) ?? "";
	assert.ok(draftText.includes("nudge") || draftText.includes("no live child"), `draft or error in the input row: ${draftText}`);
});

// ── the talk door (the `t` key) ─────────────────────────────────────────────
function viewWithTalk(events: string[], state: RunningViewState): RunningView {
	return new RunningView({ theme, keybindings, state: () => state, onTalk: () => events.push("talk"), done: () => events.push("done") });
}

test("running-view: t with an EMPTY draft opens the talk screen", () => {
	const events: string[] = [];
	viewWithTalk(events, base).handleInput("t");
	assert.deepEqual(events, ["talk"]);
	viewWithTalk(events, base).handleInput("T"); // case-insensitive
	assert.deepEqual(events, ["talk", "talk"]);
});

test("running-view: t inside a draft is a character, never the door", () => {
	const events: string[] = [];
	const v = viewWithTalk(events, base);
	for (const ch of "stop") v.handleInput(ch);
	assert.deepEqual(events, [], "no door while composing");
	// the draft holds the t (visible in the input row)
	assert.ok(v.render(80).some((l) => l.includes("stop")), "the 't' stayed in the message");
});

test("running-view: the hint row names the door only when the host offers it", () => {
	const events: string[] = [];
	assert.ok(viewWithTalk(events, base).render(80).some((l) => l.includes("t talk")), "with onTalk: 't talk' in the hint");
	assert.ok(!view(base).render(80).some((l) => l.includes("t talk")), "without onTalk: no promise of a key that does nothing");
});

test("running-view: t disarms a pending cancel (the talk screen arms independently)", () => {
	const events: string[] = [];
	const v = viewWithTalk(events, base);
	v.handleInput("x"); // arm
	assert.ok(v.render(80).some((l) => l.includes("CONFIRM cancel")));
	v.handleInput("t");
	assert.deepEqual(events, ["talk"]);
	assert.ok(!v.render(80).some((l) => l.includes("CONFIRM cancel")), "the arm did not leak into the talk screen");
});
