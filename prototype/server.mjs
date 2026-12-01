#!/usr/bin/env node
/**
 * Prototype server — the real components, rendered to a terminal cell grid,
 * walked with real keys from the browser.
 *
 *   node --experimental-strip-types prototype/server.mjs
 *   → http://localhost:4173
 *
 * What runs here is the PRODUCT's code: SettingsPanel, ModelPickerComponent,
 * dashboardSnapshot — with fake state. No pi process, no model, no config
 * writes. Live reload: the browser re-fetches the grid after every change.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, "web");
const PORT = Number(process.env.PORT ?? 4173);

// pi's real theme. Default: the pi-coding-agent this repo resolves (any checkout).
// Override with PI_DIST=<…/pi-coding-agent/dist> to render with the exact version pi
// runs on this machine (e.g. the install under the agent dir) — the colours are the same.
const PI_DIST = process.env.PI_DIST ?? fileURLToPath(new URL(".", import.meta.resolve("@earendil-works/pi-coding-agent"))).replace(/\/$/, "");
const { getThemeByName } = await import(path.join(PI_DIST, "modes/interactive/theme/theme.js"));
const theme = getThemeByName(process.env.PROTOTYPE_THEME ?? "dark");

(globalThis).__seedFeed = fs.readFileSync(path.join(HERE, "seed-feed.json"), "utf8");
const { createFakeApp, createFakeLiveRun } = await import("./fake-app.mjs");
const { Session, COLS, ROWS } = await import("./session.mjs");
const { toGrid } = await import("./grid.ts");

function newSession() {
	return new Session({ theme, app: createFakeApp().app });
}
let session = newSession();
let live = null;          // the running child (prototype: one at a time)
let talk = null;          // TalkView when the user is "inside" a child
let talkShape = "full";   // "full" | "compact" — the owner compares both
function startLive() {
	live = createFakeLiveRun();
	live.startedAt = Date.now();
	session.setLive(live);
	talk = null; // the dashboard lists the child; Enter on its row opens the talk
}

// Named keys the browser can send (what a keyboard produces in a terminal)
const NAMED = {
	ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowLeft: "\x1b[D", ArrowRight: "\x1b[C",
	Enter: "\r", Escape: "\x1b", Backspace: "\x7f", Tab: "\t", " ": " ",
};

function frame() {
	if (session.talk && live) {
		talk = session.talk;
		live.elapsedSec = Math.round((Date.now() - live.startedAt) / 1000);
		const g = talkShape === "full"
			? toGrid(talk.renderFull(COLS, ROWS), COLS, ROWS)
			: toGrid(talk.renderCompact(COLS, session.lines().filter((l) => l.trim()).slice(0, 10)), COLS, ROWS);
		return { screen: talkShape === "full" ? "talk" : "talk-compact", flash: live.flash, clipped: g.clipped, cols: g.cols, rows: g.rows, lines: g.lines, history: session.history.slice(-12), project: session.app.projectChildConfig("/project") ?? {}, live: { runId: live.runId, role: live.role, model: live.model, turns: live.turns.length } };
	}
	if (live && !live.cancelled && session.screen === "dashboard") {
		live.elapsedSec = Math.round((Date.now() - live.startedAt) / 1000);
		session.liveRow.elapsedMs = live.elapsedSec * 1000;
	}
	const lines = session.lines();
	const grid = toGrid(lines, COLS, ROWS);
	return {
		screen: session.screen,
		live: live && !live.cancelled ? { runId: live.runId, role: live.role, model: live.model, turns: live.turns.length, open: !!talk } : null,
		flash: session.flash,
		clipped: grid.clipped,
		cols: grid.cols,
		rows: grid.rows,
		lines: grid.lines,
		history: session.history.slice(-12),
		project: session.app.projectChildConfig("/project") ?? {},
	};
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".mjs": "text/javascript; charset=utf-8" };

const server = http.createServer((req, res) => {
	const url = new URL(req.url, "http://x");
	if (req.method === "GET" && url.pathname === "/frame") {
		res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
		return res.end(JSON.stringify(frame()));
	}
	if (req.method === "POST" && url.pathname === "/key") {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			try {
				const { key } = JSON.parse(body || "{}");
				const data = NAMED[key] ?? (typeof key === "string" && key.length === 1 ? key : null);
				if (data !== null) {
					if (session.talk && live) {
						talk = session.talk;
						// the input row owns printable keys (the draft); TalkView handles enter/esc/x
						if (/^[\x20-\x7e]$/.test(data) && !(data === "x" && !live.draft)) live.draft += data;
						else if (data === "\x7f") live.draft = live.draft.slice(0, -1);
						else talk.handleInput(data);
					} else {
						const wasDashboard = session.screen === "dashboard";
						session.key(data, key);
						// the door: Enter on the running child's row (the panel closes with that action)
						if (wasDashboard && session.pendingTalk) { session.pendingTalk = false; session.talk = session.makeTalk(); talk = session.talk; }
					}
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(frame()));
			} catch (error) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: String(error?.message ?? error) }));
			}
		});
		return;
	}
	if (req.method === "POST" && url.pathname === "/start") {
		if (!live || live.cancelled) { startLive(); talk = null; } // child running; the dashboard lists it
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(JSON.stringify(frame()));
	}
	if (req.method === "POST" && url.pathname === "/shape") {
		talkShape = url.searchParams.get("v") === "compact" ? "compact" : "full";
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(JSON.stringify(frame()));
	}
	if (req.method === "POST" && url.pathname === "/reset") {
		session = newSession();
		live = null; talk = null; session.talk = null;
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(JSON.stringify(frame()));
	}
	// static
	const rel = url.pathname === "/" ? "/index.html" : url.pathname;
	const file = path.join(WEB, rel);
	if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404);
		return res.end("not found");
	}
	res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
	res.end(fs.readFileSync(file));
});

// Bind: loopback by default; PROTOTYPE_HOST=0.0.0.0 when the test browser runs on
// another machine (the browser-pessoal MCP host) and must reach this server.
const HOST = process.env.PROTOTYPE_HOST ?? "127.0.0.1";
server.listen(PORT, HOST, () => {
	console.log(`[prototype] http://localhost:${PORT}  · theme=${theme.name} · ${COLS}x${ROWS} · real components, fake state`);
});
