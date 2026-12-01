/**
 * delegate — global configuration: defaults, validation, migration, atomic
 * persistence. Strict mode is NOT stored here; it is session-scoped state.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ChildConfig, RoleName, ResolvedChildConfig } from "./types.ts";
import { ROLE_NAMES } from "./types.ts";

export interface DelegateConfigV1 {
	schemaVersion: 1;
	defaultRole: RoleName;
	maxTaskBytes: number;
	maxResultBytes: number;
	inactivityTimeoutMs: number;
	hardTimeoutMs: number;
	killGraceMs: number;
	/** R2: how long to wait for a killed child's final handoff answer. */
	handoffGraceMs: number;
	/** Bounded wait for the mandatory-handoff enforcement answer (default 60 s). */
	handoffEnforceTimeoutMs: number;
	/** Concurrent calls beyond the active child wait in this FIFO queue. */
	queueLimit: number;
	/** R1: watchdog budget while a tool call is in flight (default: hard). */
	stuckToolTimeoutMs?: number;
	maxRuns: number;
	maxRunAgeDays: number;
	updateThrottleMs: number;
	/** R22: default execution mode for delegations without an explicit override. */
	defaultExecution: "background" | "foreground";
	/** R9: concurrent background children (default 3, clamp 1–8). */
	maxBackgroundRuns: number;
	/** R23: automatic progress reports for background runs. */
	progressReports: {
		enabled: boolean;
		minToolMs: number;
		intervalMs: number;
		minGapMs: number;
		maxPerRun: number;
	};
	/** R17/R18: ask_parent channel (background children). */
	askParent: {
		enabled: boolean;
		timeoutMs: number;
		maxPerRun: number;
	};
	/**
	 * Project-level child config (from the project overlay only — the user-wide
	 * file never carries this). Validated field-by-field; defaults to absent.
	 */
	child?: ChildConfig;
}

export const DEFAULT_DELEGATE_CONFIG: DelegateConfigV1 = {
	schemaVersion: 1,
	defaultRole: "general",
	maxTaskBytes: 32768,
	maxResultBytes: 51200,
	inactivityTimeoutMs: 300_000,
	hardTimeoutMs: 1_800_000,
	killGraceMs: 5_000,
	handoffGraceMs: 90_000,
	handoffEnforceTimeoutMs: 60_000,
	queueLimit: 3,
	stuckToolTimeoutMs: undefined,
	maxRuns: 50,
	maxRunAgeDays: 30,
	updateThrottleMs: 100,
	defaultExecution: "background",
	maxBackgroundRuns: 3,
	progressReports: {
		enabled: true,
		minToolMs: 60_000,
		intervalMs: 300_000,
		minGapMs: 120_000,
		maxPerRun: 6,
	},
	askParent: {
		enabled: true,
		timeoutMs: 600_000,
		maxPerRun: 5,
	},
};

const MIN_VALUES: Partial<Record<keyof DelegateConfigV1, number>> = {
	maxTaskBytes: 1024,
	maxResultBytes: 1024,
	inactivityTimeoutMs: 1_000,
	hardTimeoutMs: 1_000,
	killGraceMs: 100,
	handoffGraceMs: 1_000,
	handoffEnforceTimeoutMs: 1_000,
	queueLimit: 0,
	stuckToolTimeoutMs: 1_000,
	maxRuns: 1,
	maxRunAgeDays: 1,
	updateThrottleMs: 0,
	maxBackgroundRuns: 1,
};

const MAX_VALUES: Partial<Record<keyof DelegateConfigV1, number>> = {
	maxTaskBytes: 1_048_576,
	maxResultBytes: 10_485_760,
	inactivityTimeoutMs: 86_400_000,
	hardTimeoutMs: 604_800_000,
	killGraceMs: 60_000,
	handoffGraceMs: 600_000,
	handoffEnforceTimeoutMs: 600_000,
	queueLimit: 20,
	stuckToolTimeoutMs: 604_800_000,
	maxRuns: 10_000,
	maxRunAgeDays: 3650,
	updateThrottleMs: 5_000,
	maxBackgroundRuns: 8,
};

/**
 * Clamp/normalize a raw value into a valid config. Unknown future keys are
 * deliberately preserved in the returned `extras` so a save round-trips
 * them; they are diagnosed but never silently dropped.
 */
export function normalizeConfig(
	raw: unknown,
): { config: DelegateConfigV1; unknownKeys: string[]; diagnostics: string[] } {
	const diagnostics: string[] = [];
	const base: DelegateConfigV1 = {
		...DEFAULT_DELEGATE_CONFIG,
		// nested blocks are shared references in the default — copy so a
		// normalize never mutates DEFAULT_DELEGATE_CONFIG
		askParent: { ...DEFAULT_DELEGATE_CONFIG.askParent },
		progressReports: { ...DEFAULT_DELEGATE_CONFIG.progressReports },
	};
	const unknownKeys: string[] = [];
	const extras: Record<string, unknown> = {};
	const known = new Set<string>(Object.keys(base));

	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const record = raw as Record<string, unknown>;
		// §5.1: missing or old schemaVersion migrates to v1; future versions
		// are corrupt (fail closed).
		if ("schemaVersion" in record) {
			const v = record.schemaVersion;
			const numeric = typeof v === "number" ? v : Number(v);
			if (!Number.isFinite(numeric) || numeric > 1) {
				throw new Error(
					`unsupported config schemaVersion: ${String(v)} (expected <= 1)`,
				);
			}
		}
		for (const key of Object.keys(record)) {
			if (!known.has(key)) {
				unknownKeys.push(key);
				extras[key] = record[key];
				continue;
			}
			applyKnownField(base, key, record[key], diagnostics);
		}
	} else if (raw !== undefined && raw !== null) {
		throw new Error("config must be a JSON object");
	}

	return { config: base, unknownKeys, diagnostics };
}

function applyKnownField(config: DelegateConfigV1, key: string, value: unknown, diagnostics: string[] = []): void {
	if (key === "schemaVersion") return;
	if (key === "defaultRole") {
		if ((ROLE_NAMES as readonly string[]).includes(String(value))) {
			config.defaultRole = value as RoleName;
		}
		return;
	}
	// R17: nested askParent block — merge field-by-field with clamps.
	if (key === "defaultExecution") {
		// R22: accept exactly the two enum words; anything else keeps the default.
		if (value === "background" || value === "foreground") {
			config.defaultExecution = value;
		}
		return;
	}
	if (key === "progressReports") {
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			diagnostics.push("progressReports: expected an object, ignored");
			return;
		}
		const raw = value as Record<string, unknown>;
		if ("enabled" in raw) {
			if (typeof raw.enabled === "boolean") config.progressReports.enabled = raw.enabled;
			else diagnostics.push("progressReports.enabled: not a boolean, ignored");
		}
		if ("minToolMs" in raw) {
			const n = Number(raw.minToolMs);
			if (Number.isFinite(n)) config.progressReports.minToolMs = Math.min(3_600_000, Math.max(5_000, n));
			else diagnostics.push("progressReports.minToolMs: not a finite number, ignored");
		}
		if ("intervalMs" in raw) {
			const n = Number(raw.intervalMs);
			if (Number.isFinite(n)) config.progressReports.intervalMs = Math.min(3_600_000, Math.max(60_000, n));
			else diagnostics.push("progressReports.intervalMs: not a finite number, ignored");
		}
		if ("minGapMs" in raw) {
			const n = Number(raw.minGapMs);
			if (Number.isFinite(n)) config.progressReports.minGapMs = Math.min(1_800_000, Math.max(30_000, n));
			else diagnostics.push("progressReports.minGapMs: not a finite number, ignored");
		}
		if ("maxPerRun" in raw) {
			const n = Number(raw.maxPerRun);
			if (Number.isFinite(n)) config.progressReports.maxPerRun = Math.min(20, Math.max(1, Math.trunc(n)));
			else diagnostics.push("progressReports.maxPerRun: not a finite number, ignored");
		}
		for (const k of Object.keys(raw)) {
			if (!["enabled","minToolMs","intervalMs","minGapMs","maxPerRun"].includes(k)) {
				diagnostics.push(`progressReports.${k}: unknown nested key, ignored`);
			}
		}
		return;
	}
	if (key === "askParent") {
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			diagnostics.push("askParent: expected an object, ignored");
			return;
		}
		const raw = value as Record<string, unknown>;
		if ("enabled" in raw) {
			if (typeof raw.enabled === "boolean") config.askParent.enabled = raw.enabled;
			else diagnostics.push("askParent.enabled: not a boolean, ignored");
		}
		if ("timeoutMs" in raw) {
			const n = Number(raw.timeoutMs);
			if (Number.isFinite(n)) config.askParent.timeoutMs = Math.min(3_600_000, Math.max(5_000, n));
			else diagnostics.push("askParent.timeoutMs: not a finite number, ignored");
		}
		if ("maxPerRun" in raw) {
			const n = Number(raw.maxPerRun);
			if (Number.isFinite(n)) config.askParent.maxPerRun = Math.min(20, Math.max(1, Math.trunc(n)));
			else diagnostics.push("askParent.maxPerRun: not a finite number, ignored");
		}
		for (const k of Object.keys(raw)) {
			if (!["enabled","timeoutMs","maxPerRun"].includes(k)) {
				diagnostics.push(`askParent.${k}: unknown nested key, ignored`);
			}
		}
		return;
	}
	const numeric = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(numeric)) return;
	const min = MIN_VALUES[key as keyof DelegateConfigV1];
	const max = MAX_VALUES[key as keyof DelegateConfigV1];
	config[key as keyof DelegateConfigV1] = Math.min(
		max ?? Number.MAX_SAFE_INTEGER,
		Math.max(min ?? 0, Math.trunc(numeric)),
	) as never;
}

/**
 * Validate a project-overlay `child` object field-by-field. Unknown keys are
 * diagnosed and dropped; invalid values are dropped with diagnostics; a
 * non-object is dropped entirely (returns undefined). Never throws.
 */
export function validateChildConfig(raw: unknown, diagnostics: string[] = []): ChildConfig | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		if (raw !== undefined && raw !== null) diagnostics.push("child: expected an object, ignored");
		return undefined;
	}
	const record = raw as Record<string, unknown>;
	const child: ChildConfig = {};
	for (const key of Object.keys(record)) {
		const value = record[key];
		if (key === "model") {
			if (typeof value === "string" && value.trim()) child.model = value.trim();
			else diagnostics.push("child.model: expected a non-empty string, ignored");
		} else if (key === "thinking") {
			if (typeof value === "string" && value.trim()) child.thinking = value.trim();
			else diagnostics.push("child.thinking: expected a non-empty string, ignored");
		} else if (key === "tools") {
			if (Array.isArray(value)) {
				const tools: string[] = [];
				let dropped = 0;
				for (const item of value) {
					if (typeof item === "string" && item.trim()) tools.push(item.trim());
					else dropped += 1;
				}
				if (dropped > 0) diagnostics.push(`child.tools: dropped ${dropped} non-string or empty entr${dropped === 1 ? "y" : "ies"}`);
				child.tools = tools;
			} else {
				diagnostics.push("child.tools: expected an array of strings, ignored");
			}
		} else if (key === "trustProject") {
			if (typeof value === "boolean") child.trustProject = value;
			else diagnostics.push("child.trustProject: expected a boolean, ignored");
		} else if (key === "context") {
			if (value === "standard" || value === "minimal") child.context = value;
			else diagnostics.push("child.context: expected \"standard\" or \"minimal\", ignored");
		} else {
			diagnostics.push(`child.${key}: unknown nested key, ignored`);
		}
	}
	return child;
}

export interface ResolveChildConfigOptions {
	/** Per-invocation values (tool args) — highest precedence. */
	perInvocation?: { model?: string; thinking?: string };
	/** The user-wide base config; the project overlay merges on top of it. */
	baseConfig?: DelegateConfigV1;
	/** Project root to read .pi/delegate/config.json from (no overlay when absent). */
	projectRoot?: string;
	/** Parent's current model ("provider/model-id"). */
	parentModel: string;
	/** Parent's thinking level. */
	parentThinking?: string;
	/** Registered parent tool names (unknown child.tools names are dropped with diagnostics). */
	registeredTools?: readonly string[];
}

/**
 * Resolve the effective child config for one run. Resolution order:
 * per-invocation (tool arg) > project child config > parent's current.
 * The project overlay supplies the tools allowlist and context/trust
 * pins; the parent layer supplies the inherited model and thinking.
 * Unknown tool names are dropped with diagnostics, never thrown.
 */
export function resolveChildConfig(options: ResolveChildConfigOptions): ResolvedChildConfig {
	const diagnostics: string[] = [];
	let projectChild: ChildConfig | undefined;
	if (options.projectRoot) {
		const overlay = applyProjectOverlay(options.baseConfig ?? DEFAULT_DELEGATE_CONFIG, options.projectRoot);
		projectChild = overlay.child;
		diagnostics.push(...(overlay.projectDiagnostics ?? []));
	}

	const perModel = typeof options.perInvocation?.model === "string" ? options.perInvocation.model.trim() : "";
	const perThinking = typeof options.perInvocation?.thinking === "string" ? options.perInvocation.thinking.trim() : "";
	const projectModel = projectChild?.model?.trim() ?? "";
	const parentModel = (options.parentModel ?? "").trim();

	let model: string | undefined;
	let modelSource: "per-invocation" | "project" | "parent" | undefined;
	if (perModel) {
		model = perModel;
		modelSource = "per-invocation";
	} else if (projectModel) {
		model = projectModel;
		modelSource = "project";
	} else if (parentModel) {
		model = parentModel;
		modelSource = "parent";
	}

	const projectThinking = projectChild?.thinking?.trim() ?? "";
	const thinking = perThinking || projectThinking || (options.parentThinking?.trim() || undefined);

	let tools: string[] | undefined;
	if (projectChild?.tools !== undefined) {
		if (options.registeredTools) {
			const registered = new Set(options.registeredTools);
			const unknown = projectChild.tools.filter((n) => !registered.has(n));
			if (unknown.length > 0) diagnostics.push(`child.tools: unknown tool name(s) dropped: ${unknown.join(", ")}`);
			tools = projectChild.tools.filter((n) => registered.has(n));
		} else {
			tools = [...projectChild.tools];
		}
	}

	const trustProject = projectChild?.trustProject;
	const context = projectChild?.context ?? "standard";

	const resolved: ResolvedChildConfig = { context };
	if (model) {
		resolved.model = model;
		resolved.modelSource = modelSource;
	}
	if (thinking) resolved.thinking = thinking;
	if (tools !== undefined) resolved.tools = tools;
	if (trustProject !== undefined) resolved.trustProject = trustProject;
	if (diagnostics.length > 0) resolved.diagnostics = diagnostics;
	return resolved;
}

/** The config file of this extension: `<agent dir>/delegate/config.json`. */
export const CONFIG_PATH = path.join(getAgentDir(), "delegate", "config.json");

export interface ConfigLoadResult {
	config: DelegateConfigV1;
	unknownKeys: string[];
	/** True when a corrupt file was preserved and defaults recovered. */
	recoveredFromCorrupt: boolean;
	corruptEvidencePath?: string;
}

/**
 * Load config from `<agentDir>/delegate/config.json`.
 * Corrupt files are renamed with timestamp evidence and defaults recover.
 * Missing files simply load defaults (nothing is written).
 */
export function loadConfig(agentDir: string, configPath?: string): ConfigLoadResult {
	const cfgPath = configPath ?? path.join(agentDir, "delegate", "config.json");
	let raw: unknown;
	try {
		const text = fs.readFileSync(cfgPath, "utf8");
		raw = JSON.parse(text);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { config: { ...DEFAULT_DELEGATE_CONFIG }, unknownKeys: [], recoveredFromCorrupt: false };
		}
		// Preserve the corrupt file as evidence, then recover with defaults.
		let evidencePath: string | undefined;
		try {
			evidencePath = `${cfgPath}.corrupt-${Date.now()}`;
			fs.renameSync(cfgPath, evidencePath);
			fs.chmodSync(evidencePath, 0o600);
		} catch {
			// If we cannot preserve evidence, still recover with defaults.
		}
		return {
			config: { ...DEFAULT_DELEGATE_CONFIG },
			unknownKeys: [],
			recoveredFromCorrupt: true,
			corruptEvidencePath: evidencePath,
		};
	}
	try {
		const { config, unknownKeys } = normalizeConfig(raw);
		return { config, unknownKeys, recoveredFromCorrupt: false };
	} catch {
		// Normalize failed (e.g. unsupported schemaVersion): same recovery.
		let evidencePath: string | undefined;
		try {
			evidencePath = `${cfgPath}.corrupt-${Date.now()}`;
			fs.renameSync(cfgPath, evidencePath);
			fs.chmodSync(evidencePath, 0o600);
		} catch {
			// ignore
		}
		return {
			config: { ...DEFAULT_DELEGATE_CONFIG },
			unknownKeys: [],
			recoveredFromCorrupt: true,
			corruptEvidencePath: evidencePath,
		};
	}
}

/** Clamp a per-invocation timeout into the configured hard-timeout bounds. */
export function clampTimeoutMs(value: number): number {
	const min = MIN_VALUES.hardTimeoutMs ?? 1_000;
	const max = MAX_VALUES.hardTimeoutMs ?? 604_800_000;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Clamp one numeric config field; null when the key is not a numeric knob. */
export function clampConfigField(key: string, value: number): number | null {
	if (key === "schemaVersion" || key === "defaultRole") return null;
	if (!Number.isFinite(value)) return null;
	const min = MIN_VALUES[key as keyof DelegateConfigV1];
	const max = MAX_VALUES[key as keyof DelegateConfigV1];
	if (min === undefined && max === undefined) return null;
	return Math.min(max ?? Number.MAX_SAFE_INTEGER, Math.max(min ?? 0, Math.trunc(value)));
}

/**
 * Resolve the effective run timeouts. Priority: per-invocation > project
 * > user (baseCfg already carries the project overlay). The inactivity
 * watchdog is capped at half of the hard timeout regardless of source, so
 * a long-silent child can never outlive its watchdog.
 */
export function resolveRunTimeouts(
	baseCfg: DelegateConfigV1,
	timeoutMs?: number,
): { hardMs: number; inactivityMs: number; stuckToolMs: number; hardSource: "per-run" | "config" } {
	const perRun = timeoutMs !== undefined;
	const hardMs = perRun ? clampTimeoutMs(timeoutMs ?? 0) : baseCfg.hardTimeoutMs; // perRun implies a timeout (see the comment above)
	const inactivityMs = Math.min(
		baseCfg.inactivityTimeoutMs,
		Math.max(1_000, Math.floor(hardMs / 2)),
	);
	// R1: while a tool call is in flight the watchdog uses the stuck-tool
	// budget (default: the full hard timeout), so legitimate long-running
	// tool calls (test matrices, benchmarks, soaks) are never idle-killed.
	const stuckToolMs = Math.min(
		baseCfg.stuckToolTimeoutMs ?? hardMs,
		hardMs,
	);
	return { hardMs, inactivityMs, stuckToolMs, hardSource: perRun ? "per-run" : "config" };
}

/** Human-readable duration for TUI display and prefilled inputs. */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "?";
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	const totalSec = Math.round(ms / 1_000);
	if (totalSec < 60) return `${totalSec}s`;
	const m = Math.floor(totalSec / 60);
	const s = totalSec % 60;
	if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
	const h = Math.floor(m / 60);
	const remM = m % 60;
	if (h < 24) return remM ? `${h}h ${remM}m` : `${h}h`;
	const d = Math.floor(h / 24);
	const remH = h % 24;
	return remH ? `${d}d ${remH}h` : `${d}d`;
}

/**
 * Merge fields into the project-wide config file (overlay semantics: only
 * the given keys change; other project keys are preserved). A corrupt
 * existing file is preserved as timestamped evidence and replaced.
 */
export function saveProjectConfig(projectRoot: string, fields: Partial<DelegateConfigV1>): string {
	const pPath = projectConfigPath(projectRoot);
	let existing: Record<string, unknown> = {};
	try {
		const raw = JSON.parse(fs.readFileSync(pPath, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			existing = raw as Record<string, unknown>;
		} else {
			throw new Error("project config is not a JSON object");
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			try {
				const evidence = `${pPath}.corrupt-${Date.now()}`;
				fs.renameSync(pPath, evidence);
				fs.chmodSync(evidence, 0o600);
			} catch {
				// evidence rename failed; still start fresh
			}
		}
	}
	const known = new Set<string>(Object.keys(DEFAULT_DELEGATE_CONFIG));
	known.add("child");
	for (const [key, value] of Object.entries(fields)) {
		if (known.has(key)) existing[key] = value;
	}
	fs.mkdirSync(path.dirname(pPath), { recursive: true });
	return atomicWriteJson(pPath, existing);
}

/**
 * Parse a human duration into milliseconds: "90s", "10m", "2h", "1d",
 * or a bare number (already ms). Returns undefined for empty input;
 * throws for malformed values (callers surface a stable error).
 */
/** ms per duration unit — the single table `--timeout 30m` and friends resolve through. */
const DURATION_UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseDuration(input: string): number | undefined {
	const text = (input ?? "").trim().toLowerCase();
	if (!text) return undefined;
	const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(text);
	if (m) {
		const value = Number(m[1]);
		const unit = m[2];
		const factor = DURATION_UNIT_MS[unit] ?? 86_400_000; // unreachable: the regex only admits the units above
		return Math.round(value * factor);
	}
	if (/^\d+$/.test(text)) return Number(text);
	throw new Error(`invalid duration '${input}' (use e.g. 90s, 10m, 2h, 1d, or bare ms)`);
}

/**
 * Project-wide config path for a project root: `<root>/.pi/delegate/config.json`.
 * The project file is an OPTIONAL overlay: only fields present in it override
 * the user-wide config; it is never required to be schema-complete.
 */
export function projectConfigPath(projectRoot: string): string {
	return path.join(projectRoot, ".pi", "delegate", "config.json");
}

/**
 * Overlay a project-wide config file onto a base config (the user-wide
 * config in production; the app's live config for injected-config tests).
 * Project file semantics:
 *  - missing file → base unchanged (the normal case);
 *  - corrupt file → diagnosed via `projectCorrupt`, base still wins
 *    (a broken project file must never break delegations);
 *  - only keys PRESENT in the project file override (no default backfill);
 *  - values are clamped by the same min/max bounds as the user config.
 * Two diagnostic arrays, deliberately different:
 *  - `projectOverrides`: keys that CHANGE the effective value (equality vs
 *    base). Resolution/provenance logic depends on this — do not widen.
 *  - `projectSetKeys`: every known key explicitly PRESENT in the file,
 *    regardless of equality with the base. Display code must use this, so a
 *    project value that happens to equal the user value never renders as
 *    "not set". A key whose value is invalid is still reported as set (it
 *    is in the file); its effective value then equals the base value.
 * Returns a NEW config object; the base is never mutated.
 */
/** The user config with the project overlay applied, plus WHERE each override came from. */
export interface ProjectOverlay extends DelegateConfigV1 {
	projectOverrides: string[];
	projectSetKeys: string[];
	projectCorrupt?: string;
	projectDiagnostics: string[];
}

export function applyProjectOverlay(base: DelegateConfigV1, projectRoot: string): ProjectOverlay {
	const result: ProjectOverlay = {
		...base,
		projectOverrides: [],
		projectSetKeys: [],
		projectDiagnostics: [],
	};
	const pPath = projectConfigPath(projectRoot);
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(pPath, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			result.projectCorrupt = pPath;
		}
		return result;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result;
	const record = raw as Record<string, unknown>;
	const overrides: string[] = [];
	const setKeys: string[] = [];
	const childDiagnostics: string[] = [];
	for (const key of Object.keys(record)) {
		if (key === "schemaVersion") continue;
		if (!knownKey(key)) continue; // unknown keys in project overlay ignored
		// File truth: present in the project file counts as set even when the
		// normalized value equals the base value (the override list would omit it).
		setKeys.push(key);
		if (key === "child") {
			// Project-level child config: validated field-by-field, merged
			// per-field over the base (only fields present in the file replace).
			const validated = validateChildConfig(record[key], childDiagnostics);
			if (validated === undefined) continue; // not an object: dropped entirely
			const merged: ChildConfig = { ...(base.child ?? {}), ...validated };
			if (Object.keys(merged).length > 0) {
				result.child = merged;
				if (JSON.stringify(merged) !== JSON.stringify(base.child ?? {})) overrides.push("child");
			}
			continue;
		}
		try {
			const probe: DelegateConfigV1 = { ...DEFAULT_DELEGATE_CONFIG };
			applyKnownField(probe, key, record[key]);
			const next = probe[key as keyof DelegateConfigV1] as number;
			if (next !== (base[key as keyof DelegateConfigV1] as number)) {
				result[key as keyof DelegateConfigV1] = next as never;
				overrides.push(key);
			}
		} catch {
			// invalid value for one key: skip it, keep base value
		}
	}
	result.projectOverrides = overrides;
	result.projectSetKeys = setKeys;
	if (childDiagnostics.length > 0) result.projectDiagnostics = childDiagnostics;
	return result;
}

function knownKey(key: string): boolean {
	return (Object.keys(DEFAULT_DELEGATE_CONFIG) as string[]).includes(key) || key === "child";
}

/**
 * Load the user-wide config, then overlay project-wide values on top.
 * Convenience wrapper over loadConfig + applyProjectOverlay.
 */
export function loadConfigCascade(
	agentDir: string,
	projectRoot?: string,
	configPath?: string,
): ConfigLoadResult & { projectOverrides: string[]; projectSetKeys: string[]; projectCorrupt?: string } {
	const base = loadConfig(agentDir, configPath);
	if (!projectRoot) {
		return { ...base, projectOverrides: [], projectSetKeys: [] };
	}
	const overlay = applyProjectOverlay(base.config, projectRoot);
		// The four overlay fields are stripped here (…rest = the config alone); they are read by
	// the callers that need provenance, not on this path.
	const { projectOverrides: _po, projectSetKeys: _psk, projectCorrupt: _pc, projectDiagnostics: _pdiag, ...rest } = overlay;
	const config: DelegateConfigV1 = { ...rest };
	return {
		...base,
		config,
		projectOverrides: overlay.projectOverrides,
		projectSetKeys: overlay.projectSetKeys,
		projectCorrupt: overlay.projectCorrupt,
	};
}

/**
 * Persist config: temp file + fsync + close + rename inside the same
 * directory, mode 0600. Unknown future keys carried in `extraKeys` are
 * preserved on disk.
 */
export function saveConfig(
	agentDir: string,
	config: DelegateConfigV1,
	extraKeys: Record<string, unknown> = {},
	configPath?: string,
): string {
	const cfgPath = configPath ?? path.join(agentDir, "delegate", "config.json");
	const dir = path.dirname(cfgPath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const payload: Record<string, unknown> = { ...config };
	for (const [key, value] of Object.entries(extraKeys)) payload[key] = value;
	return atomicWriteJson(cfgPath, payload);
}

/**
 * Atomic JSON replace: write a sibling temp file, fsync, close, rename.
 * Owner-only (0600). Exported for run-store.ts so both persistence modules
 * share one proven primitive.
 */
export function atomicWriteJson(filePath: string, value: unknown): string {
	const dir = path.dirname(filePath);
	const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
	const data = `${JSON.stringify(value, null, 2)}\n`;
	const handle = fs.openSync(tmp, "w", 0o600);
	try {
		fs.writeSync(handle, data, 0, "utf8");
		fs.fsyncSync(handle);
	} finally {
		fs.closeSync(handle);
	}
	fs.renameSync(tmp, filePath);
	return filePath;
}
