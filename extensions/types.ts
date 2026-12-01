/**
 * delegate — shared domain contracts.
 *
 * Pi-free types shared across config, mode, store, runner, application,
 * commands and the UI adapter. Anything that needs a Pi context must not
 * live here.
 */

// ── Roles ──────────────────────────────────────────────────────────────────

export const ROLE_NAMES = ["general", "research"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export interface DelegateRole {
	name: RoleName;
	description: string;
	/** Absolute path of the package-owned role prompt file. */
	promptPath: string;
	/** Closed child tool ceiling for this role. */
	tools: readonly string[];
	writeCapable: boolean;
}

import type { HandoffSubmission } from "./handoff.ts";
import type { FeedEvent } from "./transcript-feed.ts";

// ── Errors ────────────────────────────────────────────────────────────────

export const DELEGATE_ERROR_CODES = [
	"E_INVALID_TASK",
	"E_INVALID_ROLE",
	"E_DELEGATE_BUSY",
	"E_PARENT_BUSY",
	"E_PROJECT_UNTRUSTED",
	"E_MODEL_UNAVAILABLE",
	"E_RESEARCH_TOOLS",
	"E_STORE",
	"E_SPAWN",
	"E_RPC_PROTOCOL",
	"E_RPC_PROMPT_REJECTED",
	"E_CHILD_EXIT",
	"E_CHILD_MODEL",
	"E_PROVIDER_ERROR",
	"E_NO_HANDOFF",
	"E_CANCELLED",
	"E_TIMEOUT_IDLE",
	"E_TIMEOUT_HARD",
	"E_MODE_PERSIST",
	"E_TOOL_RESTORE",
	"E_BACKGROUND_FULL",
	"E_ORPHANED_RUN",
] as const;
export type DelegateErrorCode = (typeof DELEGATE_ERROR_CODES)[number];

export interface DelegateError {
	code: DelegateErrorCode;
	/** Concise, safe for model/tool output. Never dumps stderr/env/transcripts. */
	message: string;
	runId?: string;
}

// ── Run lifecycle ─────────────────────────────────────────────────────────

export const RUN_TERMINAL_STATES = [
	"succeeded",
	"failed",
	"cancelled",
	"timed_out_idle",
	"timed_out_hard",
	"crashed",
] as const;
export type RunTerminalState = (typeof RUN_TERMINAL_STATES)[number];

export type RunState = "created" | "starting" | "running" | RunTerminalState;

export function isTerminalRunState(state: RunState): state is RunTerminalState {
	return (RUN_TERMINAL_STATES as readonly string[]).includes(state);
}

export interface DelegateUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	contextTokens?: number;
	cost: number;
	turns: number;
}

export const EMPTY_USAGE: DelegateUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
	contextTokens: 0,
	turns: 0,
};

/**
 * Child configuration keys accepted by the project overlay
 * (`<projectRoot>/.pi/delegate/config.json`). Validated field-by-field
 * in config.ts; unknown keys are diagnosed and dropped.
 */
export interface ChildConfig {
	/** Resolved child model ("provider/model-id"). */
	model?: string;
	/** Child thinking level (e.g. "high"). Inherits the parent when absent. */
	thinking?: string;
	/** Tool allowlist (restricted to registered parent tools at resolution time). */
	tools?: string[];
	/** Approve the project trust prompt (default: inherit the parent's trust). */
	trustProject?: boolean;
	/** Execution context tier. "standard" (default) keeps skills/templates/themes. */
	context?: "standard" | "minimal";
}

/**
 * The child config as resolved for one run: every value the runner needs,
 * plus where the model came from and any field-level diagnostics.
 * Recorded in the receipt metadata so the resolved shape is inspectable
 * after the fact.
 */
export interface ResolvedChildConfig extends ChildConfig {
	/** Where the resolved child model came from. */
	modelSource?: "per-invocation" | "project" | "parent";
	/** Execution context tier (defaults to "standard"). */
	context: "standard" | "minimal";
	/** Field-level diagnostics from validation/resolution (unknown tool names, dropped values). */
	diagnostics?: string[];
}

/** Live child state observed from the child's `get_state` RPC response. */
export interface ChildLiveState {
	/** Live child model as "provider/id" (null when the child reports no model). */
	model?: string;
	/** Live child thinking level (from get_state, tolerating effort aliases). */
	thinking?: string;
	/** Live child streaming flag. */
	isStreaming?: boolean;
}

export type RunSource = "tool" | "command";

/** Project-wide config path: `<projectRoot>/.pi/delegate/config.json`. */
export const PROJECT_DELEGATE_CONFIG_REL = ".pi/delegate/config.json";

export interface DelegateRequest {
	task: string;
	role: RoleName;
	source: RunSource;
	/** Filled by the application, never by the caller. */
	cwd: string;
	/** "provider/model-id" of the parent model. */
	parentModel: string;
	/** R5: explicit child model pin ("provider/model-id"); overrides inheritance. */
	model?: string;
	/** Parent thinking level, when available. */
	thinkingLevel?: string;
	projectTrusted: boolean;
	/** Per-invocation hard timeout (ms); overrides the config cascade. */
	timeoutMs?: number;
	/** Project root for the project-wide config overlay (optional). */
	projectRoot?: string;
	/** R3: resume a prior run's child session (its session file is re-entered). */
	resumeFrom?: string;
	/** Resolved child config (project overlay + per-invocation + parent), filled by the adapter. */
	childConfig?: ResolvedChildConfig;
	/** R8: run as a background delegation (non-blocking tool call). */
	background?: boolean;
	/** R8: 3–6-word purpose summary, required when background. */
	description?: string;
}

/** Bounded, parent-visible tool result details (schema v1). */
export interface DelegateDetails {
	schemaVersion: 1;
	runId: string;
	role: RoleName;
	state: RunTerminalState;
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	model: string;
	thinkingLevel?: string;
	exitCode?: number;
	stopReason?: string;
	usage: DelegateUsage;
	outputBytes: number;
	outputTruncated: boolean;
	/** R2: partial handoff captured from a killed child (timeouts). */
	partialHandoff?: string;
	/** R3: the child's persisted session file, when session capture is on. */
sessionPath?: string;
	/** R7: resolved timeout provenance, e.g. "hard 45m (per-run) · idle 22m30s". */
	timeoutInfo?: string;
	/** R22: validated 3–6-word purpose summary (required for every delegation;
	 * returned inline in the foreground result header). */
	description?: string;
	/** Resolved child configuration the run was launched with (receipt copy). */
	childConfig?: ResolvedChildConfig;
	transcriptPath: string;
	stderrPath: string;
	displayItems: DelegateDisplayItem[];
}

export type DelegateDisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, unknown> };

export interface DelegateRunResult {
	ok: boolean;
	/** Bounded final handoff for the parent context ("" on failure). */
	handoff: string;
	details: DelegateDetails;
	/** R5/R7: provenance notes (model pin, partial-handoff availability). */
	modelNote?: string;
	error?: DelegateError;
}

/** Terminal outcome the runner reports back to the application. */
export interface RunnerOutcome {
	runId: string;
	state: RunTerminalState;
	handoff: string;
	/** R2: bounded partial handoff captured at timeout kill. */
	partialHandoff?: string;
	outputBytes: number;
	outputTruncated: boolean;
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	exitCode?: number;
	stopReason?: string;
	usage: DelegateUsage;
	displayItems: DelegateDisplayItem[];
	error?: DelegateError;
	transcriptPath: string;
	stderrPath: string;
	/** Display-safe recent child actions (bounded). */
	lastActions: string[];
}

// ── Run store ─────────────────────────────────────────────────────────────

/**
 * One steering message the parent sent to a live child (`follow_up` on the
 * child's stdin). Recorded on the receipt so the conversation survives the
 * run: `/delegate peek` and `inspect` show it again, and the talk screen
 * splices it into the timeline as `▸ you:`.
 */
export interface SteerRecord {
	/** 1-based sequence within the run (the follow_up record id's counter). */
	seq: number;
	/** ISO timestamp of the write. */
	at: string;
	message: string;
	/** Who steered: the user (panel / talk screen) or the parent model (`delegate_send`). */
	source: "user" | "model";
	bytes: number;
}

/** Cap for `RunMetadataV1.steers` — a steer is task-sized text; drop-oldest. */
export const MAX_STEERS = 50;

export interface RunMetadataV1 {
	schemaVersion: 1;
	runId: string;
	state: RunState;
	role: RoleName;
	source: RunSource;
	cwd: string;
	task: string;
	taskSha256: string;
	model: string;
	thinkingLevel?: string;
	createdAt: string;
	startedAt?: string;
	finishedAt?: string;
	pid?: number;
	exitCode?: number;
	stopReason?: string;
	errorCode?: DelegateErrorCode;
	errorMessage?: string;
	usage: DelegateUsage;
	outputBytes?: number;
	outputTruncated?: boolean;
	finalHandoff?: string;
	/** R2: partial handoff captured from a killed child (timeouts). */
	partialHandoff?: string;
	/** Structured handoff submitted through the child's handoff tool. */
	handoffData?: HandoffSubmission;
	/** R3: the child's persisted session file (durable resume anchor). */
	sessionPath?: string;
	/** Steering messages sent to the live child, in order (≤ MAX_STEERS, drop-oldest). */
	steers?: SteerRecord[];
	/** R3: prior run whose child session this run resumed. */
	resumeOf?: string;
	/** R6: git HEAD at run start ("<sha>" when the cwd is a git worktree). */
	gitBase?: string;
	/** R6: bounded `git status --porcelain` at run start. */
	gitStatus?: string;
	/** R6: bounded post-run `git diff --stat` (worktree vs. run start). */
	gitDelta?: string;
	transcriptPath: string;
	stderrPath: string;
	/** Present only on manually curated receipts (one-time data repair). */
	curationNote?: string;
	/** R8: this run was spawned as a background delegation. */
	background?: boolean;
	/** R8: validated 3–6-word purpose summary (background runs). */
	description?: string;
	/** Resolved child configuration this run was launched with. */
	childConfig?: ResolvedChildConfig;
}

export interface TranscriptRecordV1 {
	schemaVersion: 1;
	sequence: number;
	receivedAt: string;
	stream: "stdout";
	/** UTF-8 text of the raw record (the normal case — readable). */
	raw?: string;
	/** Base64 fallback when the bytes are not valid UTF-8. */
	rawBase64?: string;
}

/** Decode a captured transcript record back to its original text. */
export function decodeTranscriptRecord(record: TranscriptRecordV1): string {
	if (typeof record.raw === "string") return record.raw;
	if (typeof record.rawBase64 === "string") return Buffer.from(record.rawBase64, "base64").toString("utf8");
	return "";
}

export interface DelegatePaths {
	agentDir: string;
	configPath: string;
	runsDir: string;
}

export interface RunInspection {
	metadata: RunMetadataV1;
	/** Included only when the user explicitly asks for the transcript. */
	transcriptPreview?: string;
	stderrPreview?: string;
}

// ── Strict mode ───────────────────────────────────────────────────────────

export const DELEGATE_MODE_CUSTOM_TYPE = "delegate-mode";

export interface DelegateModeEntryV1 {
	schemaVersion: 1;
	enabled: boolean;
	changedAt: string;
	source: "command";
}

/** Minimal structural view of a session entry, for branch replay. */
export interface SessionEntryLike {
	type?: unknown;
	customType?: unknown;
	data?: unknown;
	/** Custom messages carry their delivery details (R12 dedup scans). */
	details?: unknown;
}

/** R11: `delegate.background` ledger entries (schema v1, session JSONL). */
export interface BackgroundCreatedEntry {
	v: 1;
	type: "created";
	runId: string;
	role: RoleName;
	description: string;
	createdAt: string;
}

export interface BackgroundFinishedEntry {
	v: 1;
	type: "finished";
	runId: string;
	state: RunTerminalState;
	finishedAt: string;
}

export type BackgroundLedgerEntry = BackgroundCreatedEntry | BackgroundFinishedEntry;

/** R8: projected background-run state on the current branch. */
export interface BackgroundRunRecord {
	created: BackgroundCreatedEntry;
	finished?: BackgroundFinishedEntry;
}

/** R8: live handle for a background run spawned by this session. */
export interface BackgroundRunHandle {
	runId: string;
	role: RoleName;
	description: string;
	/** Cancels the child (R13 shutdown / user cancel). */
	cancel: (reason?: string) => void;
	/** R16: steering to the live child (background runs only). */
	steer?: (message: string, source?: "user" | "model") => { ok: true } | { ok: false; error: string };
	/** R17: write an answer file for a pending ask_parent question. */
	writeAnswer?: (toolCallId: string, payload: { answeredBy: "model" | "user"; answeredAt: string; answer: string }) => void;
	/** Resolves with the terminal DelegateRunResult (never rejects). */
	completion: Promise<DelegateRunResult>;
}

export interface ModeReplayResult {
	hydrated: true;
	modeEnabled: boolean;
	/** Diagnostics for malformed/ignored entries. */
	diagnostics: string[];
}

export interface ModeRuntime {
	hydrated: boolean;
	modeEnabled: boolean;
	persistenceDegraded: boolean;
	/** Ordered active-tool snapshot captured on entry to strict mode. */
	restoreTools: string[];
	/** toolName -> blocked attempts this turn. */
	blockedThisTurn: Map<string, number>;
}

export interface ModeGateDecision {
	block: boolean;
	reason?: string;
}

export type ModeResult =
	| { ok: true; message: string }
	| { ok: false; code: DelegateErrorCode; message: string };

/**
 * Port surface the adapter (index.ts) implements so mode.ts stays Pi-free.
 * Every failure path must degrade toward restriction, never permissiveness.
 */
export interface ModeTransitionContext {
	isBusy(): boolean;
	/** Ask the user to abort the in-flight turn before activating. */
	requestAbortConfirmation(): Promise<boolean>;
	abort(): void;
	waitForIdle(): Promise<void>;
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
	persistModeEntry(entry: DelegateModeEntryV1): void;
	setFooterStatus(text: string | undefined): void;
	notify(message: string, level: "info" | "warning" | "error"): void;
}

// ── Status / doctor ───────────────────────────────────────────────────────

export interface DelegateStatus {
	modeEnabled: boolean;
	activeTools: string[] | "degraded";
	activeRun: { runId: string; role: RoleName; startedAt: string } | null;
	lastRun: {
		runId: string;
		role: RoleName;
		state: RunState;
		finishedAt?: string;
		durationMs?: number;
	} | null;
	defaultRole: RoleName;
	/** Effective timeout view for the current project (cascade resolved). */
	timeouts: {
		/** Effective hard/inactivity used for runs in this project. */
		hardMs: number;
		inactivityMs: number;
		/** Where the effective hard timeout comes from. */
		source: "user" | "project";
		userHardMs: number;
		userInactivityMs: number;
		/** Present when the project file sets the hard timeout (file truth, even when equal to user). */
		projectHardMs?: number;
		projectPath?: string;
		/** Config keys that CHANGE the effective value (equality vs the user layer). */
		projectOverrides?: string[];
		/** Config keys PRESENT in the project file, whether or not they differ from user. */
		projectSetKeys?: string[];
		/** Set when a corrupt project file was ignored (user values used). */
		projectCorrupt?: string;
	};
	store: DelegatePaths;
}

export interface DoctorCheck {
	name: string;
	status: "ok" | "warning" | "error";
	detail: string;
}

export interface DoctorReport {
	checks: DoctorCheck[];
	ok: boolean;
}

// ── Streaming / renderer state ───────────────────────────────────────────

export interface RunStreamUpdate {
	runId: string;
	role: RoleName;
	phase: "starting" | "running" | `tool:${string}` | "finalizing";
	/** R5: the resolved child model, echoed in live updates. */
	model?: string;
	/** Live feed: tool names with a start but no end yet. */
	openTools?: string[];
	elapsedMs: number;
	lastActions: string[];
	usage: DelegateUsage;
}

export type RunHooks = {
	onUpdate?: (update: RunStreamUpdate) => void;
	/** Live feed events for the running panel and peek views (every event, unthrottled). */
	onEvent?: (event: FeedEvent) => void;
	/** R17/R18: ask_parent channel events from the child stream. */
	onAsk?: (ask: { runId: string; phase: "start" | "end"; kind: "question" | "note"; topic: string; text: string; toolCallId: string }) => void;
	/** R23: automatic progress report (background runs only). */
	onProgress?: (p: { runId: string; elapsedMs: number; lastTool?: { name: string; durationMs: number }; inFlightTools: string[]; tokens: { input: number; output: number } }) => void;
	abortSignal?: AbortSignal;
};

/** A second invocation while a child is active: busy, with identity. */
export interface BusyRunError {
	ok: false;
	busy: true;
	runId: string;
	role: RoleName;
	message: string;
	error: DelegateError;
}

export type RunAttemptResult = DelegateRunResult | BusyRunError;

export interface CancelResult {
	ok: boolean;
	runId?: string;
	message: string;
	error?: DelegateError;
}

// ── Application ports (§11 Pi-free port surface) ────────────────────────

import type { DelegateConfigV1 } from "./config.ts";

export type DelegateAppConfig = DelegateConfigV1;

export interface DelegateApplicationPorts {
	agentDir: string;
	config: DelegateAppConfig;
	/** Injectable Pi invocation resolver for tests. */
	resolveInvocation?: (piPath?: string) => { command: string; args: string[] };
}

export interface DelegateApplication {
	isStrict(): boolean;
	getModeRuntime(): ModeRuntime;
	hydrateFromBranch(branch: SessionEntryLike[]): void;
	gate(toolName: unknown): ModeGateDecision;
	enableStrict(ctx: ModeTransitionContext): Promise<ModeResult>;
	disableStrict(ctx: ModeTransitionContext): Promise<ModeResult>;
	run(request: DelegateRequest, hooks?: RunHooks): Promise<RunAttemptResult>;
	/** R8: spawn a background run (no slot reservation, no queue). Returns a
	 * validation error result, or a live handle whose completion resolves at
	 * the terminal state. */
	runBackground(request: DelegateRequest): { error: DelegateRunResult } | { handle: BackgroundRunHandle };
	cancel(runId?: string): Promise<CancelResult>;
	/** Host/TUI hooks: live-child steering + state (get_state) — all best-effort. */
	requestChildState(): void;
	activeRunChildState(): ChildLiveState | undefined;
	steerActiveRun(message: string, source?: "user" | "model"): { ok: true } | { ok: false; error: string };
	/** Steering messages sent to the active run so far, in order. */
	activeRunSteers(): SteerRecord[];
	/** The session's active foreground run id (for peek/view wiring). */
	activeRunId(): string | null;
	inspect(runId?: string, includeTranscript?: boolean): RunInspection;
	doctor(): DoctorReport;
	getStatus(activeTools: string[] | "degraded", projectRoot?: string): DelegateStatus;
	patchConfig(key: string, rawValue: string): string | null;
	patchProjectConfig(projectRoot: string, key: string, rawValue: string): string | null;
	paths(): DelegatePaths;
}
