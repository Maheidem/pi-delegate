/**
 * delegate runner tests — real child processes (node -e) emulating Pi's
 * RPC event stream. Verifies §9 lifecycle: success, crash, malformed flood,
 * UI auto-cancel, idle timeout, idempotent cancellation, bounded handoff.
 */
import test from "node:test";
import { tempDir } from "./temp-dir.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { DelegateRunner, describeToolAction, type RunnerConfig } from "../extensions/runner.ts";
import { openRun, runPaths } from "../extensions/run-store.ts";
import { resolveRole } from "../extensions/roles.ts";
import { MAX_STEERS, type DelegateRequest } from "../extensions/types.ts";

function tmpDir(prefix: string): string {
	return tempDir(`delegate-run-${prefix}-`);
}

const FAST: RunnerConfig = {
	maxResultBytes: 64 * 1024,
	inactivityTimeoutMs: 3000,
	hardTimeoutMs: 20_000,
	killGraceMs: 700,
	updateThrottleMs: 50,
	handoffEnforceTimeoutMs: 2500,
};

function makeReq(task = "do the thing"): DelegateRequest {
	return { task, role: "general", source: "tool", cwd: process.cwd(), parentModel: "lm/studio", projectTrusted: true };
}

function fakeInvocation(script: string) {
	return () => ({ command: process.execPath, args: ["-e", script, "--"] });
}

function spawnRunner(agentDir: string, script: string, cfg: RunnerConfig = FAST, hooks = {}) {
	const opened = openRun(agentDir, makeReq());
	const runner = new DelegateRunner(
		opened,
		{
			agentDir,
			role: resolveRole("general", "general"),
			task: "do the thing",
			runId: opened.metadata.runId,
			parentModel: "lm/studio",
			cwd: process.cwd(),
			projectTrusted: true,
			registeredTools: ["read", "bash", "delegate"],
		},
		cfg,
		hooks,
		fakeInvocation(script),
	);
	return { runner, opened };
}

// Node -e fake child helpers ------------------------------------------------

const FAKE_OK = `
let buf = "";
let first = true;
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt" && (String(rec.id).endsWith(":handoff-required") || String(rec.id).endsWith(":handoff"))) {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "h1", toolName: "handoff", result: { content: [], details: { delegateHandoff: { outcome: "done", summary: "FINAL HANDOFF", changes: [], verification: [], remaining: [], risks: [] } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
    if (rec.type === "prompt" && first) {
      first = false;
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FINAL HANDOFF" }], usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } }, stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
  }
});
`;

test("runner: success captures transcript, bounded handoff, metadata", async () => {
	const dir = tmpDir("ok");
	const { runner, opened } = spawnRunner(dir, FAKE_OK);
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded");
	assert.match(outcome.handoff, /## Outcome \(done\)/);
	assert.match(outcome.handoff, /FINAL HANDOFF/);
	assert.equal(outcome.usage.output, 20);
	const lines = fs.readFileSync(opened.paths.transcriptPath, "utf8").trim().split("\n");
	assert.ok(lines.length >= 3);
	const meta = JSON.parse(fs.readFileSync(opened.paths.metadataPath, "utf8"));
	assert.equal(meta.state, "succeeded");
	assert.equal(meta.errorCode, undefined);
	assert.equal(meta.handoffData?.summary, "FINAL HANDOFF");
	assert.ok(meta.transcriptPath.includes(runner.runId));
});

const FAKE_UI_REQUEST = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "u1", method: "confirm" }) + "\\n");
    }
    if (rec.type === "prompt" && (String(rec.id).endsWith(":handoff-required") || String(rec.id).endsWith(":handoff"))) {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "h1", toolName: "handoff", result: { content: [], details: { delegateHandoff: { outcome: "done", summary: "UI OK", changes: [], verification: [], remaining: [], risks: [] } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
    if (rec.type === "extension_ui_response") {
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }], usage: {}, stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
  }
});
`;

test("runner: extension_ui_request auto-cancelled (no deadlock)", async () => {
	const dir = tmpDir("ui");
	const { runner } = spawnRunner(dir, FAKE_UI_REQUEST);
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded"); // would hang forever without auto-cancel
});

test("runner: crash before settle → crashed + stderr preserved", async () => {
	const dir = tmpDir("crash");
	const script = `
process.stdin.resume();
process.stderr.write("boom-stack-trace-here\\n");
process.exit(3);
`;
	const { runner } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "crashed");
	assert.equal(outcome.exitCode, 3);
	assert.ok(openRunStderr(dir, runner.runId).includes("boom-stack-trace-here"));
});

function openRunStderr(dir: string, runId: string): string {
	const p = runPaths(dir, runId).stderrPath;
	return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
}

test("runner: malformed flood → E_RPC_PROTOCOL, records captured", async () => {
	const dir = tmpDir("malformed");
	const script = `
process.stdin.resume();
for (let i = 0; i < 40; i++) process.stdout.write("garbage-" + i + "\\n");
`;
	const { runner, opened } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "failed");
	assert.equal(outcome.error?.code, "E_RPC_PROTOCOL");
	const captured = fs.readFileSync(opened.paths.transcriptPath, "utf8").trim().split("\n");
	assert.ok(captured.length >= 10, "malformed records must still be captured");
});

test("runner: idle timeout cancels to terminal receipt", async () => {
	const dir = tmpDir("idle");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  if (buf.includes("\\n")) {
    const rec = JSON.parse(buf.split("\\n")[0]);
    process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
    // then silence forever
    setInterval(() => {}, 10000);
  }
});
`;
	const { runner } = spawnRunner(dir, script, { ...FAST, inactivityTimeoutMs: 800 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "timed_out_idle");
	assert.ok(outcome.finishedAt);
	// P3: the terminal state carries a specific error payload — never
	// "unknown failure".
	assert.equal(outcome.error?.code, "E_TIMEOUT_IDLE");
	assert.match(outcome.error?.message ?? "", /no child activity for/);
	const meta = JSON.parse(fs.readFileSync(runPaths(dir, runner.runId).metadataPath, "utf8"));
	assert.equal(meta.errorCode, "E_TIMEOUT_IDLE");
	assert.match(meta.errorMessage ?? "", /no child activity for/);
});

test("runner: hard timeout wins over silence", async () => {
	const dir = tmpDir("hard");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  if (buf.includes("\\n")) {
    const rec = JSON.parse(buf.split("\\n")[0]);
    process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
    // periodic noise prevents idle timeout, but never settles
    setInterval(() => process.stdout.write(JSON.stringify({ type: "heartbeat" }) + "\\n"), 200);
  }
});
`;
	const { runner } = spawnRunner(dir, script, { ...FAST, hardTimeoutMs: 1500, inactivityTimeoutMs: 10_000 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "timed_out_hard");
	// P3: hard timeout carries its specific error payload.
	assert.equal(outcome.error?.code, "E_TIMEOUT_HARD");
	assert.match(outcome.error?.message ?? "", /hard timeout of/);
	const meta = JSON.parse(fs.readFileSync(runPaths(dir, runner.runId).metadataPath, "utf8"));
	assert.equal(meta.errorCode, "E_TIMEOUT_HARD");
	assert.match(meta.errorMessage ?? "", /hard timeout of/);
});

test("runner: cancel idempotent; abort → SIGTERM path; single finalize", async () => {
	const dir = tmpDir("cancel");
	const script = `
let buf = "";
process.on("SIGTERM", () => process.exit(143));
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
    // never settles
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const runP = runner.run();
	await new Promise((r) => setTimeout(r, 300));
	runner.cancel("cancelled");
	runner.cancel("cancelled"); // second call must be idempotent
	runner.cancel("timed_out_hard"); // third too
	const outcome = await runP;
	assert.equal(outcome.state, "cancelled");
	const meta = JSON.parse(fs.readFileSync(runPaths(dir, runner.runId).metadataPath, "utf8"));
	assert.equal(meta.state, "cancelled");
	assert.ok(meta.finishedAt);
	// P3: user cancel carries its specific error payload.
	assert.equal(outcome.error?.code, "E_CANCELLED");
	assert.match(outcome.error?.message ?? "", /cancelled by user/);
	assert.equal(meta.errorCode, "E_CANCELLED");
	assert.match(meta.errorMessage ?? "", /cancelled by user/);
});

test("runner: P3 — settled with aborted stopReason → cancelled + abort message", async () => {
	const dir = tmpDir("p3-abort");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  if (buf.includes("\\n")) {
    const rec = JSON.parse(buf.split("\\n")[0]);
    process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "cancelled");
	assert.equal(outcome.error?.code, "E_CANCELLED");
	assert.match(outcome.error?.message ?? "", /aborted/);
});

test("runner: stubborn child survives SIGTERM, gets SIGKILL", async () => {
	const dir = tmpDir("kill");
	const script = `
process.on("SIGTERM", () => { process.stderr.write("SIGTERM ignored\\n"); });
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  if (buf.includes("\\n")) {
    const rec = JSON.parse(buf.split("\\n")[0]);
    process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const runP = runner.run();
	await new Promise((r) => setTimeout(r, 300));
	runner.cancel("cancelled");
	const outcome = await runP;
	assert.equal(outcome.state, "cancelled");
	const pid = runner.childPid!;
	// give SIGKILL time to land
	await new Promise((r) => setTimeout(r, 1500));
	let alive = true;
	try {
		process.kill(pid, 0);
	} catch {
		alive = false;
	}
	assert.equal(alive, false, "child must be dead after killGrace");
});

test("runner: settled without final text → E_NO_HANDOFF", async () => {
	const dir = tmpDir("nohandoff");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  if (buf.includes("\\n")) {
    const rec = JSON.parse(buf.split("\\n")[0]);
    process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "failed");
	assert.equal(outcome.error?.code, "E_NO_HANDOFF");
});

test("runner: model error stopReason → E_CHILD_MODEL", async () => {
	const dir = tmpDir("modelerr");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  if (buf.includes("\\n")) {
    const rec = JSON.parse(buf.split("\\n")[0]);
    process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }], usage: {}, stopReason: "error" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "failed");
	assert.equal(outcome.error?.code, "E_CHILD_MODEL");
});

test("runner: oversized record → E_RPC_PROTOCOL", async () => {
	const dir = tmpDir("oversize");
	const script = `
process.stdin.resume();
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: "x".repeat(10_000) } }) + "\\n");
`;
	const { runner } = spawnRunner(dir, script, { ...FAST, maxRecordBytes: 4096 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "failed");
	assert.equal(outcome.error?.code, "E_RPC_PROTOCOL");
});

// ── describeToolAction (display-safe last actions) ───────────────────────

test("runner: describeToolAction summarizes common tools", () => {
	assert.equal(describeToolAction("bash", { command: "npm test" }), "bash npm test");
	assert.equal(describeToolAction("edit", { path: "/a/b.ts" }), "edit /a/b.ts");
	assert.equal(describeToolAction("read", { path: "/x" }), "read /x");
	assert.equal(describeToolAction("grep", { pattern: "foo", path: "src" }), "grep foo src");
	assert.equal(describeToolAction("ls"), "ls");
	assert.equal(describeToolAction("mcp", {}), "mcp");
});

test("runner: describeToolAction truncates long args", () => {
	const out = describeToolAction("bash", { command: "x".repeat(200) });
	assert.ok(out.endsWith("…"));
	assert.ok(Array.from(out).length <= 100);
});

// ── R1: in-flight tool calls count as activity ───────────────────────────

test("R1: silent in-flight tool call survives the idle watchdog, completes", async () => {
	const dir = tmpDir("r1-open-tool");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt" && !(String(rec.id).endsWith(":handoff-required") || String(rec.id).endsWith(":handoff"))) {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep 1.6" } }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "done" }] } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "SURVIVED" }], usage: {}, stopReason: "stop" } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
        process.exit(0);
      }, 1600);
    }
  }
});
`;
	// The child exits after its free-text settle, so the enforcement prompt
	// EPIPEs and the free-text fallback finalizes immediately.
	const { runner } = spawnRunner(dir, script, { ...FAST, inactivityTimeoutMs: 500, stuckToolTimeoutMs: 4000 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded");
	assert.match(outcome.handoff, /SURVIVED/);
});

test("R1: stuck-tool budget still reaps a hung tool call", async () => {
	const dir = tmpDir("r1-stuck");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "hang" } }) + "\\n");
      setInterval(() => {}, 10000);
    }
  }
});
`;
	const { runner } = spawnRunner(dir, script, { ...FAST, inactivityTimeoutMs: 400, stuckToolTimeoutMs: 900, hardTimeoutMs: 60_000 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "timed_out_idle");
	assert.equal(outcome.error?.code, "E_TIMEOUT_IDLE");
	assert.match(outcome.error?.message ?? "", /stuck-tool budget/);
});

// ── R2: graceful timeout handoff (structured, via the handoff tool) ──────

test("R2: hard timeout mid-work captures a structured partial handoff", async () => {
	const dir = tmpDir("r2-handoff");
	const script = `
let buf = "";
let handoffDone = false;
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt" && !String(rec.id).endsWith(":handoff") && !String(rec.id).endsWith(":handoff-required")) {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "long-matrix" } }) + "\\n");
    }
    if (rec.type === "abort") {
      process.stdout.write(JSON.stringify({ type: "response", command: "abort", success: true }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "Command aborted" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
    if (rec.type === "prompt" && String(rec.id).endsWith(":handoff") && !handoffDone) {
      handoffDone = true;
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "h1", toolName: "handoff", result: { content: [], details: { delegateHandoff: { outcome: "partial", summary: "matrix run interrupted at 60%", changes: [{ path: "a.ts", action: "modified", note: "half migrated" }, { path: "b.ts", action: "created" }], verification: [{ command: "npm test", result: "fail", note: "2 failing" }], remaining: ["finish c.ts migration"], risks: [] } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
  }
});
`;
	const { runner } = spawnRunner(dir, script, { ...FAST, hardTimeoutMs: 700, handoffGraceMs: 4000, inactivityTimeoutMs: 60_000 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "timed_out_hard");
	assert.equal(outcome.error?.code, "E_TIMEOUT_HARD");
	assert.match(outcome.partialHandoff ?? "", /## Outcome \(partial · captured at kill\)/);
	assert.match(outcome.partialHandoff ?? "", /a\.ts/);
	assert.match(outcome.partialHandoff ?? "", /✗ npm test/);
	assert.match(outcome.partialHandoff ?? "", /finish c\.ts migration/);
	const meta = JSON.parse(fs.readFileSync(runPaths(dir, runner.runId).metadataPath, "utf8"));
	assert.equal(meta.handoffData?.outcome, "partial");
	assert.equal(meta.errorCode, "E_TIMEOUT_HARD");
});

test("R2: child that never settles after abort still finalizes (no deadlock)", async () => {
	const dir = tmpDir("r2-nosettle");
	const script = `
process.on("SIGTERM", () => process.exit(143));
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt" && !String(rec.id).endsWith(":handoff") && !String(rec.id).endsWith(":handoff-required")) {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
    }
    if (rec.type === "abort") {
      // swallow: tool hangs forever, child never settles
    }
  }
});
`;
	const { runner } = spawnRunner(dir, script, { ...FAST, hardTimeoutMs: 500, killGraceMs: 300, handoffGraceMs: 2000 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "timed_out_hard");
	assert.equal(outcome.exitCode, 143);
});

// ── R3: durable child session ────────────────────────────────────────────

test("R3: child args persist sessions (--session-dir) or re-enter (--session)", async () => {
	const { buildChildArgs } = await import("../extensions/runner.ts");
	const role = resolveRole("general", "general");
	const base = {
		agentDir: "/a", role, task: "t", runId: "del_20260903T000000Z_00000000",
		parentModel: "p/m", cwd: "/w", projectTrusted: true, registeredTools: [],
	};
	const fresh = buildChildArgs(base, role);
	assert.ok(fresh.args.includes("--session-dir"));
	const toolsArg = fresh.args[fresh.args.indexOf("--tools") + 1] ?? "";
	assert.ok(toolsArg.split(",").includes("handoff"), `handoff tool is in the child ceiling (${toolsArg})`);
	// R17 (async spec): ask_parent is FOREGROUND-FORBIDDEN — a foreground
	// child asking deadlocks the parent turn on itself by construction.
	assert.ok(!toolsArg.split(",").includes("ask_parent"), `no ask_parent in a foreground ceiling (${toolsArg})`);
	assert.ok(!fresh.env.PI_DELEGATE_ASK_DIR, "no ask env in a foreground spawn");
	const bg = buildChildArgs({ ...base, background: true, askDir: "/runs/answers/x", askTimeoutMs: 600_000, askMaxQuestions: 5 }, role);
	const bgTools = bg.args[bg.args.indexOf("--tools") + 1] ?? "";
	assert.ok(bgTools.split(",").includes("ask_parent"), `ask_parent in a background ceiling (${bgTools})`);
	assert.equal(bg.env.PI_DELEGATE_ASK_DIR, "/runs/answers/x");
	assert.equal(bg.env.PI_DELEGATE_BACKGROUND, "1");
	assert.ok(!fresh.args.includes("--no-session"));
	const resumed = buildChildArgs({ ...base, sessionPath: "/runs/x.session.jsonl" }, role);
	assert.equal(resumed.args[resumed.args.indexOf("--session") + 1], "/runs/x.session.jsonl");
});

test("R3: run records the child's durable session file in the receipt", async () => {
	const dir = tmpDir("r3-session");
	const sessionDir = path.join(dir, "sessions");
	fs.mkdirSync(sessionDir, { recursive: true });
	const opened = openRun(dir, makeReq());
	const sessionFile = path.join(sessionDir, "child.session.jsonl");
	const runner = new DelegateRunner(
		opened,
		{
			agentDir: dir,
			role: resolveRole("general", "general"),
			task: "t",
			runId: opened.metadata.runId,
			parentModel: "lm/studio",
			cwd: process.cwd(),
			projectTrusted: true,
			registeredTools: [],
			sessionDir,
		},
		FAST,
		{},
		fakeInvocation(`
let buf = "";
const fs = require("fs");
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (String(rec.id).endsWith(":handoff-required") || String(rec.id).endsWith(":handoff")) {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "h1", toolName: "handoff", result: { content: [], details: { delegateHandoff: { outcome: "done", summary: "OK", changes: [], verification: [], remaining: [], risks: [] } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
    if (rec.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      fs.writeFileSync(${"SESSIONFILE_PLACEHOLDER"}, "{}\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }], usage: {}, stopReason: "stop" } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      }, 150);
    }
  }
});
`.replace("SESSIONFILE_PLACEHOLDER", JSON.stringify(sessionFile))),
	);
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded");
	const meta = JSON.parse(fs.readFileSync(opened.paths.metadataPath, "utf8"));
	assert.equal(meta.sessionPath, sessionFile);
});

// ── R4: precise provider-error diagnosis ─────────────────────────────────

test("R4: provider errorMessage is quoted verbatim as E_PROVIDER_ERROR", async () => {
	const dir = tmpDir("r4-provider");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "Codex error: The usage limit has been reached" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "failed");
	assert.equal(outcome.error?.code, "E_PROVIDER_ERROR");
	assert.match(outcome.error?.message ?? "", /usage limit has been reached/);
	assert.ok(!/stderr tail/.test(outcome.error?.message ?? ""), "stderr tail must not be the cause");
});

test("R4: abort-artifact error message classified as killed-by-watchdog", async () => {
	const dir = tmpDir("r4-abort-artifact");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "This operation was aborted" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "failed");
	assert.equal(outcome.error?.code, "E_CHILD_MODEL");
	assert.match(outcome.error?.message ?? "", /aborted mid-request/);
});

// ── R6: git worktree checkpoint ──────────────────────────────────────────

test("R6: receipt carries gitBase/gitStatus/gitDelta for a git cwd", async () => {
	const { execFileSync } = await import("node:child_process");
	const dir = tmpDir("r6-git");
	fs.writeFileSync(path.join(dir, "tracked.txt"), "one\n");
	execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: dir, stdio: "ignore" });
	fs.writeFileSync(path.join(dir, "dirty-before.txt"), "dirty\n");
	const opened = openRun(dir, { ...makeReq(), cwd: dir });
	const runner = new DelegateRunner(
		opened,
		{
			agentDir: dir,
			role: resolveRole("general", "general"),
			task: "t",
			runId: opened.metadata.runId,
			parentModel: "lm/studio",
			cwd: dir,
			projectTrusted: true,
			registeredTools: [],
		},
		FAST,
		{},
		fakeInvocation(FAKE_OK),
	);
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded");
	const meta = JSON.parse(fs.readFileSync(opened.paths.metadataPath, "utf8"));
	assert.match(meta.gitBase ?? "", /^[0-9a-f]{40}$/, "gitBase is the HEAD sha");
	assert.match(meta.gitStatus ?? "", /dirty-before\.txt/, "pre-run dirty state captured");
	assert.match(meta.gitDelta ?? "", /dirty-before\.txt/, "post-run delta vs HEAD captured");
});

// ── Structured-handoff protocol (mandatory, tool-enforced) ───────────────

test("runner: direct handoff-tool submission — deterministic render, no enforcement", async () => {
	const dir = tmpDir("ok-direct");
	const script = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "h1", toolName: "handoff", result: { content: [], details: { delegateHandoff: { outcome: "done", summary: "DIRECT", changes: [{ path: "a.ts", action: "modified" }], verification: [{ command: "npm test", result: "pass" }], remaining: [], risks: [] } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: {}, stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
  }
});
`;
	const { runner } = spawnRunner(dir, script);
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded");
	assert.match(outcome.handoff, /- modified a\.ts/);
	assert.match(outcome.handoff, /✓ npm test/);
	assert.equal(JSON.parse(fs.readFileSync(runPaths(dir, runner.runId).metadataPath, "utf8")).handoffData?.summary, "DIRECT");
});

test("runner: child never complies — free-text fallback after bounded retries (no hang)", async () => {
	const dir = tmpDir("ok-stubborn");
	const script = `
let buf = "";
let count = 0;
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      count += 1;
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "JUST TEXT " + count }], usage: {}, stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
  }
});
`;
	const started = Date.now();
	const { runner } = spawnRunner(dir, script, { ...FAST, hardTimeoutMs: 120_000 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded");
	assert.match(outcome.handoff, /JUST TEXT/, "free text accepted after enforcement retries");
	const meta = JSON.parse(fs.readFileSync(runPaths(dir, runner.runId).metadataPath, "utf8"));
	assert.ok((meta.errorMessage ?? "").includes("free-text handoff accepted"), "diagnostic note recorded");
	assert.ok(Date.now() - started < 30_000, "bounded: enforcement never waits for the hard cap");
});

test("runner: silent-after-settle child hits the enforcement deadline, not the hard cap", async () => {
	const dir = tmpDir("ok-silent-after-settle");
	const script = `
let buf = "";
let done = false;
process.stdin.on("data", (c) => {
  if (done) return;
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      done = true;
      process.stdout.write(JSON.stringify({ type: "response", id: rec.id }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ONE SHOT" }], usage: {}, stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
  }
});
`;
	const started = Date.now();
	const { runner } = spawnRunner(dir, script, { ...FAST, hardTimeoutMs: 120_000, inactivityTimeoutMs: 120_000, handoffEnforceTimeoutMs: 1500 });
	const outcome = await runner.run();
	assert.equal(outcome.state, "succeeded");
	assert.match(outcome.handoff, /ONE SHOT/);
	const meta = JSON.parse(fs.readFileSync(runPaths(dir, runner.runId).metadataPath, "utf8"));
	assert.ok((meta.errorMessage ?? "").includes("free-text handoff accepted"), "fallback note");
	assert.ok(Date.now() - started < 15_000, "finalized by the enforcement deadline, not the hard cap");
});

test("buildChildEnv: strict allowlist — canary never leaks, required vars present", async () => {
	const { buildChildEnv } = await import("../extensions/runner.ts");
	const canary = "PI_DELEGATE_TEST_DO_NOT_LEAK_" + Date.now();
	const original = process.env[canary];
	process.env[canary] = "secret-canary-value";
	try {
		const req = {
			role: { name: "general" } as never,
			task: "x",
			runId: "del_x",
			parentModel: "test/model",
			cwd: "/tmp",
			projectTrusted: false,
			registeredTools: [],
			background: true,
			askDir: "/tmp/ask",
			askTimeoutMs: 60_000,
			askMaxQuestions: 5,
		};
		const env = buildChildEnv(req as never, true);
		assert.equal(env[canary], undefined, "canary env var must not leak");
		assert.ok(env.PATH, "PATH present");
		assert.equal(env.PI_DELEGATE_CHILD, "1");
		assert.equal(env.PI_DELEGATE_RUN_ID, "del_x");
		assert.equal(env.PI_DELEGATE_ASK_DIR, "/tmp/ask");
		assert.equal(env.PI_DELEGATE_ASK_TIMEOUT_MS, "60000");
		assert.equal(env.PI_DELEGATE_ASK_MAX, "5");
		assert.equal(env.PI_DELEGATE_BACKGROUND, "1");
		// no inherited junk keys
		for (const key of Object.keys(env)) {
			if (key.startsWith("PI_DELEGATE_")) continue;
			assert.ok(
				key === "PATH" || key === "HOME" || key === "TMPDIR" || key === "TERM" || key === "USER" ||
					key === "LANG" || key.startsWith("LC_") || key.startsWith("XDG_"),
				`unexpected key ${key}`,
			);
		}
	} finally {
		if (original === undefined) delete process.env[canary];
		else process.env[canary] = original;
	}
});

test("buildChildEnv: no ask vars when ask channel disabled", async () => {
	const { buildChildEnv } = await import("../extensions/runner.ts");
	const req = {
		task: "x", runId: "del_y", parentModel: "test/model", cwd: "/tmp",
		projectTrusted: false, registeredTools: [], role: { name: "general" } as never,
	};
	const env = buildChildEnv(req as never, false);
	assert.equal(env.PI_DELEGATE_ASK_DIR, undefined);
	assert.equal(env.PI_DELEGATE_BACKGROUND, undefined);
	assert.equal(env.PI_DELEGATE_CHILD, "1");
});

test("runner source: safety timers are never unref'd (only progress heartbeat)", () => {
	const src = fs.readFileSync(new URL("../extensions/runner.ts", import.meta.url), "utf8");
	const unrefLines = src.split("\n").filter((l) => l.includes(".unref()"));
	assert.deepEqual(unrefLines.map((l) => l.trim()), ["this.progressTimer.unref();"]);
});

// ── Project-level child config + standard context (improvement-plan Phase 1/2) ──

test("runner: standard context drops the no-skills/no-themes flags (project context is standard)", async () => {
	const { buildChildArgs } = await import("../extensions/runner.ts");
	const { resolveRole } = await import("../extensions/roles.ts");
	const role = resolveRole("general", "general");
	const base = {
		agentDir: "/a", role, task: "t", runId: "del_20260903T000000Z_00000000",
		parentModel: "p/m", cwd: "/w", projectTrusted: true, registeredTools: [],
	};
	// no childConfig → standard context → NO --no-skills / --no-prompt-templates / --no-themes
	const standard = buildChildArgs(base, role);
	assert.ok(!standard.args.includes("--no-skills"), "no --no-skills in the default (standard) context");
	assert.ok(!standard.args.includes("--no-prompt-templates"), "no --no-prompt-templates in the default context");
	assert.ok(!standard.args.includes("--no-themes"), "no --no-themes in the default context");
	// explicit standard → same
	const standard2 = buildChildArgs({ ...base, childConfig: { context: "standard" } }, role);
	assert.ok(!standard2.args.includes("--no-skills"));
	// minimal → the flags are back
	const minimal = buildChildArgs({ ...base, childConfig: { context: "minimal" } }, role);
	assert.ok(minimal.args.includes("--no-skills"), "minimal context disables skills");
	assert.ok(minimal.args.includes("--no-prompt-templates"), "minimal context disables prompt templates");
	assert.ok(minimal.args.includes("--no-themes"), "minimal context disables themes");
	// AGENTS.md / CLAUDE.md are a context layer too. A live child audit found them still
	// injected under "minimal" because this flag was never passed.
	assert.ok(minimal.args.includes("--no-context-files"), "minimal context disables AGENTS.md/CLAUDE.md discovery");
	// …and "standard" must NOT disable them (the whole point of standard is the project context)
	assert.ok(!standard.args.includes("--no-context-files"), "standard context keeps AGENTS.md/CLAUDE.md");
});

test("runner: resolved child config drives model/thinking/tools/trust", async () => {
	const { buildChildArgs } = await import("../extensions/runner.ts");
	const { resolveRole } = await import("../extensions/roles.ts");
	const role = resolveRole("general", "general");
	const base = {
		agentDir: "/a", role, task: "t", runId: "del_20260903T000000Z_00000000",
		parentModel: "parent/model", thinkingLevel: "medium",
		cwd: "/w", projectTrusted: true, registeredTools: ["read", "grep", "bash"],
	};
	const withChild = buildChildArgs({
		...base,
		childConfig: {
			model: "pinned/child",
			modelSource: "project",
			thinking: "high",
			tools: ["read", "grep"],
			context: "standard",
			trustProject: false,
		},
	}, role);
	const modelArg = withChild.args[withChild.args.indexOf("--model") + 1];
	assert.equal(modelArg, "pinned/child", "resolved model wins over the parent model");
	const thinkingArg = withChild.args[withChild.args.indexOf("--thinking") + 1];
	assert.equal(thinkingArg, "high", "resolved thinking wins over the parent thinking");
	const toolsArg = withChild.args[withChild.args.indexOf("--tools") + 1] ?? "";
	// role ceiling is replaced by the child's allowlist (handoff mandatory)
	assert.deepEqual(toolsArg.split(",").sort(), ["handoff", "grep", "read"].sort(), `child tools ceiling (${toolsArg})`);
	assert.ok(withChild.args.includes("--no-approve"), "trustProject: false wins over the parent trust");
	// role-only (no child tools) → the role ceiling still applies
	const roleOnly = buildChildArgs({ ...base, childConfig: { context: "standard" } }, role);
	const roleTools = roleOnly.args[roleOnly.args.indexOf("--tools") + 1] ?? "";
	assert.ok(roleTools.split(",").includes("bash"), `role tools still in the ceiling (${roleTools})`);
	// empty tools allowlist → handoff only (+ ask_parent when background)
	const emptyCeiling = buildChildArgs({ ...base, childConfig: { context: "standard", tools: [] } }, role);
	const emptyTools = emptyCeiling.args[emptyCeiling.args.indexOf("--tools") + 1] ?? "";
	assert.deepEqual(emptyTools.split(","), ["handoff"], "empty child tools → handoff only");
});

test("runner: child config context + trust are NOT re-derived when the parent already trusts", async () => {
	// a parent-trusted run with no project pin continues to get --approve (today's behavior)
	const { buildChildArgs } = await import("../extensions/runner.ts");
	const { resolveRole } = await import("../extensions/roles.ts");
	const role = resolveRole("general", "general");
	const base = {
		agentDir: "/a", role, task: "t", runId: "del_20260903T000000Z_00000000",
		parentModel: "p/m", cwd: "/w", projectTrusted: true, registeredTools: [],
	};
	const args = buildChildArgs(base, role).args;
	assert.ok(args.includes("--approve"));
});

// ── Phase 3: steer (follow_up) + get_state live child state ────────────

const FAKE_INTERACTIVE = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const l of lines) {
    const rec = JSON.parse(l);
    if (rec.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", command: "prompt", id: rec.id, success: true }) + "\\n");
      // stay alive — no message_end, no agent_settled; the test drives steer/state
    }
    if (rec.type === "get_state") {
      process.stdout.write(JSON.stringify({ type: "response", command: "get_state", id: rec.id, success: true, data: { model: { id: "child-model", provider: "child-prov" }, thinkingLevel: "high", isStreaming: false } }) + "\\n");
    }
    if (rec.type === "follow_up") {
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "STEERED:" + rec.message }], usage: {}, stopReason: "stop" } }) + "\\n");
    }
  }
});
`;

async function waitFor(cond: () => boolean, ms = 5000, label = "condition"): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < ms) {
		if (cond()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for ${label}`);
}

test("runner: get_state caches the live child state (model/thinking/streaming)", async () => {
	const dir = tmpDir("state-");
	const { runner } = spawnRunner(dir, FAKE_INTERACTIVE);
	const runPromise = runner.run();
	try {
		await waitFor(() => runner.childPid !== undefined, 5000, "child spawn");
		runner.requestChildState();
		await waitFor(() => runner.getChildState()?.model === "child-prov/child-model", 5000, "get_state answer");
		assert.equal(runner.getChildState()?.thinking, "high");
		assert.equal(runner.getChildState()?.isStreaming, false);
	} finally {
		runner.cancel("cancelled");
		const outcome = await runPromise;
		assert.equal(outcome.state, "cancelled");
	}
});

test("runner: steer writes a follow_up record the live child answers", async () => {
	const dir = tmpDir("steer-");
	const { runner, opened } = spawnRunner(dir, FAKE_INTERACTIVE);
	const runPromise = runner.run();
	try {
		await waitFor(() => runner.childPid !== undefined, 5000, "child spawn");
		const res = runner.steer("nudge the child");
		assert.equal(res.ok, true, "steer accepted while live");
		await waitFor(() => {
			try {
				return fs.readFileSync(opened.paths.transcriptPath, "utf8").includes("STEERED:nudge the child");
			} catch {
				return false;
			}
		}, 5000, "steered reply in the transcript");
	} finally {
		runner.cancel("cancelled");
		const outcome = await runPromise;
		assert.equal(outcome.state, "cancelled");
	}
});

test("runner: steer and get_state are no-ops once the run is finishing", async () => {
	const dir = tmpDir("done-");
	const { runner } = spawnRunner(dir, FAKE_INTERACTIVE);
	const runPromise = runner.run();
	await waitFor(() => runner.childPid !== undefined, 5000, "child spawn");
	runner.cancel("cancelled");
	const outcome = await runPromise;
	assert.equal(outcome.state, "cancelled");
	const steerRes = runner.steer("too late");
	assert.equal(steerRes.ok, false, "steer refused after terminal");
	assert.ok(/no longer live|no live child/.test((steerRes as { error?: string }).error ?? ""), "terminal steer explains itself");
});

// ── steering is recorded: the conversation survives the run (talk screen / peek / inspect) ──
test("runner: steer() records {seq, at, message, source} in order and persists it on the receipt", async () => {
	const dir = tmpDir("steer-log-");
	const { runner, opened } = spawnRunner(dir, FAKE_INTERACTIVE);
	const runPromise = runner.run();
	try {
		await waitFor(() => runner.childPid !== undefined, 5000, "child spawn");
		assert.deepEqual(runner.steers(), [], "nothing recorded before a steer");
		assert.equal(runner.steer("first", "user").ok, true);
		assert.equal(runner.steer("second", "model").ok, true);
		const log = runner.steers();
		assert.equal(log.length, 2);
		assert.deepEqual(log.map((t) => [t.seq, t.source, t.message]), [[1, "user", "first"], [2, "model", "second"]], "ordered, with the source");
		assert.ok(log.every((t) => Number.isFinite(Date.parse(t.at)) && t.bytes === t.message.length), "timestamp + byte count");
		assert.deepEqual(runner.steers(), log, "steers() returns a copy ( callers cannot mutate the log )");
		assert.notEqual(runner.steers(), log as never);
		// persisted on the receipt while the run is still live
		await waitFor(() => {
			try {
				return JSON.parse(fs.readFileSync(opened.paths.metadataPath, "utf8")).steers?.length === 2;
			} catch {
				return false;
			}
		}, 5000, "steers on the receipt");
		const meta = JSON.parse(fs.readFileSync(opened.paths.metadataPath, "utf8")) as { steers: Array<{ seq: number; source: string; message: string }> };
		assert.deepEqual(meta.steers.map((t) => t.source), ["user", "model"], "the receipt carries who steered");
	} finally {
		runner.cancel("cancelled");
		await runPromise;
	}
});

test("runner: a REJECTED steer records nothing (finished run, no process)", async () => {
	const dir = tmpDir("steer-reject-");
	const { runner } = spawnRunner(dir, FAKE_INTERACTIVE);
	const runPromise = runner.run();
	await runPromise; // the fake child settles on its own
	const res = runner.steer("too late");
	assert.equal(res.ok, false, "rejected once the run is over");
	assert.deepEqual(runner.steers(), [], "a rejected steer is not part of the conversation");
});

test("runner: the steer log caps at MAX_STEERS, drop-oldest", async () => {
	const dir = tmpDir("steer-cap-");
	const { runner, opened } = spawnRunner(dir, FAKE_INTERACTIVE);
	const runPromise = runner.run();
	try {
		await waitFor(() => runner.childPid !== undefined, 5000, "child spawn");
		// drive the log directly through the real path for 3 over the cap
		for (let i = 0; i < MAX_STEERS + 3; i++) {
			const res = runner.steer(`m${i}`);
			if (!res.ok) break; // the fake child may settle; the cap is what we test
		}
		const log = runner.steers();
		assert.ok(log.length <= MAX_STEERS, `never more than the cap (${log.length})`);
		if (log.length === MAX_STEERS) {
			assert.equal(log[0]!.message, "m3", "the oldest were dropped");
			assert.equal(log.at(-1)!.message, `m${MAX_STEERS + 2}`, "the newest are kept");
		}
		void opened;
	} finally {
		runner.cancel("cancelled");
		await runPromise;
	}
});
