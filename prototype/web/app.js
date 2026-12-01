// Browser side of the prototype.
//
// Contract: the server renders the REAL components into a cell grid; this file
// only places those cells on screen with their own colours. It never restyles
// the terminal by state, so what is shown is what the terminal would show.

const term = document.getElementById("term");
const flashEl = document.getElementById("flash");
const screenEl = document.getElementById("screen");
const clippedEl = document.getElementById("clipped");
const pathEl = document.getElementById("path");
const pinsEl = document.getElementById("pins");

const SCREEN_LABEL = {
	"dashboard": "D · dashboard",
	"advanced": "A · advanced configuration",
	"model-picker": "P · model picker",
	"thinking-picker": "P · thinking picker",
	"tools-picker": "T · tools picker (multi)",
	"choice-picker": "P · context / trust picker",
	"talk": "T · talking to a running child (full)",
	"talk-compact": "T · talking to a running child (compact)",
};

let busy = false;

function paint(frame) {
	// Cells → spans. One span per run of equal style (fast enough, exact colours).
	const frag = document.createDocumentFragment();
	for (const row of frame.lines) {
		const lineEl = document.createElement("div");
		lineEl.className = "c";
		let run = null;
		const flush = () => {
			if (!run) return;
			const span = document.createElement("span");
			const cls = [run.bold && "b", run.dim && "d", run.italic && "i", run.underline && "u"].filter(Boolean).join(" ");
			if (cls) span.className = cls;
			if (run.fg) span.style.color = run.fg;
			if (run.bg) span.style.backgroundColor = run.bg;
			span.textContent = run.text;
			lineEl.appendChild(span);
			run = null;
		};
		for (const cell of row) {
			if (cell.ch === "\u0000") continue; // second half of a wide cell
			const same = run && run.fg === cell.fg && run.bg === cell.bg && run.bold === cell.bold && run.dim === cell.dim && run.italic === cell.italic && run.underline === cell.underline;
			if (same) run.text += cell.ch;
			else { flush(); run = { text: cell.ch, ...cell }; }
		}
		flush();
		// The row must keep its full width even when the right half is blank, or
		// the panel's right border would not line up with the terminal's.
		if (row.length) {
			const pad = document.createElement("span");
			pad.textContent = "";
			lineEl.appendChild(pad);
		}
		frag.appendChild(lineEl);
	}
	term.replaceChildren(frag);

	screenEl.textContent = SCREEN_LABEL[frame.screen] ?? frame.screen;
	screenEl.className = "pill" + (frame.screen !== "dashboard" ? " on" : "");
	clippedEl.classList.toggle("hidden", !frame.clipped);
	flashEl.textContent = frame.flash ? `▸ ${frame.flash}` : "";
	flashEl.classList.toggle("hidden", !frame.flash);

	pathEl.replaceChildren();
	for (const h of frame.history) {
		const li = document.createElement("li");
		const scr = document.createElement("span");
		scr.className = "scr";
		scr.textContent = String(h.screen);
		li.appendChild(scr);
		li.appendChild(document.createTextNode(` ${h.key.length === 1 ? JSON.stringify(h.key) : String(h.key)}`));
		pathEl.appendChild(li);
	}
	pinsEl.textContent = JSON.stringify(frame.project, null, 2);
}


async function send(key) {
	if (busy) return;
	busy = true;
	try {
		const r = await fetch("/key", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) });
		paint(await r.json());
	} finally {
		busy = false;
	}
}

// Keyboard → the exact bytes a terminal would deliver.
term.addEventListener("keydown", (e) => {
	const named = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Backspace", "Tab"];
	if (named.includes(e.key)) {
		e.preventDefault();
		send(e.key);
	} else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
		e.preventDefault();
		send(e.key);
	} else if (e.key === " " && !e.metaKey && !e.ctrlKey) {
		e.preventDefault();
		send(" ");
	}
});
term.addEventListener("click", () => term.focus());

// prototype-only controls: launch a fake running child / switch the talk shape
document.getElementById("start-run")?.addEventListener("click", async () => { const r = await fetch("/start", { method: "POST" }); paint(await r.json()); term.focus(); });
for (const b of document.querySelectorAll("[data-shape]")) b.addEventListener("click", async () => {
	const r = await fetch(`/shape?v=${b.dataset.shape}`, { method: "POST" }); paint(await r.json());
	for (const x of document.querySelectorAll("[data-shape]")) x.classList.toggle("on", x === b);
	term.focus();
});
document.getElementById("reset").addEventListener("click", async () => {
	const r = await fetch("/reset", { method: "POST" });
	paint(await r.json());
	term.focus();
});

document.getElementById("sketch-on").addEventListener("change", (e) => {
	document.body.classList.toggle("sketching", e.target.checked);
});
const notes = document.getElementById("sketch-notes");
notes.value = localStorage.getItem("delegate-prototype:sketch-notes") ?? "";
notes.addEventListener("input", () => localStorage.setItem("delegate-prototype:sketch-notes", notes.value));

// Path map — every arrow of the journey. REAL arrows were walked with real keys
// (prototype/session.mjs routes them the way extensions/index.ts does). SKETCH
// arrows are proposals for the owner to accept or reject — not built.
const MAP = [
	"REAL  (what 0.13.0 does)",
	"  D dashboard ── c ──────────────▶ A advanced (cursor: first row)",
	"  A advanced  ── ↓ ×10 ──────────▶ A cursor on Child model",
	"  A advanced  ── enter (Child model) ──▶ P model picker",
	"  P model     ── type 'glm' ──────▶ P filtered list",
	"  P model     ── ↓ / enter ───────▶ A advanced, same row, flash 'Child model: …'",
	"  P model     ── esc ─────────────▶ A advanced, no change",
	"  P model     ── enter 'Type a model…' ─▶ text editor ─▶ A advanced",
	"  A advanced  ── enter (Child tools) ──▶ T tools picker (multi-select)",
	"  T tools L0  ── (role ceiling) · built-in · mcp (all) · mcp__firecrawl · mcp__reddit …   ← first view",
	"  T tools L0  ── space on a group ──▶ marks ALL its tools ✓   (mcp (all) lights every server)",
	"  T tools L0  ── enter on a group ──▶ L1 inside it: ↩ back · its tools (cursor on the first tool)",
	"  T tools L1  ── space on a tool ───▶ toggles it; parent groups show ◐ partial",
	"  T tools L1  ── esc ───────────────▶ L0, cursor back on that group",
	"  T tools     ── enter (on a tool) ─▶ A advanced, same row, flash 'Child tools: …'",
	"  T tools     ── enter on ceiling ───▶ clears the pin → '(role ceiling)'",
	"  T tools     ── type 'fire' ────────▶ searches TOOLS across the whole tree (groups hidden)",
	"  A advanced  ── enter (Child context) ─▶ P context picker: standard (default) · minimal",
	"  A advanced  ── enter (Child trust) ───▶ P trust picker: (parent) · approved · declined",
	"  P context / trust ── enter ──────────▶ A advanced, same row, flash; the first entry clears the pin",
	"  A advanced  ── enter (Child thinking) ─▶ P thinking picker",
	"  P thinking  ── ↓ ×5 / enter ─────▶ A advanced, flash 'Child thinking: …'",
	"  A advanced  ── esc ─────────────▶ D dashboard (Child section shows pins)",
	"",
	"SKETCH  (proposals — not built)",
	"  D dashboard ── enter on 'Model' row ──▶ P model picker        ✗ today: info row, no action",
	"  D dashboard ── enter on 'Thinking' ──▶ P thinking picker      ✗ today: info row, no action",
	"  A advanced  ── 'Child' reachable without ↓×10 (section jump / g c)   ✗ today: no jump key",
	"  P model (no match) ── shows 'esc cancel · backspace to edit'         ✗ today: silent dead end",
	"  T tools ── a third level inside a server (e.g. reddit: read · moderate)?   ? only if a server has 10+ tools",
];
{
	const mapEl = document.getElementById("map");
	const frag = document.createDocumentFragment();
	MAP.forEach((line, i) => {
		const span = document.createElement("span");
		if (line.startsWith("REAL")) span.className = "real";
		else if (line.startsWith("SKETCH")) span.className = "sketch";
		span.textContent = line;
		frag.appendChild(span);
		if (i < MAP.length - 1) frag.appendChild(document.createTextNode("\n"));
	});
	mapEl.replaceChildren(frag);
}
term.focus();
fetch("/frame").then((r) => r.json()).then(paint);
