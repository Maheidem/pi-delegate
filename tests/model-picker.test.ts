/**
 * Child model picker — the list widget, its option builder, and the
 * search / select / cancel / inherited paths. ( selector for available models, 2026-12-01 )
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import { ModelPickerComponent, modelPickerOptions, INHERIT_VALUE, TYPE_VALUE } from "../extensions/ui/model-picker.ts";

/** Minimal theme: identity colours, so rendered lines are plain text. */
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as never;
const fakeTui = { requestRender() {} } as never;

function harness(options: ReturnType<typeof modelPickerOptions>, current?: string) {
	const events: string[] = [];
	const picker = new ModelPickerComponent(fakeTui, options, current, {
		theme,
		onSelect: (v) => events.push(`select:${v}`),
		onCancel: () => events.push("cancel"),
	});
	return { picker, events };
}

const OPTS = modelPickerOptions([
	{ provider: "zai", id: "glm-5-turbo" },
	{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
]);

test("modelPickerOptions: provider/id values, sorted, name only when it differs from the id", () => {
	assert.deepEqual(OPTS, [
		{ value: "anthropic/claude-opus-5-5", label: "anthropic/claude-opus-5-5", description: "Claude Opus 5.5" },
		{ value: "zai/glm-5-turbo", label: "zai/glm-5-turbo", description: undefined },
	]);
	assert.deepEqual(modelPickerOptions([]), []);
});

test("picker: renders inherited + every option + type-a-model, and marks the current pin", () => {
	const { picker } = harness(OPTS, "zai/glm-5-turbo");
	const lines = picker.render(100).join("\n");
	assert.match(lines, /Child model/);
	assert.match(lines, /\(inherited\)/);
	assert.match(lines, /anthropic\/claude-opus-5-5/);
	assert.match(lines, /zai\/glm-5-turbo/);
	assert.match(lines, /Type a model…/);
	// the current pin carries the ✓ marker; inherited does not
	assert.match(lines, /✓ zai\/glm-5-turbo/);
	assert.doesNotMatch(lines, /✓ \(inherited\)/);
});

test("picker: with no pin, (inherited) is the preselected row", () => {
	const { picker } = harness(OPTS, undefined);
	const lines = picker.render(100);
	assert.ok(lines.some((l) => l.includes("→") && l.includes("(inherited)")), lines.join("\n"));
});

test("picker: enter on the preselected row selects it; inherited clears the pin", () => {
	const { picker, events } = harness(OPTS, undefined);
	picker.handleInput("\r"); // tui.select.confirm → SelectList → onSelect
	assert.deepEqual(events, [`select:${INHERIT_VALUE}`]);
});

test("picker: down then enter selects the first available model", () => {
	const { picker, events } = harness(OPTS, undefined);
	picker.handleInput("\x1b[B"); // down
	picker.handleInput("\r");
	assert.deepEqual(events, ["select:anthropic/claude-opus-5-5"]);
});

test("picker: typing filters the list; enter picks the filtered match", () => {
	const { picker, events } = harness(OPTS, undefined);
	for (const ch of "opus") picker.handleInput(ch);
	const lines = picker.render(100).join("\n");
	assert.match(lines, /claude-opus-5-5/);
	assert.doesNotMatch(lines, /glm-5-turbo/);
	picker.handleInput("\r");
	assert.deepEqual(events, ["select:anthropic/claude-opus-5-5"]);
});

test("picker: a query with no match shows an inert row and enter does not select", () => {
	const { picker, events } = harness(OPTS, undefined);
	for (const ch of "zzzz") picker.handleInput(ch);
	assert.match(picker.render(100).join("\n"), /no match/);
	picker.handleInput("\r");
	assert.deepEqual(events, []);
});

test("picker: escape cancels", () => {
	const { picker, events } = harness(OPTS, undefined);
	picker.handleInput("\x1b"); // tui.select.cancel
	assert.deepEqual(events, ["cancel"]);
});

test("picker: the Type-a-model entry is reachable and returns TYPE_VALUE", () => {
	const { picker, events } = harness(OPTS, undefined);
	for (const ch of "type") picker.handleInput(ch);
	picker.handleInput("\r");
	assert.deepEqual(events, [`select:${TYPE_VALUE}`]);
});
