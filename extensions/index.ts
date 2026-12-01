/**
 * delegate — Pi adapter (the ONLY file that imports Pi).
 *
 * Wiring order (§11.1):
 *  1. inert in children (PI_DELEGATE_CHILD=1)
 *  2. construct config/store/roles/application (no child, no timers)
 *  3. register the `delegate` tool
 *  4. register `/delegate` + completion
 *  5. register the `delegate-handoff` renderer
 *  6. register the strict `tool_call` gate (same factory as the tool)
 *  7. lifecycle: session_start / session_tree / before_agent_start /
 *     turn_start / session_shutdown
 */

import { Type } from "typebox";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { CONFIG_PATH, formatDuration, loadConfig, parseDuration, resolveChildConfig, saveConfig } from "./config.ts";
import { COMMAND_NAME } from "./metadata.ts";
import * as fsSync from "node:fs";
import { delegateVersion } from "./version.ts";
import { HandoffToolParams, validateHandoffSubmission, type HandoffSubmission } from "./handoff.ts";
import { ModelPickerComponent, modelPickerOptions, INHERIT_VALUE, TYPE_VALUE } from "./ui/model-picker.ts";
import { ThinkingSelectorComponent } from "@earendil-works/pi-coding-agent";
import { CHILD_NOTE_TYPE, CHILD_QUESTION_TYPE, registerAskParentTool, resolveAskEnv } from "./ask.ts";
import { parseDelegateCommand, delegateCompletions, type DelegateIntent } from "./commands.ts";
import { DELEGATE_ROLES, isRoleName, resolveRole } from "./roles.ts";
import { STRICT_OVERLAY, STRICT_ACTIVE_TOOLS, syncStrictToolSet, resetBlockedCounters } from "./mode.ts";
import { DelegateApplicationImpl } from "./application.ts";
import { DELEGATE_MODE_CUSTOM_TYPE } from "./types.ts";
import type {
	ChildLiveState,
	DelegateDetails,
	DelegateRequest,
	DelegateRunResult,
	ResolvedChildConfig,
	RunAttemptResult,
	RunStreamUpdate,
	SessionEntryLike,
} from "./types.ts";
import { SettingsPanel, type PanelSnapshot, type PanelActionResult, type PanelSection, type PanelRow } from "@maheidem/pi-panel-kit";
import { shortModel, formatTokens, formatCost, stateGlyph, progressBar, projectValueCell } from "@maheidem/pi-panel-kit";
import { renderToolCallCard, renderToolPlainCard, renderToolResultCard, type ToolCardLine } from "@maheidem/pi-panel-kit";
import { RunningView, type RunningViewState } from "./ui/running-view.ts";
import { PeekView } from "./ui/peek-view.ts";
import { EventCard, eventCardSpec } from "./ui/event-card.ts";
import { FeedRing, feedEventsFromTranscript, renderFeedEvents } from "./transcript-feed.ts";
import {
	BackgroundManager,
	BACKGROUND_RESULT_TYPE,
	backgroundResultDisplay,
	deriveBackgroundDescription,
	formatBackgroundDetailText,
	formatBackgroundInventoryText,
	formatBackgroundStartedText,
	makeReceiptReader,
	PROGRESS_TYPE,
	progressDisplay,
	validateBackgroundDescription,
	type BackgroundDetailView,
	type BackgroundLiveView,
} from "./background.ts";

/** Stable command-driven handoff custom message type (§6.4). */
const HANDOFF_CUSTOM_TYPE = "delegate-handoff";

/**
 * Compact expanded view of a finished run for the TUI: Outcome section,
 * first lines of Changes/Verification/Risks, and the child's last actions.
 * Pure string → string so it is unit-testable without a Pi session.
 */
export function formatRunSummary(
	res: DelegateRunResult,
	options?: { maxLines?: number },
): string {
	const maxLines = options?.maxLines ?? 14;
	const d = res.details;
	const lines: string[] = [];

	if (!res.ok) {
		const err = res.error ? `${res.error.code}: ${res.error.message}` : "unknown failure";
		lines.push(`error: ${err}`);
	} else {
		const handoffLines = res.handoff.split("\n");
		const sections: Array<{ name: string; lines: string[] }> = [];
		for (const line of handoffLines) {
			const h = /^##\s+(.*)$/.exec(line);
			if (h) {
				sections.push({ name: h[1].trim(), lines: [] });
			} else if (sections.length > 0) {
				sections[sections.length - 1].lines.push(line);
			}
		}
		if (sections.length === 0) {
			// No structured headings — show the first few non-empty lines.
			let shown = 0;
			for (const line of handoffLines) {
				if (!line.trim()) continue;
				lines.push(line);
				if (++shown >= 6) break;
			}
		} else {
			for (const s of sections) {
				lines.push(`## ${s.name}`);
				if (s.name === "Outcome") {
					lines.push(...s.lines);
				} else {
					let kept = 0;
					for (const line of s.lines) {
						if (!line.trim()) continue;
						lines.push(line);
						if (++kept >= 2) break;
					}
				}
			}
		}
	}

	const actions = (d.displayItems ?? [])
		.map((i) => (i.type === "text" ? i.text : `tool ${i.name}`))
		.filter(Boolean);
	if (actions.length > 0) {
		lines.push("", "last actions:");
		for (const action of actions.slice(-5)) lines.push(`  · ${action}`);
	}

	if (d.outputTruncated || d.stderrPath) {
		lines.push("", `[Full transcript: ${d.transcriptPath}]`);
	}

	const out = lines.join("\n").split("\n");
	if (out.length > maxLines) {
		const head = out.slice(0, Math.max(1, maxLines - 1));
		return [...head, `… (${out.length - head.length} more lines — see transcript)`].join("\n");
	}
	return out.join("\n");
}

/**
 * Child-mode surface: the delegated child gets EXACTLY ONE delegate tool —
 * the mandatory structured `handoff`. The child's final report is a
 * protocol step (schema-validated, retried on error, enforced by the
 * runner), never free text the harness hopes has the right shape.
 */
function registerChildHandoffTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "handoff",
		label: "Handoff",
		description:
			"MANDATORY final report for this delegated run. Your run does not complete until this tool " +
			"has been called with a valid submission; free-text endings are rejected and you will be re-prompted. " +
			"When terminated mid-work, call it immediately with outcome=partial.",
		// Pi >= 1.0 lists an extension tool in the system prompt's <tools> section
		// only when it has a promptSnippet. Without one, small models read that
		// list, say "I don't have a handoff tool" and end with free text instead.
		promptSnippet: "Submit the mandatory structured final report for this delegated run",
		promptGuidelines: [
			"handoff is a real tool in this session. End the run by calling handoff; do not end with free text or say the tool is unavailable.",
		],
		parameters: HandoffToolParams,
		async execute(_toolCallId, params): Promise<{
			content: Array<{ type: "text"; text: string }>;
			details: { delegateHandoff?: HandoffSubmission; rejected?: boolean; errors?: string[] };
			isError?: boolean;
		}> {
			const validation = validateHandoffSubmission(params);
			if (!validation.ok) {
				return {
					content: [
						{
							type: "text" as const,
							text:
								"handoff REJECTED — fix every field listed below and call the handoff tool again:\n" +
								validation.errors.map((e) => `- ${e}`).join("\n"),
						},
					],
					details: { rejected: true, errors: validation.errors },
					isError: true,
				};
			}
			const value = validation.value!;
			return {
				content: [
					{
						type: "text" as const,
						text: `handoff accepted (${value.outcome}) — you may now end your turn. Do not write another final message.`,
					},
				],
				details: { delegateHandoff: value },
			};
		},
	});
}

export default function delegateExtension(pi: ExtensionAPI) {
	// 1. The child never reactivates the parent surface (POL: no recursion) —
	//    it registers ONLY the mandatory structured-handoff tool.
	if (process.env.PI_DELEGATE_CHILD === "1") {
		registerChildHandoffTool(pi);
		// R17/R18: background children get the ask_parent channel (a
		// foreground child asking would deadlock the parent turn by
		// construction — enforced here at registration, not by prompt).
		const askAgentDir = process.env.PI_DELEGATE_AGENT_DIR || getAgentDir();
		const ask = resolveAskEnv(
			{
				askDir: process.env.PI_DELEGATE_ASK_DIR,
				timeoutMs: process.env.PI_DELEGATE_ASK_TIMEOUT_MS,
				maxQuestions: process.env.PI_DELEGATE_ASK_MAX,
			},
			askAgentDir,
		);
		if (ask) {
			try {
				fsSync.mkdirSync(ask.askDir, { recursive: true, mode: 0o700 });
			} catch {
				// read-only/unwritable ask dir — fail closed below.
			}
			registerAskParentTool(pi, ask);
		}
		return;
	}
	// 2. Construct state — no child, no timers at load time.
	// PI_DELEGATE_AGENT_DIR is a test override; production uses getAgentDir().
	const agentDirOverride = process.env.PI_DELEGATE_AGENT_DIR;
	const agentDir = agentDirOverride || getAgentDir();
	const { config, unknownKeys, recoveredFromCorrupt, corruptEvidencePath } = loadConfig(agentDir);
	const app = new DelegateApplicationImpl({ agentDir, config });
	// The paths verb prints CONFIG_PATH. The test override moves the file below its own dir.
	const configPath = agentDirOverride ? app.paths().configPath : CONFIG_PATH;
	// Startup orphan recovery (§10.6): receipts only; never kills PIDs.
	app.markOrphansOnStartup();

	// R15: footer state — composes strict-mode + live background count.
	let liveBgCount = 0;
	let footerUi: { setStatus(key: string, text?: string): void } | null = null;
	const refreshFooter = () => {
		const parts: string[] = [];
		if (app.isStrict()) parts.push("delegate: strict");
		if (liveBgCount > 0) parts.push(`▴${liveBgCount}bg`);
		try {
			footerUi?.setStatus("delegate", parts.length ? parts.join(" · ") : undefined);
		} catch {
			// headless: no footer
		}
	};

	// R8–R13: background run manager. Delivery + ledger writes are ports so
	// the manager stays Pi-free and unit-testable; formatRunText is captured
	// by closure (defined below, called only at terminal delivery).
	const background = new BackgroundManager({
		sendMessage: (message, options) => {
			pi.sendMessage(message, options);
		},
		appendEntry: (customType, data) => {
			pi.appendEntry(customType, data);
		},
		maxBackgroundRuns: () => app.backgroundLimit(),
		formatRun: (res) => formatRunText(res),
		readReceipt: makeReceiptReader(agentDir),
		onInventoryChange: (count) => {
			liveBgCount = count;
			refreshFooter();
		},
	});

	const say = (ctx: { hasUI: boolean; ui: { notify(message: string, level?: "info" | "warning" | "error"): void } }, text: string, level: "info" | "warning" | "error" = "info") => {
		// Essential output uses stdout (§6.1); notify is supplemental only.
		// In headless RPC, console.log is captured by the host — surface the
		// full text on the message channel so clients can observe it.
		console.log(text);
		// notify is protocol-visible (TUI toast + RPC extension_ui_request).
		try {
			ctx.ui.notify(text, level);
		} catch {
			// ignore
		}
		if (!ctx.hasUI) {
			try {
				pi.sendMessage(
					{ customType: "delegate-message", content: text, display: true, details: {} },
					{ triggerTurn: false },
				);
			} catch {
				// last resort: nothing else available
			}
		}
	};
	const lastLine = (text: string): string => text.split("\n").filter(Boolean).pop() ?? text;

	const modelString = (ctx: ExtensionContext): string => {
		const m = ctx.model as { provider?: string; id?: string } | undefined;
		if (!m?.provider || !m.id) return "";
		return `${m.provider}/${m.id}`;
	};

	const thinkingOf = (ctx: ExtensionContext): string | undefined => {
		try {
			return (ctx as unknown as { thinkingLevel?: string }).thinkingLevel ?? pi.getThinkingLevel() ?? undefined;
		} catch {
			return undefined;
		}
	};

	const buildRequest = (
		task: string,
		role: "general" | "research",
		source: "tool" | "command",
		ctx: ExtensionContext,
		timeoutMs?: number,
		extras?: { model?: string; thinking?: string; resumeFrom?: string; background?: boolean; description?: string },
	): DelegateRequest => {
		const parentModel = modelString(ctx);
		const parentThinking = thinkingOf(ctx);
		const projectRoot = ctx.cwd ?? process.cwd();
		// Resolution: per-invocation (tool arg) > project child config > parent's current.
		let registeredTools: string[] | undefined;
		try {
			registeredTools = pi.getAllTools().map((t: { name: string }) => t.name);
		} catch {
			registeredTools = undefined;
		}
		const childConfig = resolveChildConfig({
			perInvocation: extras ? { model: extras.model, thinking: extras.thinking } : undefined,
			baseConfig: config,
			projectRoot,
			parentModel,
			parentThinking,
			registeredTools,
		});
		return {
			task,
			role,
			source,
			cwd: projectRoot,
			parentModel,
			thinkingLevel: parentThinking,
			projectTrusted: ctx.isProjectTrusted(),
			projectRoot,
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
			...(extras?.model ? { model: extras.model } : {}),
			...(extras?.resumeFrom ? { resumeFrom: extras.resumeFrom } : {}),
			...(extras?.background ? { background: true } : {}),
			...(extras?.description ? { description: extras.description } : {}),
			childConfig,
		};
	};

	const refreshDoctor = (ctx: ExtensionContext) => {
		try {
			app.refreshDoctorContext({
				model: modelString(ctx) || undefined,
				activeTools: pi.getActiveTools(),
				registeredTools: pi.getAllTools().map((t: { name: string }) => t.name),
			});
		} catch {
			// doctor context is best-effort
		}
	};

	// ── Mode transition context ─────────────────────────────────────────────

	const modeCtx = (ctx: ExtensionCommandContext) => ({
		isBusy: () => !ctx.isIdle(),
		requestAbortConfirmation: async (): Promise<boolean> => {
			if (!ctx.hasUI) return false; // headless fails E_PARENT_BUSY (§8.4)
			return ctx.ui.confirm(
				"Enable strict delegation mode?",
				"The parent turn is running. Abort it now and switch the parent to coordinator-only?",
			);
		},
		abort: () => {
			try {
				ctx.abort();
			} catch {
				// ignore
			}
		},
		waitForIdle: async () => {
			const deadline = Date.now() + 20_000;
			while (!ctx.isIdle() && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			if (!ctx.isIdle()) throw new Error("parent did not reach idle");
		},
		getActiveTools: () => pi.getActiveTools(),
		setActiveTools: (names: string[]) => pi.setActiveTools(names),
		persistModeEntry: (entry: { schemaVersion: 1; enabled: boolean; changedAt: string; source: "command" }) => {
			pi.appendEntry(DELEGATE_MODE_CUSTOM_TYPE, entry);
		},
		setFooterStatus: (text: string | undefined) => ctx.ui.setStatus("delegate", text),
		notify: (message: string, level: "info" | "warning" | "error") => ctx.ui.notify(message, level),
	});

	// ── Result rendering helpers ────────────────────────────────────────────

	const formatRunText = (res: DelegateRunResult): string => {
		const d = res.details;
		const stateLabel =
			d.state === "succeeded" ? "completed"
			: d.state === "cancelled" ? "cancelled"
			: d.state.startsWith("timed_out") ? d.state.replace("_", " ")
			: d.state;
		const secs = Math.round(d.durationMs / 1000);
		const head =
			`[delegate v${delegateVersion()} · ${d.runId} · ${d.role} · ${stateLabel} in ${secs}s` +
			`${d.model ? ` · ${d.model}` : ""}${d.timeoutInfo ? ` · ${d.timeoutInfo}` : ""}${d.description ? ` · ${d.description}` : ""}]`;
		if (!res.ok) {
			const parts = [head];
			const err = res.error ? `${res.error.code}: ${res.error.message}` : "unknown failure";
			if (d.state === "cancelled") {
				// A cancellation is user intent, not a failure — neutral line,
				// plus the resume path when a durable session exists.
				parts.push(`cancelled — ${res.error?.message ?? "aborted"}; no handoff.`);
				if (d.sessionPath) parts.push(`resume: re-issue with resumeFrom: ${d.runId} to continue in the same child context.`);
				if (res.details.partialHandoff) parts.push("", "partial handoff (captured at kill):", res.details.partialHandoff);
				if (res.modelNote) parts.push(`note: ${res.modelNote}`);
				parts.push(`transcript: ${d.transcriptPath}`);
				return parts.join("\n");
			}
			parts.push(`error: ${err}`);
			// R2: the killed child's own account of its partial work.
			if (res.details.partialHandoff) {
				parts.push("", "partial handoff (captured at kill):", res.details.partialHandoff);
			}
			if (res.modelNote) parts.push(`note: ${res.modelNote}`);
			parts.push(`transcript: ${d.transcriptPath}`);
			if (d.sessionPath) parts.push(`session: ${d.sessionPath} (resumable via resumeFrom: ${d.runId})`);
			return parts.join("\n");
		}
		const parts = [head, "", res.handoff];
		if (d.outputTruncated || d.stderrPath) {
			parts.push("", `[Full transcript: ${d.transcriptPath}]`);
		}
		return parts.join("\n");
	};

	const usageField = (res: DelegateRunResult) => {
		const u = res.details.usage;
		return {
			input: u.input,
			output: u.output,
			cacheRead: u.cacheRead,
			cacheWrite: u.cacheWrite,
			totalTokens: u.contextTokens || u.input + u.output + u.cacheRead + u.cacheWrite,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: u.cost },
		};
	};

	// ── 3. Model tool ───────────────────────────────────────────────────────

	const DelegateParams = Type.Object({
		task: Type.String({ minLength: 1 }),
		role: Type.Optional(Type.Union([Type.Literal("general"), Type.Literal("research")])),
		timeout: Type.Optional(Type.String({
			description:
				"Optional per-run hard timeout, e.g. '90s', '10m', '2h', '1d' or bare ms. " +
				"Use it when the subtask is expected to run longer than the configured default; it overrides the project/user config base. " +
				"Effective inactivity = min(config, hard/2); a single tool call longer than that is killed unless the in-flight-tool budget covers it — " +
				"for long validation/benchmark work set timeout at 2x the longest expected tool call.",
		})),
		model: Type.Optional(Type.String({
			description:
				"Optional child model pin as 'provider/model-id'. Without it the child silently inherits the parent's CURRENT model — " +
				"if the parent switches models mid-session (e.g. a usage-limit fallback), children follow. Pin this for model-sensitive work.",
		})),
		thinking: Type.Optional(Type.String({
			description:
				"Optional child thinking level (e.g. 'off', 'low', 'medium', 'high', 'xhigh'). Without it the child inherits the parent's level. " +
				"Overrides the project child config's thinking pin.",
		})),
		resumeFrom: Type.Optional(Type.String({
			description:
				"Resume a prior run's durable child session: pass its runId. The new child re-enters that exact context " +
				"(earlier turns included) with your task as the continuation prompt — no cold re-explanation. " +
				"Works for runs whose receipt records a sessionPath (post-0.2.0) and whose session file still exists.",
		})),
		background: Type.Optional(Type.Boolean({
			description:
				"Execution mode override: absent = follow the configured default (background unless changed in Advanced config); " +
				"true = background, false = foreground.",
		})),
		description: Type.String({ minLength: 1, description:
			"A 3-to-6-word purpose summary for the user, e.g. 'Run full test matrix'. Required for EVERY delegation " +
			"(background and foreground). Describes the work, not the mechanism. Single line.",
		}),
	});

	pi.registerTool({
		name: "delegate",
		label: "Delegate",
		description:
			"Delegate a self-contained subtask to an isolated child Pi session with a bounded final handoff. " +
			"Roles: general (implementation, write-capable) and research (read-only web research via Firecrawl, optionally supplemented by Reddit). " +
			"The child does not see parent history; include all objective, relevant paths, constraints, and acceptance criteria in the task. " +
			"Execution mode you choose per call: foreground (background: false) — the very next step depends on the result, or you want to nudge the child interactively; background (default) — independent parallel work, long-running exploration, or work that finishes after you continue. " +
			"Always pass a 3–6-word description.",
		promptSnippet: "Delegate a bounded subtask (implementation or research) to an isolated child session",
		promptGuidelines: [
			"Use delegate autonomously when a bounded subtask would consume substantial parent context, benefits from a specialist tool ceiling, or needs independent verification.",
			"Pass the objective, relevant paths, constraints, and acceptance criteria in the delegate task text; the child cannot see parent history.",
			"Do not use delegate for trivial one-step work, or when most of the parent history would have to be copied into the task.",
			"Parallel delegate calls are fine: they queue and run back-to-back (one child at a time) — every call gets a real result; do not re-issue on 'queue full', wait for the in-flight results instead.",
			"Pick the execution mode by what the next step needs: FOREGROUND (background: false) when the very next step depends on the child's result or you want to nudge it interactively — the foreground panel accepts follow-up messages via enter; BACKGROUND (the default) for independent parallel work, long-running exploration, or work that finishes after you continue. When in doubt, choose background.",
			"Background is the default: the call returns a runId immediately and the terminal report arrives later as a message; check progress with delegate_status and do not wait inline.",
			"A 3–6-word description is REQUIRED for every delegation, foreground included.",
			"Treat background terminal reports as internal work events: acknowledge them to the user with at most one line; do not re-narrate the handoff unless material.",
			"On E_BACKGROUND_FULL, do not re-issue the task: check delegate_status and wait for terminal reports to free slots.",
			"Use delegate_send to correct or redirect a LIVE run (course corrections apply at the child's next model call) — never resumeFrom for corrections; reserve resumeFrom for finished runs whose work you want to continue in the same session.",
			"A timed-out run leaves a partialHandoff, a git checkpoint and a resumable child session: pass resumeFrom: <runId> to continue in the same context instead of re-explaining, and inspect the receipt's gitDelta before repairing anything.",
			"Pin model: 'provider/model-id' when the child must not silently follow the parent's current model (e.g. after a mid-session model fallback). Pin thinking (optional) to fix the child's thinking level; without it the child inherits the parent's level.",
			"For long validation/benchmark subtasks set timeout to at least 2x the longest expected single tool call.",
			"While delegation mode is active, all substantive work and verification must use delegate; the parent is coordination-only.",
		],
		parameters: DelegateParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			// Strict mode invariant also holds here: only delegate runs anyway.
			let timeoutMs: number | undefined;
			if (typeof params.timeout === "string" && params.timeout.trim()) {
				try {
					timeoutMs = parseDuration(params.timeout);
				} catch (error) {
					return {
						content: [{ type: "text" as const, text: (error as Error).message }],
					details: {} satisfies Record<string, unknown>,
					isError: true,
					};
				}
			}
			const modelExtra = typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined;
			const thinkingExtra = typeof params.thinking === "string" && params.thinking.trim() ? params.thinking.trim() : undefined;
			const resumeExtra = typeof params.resumeFrom === "string" && params.resumeFrom.trim() ? params.resumeFrom.trim() : undefined;

			// R22: description is required for EVERY delegation (both modes) —
			// validate before any side effect.
			const desc = validateBackgroundDescription(params.description);
			if (!desc.ok) {
				return {
					content: [{ type: "text" as const, text: `description invalid: ${desc.error}` }],
					details: {} satisfies Record<string, unknown>,
					isError: true,
				};
			}
			// R22: absent background parameter follows the configured default.
			const effectiveBackground = params.background === undefined ? app.defaultExecution() === "background" : params.background;

			// R8: background path — validate, slot-check, spawn, return runId.
			if (effectiveBackground) {
				const slot = background.slotError();
				if (slot) {
						return {
						content: [{ type: "text" as const, text: `${slot.code}: ${slot.message}` }],
						details: { background: true, busy: true } satisfies Record<string, unknown>,
						isError: true,
					};
				}
				const request = buildRequest(params.task, params.role ?? config.defaultRole, "tool", ctx, timeoutMs, {
					model: modelExtra,
					thinking: thinkingExtra,
					resumeFrom: resumeExtra,
					background: true,
					description: desc.value,
				});
				refreshDoctor(ctx);
				const attempt = app.runBackground(request, {
					onAsk: (ask) => background.onAsk(ask),
					onProgress: (p) => background.onProgress(p),
				});
				if ("error" in attempt) {
					return {
						content: [{ type: "text" as const, text: formatRunText(attempt.error) }],
						details: attempt.error.details satisfies DelegateDetails,
						isError: true,
					};
				}
				background.register(attempt.handle);
				return {
					content: [{ type: "text" as const, text: formatBackgroundStartedText(attempt.handle.runId, attempt.handle.role, attempt.handle.description) }],
					details: {
						runId: attempt.handle.runId,
						role: attempt.handle.role,
						background: true,
						description: attempt.handle.description,
					} satisfies Record<string, unknown>,
				};
			}

			const request = buildRequest(params.task, params.role ?? config.defaultRole, "tool", ctx, timeoutMs, {
				model: modelExtra,
				thinking: thinkingExtra,
				resumeFrom: resumeExtra,
				description: desc.value,
			});
			refreshDoctor(ctx);
			const hooks = {
				abortSignal: signal ?? undefined,
				onUpdate: (u: RunStreamUpdate) => {
					const head = `[delegate v${delegateVersion()} ${shortModel(u.model) || u.role} · ${u.phase} · ${Math.round(u.elapsedMs / 1000)}s]`;
					const tail = (u.lastActions ?? []).slice(-2).map((l) => `  ${l}`);
					onUpdate?.({
						content: [{ type: "text", text: tail.length ? `${head}\n${tail.join("\n")}` : head }],
						details: { runId: u.runId, phase: u.phase },
					});
				},
			};
			const attempt = await app.run(request, hooks);
			if ("busy" in attempt && attempt.busy) {
				return {
					content: [{ type: "text" as const, text: attempt.error.message }],
					details: { busy: true, runId: attempt.runId, role: attempt.role } satisfies Record<string, unknown>,
					isError: true,
				};
			}
			const res = attempt as DelegateRunResult;
			return {
				content: [{ type: "text" as const, text: formatRunText(res) }],
				details: res.details satisfies DelegateDetails,
				...(res.ok ? {} : { isError: true }),
				usage: usageField(res),
			};
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderCall(args: any, theme: any) {
			const role = typeof args.role === "string" ? args.role : config.defaultRole;
			const task = typeof args.task === "string" ? args.task : "";
			const modelBit = typeof args.model === "string" && args.model ? ` · ${shortModel(args.model)}` : "";
			return renderToolCallCard(theme, {
				title: "delegate",
				subject: role,
				qualifier: `${modelBit}: ${task.length > 64 ? `${task.slice(0, 61)}…` : task}`,
			});
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderResult(result: any, options: any, theme: any) {
			const d = result.details as (DelegateDetails & { background?: boolean; description?: string }) | undefined;
			// Background spawn: start details {runId, role, background, description}
			// carry no state/duration/usage — the full-card path below would render
			// ✗ unknown NaNs ↑0 ↓0. Neutral spawned card instead; runId guard keeps
			// the slot/busy error details {background, busy} on the plain path.
			if (d?.runId && d.background === true) {
				return renderToolResultCard(theme, {
					header: `→ ${String(d.runId).slice(-16)}`,
					lead: d.role,
					state: "spawned",
					stateBits: d.description ? [d.description] : [],
					detailLines: [{ text: "  report arrives as a message · poll delegate_status" }],
				});
			}
			if (!d?.runId) {
				const text = (result.content ?? []).map((c: { text?: string }) => c.text ?? "").filter(Boolean).join("\n");
				return renderToolPlainCard(text);
			}
			const u = d.usage ?? ({} as DelegateDetails["usage"]);
			// Neutral, non-color-alone state word (cancelled ≠ failed ≠ timeout).
			const bits = [
				`${Math.round(d.durationMs / 1000)}s`,
				...(d.model ? [shortModel(d.model)] : []),
				`↑${formatTokens(u.input)} ↓${formatTokens(u.output)}`,
				...(u.cost ? [formatCost(u.cost)] : []),
			];
			const header = `→ ${d.runId.slice(-16)}`;
			if (!options?.expanded) {
				// Inline tail ≤5 — partial handoff (timeout/cancel) or reason, never bare.
				const tailSrc: string = d.partialHandoff ?? (d.state === "succeeded" ? "" : (result.content ?? []).map((c: { text?: string }) => c.text ?? "").join(" ").split("\n")[0] ?? "");
				const tail = tailSrc ? tailSrc.split("\n").map((l: string) => l.trim()).filter(Boolean).slice(0, 5) : [];
				const detailLines: ToolCardLine[] = tail.map((t) => ({ text: `  ${t}` }));
				if (d.outputTruncated && d.transcriptPath) detailLines.push({ text: `  transcript: ${d.transcriptPath}` });
				return renderToolResultCard(theme, { header, lead: d.role, state: d.state, stateBits: bits, detailLines });
			}
			// Expanded: identity + canonical summary + resume hint.
			const summary = formatRunSummary(result as unknown as DelegateRunResult);
			const detailLines: ToolCardLine[] = [];
			if (d.childConfig) {
				const bits: string[] = [];
				if (d.childConfig.model) bits.push(`model ${d.childConfig.model}${d.childConfig.modelSource ? ` (${d.childConfig.modelSource === "per-invocation" ? "pinned" : d.childConfig.modelSource === "project" ? "project pin" : "inherited"})` : ""}`);
				if (d.childConfig.thinking) bits.push(`thinking ${d.childConfig.thinking}`);
				if (d.childConfig.tools !== undefined) bits.push(`tools ${d.childConfig.tools.length ? d.childConfig.tools.join(", ") : "(none — handoff only)"}`);
				if (d.childConfig.context) bits.push(`context ${d.childConfig.context}`);
				if (bits.length) detailLines.push({ text: `  child: ${bits.join(" · ")}` });
			}
			if (d.sessionPath && d.state !== "succeeded") detailLines.push({ text: `  resume: resumeFrom ${d.runId}` });
			if (d.transcriptPath) detailLines.push({ text: `  transcript: ${d.transcriptPath}` });
			return renderToolResultCard(theme, {
				header,
				lead: d.role,
				state: d.state,
				stateBits: bits,
				plainLines: summary ? summary.split("\n") : undefined,
				detailLines,
			});
		},
	});

	// ── R14: delegate_status tool (background inventory / run detail) ─────

	const backgroundLiveViews = (): BackgroundLiveView[] =>
		background.liveRuns().map((r) => {
			const stream = app.getBackgroundStream(r.runId);
			return {
				runId: r.runId,
				role: r.role,
				description: r.description,
				detached: r.detached,
				...(stream?.update ? { phase: stream.update.phase, elapsedMs: stream.update.elapsedMs, ...(stream.update.openTools?.length ? { openTools: stream.update.openTools } : {}), ...(stream.update.model ? { model: stream.update.model } : {}) } : {}),
			};
		});

	const backgroundStatusText = (): string =>
		formatBackgroundInventoryText({
			limit: app.backgroundLimit(),
			live: backgroundLiveViews(),
			queue: app.queuedRunCount(),
			recent: app.backgroundRecentRuns(3),
		});

	const backgroundDetailText = (runId: string, limit?: number): string => {
		const receipt = (() => {
			try {
				return app.inspect(runId, false).metadata;
			} catch {
				return null;
			}
		})();
		const stream = app.getBackgroundStream(runId);
		if (!receipt && !stream) return `[delegate background] unknown run ${runId}`;
		const maxEvents = limit ?? 8;
		let activityTail: string[] = [];
		if (stream && stream.events.length > 0) {
			activityTail = renderFeedEvents([...stream.events], { startMs: Date.now() - (stream.update?.elapsedMs ?? 0), maxChars: 140, maxEvents }).slice(-maxEvents);
		} else if (receipt?.transcriptPath) {
			try {
				const { startMs, events } = feedEventsFromTranscript(receipt.transcriptPath);
			activityTail = renderFeedEvents(events, { startMs, maxChars: 140, maxEvents }).slice(-maxEvents);
			} catch {
				// transcript read is best-effort
			}
		}
		const live = stream?.update ? { phase: stream.update.phase, elapsedMs: stream.update.elapsedMs, ...(stream.update.openTools?.length ? { openTools: stream.update.openTools } : {}) } : undefined;
		return formatBackgroundDetailText({
			runId,
			role: (receipt?.role ?? background.liveRuns().find((r) => r.runId === runId)?.role ?? "general") as "general" | "research",
			...(receipt?.description ? { description: receipt.description } : {}),
			state: (receipt?.state ?? "running") as never,
			...(receipt?.model ? { model: receipt.model } : {}),
			...(receipt?.startedAt ? { startedAt: receipt.startedAt } : {}),
			...(receipt?.finishedAt ? { finishedAt: receipt.finishedAt } : {}),
			...(receipt?.startedAt && receipt?.finishedAt ? { durationMs: Date.parse(receipt.finishedAt) - Date.parse(receipt.startedAt) } : {}),
			...(live ? { live } : {}),
			activityTail,
			...(receipt?.finalHandoff ? { handoffPreview: receipt.finalHandoff } : receipt?.partialHandoff ? { handoffPreview: receipt.partialHandoff } : {}),
			...(receipt?.sessionPath ? { sessionPath: receipt.sessionPath } : {}),
			background: true,
		});
	};

	const DelegateStatusParams = Type.Object({
		runId: Type.Optional(Type.String({ description: "Optional runId returned by a background delegate call. Omit to list all background runs." })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Optional cap for recent-activity lines (default 8)." })),
	});

	pi.registerTool({
		name: "delegate_status",
		label: "Background run status",
		description:
			"Check asynchronous (background) delegate runs. Without runId: slot usage, every live background run (state, elapsed, in-flight tool), and the recent terminal runs. " +
			"With runId: one run's detail — live activity tail or post-mortem feed, handoff preview, and the resumeFrom hint for interrupted runs. " +
			"Background runs deliver their terminal report as a message automatically; this tool is for checking progress, not for waiting.",
		promptSnippet: "Check background delegate runs (inventory or one run's detail)",
		promptGuidelines: [
			"Poll delegate_status sparingly — background terminal reports arrive as messages on their own; do not busy-poll.",
		],
		parameters: DelegateStatusParams,
		async execute(_toolCallId, params) {
			const runId = typeof params.runId === "string" ? params.runId.trim() : "";
			const text = runId
				? backgroundDetailText(runId, typeof params.limit === "number" ? params.limit : undefined)
				: backgroundStatusText();
			return { content: [{ type: "text" as const, text }], details: { runId: runId || undefined } satisfies Record<string, unknown> };
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderCall(args: any, theme: any) {
			const runId = typeof args.runId === "string" && args.runId ? args.runId.slice(-12) : "all";
			return renderToolCallCard(theme, { title: "delegate_status", subject: "background", qualifier: runId });
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderResult(result: any, theme: any) {
			const text = (result.content ?? []).map((c: { text?: string }) => c.text ?? "").filter(Boolean).join("\n");
			const first = text.split("\n").slice(0, 6).join("\n");
			return renderToolPlainCard(first || text);
		},
	});

	// ── R16: delegate_send tool (parent → child steering) ──────────────────

	pi.registerTool({
		name: "delegate_send",
		label: "Steer background run",
		description:
			"Send a steering message to a LIVE background delegate run. The message is queued before the child's next model call (pi steering semantics — it never interrupts in-flight work). " +
			"Use it for course corrections and additional instructions on a running background task. " +
			"Foreground runs cannot be steered; finished runs must be continued with delegate({ resumeFrom: … }).",
		promptSnippet: "Steer a live background delegate run",
		promptGuidelines: [
			"Prefer delegate_send for course corrections on live background runs; use resumeFrom only after a run finished.",
		],
		parameters: Type.Object({
			runId: Type.String({ description: "The runId returned by the background delegate call." }),
			message: Type.String({ minLength: 1, description: "The instruction for the child. Be specific and self-contained — it is applied to the child's ongoing task context." }),
		}),
		async execute(_toolCallId, params) {
			const runId = typeof params.runId === "string" ? params.runId.trim() : "";
			const message = typeof params.message === "string" ? params.message : "";
			if (!runId || !message) {
				return {
					content: [{ type: "text" as const, text: "delegate_send requires runId and message." }],
					details: {} as Record<string, unknown>,
					isError: true,
				};
			}
			const result = background.send(runId, message);
			if (!result.ok) {
				return {
					content: [{ type: "text" as const, text: `E_STEER_FAILED: ${result.error}` }],
					details: { runId } as Record<string, unknown>,
					isError: true,
				};
			}
			return {
				content: [{ type: "text" as const, text: `Steering accepted for background run ${runId}. The child applies it at its next model call; watch for the terminal report or check delegate_status.` }],
				details: { runId, steered: true } as Record<string, unknown>,
			};
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderCall(args: any, theme: any) {
			const runId = typeof args.runId === "string" ? args.runId.slice(-12) : "?";
			return renderToolCallCard(theme, { title: "delegate_send", subject: "steer", qualifier: runId });
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderResult(result: any, theme: any) {
			const text = (result.content ?? []).map((c: { text?: string }) => c.text ?? "").filter(Boolean).join("\n");
			return renderToolPlainCard(text.split("\n")[0] ?? text);
		},
	});

	// ── R17: delegate_answer tool (unblock a waiting child) ────────────────

	pi.registerTool({
		name: "delegate_answer",
		label: "Answer child question",
		description:
			"Answer a delegated child's pending ask_parent question. The blocked child resumes the moment your answer lands. " +
			"Be terse and directive; do not narrate the exchange to the user unless material. If you cannot answer, say so — the child falls back to its best judgment when the ask budget expires.",
		promptSnippet: "Answer a delegated child's pending question",
		promptGuidelines: [
			"Answer pending child questions promptly with delegate_answer — the child is blocked until you do.",
		],
		parameters: Type.Object({
			runId: Type.String({ description: "The runId from the delegate-child-question message." }),
			answer: Type.String({ minLength: 1, maxLength: 2000, description: "Your answer, self-contained and directive. The child sees exactly this text." }),
		}),
		async execute(_toolCallId, params) {
			const runId = typeof params.runId === "string" ? params.runId.trim() : "";
			const answer = typeof params.answer === "string" ? params.answer.trim() : "";
			if (!runId || !answer) {
				return {
					content: [{ type: "text" as const, text: "delegate_answer requires runId and answer." }],
					details: {} as Record<string, unknown>,
					isError: true,
				};
			}
			const result = background.answer(runId, answer, "model");
			if (!result.ok) {
				return {
					content: [{ type: "text" as const, text: `E_ANSWER_FAILED: ${result.error}` }],
					details: { runId } as Record<string, unknown>,
					isError: true,
				};
			}
			return {
				content: [{ type: "text" as const, text: `Answer delivered to background run ${runId}; the child is resuming.` }],
				details: { runId, answered: true } as Record<string, unknown>,
			};
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderCall(args: any, theme: any) {
			const runId = typeof args.runId === "string" ? args.runId.slice(-12) : "?";
			return renderToolCallCard(theme, { title: "delegate_answer", subject: "answer", qualifier: runId });
		},
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		renderResult(result: any, theme: any) {
			const text = (result.content ?? []).map((c: { text?: string }) => c.text ?? "").filter(Boolean).join("\n");
			return renderToolPlainCard(text.split("\n")[0] ?? text);
		},
	});

	// ── R15/R17/R18: question + note renderers (? asks / ℹ note) ──────────

	pi.registerMessageRenderer(CHILD_QUESTION_TYPE, (message: { content?: string | unknown[]; details?: unknown }, _options: unknown, theme: any) => {
		const d = (message.details ?? {}) as { runId?: string; description?: string; topic?: string };
		const raw = message.content;
		const text =
			typeof raw === "string" ? raw
			: Array.isArray(raw) ? raw.map((b) => (b as { text?: string })?.text ?? "").join("\n")
			: "";
		const parts = text.split("\n\n");
		const body = parts.length > 2 ? parts.slice(2).join("\n\n") : text;
		const text2 = `? background ${(d.runId ?? "?").slice(-12)}${d.description ? ` · ${d.description}` : ""}: asks (${d.topic ?? "?"})\n\n${body}`;
		const spec = eventCardSpec(text2);
		return new EventCard(theme, spec ?? { label: text2, bodyLines: [] });
	});

	pi.registerMessageRenderer(CHILD_NOTE_TYPE, (message: { content?: string | unknown[]; details?: unknown }, _options: unknown, theme: any) => {
		const d = (message.details ?? {}) as { runId?: string; description?: string; topic?: string };
		const raw = message.content;
		const text =
			typeof raw === "string" ? raw
			: Array.isArray(raw) ? raw.map((b) => (b as { text?: string })?.text ?? "").join("\n")
			: "";
		const parts = text.split("\n\n");
		const body = parts.length > 2 ? parts.slice(2).join("\n\n") : text;
		const text2 = `ℹ background ${(d.runId ?? "?").slice(-12)}${d.description ? ` · ${d.description}` : ""}: note (${d.topic ?? "?"})\n\n${body}`;
		const spec = eventCardSpec(text2);
		return new EventCard(theme, spec ?? { label: text2, bodyLines: [] });
	});

	// ── Handoff custom message renderer (§6.4) ─────────────────────────────

	pi.registerMessageRenderer(HANDOFF_CUSTOM_TYPE, (message: { content?: string | unknown[]; details?: unknown }, _options: unknown, theme: any) => {
		const d = (message.details ?? {}) as { runId?: string; role?: string; state?: string };
		const raw = message.content;
		const text =
			typeof raw === "string" ? raw
			: Array.isArray(raw) ? raw.map((b) => (b as { text?: string })?.text ?? "").join("\n")
			: "";
		const text2 = `[delegate ${d.runId ?? "?"} · ${d.role ?? "?"} · ${d.state ?? "?"}]\n\n${text}`;
		const spec = eventCardSpec(text2);
		return new EventCard(theme, spec ?? { label: text2, bodyLines: [] });
	});

	// ── R23: progress renderer (neutral ● glyph, classification stripped) ───

	pi.registerMessageRenderer(PROGRESS_TYPE, (message: { content?: string | unknown[]; details?: unknown }, _options: unknown, theme: any) => {
		const d = (message.details ?? {}) as { runId?: string; description?: string };
		const raw = message.content;
		const text =
			typeof raw === "string" ? raw
			: Array.isArray(raw) ? raw.map((b) => (b as { text?: string })?.text ?? "").join("\n")
			: "";
		const text2 = progressDisplay(text, d);
		const spec = eventCardSpec(text2);
		return new EventCard(theme, spec ?? { label: text2, bodyLines: [] });
	});

	// ── R15: background result renderer (neutral glyph+word, no model-only text)

	pi.registerMessageRenderer(BACKGROUND_RESULT_TYPE, (message: { content?: string | unknown[]; details?: unknown }, _options: unknown, theme: any) => {
		const d = (message.details ?? {}) as { runId?: string; state?: string; description?: string };
		const raw = message.content;
		const text =
			typeof raw === "string" ? raw
			: Array.isArray(raw) ? raw.map((b) => (b as { text?: string })?.text ?? "").join("\n")
			: "";
		const text2 = backgroundResultDisplay(text, d);
		const spec = eventCardSpec(text2);
		return new EventCard(theme, spec ?? { label: text2, bodyLines: [] });
	});

	// ── Command execution ───────────────────────────────────────────────────

	const sendHandoffMessage = (res: DelegateRunResult) => {
		// Command-run handoff: display only, never triggers a parent turn.
		try {
			pi.sendMessage(
				{
					customType: HANDOFF_CUSTOM_TYPE,
					content: res.handoff || res.error?.message || "",
					display: true,
					details: { runId: res.details.runId, role: res.details.role, state: res.details.state },
				},
				{ triggerTurn: false },
			);
		} catch {
			// headless modes simply console.log the same text
		}
	};

	const runCommandForeground = async (task: string, role: "general" | "research", ctx: ExtensionCommandContext, timeoutMs?: number, extras?: { resumeFrom?: string; description?: string }): Promise<void> => {
		const request = buildRequest(task, role, "command", ctx, timeoutMs, extras);
		refreshDoctor(ctx);
		let lastText = `[delegate] starting ${role} run…`;
		const hooks = {
			onUpdate: (u: RunStreamUpdate) => {
				lastText = `[delegate ${u.runId} · ${u.role} · ${u.phase} · ${Math.round(u.elapsedMs / 1000)}s] ${u.lastActions.slice(-1)[0] ?? ""}`.trim();
			},
		};
		if (ctx.mode === "tui") {
			let res: RunAttemptResult | undefined;
			const viewState: RunningViewState = {
				runId: "",
				role: request.role,
				phase: "starting",
				elapsedMs: 0,
				feedLines: [],
				...(request.childConfig ? { childPinned: request.childConfig } : {}),
			};
			// Live feed: every child event lands in the ring; the panel renders
			// the bounded tail on each host refresh (1 s + event-driven).
			const feed = new FeedRing(120);
			let feedStartMs = 0;
			let hardMs: number | undefined;
			const feedLines = (): string[] => {
				if (feed.all().length === 0) return [];
				return renderFeedEvents([...feed.all()], {
					startMs: feedStartMs || Date.now(),
					maxChars: 150,
					maxEvents: 6,
				});
			};
			const runPromise = app.run(request, {
				...hooks,
				onUpdate: (u: RunStreamUpdate) => {
					hooks.onUpdate?.(u);
					viewState.runId = u.runId;
					viewState.role = u.role;
					viewState.phase = u.phase;
					viewState.elapsedMs = u.elapsedMs;
					viewState.model = u.model;
					viewState.openTools = u.openTools;
					viewState.turns = u.usage?.turns;
					viewState.tokens = { input: u.usage?.input, output: u.usage?.output };
					if (!feedStartMs) feedStartMs = Date.now() - u.elapsedMs;
				},
				onEvent: (event) => {
					feed.push(event);
				},
			});
			// Effective hard cap for the progress bar: per-run > project > user.
			try {
				const s = app.getStatus(pi.getActiveTools(), ctx.cwd ?? process.cwd());
				hardMs = request.timeoutMs ?? s.timeouts.hardMs;
			} catch {
				hardMs = undefined;
			}
			viewState.hardMs = hardMs;
			let refreshTimer: ReturnType<typeof setInterval> | undefined;
			// get_state: ask the child for its live state on first render and every
			// ~5 s after — best-effort, never blocks the UI.
			let stateRequestedAt = 0;
			const requestState = () => {
				stateRequestedAt = Date.now();
				app.requestChildState();
			};
			const outcome = await ctx.ui.custom<{ cancelled?: boolean } | undefined>(
				(tui, theme, keybindings, done) => {
					requestState();
					refreshTimer = setInterval(() => {
						viewState.elapsedMs = feedStartMs ? Date.now() - feedStartMs : viewState.elapsedMs;
						viewState.feedLines = feedLines();
						viewState.childLive = app.activeRunChildState();
						if (Date.now() - stateRequestedAt >= 5000) requestState();
						tui.requestRender();
					}, 1000);
					return new RunningView({
						theme,
						keybindings,
						state: () => {
							viewState.feedLines = feedLines();
							viewState.childLive = app.activeRunChildState();
							return viewState;
						},
						onSteer: (message: string) => app.steerActiveRun(message),
						done,
					});
				},
			);
			if (refreshTimer) clearInterval(refreshTimer);
			if (outcome?.cancelled) {
				await app.cancel();
				say(ctx, `[delegate] cancellation requested; the run finalizes with its terminal receipt.`);
				// Let the run settle so its receipt finalizes (bounded wait).
				try {
					const bounded = await Promise.race([
						runPromise,
						new Promise<null>((r) => setTimeout(() => r(null), (config.killGraceMs ?? 5000) + 6000)),
					]);
					if (bounded) res = bounded;
				} catch {
					// ignore
				}
			} else {
				res = await runPromise;
			}
			if (res && !("busy" in res && res.busy)) {
				const r = res as DelegateRunResult;
				say(ctx, formatRunText(r));
				sendHandoffMessage(r);
			} else if (res && "busy" in res) {
				say(ctx, `[delegate] busy — active run ${res.runId} (${res.role}). Use /delegate cancel.`, "warning");
			}
			return;
		}
		const res = await app.run(request, hooks);
		if ("busy" in res && res.busy) {
			say(ctx, `[delegate] busy — active run ${res.runId} (${res.role}). Use /delegate cancel.`, "warning");
			return;
		}
		const r = res as DelegateRunResult;
		say(ctx, formatRunText(r));
		sendHandoffMessage(r);
	};

	// R20: user-facing background launch — /delegate bg and the dashboard
	// action spawn a background run (description derived from the task's
	// first line) and return immediately; the report arrives later.
	const runCommandBackground = async (task: string, role: "general" | "research", ctx: ExtensionCommandContext, timeoutMs?: number, extras?: { resumeFrom?: string }): Promise<void> => {
		const desc = deriveBackgroundDescription(task);
		if (!desc.ok) {
			say(ctx, `[delegate] ${desc.error}`, "error");
			return;
		}
		const slot = background.slotError();
		if (slot) {
			say(ctx, `[delegate] ${slot.code}: ${slot.message}`, "warning");
			return;
		}
		const request = buildRequest(task, role, "command", ctx, timeoutMs, {
			background: true,
			description: desc.value,
			...(extras?.resumeFrom ? { resumeFrom: extras.resumeFrom } : {}),
		});
		refreshDoctor(ctx);
		const attempt = app.runBackground(request, {
			onAsk: (ask) => background.onAsk(ask),
			onProgress: (p) => background.onProgress(p),
		});
		if ("error" in attempt) {
			say(ctx, formatRunText(attempt.error), "error");
			return;
		}
		background.register(attempt.handle);
		say(ctx, formatBackgroundStartedText(attempt.handle.runId, attempt.handle.role, attempt.handle.description));
	};

	// R22: a foreground launch from the user surface (slash/panel) also needs
	// a description — derive it from the task's first line exactly like the
	// background path (R20) and pass it to the foreground run.
	const launchForeground = async (task: string, role: "general" | "research", ctx: ExtensionCommandContext, timeoutMs?: number, extras?: { resumeFrom?: string }): Promise<void> => {
		const desc = deriveBackgroundDescription(task);
		if (!desc.ok) {
			say(ctx, `[delegate] ${desc.error}`, "error");
			return;
		}
		await runCommandForeground(task, role, ctx, timeoutMs, {
			...(extras?.resumeFrom ? { resumeFrom: extras.resumeFrom } : {}),
			description: desc.value,
		});
	};

	const statusText = (ctx: ExtensionContext): string => {
		const s = app.getStatus(pi.getActiveTools(), ctx.cwd ?? process.cwd());
		const lines = ["[delegate]", `version: v${delegateVersion()} (loaded at session start; /reload picks up newer installs)`, `mode: ${s.modeEnabled ? "strict" : "normal"}`];
		lines.push(`parent tools: ${s.modeEnabled ? "delegate only" : "normal active set"}`);
		lines.push(`active run: ${s.activeRun ? `${s.activeRun.runId} (${s.activeRun.role})` : "none"}`);
		const queued = app.queuedRunCount();
		lines.push(`queue: ${queued} waiting (concurrent calls serialize; limit ${app.queueLimit()})`);
		lines.push(backgroundStatusText());
		for (const q of background.pendingQuestions()) {
			lines.push(`pending question: ${q.runId} (${q.topic}) — answer with the delegate_answer tool`);
		}
		if (s.lastRun) {
			const dur = s.lastRun.durationMs != null ? `${Math.round(s.lastRun.durationMs / 1000)}s` : "";
			lines.push(`last run: ${s.lastRun.runId} ${s.lastRun.role} ${s.lastRun.state} ${dur}`.trimEnd());
		} else {
			lines.push("last run: none");
		}
		lines.push(`default role: ${s.defaultRole}`);
		lines.push(
			`base timeout: ${formatDuration(s.timeouts.hardMs)} hard · ${formatDuration(s.timeouts.inactivityMs)} idle ` +
			(s.timeouts.source === "project" ? `(project ${s.timeouts.projectPath})` : "(user-wide)"),
		);
		if (s.timeouts.projectCorrupt) {
			lines.push(`warning: project config corrupt, user values used: ${s.timeouts.projectCorrupt}`);
		}
		lines.push(`store: ${s.store.runsDir}`);
		if (app.getModeRuntime().persistenceDegraded) lines.push("warning: mode persistence is degraded");
		if (!s.modeEnabled) {
			const registered = pi.getAllTools().map((t: { name: string }) => t.name);
			if (!registered.includes("delegate")) lines.push("warning: delegate tool is not registered");
		}
		void ctx;
		return lines.join("\n");
	};

	const helpText = (): string =>
		[
			"/delegate                          dashboard (TUI) / status (headless)",
			"/delegate on | off                 strict delegation mode (session/branch scoped)",
			"/delegate status                   stable status text",
			"/delegate run general <task>       run a delegation with a role",
			"/delegate research <task>         research role",
			"/delegate set <field> <value>       set a user-wide config knob (e.g. set queueLimit 4)",
			"/delegate set-project <field> <value>  set a knob in the project .pi/delegate/config.json overlay",
			"/delegate bg [role] <task>        run it in the background (report arrives later)",
			"/delegate fg [role] <task>        run it in the foreground (blocks until done)",
			"/delegate <task>                   general-role shorthand",
			"flags (run/research/<task>): --timeout <90s|10m|2h|1d> --background --foreground",
			"/delegate cancel [run-id]        cancel the active run",
			"/delegate answer <run-id> <text>   answer a blocked background child's question",
			"/delegate resume <run-id> <task> resume a prior run's child session",
			"/delegate inspect [run-id]       inspect a run (default: recent/active)",
			"/delegate paths                    config + run store paths",
			"/delegate doctor                 diagnostics",
			"/delegate help                   this help",
			"",
			"Background runs: delegate({ background: true, description: … }) spawns and returns",
			"immediately; the terminal report arrives as a message. Models poll the",
			"delegate_status tool; the dashboard shows live background runs.",
		].join("\n");

	const childConfigSummary = (cc: ResolvedChildConfig | undefined): string | null => {
		if (!cc) return null;
		const parts: string[] = [];
		if (cc.model) {
			const sourceLabel = cc.modelSource === "per-invocation" ? "pinned" : cc.modelSource === "project" ? "pinned by project" : "inherited";
			parts.push(`${cc.model} (${sourceLabel})`);
		}
		if (cc.thinking) parts.push(`thinking ${cc.thinking}`);
		if (cc.tools !== undefined) parts.push(`tools: ${cc.tools.length ? cc.tools.join(", ") : "(none — handoff only)"}`);
		parts.push(`context ${cc.context ?? "standard"}`);
		if (cc.trustProject !== undefined) parts.push(`trust: ${cc.trustProject ? "approved" : "declined"}`);
		return parts.join(" · ");
	};

	const doctorText = (ctx?: ExtensionCommandContext | ExtensionContext): string => {
		const report = app.doctor();
		const lines = [
			`[delegate doctor] ${report.ok ? "OK" : "ISSUES FOUND"}`,
			`version: v${delegateVersion()} (loaded at session start; /reload picks up newer installs)`,
		];
		for (const c of report.checks) lines.push(`  ${c.status === "ok" ? "✓" : c.status === "warning" ? "!" : "✗"} ${c.name}: ${c.detail}`);
		// Resolved child config (project overlay + per-invocation > parent):
		// shows the shape the next delegation will actually run with.
		if (ctx) {
			try {
				const parentModel = modelString(ctx as ExtensionContext);
				let registeredTools: string[] | undefined;
				try { registeredTools = pi.getAllTools().map((t: { name: string }) => t.name); } catch { registeredTools = undefined; }
				const childCfg = resolveChildConfig({
					baseConfig: config,
					projectRoot: ctx.cwd ?? process.cwd(),
					parentModel,
					parentThinking: thinkingOf(ctx as ExtensionContext),
					registeredTools,
				});
				const summary = childConfigSummary(childCfg);
				if (summary) lines.push(`  child: ${summary}`);
				if (childCfg.diagnostics?.length) lines.push(`  child diagnostics: ${childCfg.diagnostics.join("; ")}`);
			} catch {
				// best-effort display
			}
		}
		return lines.join("\n");
	};

	const inspectText = (runId?: string): string => {
		try {
			const { metadata: m } = app.inspect(runId, false);
			const lines = [
				`[delegate inspect] ${m.runId}`,
				`state: ${m.state} · role: ${m.role} · source: ${m.source}`,
				`model: ${m.model}${m.thinkingLevel ? ` · thinking: ${m.thinkingLevel}` : ""}`,
			...(m.childConfig ? [`child: ${[m.childConfig.model, m.childConfig.thinking ? `thinking ${m.childConfig.thinking}` : null, m.childConfig.tools !== undefined ? `tools ${m.childConfig.tools.length ? m.childConfig.tools.join(", ") : "(none — handoff only)"}` : null, `context ${m.childConfig.context}`].filter(Boolean).join(" · ")}`] : []),
				`created: ${m.createdAt}${m.startedAt ? ` · started: ${m.startedAt}` : ""}${m.finishedAt ? ` · finished: ${m.finishedAt}` : ""}`,
				m.exitCode != null ? `exit: ${m.exitCode}` : "",
				m.stopReason ? `stopReason: ${m.stopReason}` : "",
				m.errorCode ? `error: ${m.errorCode}: ${m.errorMessage ?? ""}` : "",
				`usage: in ${m.usage.input} / out ${m.usage.output} / cost ${m.usage.cost.toFixed(4)}${m.usage.turns ? ` / turns ${m.usage.turns}` : ""}`,
				`task: ${m.task.length > 120 ? `${m.task.slice(0, 117)}…` : m.task}`,
				`transcript: ${m.transcriptPath}`,
				`stderr: ${m.stderrPath}`,
			].filter(Boolean);
			if (m.finalHandoff) lines.push("", "final handoff (first 40 lines):", ...m.finalHandoff.split("\n").slice(0, 40));
			return lines.join("\n");
		} catch (error) {
			return `[delegate inspect] ${(error as Error).message}`;
		}
	};

	// ── 4. /delegate command ───────────────────────────────────────────────

	pi.registerCommand(COMMAND_NAME, {
		description: "Delegate tasks to isolated child Pi sessions; strict delegation mode gate.",
		getArgumentCompletions: (prefix: string) => {
			const items = delegateCompletions(prefix, app.recentRunIds(6)).map((v) => ({ value: v, label: v }));
			return items.length ? items : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const intent: DelegateIntent = parseDelegateCommand(args ?? "");
			switch (intent.kind) {
				case "help":
					say(ctx, helpText());
					return;
				case "paths": {
					const p = app.paths();
					say(ctx, ["[delegate paths]", `config: ${configPath}`, `runs:   ${p.runsDir}`, `agent:  ${p.agentDir}`].join("\n"));
					return;
				}
				case "doctor":
					say(ctx, doctorText(ctx));
					return;
				case "status":
					say(ctx, statusText(ctx));
					return;
				case "enable": {
					const res = await app.enableStrict(modeCtx(ctx));
					say(ctx, `[delegate] ${res.message}`, res.ok ? "info" : "warning");
					return;
				}
				case "disable": {
					const res = await app.disableStrict(modeCtx(ctx));
					say(ctx, `[delegate] ${res.message}`, res.ok ? "info" : "warning");
					return;
				}
				case "cancel": {
					const res = await app.cancel(intent.runId);
					if (res.ok) {
						say(ctx, `[delegate] ${res.message}`);
						return;
					}
					// R8: background runs cancel by explicit runId (no foreground active).
					if (intent.runId && background.cancel(intent.runId)) {
						say(ctx, `[delegate] Cancellation requested for background run ${intent.runId}.`);
						return;
					}
					const live = background.liveRuns();
					if (live.length > 0) {
						say(ctx, `[delegate] No foreground run active. Live background runs: ${live.map((r) => r.runId).join(", ")} — cancel with /delegate cancel <run-id>.`, "warning");
						return;
					}
					say(ctx, `[delegate] ${res.message}`, "warning");
					return;
				}
				case "answer": {
					// R19: user intercept — answer a blocked child directly.
					const result = background.answer(intent.runId, intent.text, "user");
					if (result.ok) {
						say(ctx, `[delegate] Answer delivered to background run ${intent.runId}; the child is resuming.`);
					} else {
						say(ctx, `[delegate] ${result.error}`, "warning");
					}
					return;
				}
				case "inspect":
					say(ctx, inspectText(intent.runId));
					return;
				case "run":
					if (!isRoleName(intent.role)) {
						say(ctx, `[delegate] invalid role '${intent.role}'. Use general or research.`, "error");
						return;
					}
					// R22: run follows the configured default unless a flag overrides.
					if ((intent.execution ?? app.defaultExecution()) === "foreground") {
						await launchForeground(intent.task, intent.role, ctx, intent.timeoutMs);
					} else {
						await runCommandBackground(intent.task, intent.role, ctx, intent.timeoutMs);
					}
					return;
				case "bg":
					await runCommandBackground(intent.task, isRoleName(intent.role) ? intent.role : "general", ctx, intent.timeoutMs);
					return;
				case "fg":
					await launchForeground(intent.task, isRoleName(intent.role) ? intent.role : "general", ctx, intent.timeoutMs);
					return;
				case "peek": {
					const id = intent.runId?.trim() || app.mostRecentRunId();
					if (!id) {
						say(ctx, "[delegate] no runs to peek at.", "warning");
						return;
					}
					await openPeek(ctx, id);
					return;
				}

				case "resume": {
					const runId = intent.runId?.trim();
					if (!runId || !intent.task) {
						say(ctx, `[delegate] usage: /delegate resume <run-id> <continuation task...>`, "error");
						return;
					}
					// R22: resume follows the configured default unless a flag overrides.
					if ((intent.execution ?? app.defaultExecution()) === "foreground") {
						await launchForeground(intent.task, "general", ctx, intent.timeoutMs, { resumeFrom: runId });
					} else {
						await runCommandBackground(intent.task, "general", ctx, intent.timeoutMs, { resumeFrom: runId });
					}
					return;
				}
				case "set": {
					// Panel≡command parity: same app method as the advanced-config
					// input rows (cfg:user:*). patchConfig owns field validation.
					const err = app.patchConfig(intent.field, intent.value);
					say(ctx, err ? `[delegate] ${err}` : `[delegate] set ${intent.field} = ${intent.value} (user config)`, err ? "warning" : "info");
					return;
				}
				case "set-project": {
					// Same method as the cfg:project:* input rows.
					const err = app.patchProjectConfig(ctx.cwd ?? process.cwd(), intent.field, intent.value);
					say(ctx, err ? `[delegate] ${err}` : `[delegate] set ${intent.field} = ${intent.value} (project config)`, err ? "warning" : "info");
					return;
				}
				case "invalid":
					say(ctx, `[delegate] unrecognized '${intent.token}'.\n${intent.usage}\n${helpText()}`, "error");
					return;
				case "dashboard":
				default:
					if (ctx.mode === "tui") {
						await openDashboard(ctx);
					} else {
						say(ctx, statusText(ctx));
					}
					return;
			}
		},
	});

	// ── Dashboard (§12.2) ───────────────────────────────────────────────────

	// ── 5b. Unified peek (shared by slash `peek` + dashboard `peek`) ────────

	const openPeek = async (ctx: ExtensionCommandContext, runId?: string): Promise<void> => {
		const id = runId?.trim() || app.mostRecentRunId();
		if (!id) {
			say(ctx, "[delegate] no runs to peek at.", "warning");
			return;
		}
		let meta;
		try {
			meta = app.inspect(id).metadata;
		} catch {
			say(ctx, `[delegate] unknown run '${id}'.`, "error");
			return;
		}
		if (!fsSync.existsSync(meta.transcriptPath)) {
			say(ctx, `[delegate] no transcript captured for ${id}.`, "warning");
			return;
		}
		if (ctx.mode === "tui") {
			await ctx.ui.custom<{ closed?: boolean } | undefined>((tui, theme, keybindings, done) => {
				const state = () => {
					let live = false;
					try {
						live = !["succeeded", "failed", "cancelled", "timed_out_idle", "timed_out_hard", "crashed"].includes(app.inspect(id).metadata.state);
					} catch {
						live = false;
					}
					const { startMs, events } = feedEventsFromTranscript(meta.transcriptPath, { maxEvents: 400 });
					// Live child state only for the session's ACTIVE foreground run —
					// background runs have no runner handle in this session, and a
					// finished run's receipt copy is honest as "(pinned)".
					let childLive: ChildLiveState | undefined;
					try { childLive = app.activeRunId() === id ? app.activeRunChildState() : undefined; } catch { childLive = undefined; }
					return {
						title: `${id.slice(-16)} · ${meta.role}${meta.model ? ` · ${shortModel(meta.model)}` : ""} · ${meta.state}`,
						summary: meta.transcriptPath,
						lines: renderFeedEvents(events, { startMs: startMs || Date.now(), maxChars: 150 }),
						live,
						...(childLive ? { childLive } : {}),
						...(meta.childConfig ? { childPinned: meta.childConfig } : {}),
					};
				};
				// Live-follow refresh timer; cleared the moment the overlay
				// closes (done wrapper) — never leaks past `q`/esc.
				let timer: ReturnType<typeof setInterval> | undefined;
				const wrappedDone = (result: { closed?: boolean }) => {
					if (timer) clearInterval(timer);
					done(result);
				};
				const view = new PeekView({ theme, keybindings, state, done: wrappedDone });
				timer = setInterval(() => tui.requestRender(), 1000);
				return view;
			}, {
				overlay: true,
				overlayOptions: { width: "92%", minWidth: 60, maxHeight: "80%", anchor: "center" },
			});
		} else {
			const { startMs, events } = feedEventsFromTranscript(meta.transcriptPath, { maxEvents: 400 });
			const lines = renderFeedEvents(events, { startMs: startMs || Date.now(), maxChars: 200 });
			say(ctx, `[delegate peek ${id} · ${meta.role} · ${meta.state}]\n${meta.transcriptPath}\n${lines.slice(-40).join("\n")}`);
		}
	};

	// ── 5c. Advanced configuration (secondary screen, opened from home) ──────

	const openAdvanced = async (ctx: ExtensionCommandContext, projectRoot: string, initialKey?: string): Promise<string | undefined> => {
		const buildRows = (): PanelRow[] => {
			const c = app.panelConfig();
			return [
				{ key: "cfg:user:queueLimit", label: "Queue limit", value: String(c.queueLimit), rawValue: String(c.queueLimit), kind: "input", inputHint: "concurrent calls that wait (1–10)" },
				{ key: "cfg:user:stuckToolTimeoutMs", label: "Stuck-tool watchdog", value: c.stuckToolTimeoutMs != null ? formatDuration(c.stuckToolTimeoutMs) : "hard (default)", rawValue: c.stuckToolTimeoutMs != null ? String(c.stuckToolTimeoutMs) : "", kind: "input", inputHint: "idle budget while a tool runs; leave hard blank to inherit" },
				{ key: "cfg:user:killGraceMs", label: "Kill grace", value: formatDuration(c.killGraceMs), rawValue: String(c.killGraceMs), kind: "input", inputHint: "SIGTERM→SIGKILL grace" },
				{ key: "cfg:user:handoffGraceMs", label: "Handoff grace", value: formatDuration(c.handoffGraceMs), rawValue: String(c.handoffGraceMs), kind: "input", inputHint: "wait for final handoff after a kill" },
				{ key: "cfg:user:handoffEnforceTimeoutMs", label: "Handoff enforce", value: formatDuration(c.handoffEnforceTimeoutMs), rawValue: String(c.handoffEnforceTimeoutMs), kind: "input", inputHint: "re-prompt until a schema handoff lands" },
				{ key: "cfg:user:maxTaskBytes", label: "Max task bytes", value: String(c.maxTaskBytes), rawValue: String(c.maxTaskBytes), kind: "input" },
				{ key: "cfg:user:maxResultBytes", label: "Max result bytes", value: String(c.maxResultBytes), rawValue: String(c.maxResultBytes), kind: "input" },
				{ key: "cfg:user:updateThrottleMs", label: "Update throttle", value: formatDuration(c.updateThrottleMs), rawValue: String(c.updateThrottleMs), kind: "input", inputHint: "live update cadence" },
				{ key: "info:defaultRole", label: "Default role", value: c.defaultRole, kind: "info" },
				{ key: "exec-default-toggle", label: "Execution default", value: c.defaultExecution, kind: "action" },
				{ key: "progress-toggle", label: "Progress reports", value: c.progressReports.enabled ? "on" : "off", kind: "action" },
				{ key: "info:retention", label: "Retention", value: `${c.maxRuns} runs · ${c.maxRunAgeDays}d`, kind: "info" },
			];
		};
		const buildChildRows = (): PanelRow[] => {
			const child = app.projectChildConfig(projectRoot);
			const effectiveTrust = child?.trustProject ?? ctx.isProjectTrusted();
			return [
				{ key: "child-model-picker", label: "Child model", value: child?.model ?? "(inherited)", kind: "action" },
				{ key: "child-thinking-picker", label: "Child thinking", value: child?.thinking ?? "(inherited)", kind: "action" },
				{ key: "cfg:child:tools", label: "Child tools", value: child?.tools ? (child.tools.length ? child.tools.join(", ") : "(none - handoff only)") : "(role ceiling)", rawValue: child?.tools ? child.tools.join(", ") : "", kind: "input", inputHint: "comma-separated allowlist — blank = role ceiling" },
				{ key: "cfg:child:context", label: "Child context", value: child?.context ?? "standard", rawValue: child?.context ?? "", kind: "input", inputHint: "standard | minimal — blank clears" },
				{ key: "cfg:child:trustProject", label: "Child project trust", value: child?.trustProject === undefined ? `(parent: ${effectiveTrust ? "approved" : "declined"})` : (child.trustProject ? "approved" : "declined"), rawValue: child?.trustProject === undefined ? "" : String(child.trustProject), kind: "input", inputHint: "true | false — blank clears" },
			];
		};
		try {
			const result = await ctx.ui.custom<{ action?: string }>(
				(tui, theme, keybindings, done) =>
					new SettingsPanel({
						theme,
						keybindings,
						initialKey,
						snapshot: () => ({
							title: "Advanced configuration",
							summaryLines: ["User-wide: ~/.pi/agent/delegate/config.json · Child: project overlay (.pi/delegate/config.json)", "Esc or any action returns to Delegation"],
							sections: [{ title: "Knobs", rows: buildRows() }, { title: "Child — project scope (.pi/delegate/config.json)", rows: buildChildRows() }],
						}),
						apply: (key: string, raw: string): string | null => {
							const m = /^cfg:user:([A-Za-z0-9]+)$/.exec(key);
							if (m) return app.patchConfig(m[1]!, raw);
							const cm = /^cfg:child:(tools|context|trustProject)$/.exec(key);
							if (cm) return app.patchProjectChildConfig(projectRoot, cm[1]!, raw);
							return `Unknown setting '${key}'.`;
						},
						activate: (key): PanelActionResult => {
							// R22: the execution-default toggle cycles background ⇄ foreground
							// in place (action row, no editor input).
							if (key === "exec-default-toggle") {
								const next = app.panelConfig().defaultExecution === "background" ? "foreground" : "background";
								const err = app.patchDefaultExecution(next);
								return err ? { kind: "error", message: err } : { kind: "updated", message: `Execution default: ${next}` };
							}
							// R23: the progress-reports toggle flips enabled in place.
							if (key === "progress-toggle") {
								const next = !app.panelConfig().progressReports.enabled;
								const err = app.patchProgressReportsEnabled(next);
								return err ? { kind: "error", message: err } : { kind: "updated", message: `Progress reports: ${next ? "on" : "off"}` };
							}
							// Model / thinking rows open a picker (pi's list widgets) — close the
							// panel with an action; the caller opens the picker and re-opens here.
							if (key === "child-model-picker" || key === "child-thinking-picker") {
								return { kind: "close", action: key };
							}
							return { kind: "close", action: "advanced-done" };
						},
						requestRender: () => tui.requestRender(),
						done,
					}),
				{ onCancel: () => ({}) } as unknown as Record<string, never>,
			);
			return result?.action;
		} catch {
			/* esc → back to home */
			return undefined;
		}
	};

	// ── 5c'. Child model / thinking pickers (pi's own list widgets) ─────────

	/**
	 * Pick the project child model from the available models (credential-checked,
	 * same set pi's /model shows) with a `(inherited)` entry and a free-text
	 * escape. Returns the chosen value, or undefined when cancelled.
	 */
	const pickChildModel = async (ctx: ExtensionCommandContext, current: string | undefined): Promise<string | undefined> => {
		let available: { provider: string; id: string; name?: string }[] = [];
		try {
			available = (ctx.modelRegistry?.getAvailable?.() ?? []) as { provider: string; id: string; name?: string }[];
		} catch {
			available = [];
		}
		const options = modelPickerOptions(available);
		try {
			const result = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
				const picker = new ModelPickerComponent(tui, options, current, {
					theme,
					onSelect: (value) => done(value),
					onCancel: () => done(undefined),
				});
				return picker;
			});
			if (result === undefined) return undefined;
			if (result === TYPE_VALUE) {
				return await ctx.ui.editor("Child model (provider/model)", current ?? "");
			}
			return result === INHERIT_VALUE ? "" : result;
		} catch (error) {
			say(ctx, `[delegate] model picker failed: ${(error as Error).message}`, "warning");
			return undefined;
		}
	};

	const INHERITED_LEVEL = "(inherited)";

	/** Pick the child thinking level with pi's own ThinkingSelectorComponent. */
	const pickChildThinking = async (ctx: ExtensionCommandContext, current: string | undefined): Promise<string | undefined> => {
		const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
		// `(inherited)` rides as a pseudo-level so the pin can be cleared here too.
		const items = [INHERITED_LEVEL, ...levels];
		try {
			const result = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
				const selector = new ThinkingSelectorComponent(
					(current && items.includes(current) ? current : INHERITED_LEVEL) as never,
					items as never,
					(level) => done(level as string),
					() => done(undefined),
				);
				return selector;
			});
			if (result === undefined) return undefined;
			return result === INHERITED_LEVEL ? "" : result;
		} catch (error) {
			say(ctx, `[delegate] thinking picker failed: ${(error as Error).message}`, "warning");
			return undefined;
		}
	};

	// ── 5d. Home dashboard snapshot (centralized live window) ───────────────

	const dashboardSnapshot = (projectRoot?: string): PanelSnapshot => {
		const s = app.getStatus(pi.getActiveTools(), projectRoot);
		const active = s.activeRun;
		const last = s.lastRun;
		const t = s.timeouts;
		const live = app.getActiveRunStream();
		const queued = app.queuedRunCount();

		const summaryLines: string[] = [];
		summaryLines.push(`Delegate v${delegateVersion()} · mode ${s.modeEnabled ? "strict (delegate-only)" : "normal"}`);
		if (active && live) {
			const phaseState = live.update.phase.startsWith("tool:") ? "running" : live.update.phase;
			const g = stateGlyph(phaseState);
			summaryLines.push(`Active   ${shortModel(live.update.model) || live.update.role} ${g.glyph} ${Math.round(live.update.elapsedMs / 1000)}s / ${formatDuration(live.hardMs)}`);
		} else if (active) {
			summaryLines.push(`Active   ${active.role} · ${active.runId.slice(-12)} · starting`);
		} else {
			summaryLines.push(`Idle     no active run`);
		}
		if (queued > 0) summaryLines.push(`Queue    ${queued} waiting (limit ${app.queueLimit()})`);
		if (last) {
			const g = stateGlyph(last.state);
			summaryLines.push(`Last     ${last.role} ${g.glyph} ${g.word}${last.durationMs != null ? ` in ${formatDuration(last.durationMs)}` : ""}`);
		}

		const sections: PanelSection[] = [];

		if (live) {
			const inflight = (live.update.openTools ?? []).slice(0, 3).join(", ");
			const frac = live.hardMs ? Math.min(1, live.update.elapsedMs / live.hardMs) : 0;
			const tail = renderFeedEvents([...live.events], { startMs: Date.now() - live.update.elapsedMs, maxChars: 96 }).slice(-3);
			const rows: PanelRow[] = [
				{ key: "live-phase", label: "Phase", value: `${live.update.phase}${live.update.model ? ` · ${shortModel(live.update.model)}` : ""}`, kind: "info", valueStyle: "accent" },
				{ key: "live-progress", label: "Progress", value: progressBar(frac, 24), kind: "info" },
				{ key: "live-tokens", label: "Tokens", value: `↑${formatTokens(live.update.usage?.input)} ↓${formatTokens(live.update.usage?.output)} · ${formatCost(live.update.usage?.cost)}`, kind: "info", valueStyle: "muted" },
				{ key: "live-inflight", label: "In flight", value: inflight || "—", kind: "info" },
			];
			tail.forEach((line, i) => rows.push({ key: `live-tail-${i}`, label: "", value: line, kind: "info", valueStyle: "muted" }));
			sections.push({ title: "Live", rows });
		}

		// R15: background runs section (live + recent terminal).
		{
			const bgLive = backgroundLiveViews();
			const bgRecent = app.backgroundRecentRuns(3);
			if (bgLive.length > 0 || bgRecent.length > 0) {
				const rows: PanelRow[] = [];
				for (const r of bgLive) {
					const g = r.phase ? stateGlyph(r.phase.startsWith("tool:") ? "running" : r.phase) : stateGlyph("starting");
					rows.push({
						key: `bg-${r.runId}`,
						label: `${g.glyph} ${r.role}`,
						value: `${r.description}${r.elapsedMs !== undefined ? ` · ${Math.round(r.elapsedMs / 1000)}s` : ""}${r.openTools?.length ? ` · ⏳ ${r.openTools.slice(0, 2).join(",")}` : ""}${r.detached ? " · branch inactive" : ""}`,
						kind: "info",
					});
					rows.push({
						key: `bg-send-${r.runId}`,
						label: `Send to ${r.runId.slice(-12)}…`,
						value: "steer the live child",
						kind: "action",
					});
				}
				for (const r of bgRecent) {
					const g = stateGlyph(r.state as never);
					rows.push({ key: `bg-last-${r.runId}`, label: `${g.glyph} last`, value: `${r.role} ${g.word}${r.durationMs != null ? ` · ${Math.round(r.durationMs / 1000)}s` : ""} · ${r.runId.slice(-12)}`, kind: "info", valueStyle: "muted" });
				}
				// R19: pending child questions are answerable from the panel.
				for (const q of background.pendingQuestions()) {
					rows.push({ key: `bg-answer-${q.runId}`, label: `? Answer ${q.runId.slice(-12)}`, value: `child blocked (${q.topic})`, kind: "action" });
				}
				rows.push({ key: "bg-slots", label: "Slots", value: `${bgLive.length}/${app.backgroundLimit()} active`, kind: "info", valueStyle: "muted" });
				sections.push({ title: "Background runs", rows });
			}
		}

		sections.push({
			title: "Actions",
			rows: [
				{ key: "run-general", label: "Run general task…", value: "", kind: "action" },
				{ key: "run-research", label: "Run research task…", value: "", kind: "action" },
				{ key: "peek", label: "Peek live / final detail", value: "", kind: "action", disabled: !active && !last },
				{ key: "cancel", label: "Cancel active run", value: "", kind: "action", disabled: !active },
				{ key: "resume", label: "Resume last run…", value: "", kind: "action", disabled: !last },
				{ key: "strict-toggle", label: s.modeEnabled ? "Disable strict mode" : "Enable strict mode", value: "", kind: "action" },
				{ key: "configure-advanced", label: "Configure advanced…", value: "›", kind: "action" },
				{ key: "doctor", label: "Doctor", value: "", kind: "action" },
				{ key: "paths", label: "Paths", value: "", kind: "action" },
			],
		});

		const child = projectRoot ? app.projectChildConfig(projectRoot) : undefined;
		sections.push({
			title: "Child (project pins)",
			rows: [
				{ key: "child-model", label: "Model", value: child?.model ?? "(inherited)", kind: "info" },
				{ key: "child-thinking", label: "Thinking", value: child?.thinking ?? "(inherited)", kind: "info" },
				{ key: "child-tools", label: "Tools", value: child?.tools ? (child.tools.length ? child.tools.join(", ") : "(none — handoff only)") : "(role ceiling)", kind: "info" },
				{ key: "child-context", label: "Context", value: child?.context ?? "standard", kind: "info" },
				{ key: "child-trust", label: "Trust", value: child?.trustProject === undefined ? "(parent)" : child.trustProject ? "approved" : "declined", kind: "info" },
			],
		});

		sections.push({
			title: "Timeouts (base)",
			rows: [
				{ key: "cfg:user:hardTimeoutMs", label: "Hard · user-wide", value: formatDuration(t.userHardMs), rawValue: String(t.userHardMs), kind: "input", inputHint: "e.g. 30m / 2h / 1d — user config" },
				{ key: "cfg:user:inactivityTimeoutMs", label: "Idle · user-wide", value: formatDuration(t.userInactivityMs), rawValue: String(t.userInactivityMs), kind: "input", inputHint: "no-output watchdog; capped at ½ hard" },
				{ key: "cfg:project:hardTimeoutMs", label: "Hard · project", value: projectValueCell(t.projectHardMs, t.userHardMs), rawValue: t.projectHardMs !== undefined ? String(t.projectHardMs) : "", kind: "input", inputHint: `merges into ${t.projectPath ?? ".pi/delegate/config.json"}` },
				...(t.projectCorrupt
					? [{ key: "project-corrupt", label: "Project config", value: "corrupt — user values used", kind: "info" as const, valueStyle: "warning" as const }]
					: []),
			],
		});

		return {
			title: "Delegation",
			summaryLines,
			sections,
			shortcuts: [
				{ key: "r", label: "run", action: "run-general" },
				{ key: "p", label: "peek", action: "peek" },
				{ key: "x", label: "cancel", action: "cancel" },
				{ key: "c", label: "configure", action: "configure-advanced" },
				{ key: "d", label: "doctor", action: "doctor" },
				{ key: "s", label: "status", action: "status" },
			],
			detailLines: active
				? ["live refresh 1s · enter selects · peek / cancel in Actions"]
				: ["enter selects · edit a timeout, or run a task"],
		};
	};

	const openDashboard = async (ctx: ExtensionCommandContext): Promise<void> => {
		const projectRoot = ctx.cwd ?? process.cwd();
		let initialKey = app.isStrict() ? "run-general" : "run-general";
		for (;;) {
			let refreshTimer: ReturnType<typeof setInterval> | undefined;
			let result: { action?: string } | undefined;
			try {
				result = await ctx.ui.custom<{ action?: string }>(
					(tui, theme, keybindings, done) => {
						const panel = new SettingsPanel({
							theme,
							keybindings,
							initialKey,
							snapshot: () => dashboardSnapshot(projectRoot),
							apply: (key: string, raw: string): string | null => {
								const m = /^cfg:(user|project):([A-Za-z0-9]+)$/.exec(key);
								if (!m) return `Unknown setting '${key}'.`;
								const [, target, field] = m;
								return target === "project"
									? app.patchProjectConfig(projectRoot, field, raw)
									: app.patchConfig(field, raw);
							},
							activate: (key): PanelActionResult => ({ kind: "close", action: key }),
							requestRender: () => tui.requestRender(),
							done,
						});
						refreshTimer = setInterval(() => {
							panel.refresh();
							tui.requestRender();
						}, 1000);
						return panel;
					},
					{
						onCancel: () => ({ /* esc closes */ }),
					} as unknown as Record<string, never>,
				);
			} catch {
				return; // esc / cancel
			} finally {
				if (refreshTimer) clearInterval(refreshTimer);
			}
			const action = result?.action;
			if (!action) return;
			initialKey = action;
			if (action === "run-general" || action === "run-research") {
				const role = action === "run-research" ? ("research" as const) : ("general" as const);
				const task = await ctx.ui.editor(`Delegated task (${role})`, "");
				if (!task || !task.trim()) continue;
				// R22: role-based actions honor the effective (default) mode.
				if (app.defaultExecution() === "foreground") {
					await launchForeground(task, role, ctx);
				} else {
					await runCommandBackground(task, role, ctx);
				}
				continue;
			}
			if (action === "peek") {
				await openPeek(ctx);
				continue;
			}
			// Interactive: steer a live background run via the existing delegate_send handle.
			if (action.startsWith("bg-send-")) {
				const runId = action.slice("bg-send-".length);
				const message = await ctx.ui.editor(`Steer background run ${runId.slice(-12)}`, "");
				if (message && message.trim()) {
					const result = background.send(runId, message.trim());
					say(ctx, result.ok ? `[delegate] steering message delivered to background run ${runId}.` : `[delegate] ${result.error}`, result.ok ? "info" : "warning");
				}
				continue;
			}
			// R19: answer a pending child question from the panel.
			if (action.startsWith("bg-answer-")) {
				const qRunId = action.slice("bg-answer-".length);
				const answer = await ctx.ui.editor(`Answer child ${qRunId.slice(-12)}`, "");
				if (answer && answer.trim()) {
					const result = background.answer(qRunId, answer.trim(), "user");
					say(ctx, result.ok ? `[delegate] Answer delivered to background run ${qRunId}.` : `[delegate] ${result.error}`, result.ok ? "info" : "warning");
				}
				continue;
			}
			if (action === "cancel") {
				const ok = await ctx.ui.confirm("Cancel active run?", "SIGTERM then SIGKILL; a partial handoff is returned if the child produced one.");
				if (ok) {
					const res = await app.cancel();
					say(ctx, `[delegate] ${res.message}`, res.ok ? "info" : "warning");
				}
				continue;
			}
			if (action === "resume") {
				const target = app.getStatus(pi.getActiveTools(), projectRoot).lastRun;
				if (!target) {
					say(ctx, "[delegate] nothing to resume.", "warning");
					continue;
				}
				const task = await ctx.ui.editor(`Resume ${target.runId.slice(-12)} (${target.role})`, "");
				if (!task || !task.trim()) continue;
				const role = target.role === "research" ? ("research" as const) : ("general" as const);
				if (app.defaultExecution() === "foreground") {
					await launchForeground(task, role, ctx, undefined, { resumeFrom: target.runId });
				} else {
					await runCommandBackground(task, role, ctx, undefined, { resumeFrom: target.runId });
				}
				continue;
			}
			if (action === "strict-toggle") {
				const res = app.isStrict() ? await app.disableStrict(modeCtx(ctx)) : await app.enableStrict(modeCtx(ctx));
				say(ctx, `[delegate] ${res.message}`, res.ok ? "info" : "warning");
				continue;
			}
			if (action === "configure-advanced") {
				// Advanced panel loop: a picker row closes the panel, the picker runs,
				// then the panel re-opens on the same row with the new value shown.
				let cursor: string | undefined;
				for (;;) {
					const next = await openAdvanced(ctx, projectRoot, cursor);
					if (next !== "child-model-picker" && next !== "child-thinking-picker") break;
					cursor = next;
					if (next === "child-model-picker") {
						const current = app.projectChildConfig(projectRoot)?.model;
						const picked = await pickChildModel(ctx, current);
						if (picked !== undefined) {
							const err = picked === "" ? app.patchProjectChildConfig(projectRoot, "model", "") : app.patchProjectChildConfig(projectRoot, "model", picked);
							if (err) say(ctx, `[delegate] ${err}`, "warning");
						}
					} else {
						const current = app.projectChildConfig(projectRoot)?.thinking;
						const picked = await pickChildThinking(ctx, current);
						if (picked !== undefined) {
							const err = app.patchProjectChildConfig(projectRoot, "thinking", picked);
							if (err) say(ctx, `[delegate] ${err}`, "warning");
						}
					}
				}
				continue;
			}
			if (action === "doctor") {
				say(ctx, doctorText(ctx));
				continue;
			}
			if (action === "status") {
				say(ctx, statusText(ctx));
				continue;
			}
			if (action === "paths") {
				const p = app.paths();
				say(ctx, [`[delegate paths]`, `config: ${configPath}`, `runs:   ${p.runsDir}`].join("\n"));
				continue;
			}
			if (action === "inspect-last") {
				say(ctx, inspectText());
				continue;
			}
			return;
		}
	};

	// ── 6. Strict tool_call gate — authoritative allowlist ──────────────────

	pi.on("tool_call", async (event: { toolName: string }) => {
		const decision = app.gate(event.toolName);
		if (decision.block) return { block: true, reason: decision.reason };
		return undefined;
	});

	// ── 7. Lifecycle ────────────────────────────────────────────────────────

	const hydrateFromSession = (ctx: ExtensionContext): SessionEntryLike[] => {
		let branch: SessionEntryLike[] = [];
		try {
			branch = ctx.sessionManager.getBranch() as SessionEntryLike[];
			app.hydrateFromBranch(branch);
		} catch (error) {
			// Replay failure keeps the stricter of both states (§8.2).
			console.log(`[delegate] mode replay failed: ${(error as Error).message}`);
		}
		if (app.isStrict()) {
			ctx.ui.setStatus("delegate", "delegate: strict");
			footerUi = ctx.ui;
			refreshFooter();
			// Repair visibility immediately in case the session had drifted.
			try {
				syncStrictToolSet(app.getModeRuntime(), pi.getActiveTools(), () => pi.setActiveTools(STRICT_ACTIVE_TOOLS));
			} catch {
				// gate remains authoritative
			}
		}
		footerUi = ctx.ui;
		refreshFooter();
		refreshDoctor(ctx);
		return branch;
	};

	pi.on("session_start", async (_event, ctx) => {
		hydrateFromSession(ctx);
		// R12/R13: adopt the branch; deliver undelivered terminals once.
		try {
			const branch = ctx.sessionManager.getBranch() as SessionEntryLike[];
			const { resent, notes } = background.start(branch);
			if (resent.length > 0 || notes.length > 0) {
				console.log(`[delegate] background reconcile: ${resent.length} resent${notes.length ? `; ${notes.join("; ")}` : ""}`);
			}
		} catch (error) {
			console.log(`[delegate] background reconcile failed: ${(error as Error).message}`);
		}
		if ((unknownKeys.length > 0 || recoveredFromCorrupt) && ctx.hasUI) {
			const parts: string[] = [];
			if (unknownKeys.length > 0) parts.push(`unknown config keys ignored: ${unknownKeys.join(", ")}`);
			if (recoveredFromCorrupt) parts.push(`corrupt config preserved at ${corruptEvidencePath ?? "?"}`);
			ctx.ui.notify(`delegate: ${parts.join("; ")}`, "warning");
		}
	});

	pi.on("session_before_tree", async () => {
		// R13: no background delivery while a tree switch is in flight.
		background.beforeTree();
	});

	pi.on("session_tree", async (_event, ctx) => {
		// Branch navigation: mode follows the new leaf (§8.2, E2E-03).
		hydrateFromSession(ctx);
		// R12/R13: re-adopt the new branch, resume buffered delivery.
		try {
			const branch = ctx.sessionManager.getBranch() as SessionEntryLike[];
			const { resent, notes } = background.afterTree(branch);
			if (resent.length > 0 || notes.length > 0) {
				console.log(`[delegate] background re-adopt: ${resent.length} resent${notes.length ? `; ${notes.join("; ")}` : ""}`);
			}
		} catch (error) {
			console.log(`[delegate] background re-adopt failed: ${(error as Error).message}`);
		}
	});

	pi.on("before_agent_start", async (event: { systemPrompt?: string }, ctx) => {
		if (!app.isStrict()) return undefined;
		// Drift repair before provider call; keep advertised set to ['delegate'].
		try {
			syncStrictToolSet(app.getModeRuntime(), pi.getActiveTools(), () => pi.setActiveTools(["delegate"]));
		} catch {
			// gate remains authoritative
		}
		resetBlockedCounters(app.getModeRuntime());
		const prompt = event.systemPrompt ?? "";
		if (prompt.includes("[DELEGATION-MODE OVERLAY")) return undefined;
		return { systemPrompt: `${prompt}\n\n${STRICT_OVERLAY}` };
	});

	pi.on("turn_start", async () => {
		resetBlockedCounters(app.getModeRuntime());
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		// Owned children get cancelled; UI indicators cleared.
		app.cancelActiveOnShutdown();
		background.shutdown();
		try {
			ctx.ui.setStatus("delegate", undefined);
		} catch {
			// ignore
		}
	});
}
