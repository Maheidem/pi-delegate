/**
 * delegate paths test — `/delegate paths` prints CONFIG_PATH.
 *
 * CONFIG_PATH is `<agent dir>/delegate/config.json`, built from getAgentDir().
 * This file sets PI_CODING_AGENT_DIR to a temporary dir before the first load,
 * so the run never reads or writes the live agent dir.
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);

test("paths: /delegate paths prints CONFIG_PATH from getAgentDir()", async () => {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-paths-"));
	delete process.env.PI_DELEGATE_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let jitiPath: string;
	try {
		jitiPath = require_.resolve("jiti");
	} catch {
		jitiPath = require_.resolve("jiti", {
			paths: [path.join(here, "..", "node_modules", "@earendil-works", "pi-coding-agent")],
		});
	}
	const jitiMod = await import(jitiPath);
	const jiti = (jitiMod.createJiti ?? jitiMod.default)(import.meta.url, { interopDefault: true });
	const config = (await jiti.import(path.join(here, "..", "extensions", "config.ts"))) as { CONFIG_PATH: string };
	const mod = (await jiti.import(path.join(here, "..", "extensions", "index.ts"))) as { default: (pi: unknown) => void };
	const expected = path.join(agentDir, "delegate", "config.json");
	assert.equal(config.CONFIG_PATH, expected);

	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const pi = {
		registerCommand: (_name: string, def: { handler: typeof handler }) => {
			handler = def.handler;
		},
		registerTool: () => {},
		registerMessageRenderer: () => {},
		on: () => {},
		sendMessage: () => {},
	};
	mod.default(pi);
	assert.ok(handler, "the /delegate command is registered");
	const notes: string[] = [];
	const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text) } };
	await handler("paths", ctx);
	assert.equal(notes.length, 1);
	assert.ok(notes[0].split("\n").includes(`config: ${expected}`), notes[0]);
	fs.rmSync(agentDir, { recursive: true, force: true });
});
