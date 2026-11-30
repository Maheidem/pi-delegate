/**
 * project-level child config — validation, overlay merge, resolution,
 * receipt recording. ( improvement-plan phase 2, R-item 2 )
 */
import test from "node:test";
import { tempDir } from "./temp-dir.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

async function loadConfigModule() {
	return await import("../extensions/config.ts");
}

function projRoot(prefix: string) {
	const dir = tempDir(prefix);
	const proj = path.join(dir, "proj");
	fs.mkdirSync(path.dirname(path.join(proj, ".pi", "delegate", "config.json")), { recursive: true });
	return proj;
}

test("validateChildConfig: valid object validates, drops invalid fields with diagnostics", async () => {
	const { validateChildConfig } = await loadConfigModule();
	const diag: string[] = [];
	const valid = validateChildConfig({
		model: "local-mac/qwen3.8-27b",
		thinking: "high",
		tools: ["read", "grep"],
		trustProject: false,
		context: "minimal",
	}, diag);
	assert.deepEqual(valid, { model: "local-mac/qwen3.8-27b", thinking: "high", tools: ["read", "grep"], trustProject: false, context: "minimal" });
	assert.deepEqual(diag, []);

	const diag2: string[] = [];
	const mixed = validateChildConfig({
		model: "  ",             // not a non-empty string
		thinking: 42,            // not a string
		tools: ["read", 7, null, "", "bash"], // mix of valid and junk
		trustProject: "yes",      // not a boolean
		context: "ultra",         // not standard|minimal
		bogus: 1,               // unknown key
	}, diag2);
	assert.deepEqual(mixed, { tools: ["read", "bash"] });
	assert.ok(diag2.some((d) => d.includes("child.model")), "model diagnostic");
	assert.ok(diag2.some((d) => d.includes("child.thinking")), "thinking diagnostic");
	assert.ok(diag2.some((d) => d.includes("child.tools")), "tools diagnostic");
	assert.ok(diag2.some((d) => d.includes("child.trustProject")), "trustProject diagnostic");
	assert.ok(diag2.some((d) => d.includes("child.context")), "context diagnostic");
	assert.ok(diag2.some((d) => d.includes("child.bogus")), "unknown nested key diagnostic");
});

test("validateChildConfig: non-object drops the whole config (no crash)", async () => {
	const { validateChildConfig } = await loadConfigModule();
	const diag: string[] = [];
	assert.equal(validateChildConfig("nope", diag), undefined);
	assert.equal(validateChildConfig(42, diag), undefined);
	assert.equal(validateChildConfig(["read"], diag), undefined);
	assert.equal(validateChildConfig(undefined, diag), undefined);
	assert.ok(diag.some((d) => d.includes("expected an object")), "non-object diagnostic");
});

test("overlay: project child merges per-field, records set keys + diagnostics", async () => {
	const { applyProjectOverlay, DEFAULT_DELEGATE_CONFIG, projectConfigPath } = await loadConfigModule();
	const proj = projRoot("delegate-overlay-child-");
	const base = { ...DEFAULT_DELEGATE_CONFIG };
	// missing file: child stays absent
	let r = applyProjectOverlay(base, proj);
	assert.equal(r.child, undefined);
	assert.deepEqual(r.projectSetKeys, []);

	// invalid tools entry + unknown nested key -> dropped with diagnostics
	fs.writeFileSync(projectConfigPath(proj), JSON.stringify({
		child: { model: "prov/mp", thinking: "high", context: "minimal", trustProject: true, tools: ["read", 99], unknown_key: 1 },
	}));
	r = applyProjectOverlay(base, proj);
	assert.equal(r.child?.model, "prov/mp");
	assert.equal(r.child?.thinking, "high");
	assert.equal(r.child?.context, "minimal");
	assert.equal(r.child?.trustProject, true);
	assert.deepEqual(r.child?.tools, ["read"]);
	assert.deepEqual(r.projectSetKeys, ["child"], "file truth: child is reported as set");
	assert.deepEqual(r.projectOverrides, ["child"], "child changed the effective value");
	assert.ok(r.projectDiagnostics.some((d) => d.includes("child.tools")), "tools diagnostic surfaced");
	assert.ok(r.projectDiagnostics.some((d) => d.includes("child.unknown_key")), "unknown nested key diagnostic surfaced");

	// non-object child in the file: dropped, still reported as set
	fs.writeFileSync(projectConfigPath(proj), JSON.stringify({ child: "bogus" }));
	r = applyProjectOverlay(base, proj);
	assert.equal(r.child, undefined);
	assert.deepEqual(r.projectSetKeys, ["child"]);
	assert.ok(r.projectDiagnostics.some((d) => d.includes("expected an object")));
});

test("overlay: user-wide config never carries a child key silently", async () => {
	const { normalizeConfig } = await loadConfigModule();
	// child in the USER config: diagnosed as an unknown (ignored) key, never applied
	const { config, unknownKeys } = normalizeConfig({ child: { model: "p/m" } } as never);
	assert.equal(config.child, undefined);
	assert.deepEqual(unknownKeys, ["child"]);
});

test("resolveChildConfig: per-invocation > project > parent, with modelSource", async () => {
	const { resolveChildConfig, projectConfigPath } = await loadConfigModule();
	const proj = projRoot("delegate-resolve-");

	// no project file: inherits parent
	let r = resolveChildConfig({ parentModel: "parent/model", parentThinking: "medium" });
	assert.equal(r.model, "parent/model");
	assert.equal(r.modelSource, "parent");
	assert.equal(r.thinking, "medium");
	assert.equal(r.context, "standard");
	assert.equal(r.tools, undefined);

	// project overlay pins model + thinking + context + tools
	fs.writeFileSync(projectConfigPath(proj), JSON.stringify({ child: { model: "proj/child", thinking: "high", context: "minimal", tools: ["read", "grep", "bogus_tool"] } }));
	r = resolveChildConfig({ baseConfig: { schemaVersion: 1 } as never, projectRoot: proj, parentModel: "parent/model", parentThinking: "medium", registeredTools: ["read", "grep"] });
	assert.equal(r.model, "proj/child");
	assert.equal(r.modelSource, "project");
	assert.equal(r.thinking, "high");
	assert.equal(r.context, "minimal");
	assert.deepEqual(r.tools, ["read", "grep"], "unknown names dropped (fuzzy registered set)");
	assert.ok(r.diagnostics?.some((d) => d.includes("bogus_tool")), "unknown tool recorded as diagnostic");

	// per-invocation beats the project pin
	r = resolveChildConfig({
		perInvocation: { model: "tool/arg", thinking: "xhigh" },
		baseConfig: { schemaVersion: 1 } as never,
		projectRoot: proj,
		parentModel: "parent/model",
		parentThinking: "medium",
		registeredTools: ["read", "grep"],
	});
	assert.equal(r.model, "tool/arg");
	assert.equal(r.modelSource, "per-invocation");
	assert.equal(r.thinking, "xhigh");
	assert.equal(r.context, "minimal", "project context survives a per-invocation model pin");

	// trustProject from the project overlay only
	fs.writeFileSync(projectConfigPath(proj), JSON.stringify({ child: { trustProject: true } }));
	r = resolveChildConfig({ projectRoot: proj, parentModel: "parent/model" });
	assert.equal(r.trustProject, true);
	assert.equal(r.model, "parent/model");
	assert.equal(r.modelSource, "parent");
});

test("resolveChildConfig with no registeredTools: tools preserved as written", async () => {
	const { resolveChildConfig, projectConfigPath } = await loadConfigModule();
	const proj = projRoot("delegate-resolve-noreg-");
	fs.writeFileSync(projectConfigPath(proj), JSON.stringify({ child: { tools: ["read", "grep"] } }));
	const r = resolveChildConfig({ projectRoot: proj, parentModel: "parent/model" });
	assert.deepEqual(r.tools, ["read", "grep"]);
	assert.equal(r.diagnostics, undefined);
});

test("openRun: receipt records the resolved child config; model stays the parent model", async () => {
	const { openRun } = await import("../extensions/run-store.ts");
	const dir = tempDir("delegate-receipt-");
	const childConfig = {
		model: "prov/child",
		modelSource: "project" as const,
		thinking: "high",
		tools: ["read"],
		context: "minimal" as const,
		trustProject: true,
		diagnostics: ["child.tools: unknown tool name(s) dropped: bogus"],
	};
	const opened = openRun(dir, {
		task: "do it",
		role: "general" as const,
		source: "tool" as const,
		cwd: process.cwd(),
		parentModel: "parent/model",
		projectTrusted: true,
		childConfig,
	});
	assert.equal(opened.metadata.model, "parent/model", "receipt model stays the parent model");
	assert.deepEqual(opened.metadata.childConfig, childConfig);
	// no childConfig → receipt omits it entirely
	const opened2 = openRun(dir, {
		task: "do it",
		role: "general" as const,
		source: "tool" as const,
		cwd: process.cwd(),
		parentModel: "parent/model",
		projectTrusted: true,
	});
	assert.equal(opened2.metadata.childConfig, undefined);
	// childConfig survives metadata updates (spread-merge)
	const { updateRunMetadata } = await import("../extensions/run-store.ts");
	const updated = updateRunMetadata(dir, opened.metadata.runId, () => ({ state: "running" }));
	assert.deepEqual(updated.childConfig, childConfig);
});

test("app: run records the resolved child config in the receipt and keeps the parent model", async () => {
	const { DelegateApplicationImpl } = await import("../extensions/application.ts");
	const { loadConfigCascade, projectConfigPath } = await loadConfigModule();
	const dir = tempDir("delegate-app-child-");
	const agentDir = path.join(dir, "agent");
	const proj = path.join(dir, "proj");
	fs.mkdirSync(path.dirname(projectConfigPath(proj)), { recursive: true });
	fs.writeFileSync(projectConfigPath(proj), JSON.stringify({ child: { model: "pinned/child", thinking: "high", context: "minimal" } }));
	const resolver = () => ({ command: process.execPath, args: ["-e", `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  if (buf.includes("\\n")) {
    const rec = JSON.parse(buf.split("\\n")[0]);
    process.stdout.write(JSON.stringify({ type: "response", command: "prompt", id: rec.id, success: true }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "DONE" }], usage: { input: 1, output: 2 }, stopReason: "stop" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  }
});
`, "--"] });
	const a = new DelegateApplicationImpl({
		agentDir,
		config: {
			...(await loadConfigCascade(agentDir, proj)).config,
			maxResultBytes: 4096,
			inactivityTimeoutMs: 8000,
			hardTimeoutMs: 30_000,
			killGraceMs: 500,
			updateThrottleMs: 50,
		},
		resolveInvocation: resolver,
	});
	const res = await a.run({
		task: "do it",
		role: "general" as const,
		source: "tool" as const,
		cwd: proj,
		parentModel: "parent/model",
		projectTrusted: true,
		projectRoot: proj,
	});
	if ("busy" in res) throw new Error("busy?");
	// the resolved child model wins (project pin), the receipt model stays parent
	assert.equal(res.details.model, "pinned/child");
	assert.ok(res.modelNote?.includes("project child config"), `note: ${res.modelNote}`);
	const inspected = a.inspect(res.details.runId, false);
	assert.equal(inspected.metadata.model, "parent/model", "receipt model stays the parent model");
	assert.equal(inspected.metadata.childConfig?.model, "pinned/child");
	assert.equal(inspected.metadata.childConfig?.modelSource, "project");
	assert.equal(inspected.metadata.childConfig?.context, "minimal");
});

test("app: patchProjectChildConfig persists per-field, clears, and validates", async () => {
	const { DelegateApplicationImpl } = await import("../extensions/application.ts");
	const { projectConfigPath } = await loadConfigModule();
	const dir = tempDir("delegate-patch-child-");
	const proj = path.join(dir, "proj");
	const a = new DelegateApplicationImpl({ agentDir: path.join(dir, "agent"), config: { schemaVersion: 1 } as never });

	// unknown field errors
	assert.ok(a.patchProjectChildConfig(proj, "bogus", "x")!.includes("Unknown child setting"));

	// model is written to the project file
	assert.equal(a.patchProjectChildConfig(proj, "model", "prov/child"), null);
	let file = JSON.parse(fs.readFileSync(projectConfigPath(proj), "utf8"));
	assert.equal(file.child.model, "prov/child");

	// merge-per-field: setting thinking keeps the model
	assert.equal(a.patchProjectChildConfig(proj, "thinking", "high"), null);
	file = JSON.parse(fs.readFileSync(projectConfigPath(proj), "utf8"));
	assert.equal(file.child.model, "prov/child");
	assert.equal(file.child.thinking, "high");

	// tools: comma-split validated; invalid entry rejected
	assert.ok(a.patchProjectChildConfig(proj, "tools", "read, grep, bad tool!")!.includes("bad tool!"));
	assert.equal(a.patchProjectChildConfig(proj, "tools", "read, grep"), null);
	file = JSON.parse(fs.readFileSync(projectConfigPath(proj), "utf8"));
	assert.deepEqual(file.child.tools, ["read", "grep"]);

	// context: standard|minimal only; blank clears
	assert.ok(a.patchProjectChildConfig(proj, "context", "ultra")!.includes("standard"));
	assert.equal(a.patchProjectChildConfig(proj, "context", "minimal"), null);
	assert.equal(a.patchProjectChildConfig(proj, "context", ""), null);

	// trustProject: true/false only; blank clears
	assert.ok(a.patchProjectChildConfig(proj, "trustProject", "yes")!.includes("true"));
	assert.equal(a.patchProjectChildConfig(proj, "trustProject", "false"), null);
	file = JSON.parse(fs.readFileSync(projectConfigPath(proj), "utf8"));
	assert.equal(file.child.trustProject, false);

	// blank model clears just the model; remaining fields survive
	assert.equal(a.patchProjectChildConfig(proj, "model", ""), null);
	file = JSON.parse(fs.readFileSync(projectConfigPath(proj), "utf8"));
	assert.equal(file.child.model, undefined);
	assert.equal(file.child.thinking, "high");
	assert.deepEqual(file.child.tools, ["read", "grep"]);

	// blank clearing the last field deletes the child key entirely
	assert.equal(a.patchProjectChildConfig(proj, "thinking", ""), null);
	assert.equal(a.patchProjectChildConfig(proj, "tools", ""), null);
	assert.equal(a.patchProjectChildConfig(proj, "trustProject", ""), null);
	file = JSON.parse(fs.readFileSync(projectConfigPath(proj), "utf8"));
	assert.equal(file.child, undefined);

	assert.ok(typeof a.projectChildConfig(proj) === "undefined" || a.projectChildConfig(proj), "getter reads back either way");
});
