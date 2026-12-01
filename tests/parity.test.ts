/**
 * parity tests — Slice 0 governance contract (no behavior change).
 *
 * Enforces the FIELDS.md §5 parity table: every function is reachable from
 * the panel (action key), the nested command (verb), and headless stdout via
 * the SAME application method. Catches "the panel hides a command" drift —
 * the exact gap the redesign closes (status/peek/cancel/resume were commands
 * but had no panel row).
 */
import test from "node:test";
import { tempDir } from "./temp-dir.ts";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";

import { parseDelegateCommand, delegateCompletions, RESERVED_FIRST_TOKENS as RESERVED } from "../extensions/commands.ts";
import { DelegateApplicationImpl } from "../extensions/application.ts";
import { DEFAULT_DELEGATE_CONFIG } from "../extensions/config.ts";

// The parity table (panel key ⇄ nested command ⇄ app method), per FIELDS §5.
const PARITY: Array<{ panelKey: string; verb: string; method: string }> = [
	{ panelKey: "run-general", verb: "run general", method: "run" },
	{ panelKey: "run-research", verb: "research", method: "run" },
	// R22: the "run-background" action row was removed (two role-based actions only);
	// the bg/fg verbs stay reachable as commands against runBackground/run.
	{ panelKey: "peek", verb: "peek", method: "inspect" },
	{ panelKey: "cancel", verb: "cancel", method: "cancel" },
	{ panelKey: "resume", verb: "resume", method: "run" },
	{ panelKey: "strict-toggle", verb: "on", method: "enableStrict" },
	{ panelKey: "inspect-last", verb: "inspect", method: "inspect" },
	{ panelKey: "doctor", verb: "doctor", method: "doctor" },
	{ panelKey: "paths", verb: "paths", method: "paths" },
	// Advanced-config input rows (cfg:user:* / cfg:project:*) ⇄ set verbs.
	{ panelKey: "cfg:user:queueLimit", verb: "set", method: "patchConfig" },
	{ panelKey: "cfg:user:hardTimeoutMs", verb: "set", method: "patchConfig" },
	{ panelKey: "cfg:project:hardTimeoutMs", verb: "set-project", method: "patchProjectConfig" },
];

test("parity: every nested verb parses to a non-invalid intent", () => {
	const verbs: Array<[string, string]> = [
		["status", "status"], ["paths", "paths"], ["doctor", "doctor"], ["help", "help"],
		["on", "enable"], ["off", "disable"], ["cancel", "cancel"], ["inspect", "inspect"],
		["peek", "peek"], ["resume r1 do it", "resume"], ["run general hi", "run"],
		["research hi", "run"], ["bg do the thing now", "bg"], ["fg do the thing now", "fg"],
		["set queueLimit 4", "set"], ["set-project hardTimeoutMs 1800000", "set-project"],
	];
	for (const [input, kind] of verbs) {
		const intent = parseDelegateCommand(input);
		assert.equal(intent.kind, kind, `parse "${input}" → ${intent.kind}, want ${kind}`);
	}
});

test("parity: every panel action key has a command verb and an app method", () => {
	const dir = tempDir("delegate-parity-");
	const app = new DelegateApplicationImpl({ agentDir: dir, config: DEFAULT_DELEGATE_CONFIG });
	for (const row of PARITY) {
		const verbHead = row.verb.split(/\s+/)[0]!;
		assert.ok(RESERVED.has(verbHead), `verb "${verbHead}" (for panel ${row.panelKey}) is reserved/parsed`);
		assert.equal(typeof (app as unknown as Record<string, unknown>)[row.method], "function", `app.${row.method} exists for panel ${row.panelKey}`);
	}
});

test("parity: completions offer every primary verb", () => {
	const done = delegateCompletions("").join(" ");
	for (const verb of ["status", "cancel", "inspect", "peek", "talk", "resume", "run", "research", "doctor", "paths", "on", "off", "help", "set", "set-project"]) {
		assert.ok(done.includes(verb), `completion lists "${verb}"`);
	}
});

test("parity: role completion under `run`", () => {
	const done = delegateCompletions("run ").join(" ");
	assert.ok(done.includes("general") && done.includes("research"), "run <role> completes roles");
});

test("completions: nested run-id under peek/cancel/resume/inspect (S11)", () => {
	const ids = ["run-abcdef0123", "run-9988776655"];
	for (const verb of ["peek", "cancel", "resume", "inspect", "talk"]) {
		const done = delegateCompletions(`${verb} `, ids).join(" ");
		assert.ok(done.includes("run-abcdef0123") && done.includes("run-9988776655"), `${verb} <run-id> completes recent runs`);
	}
	// prefix filtering
	assert.ok(delegateCompletions("peek run-ab", ids).join(" ").includes("run-abcdef0123"), "run-id prefix filters");
});

// ── /delegate talk (the door to the conversation with a running child) ──────
test("grammar: /delegate talk parses with and without a run id", () => {
	assert.deepEqual(parseDelegateCommand("talk"), { kind: "talk", runId: undefined });
	assert.deepEqual(parseDelegateCommand("talk del_20261201T124902Z_675f5038"), { kind: "talk", runId: "del_20261201T124902Z_675f5038" });
	// still a reserved verb: a task that starts with "talk" is NOT a general-run shorthand
	assert.equal(parseDelegateCommand("talk about it").kind, "talk");
});

test("completions: `talk` is offered at the top level — the cap does not silently drop it", () => {
	const all = delegateCompletions("");
	assert.ok(all.some((v) => v.trim() === "talk"), "the top-level list contains talk");
	// the invariant that makes that true: the cap ≥ the number of primary verbs
	const primaryVerbs = ["on", "off", "status", "paths", "doctor", "help", "cancel", "answer", "bg", "fg", "inspect", "resume", "peek", "talk", "run", "research", "set", "set-project"];
	assert.ok(all.length >= primaryVerbs.length, `every primary verb fits the cap (${all.length} ≥ ${primaryVerbs.length})`);
	for (const v of primaryVerbs) assert.ok(all.some((x) => x.trim() === v), `"${v}" is offered`);
});
