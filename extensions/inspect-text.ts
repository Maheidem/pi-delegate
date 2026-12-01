/**
 * `/delegate inspect` text — pure: a run receipt → the inspect lines.
 *
 * Extracted from the adapter so it is testable headless and the talk screen's
 * conversation (`steers`) is rendered by ONE formatter here and in peek.
 */
import type { RunMetadataV1 } from "./types.ts";

/** `+Ns` / `+NmSSs` since the run start (the feed's stamp grammar); "" when unknown. */
export function relativeStamp(iso: string, startMs: number): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms) || !Number.isFinite(startMs)) return "";
	const rel = Math.max(0, Math.round((ms - startMs) / 1000));
	return rel >= 60 ? `+${Math.floor(rel / 60)}m${String(rel % 60).padStart(2, "0")}s` : `+${rel}s`;
}

/** The inspect lines for a receipt (no I/O, no clock beyond the receipt's own timestamps). */
export function formatInspectText(m: RunMetadataV1): string {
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
		// the conversation survives the run: one line per steer, stamped like the feed
		...(m.steers ?? []).map((t) => `steer #${t.seq} (${t.source}${m.startedAt ? `, ${relativeStamp(t.at, Date.parse(m.startedAt))}` : ""}): ${t.message.length > 100 ? `${t.message.slice(0, 97)}…` : t.message}`),
		`transcript: ${m.transcriptPath}`,
		`stderr: ${m.stderrPath}`,
	].filter(Boolean);
	if (m.finalHandoff) lines.push("", "final handoff (first 40 lines):", ...m.finalHandoff.split("\n").slice(0, 40));
	return lines.join("\n");
}
