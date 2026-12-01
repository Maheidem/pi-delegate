/**
 * Terminal cell grid — what a real terminal shows, as data.
 *
 * The prototype renders REAL components (`SettingsPanel`, the picker, pi's
 * thinking selector) to ANSI lines and parses them here into a grid of cells
 * with true-colour fg/bg. The HTML layer only places these cells on a
 * monospace grid — it never restyles, so the prototype cannot promise a look
 * the terminal can't produce.
 *
 * Supported SGR (what pi-tui emits): 0 reset · 1 bold · 2 dim · 22 · 3 italic
 * · 4 underline · 7 inverse · 39/49 default · 30–37/90–97 indexed fg · 40–47/
 * 100–107 indexed bg · 38;5;n / 48;5;n · 38;2;r;g;b / 48;2;r;g;b.
 * OSC sequences (hyperlinks, pi's cursor marker) are markup, stripped.
 */

export interface Cell {
	ch: string;
	/** CSS colour string, or "" for the terminal default. */
	fg: string;
	bg: string;
	bold: boolean;
	dim: boolean;
	italic: boolean;
	underline: boolean;
}

export interface Grid {
	cols: number;
	rows: number;
	/** lines[row][col] — every row is exactly `cols` long. */
	lines: Cell[][];
	/** True when any text was cut off at the right edge. */
	clipped: boolean;
}

const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// APC / PM / SOS strings: ESC _ … ESC \ (pi-tui's "_pi:fc" cursor marker), ESC ^ …, ESC X …
const APC = /\x1b[_^X][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_OTHER = /\x1b\[[0-9;?]*[A-LN-Za-ln-z@`]/g; // cursor movement etc. — not SGR
const SGR = /\x1b\[([0-9;]*)m/g;

type RGB = [number, number, number];
const XTERM16: RGB[] = [
	[0, 0, 0], [205, 49, 51], [13, 188, 121], [249, 240, 131], [0, 114, 178], [237, 112, 174], [0, 191, 196], [238, 238, 238],
	[102, 102, 102], [241, 98, 98], [78, 199, 78], [234, 216, 95], [112, 176, 236], [244, 136, 213], [70, 204, 222], [255, 255, 255],
];

function xterm256(i: number): string {
	if (i < 16) { const [r, g, b] = XTERM16[i]!; return rgb(r, g, b); }
	if (i < 232) {
		const v = i - 16;
		const step = (x: number) => (x === 0 ? 0 : 55 + x * 40);
		return rgb(step(Math.floor(v / 36)), step(Math.floor(v / 6) % 6), step(v % 6));
	}
	const g = 8 + (i - 232) * 10;
	return rgb(g, g, g);
}

function rgb(r: number, g: number, b: number): string {
	return `#${[r, g, b].map((x) => Math.max(0, Math.min(255, x)).toString(16).padStart(2, "0")).join("")}`;
}

/** Grapheme-aware-ish split: keeps combining marks and ZWJ sequences on one cell. */
function graphemes(s: string): string[] {
	return [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(s)].map((x) => x.segment);
}

/** Display width of a grapheme (wide CJK/emoji = 2, combining = 0). */
function charWidth(g: string): number {
	if (g === "") return 0;
	const cp = g.codePointAt(0)!;
	if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0; // ZWJ, variation selectors
	if (/\p{Mark}/u.test(g)) return 0;
	// East Asian Wide / Fullwidth ranges (the ones that matter for box UIs)
	if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff)) return 2;
	return 1;
}

const WIDE_PLACEHOLDER = "\u0000"; // internal: second half of a double-width cell

/**
 * Parse ANSI lines into a fixed-width grid. Lines longer than `cols` are
 * clipped and the grid is flagged — in a terminal, that is exactly what happens.
 */
export function toGrid(ansiLines: string[], cols: number, rows: number): Grid {
	const lines: Cell[][] = [];
	let clipped = false;
	for (let y = 0; y < rows; y++) {
		const line = ansiLines[y] ?? "";
		const cells: Cell[] = [];
		let fg = "", bg = "", bold = false, dim = false, italic = false, underline = false;
		const push = (ch: string) => cells.push({ ch, fg, bg, bold, dim, italic, underline });
		const clean = line.replace(OSC, "").replace(APC, "").replace(CSI_OTHER, "");
		let pos = 0;
		let x = 0;
		SGR.lastIndex = 0;
		for (let m = SGR.exec(clean); m !== null; m = SGR.exec(clean)) {
			const mStart = m.index ?? pos;
			for (const g of graphemes(clean.slice(pos, mStart))) {
				const w = charWidth(g);
				if (x >= cols) { if (g.trim() !== "") clipped = true; continue; }
				push(g);
				x += w;
				for (let k = 1; k < w && x < cols; k++) { push(WIDE_PLACEHOLDER); x++; }
			}
			pos = mStart + m[0].length;
			const params = (m[1] ?? "0").split(";").map((n) => (n === "" ? 0 : Number(n)));
			for (let i = 0; i < params.length; i++) {
				const p = params[i]!;
				if (p === 0) { fg = ""; bg = ""; bold = dim = italic = underline = false; }
				else if (p === 1) bold = true;
				else if (p === 2) dim = true;
				else if (p === 22) { bold = false; dim = false; }
				else if (p === 3) italic = true;
				else if (p === 23) italic = false;
				else if (p === 4) underline = true;
				else if (p === 24) underline = false;
				else if (p === 39) fg = "";
				else if (p === 49) bg = "";
				else if (p >= 30 && p <= 37) fg = xterm256(p - 30);
				else if (p >= 40 && p <= 47) bg = xterm256(p - 40);
				else if (p >= 90 && p <= 97) fg = xterm256(p - 90 + 8);
				else if (p >= 100 && p <= 107) bg = xterm256(p - 100 + 8);
				else if (p === 38 || p === 48) {
					const mode = params[i + 1];
					if (mode === 5) { const c = xterm256(params[i + 2] ?? 0); if (p === 38) fg = c; else bg = c; i += 2; }
					else if (mode === 2) { const c = rgb(params[i + 2] ?? 0, params[i + 3] ?? 0, params[i + 4] ?? 0); if (p === 38) fg = c; else bg = c; i += 4; }
					else i += 1;
				}
			}
		}
		for (const g of graphemes(clean.slice(pos))) {
			const w = charWidth(g);
			if (x >= cols) { if (g.trim() !== "") clipped = true; continue; }
			push(g);
			x += w;
			for (let k = 1; k < w && x < cols; k++) { push(WIDE_PLACEHOLDER); x++; }
		}
		while (cells.length < cols) cells.push({ ch: " ", fg, bg, bold, dim, italic, underline });
		lines.push(cells);
	}
	return { cols, rows, lines, clipped };
}

/** Plain text of a grid (for tests and the .ans text layer). */
export function gridText(g: Grid): string {
	return g.lines.map((row) => row.map((c) => (c.ch === WIDE_PLACEHOLDER ? "" : c.ch)).join("").replace(/ +$/, "")).join("\n");
}
