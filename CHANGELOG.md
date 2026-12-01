# Changelog

## [0.14.0]

- **No free text anywhere under Child.** Tools, context and project trust are pickers now, like model and thinking: closed vocabularies are chosen, never typed.
- **Child tools is a three-level tree.** The top level is groups, read from the tool names (`built-in` · `mcp (all servers)` · one per MCP server) with their counts, so 20+ rows become 5. `→ enter` opens a group; `space` marks a row — a group means all its tools. Marks: `✓` fully on, `◐` partial, and partial propagates up (unchecking one tool of a server turns that server and `mcp (all servers)` ◐). `enter` on a tool confirms; `(role ceiling)` (the first row) clears the pin. Typing searches tools across the tree.
- **Child context** picker: `standard` (default) · `minimal`. **Child project trust** picker: `(parent)` (default) · `approved` · `declined` (words on screen, boolean stored). In both, the first row is the default and clears the pin.
- The dashboard's Child section shows the tools with the short `a, b +n` cell (long MCP names overflowed the frame).
- Fixed: reopening the tools picker inside the tool's own server group (not `mcp (all)`); partial marks no longer depend on tool order.

## [0.13.0]

- Child model and child thinking are **selectors** in the Advanced configuration panel instead of free-text rows. Child model: a searchable list of the **available models** (credential-checked, the same set pi's `/model` shows) built on pi's own `SelectList` widget, with an `(inherited)` entry to clear the pin and a *Type a model…* entry for a custom `provider/id`. Child thinking: pi's own `ThinkingSelectorComponent`, with an `(inherited)` entry. After a pick the panel re-opens on the same row showing the new value.
- New `extensions/ui/model-picker.ts` and `tests/model-picker.test.ts` (options builder, render, preselect, filter, no-match row, escape, type-a-model).
- Failures opening a picker are now reported (`[delegate] … picker failed`) instead of swallowed.

## [0.12.0]

- Child context and child project trust became free-hand text inputs in the Advanced configuration panel (`cfg:child:context` / `cfg:child:trustProject`) instead of toggle rows that cycled between available values — matching the model/thinking/tools rows. Context accepts `standard | minimal`; trust accepts `true | false`; blank clears the pin.

## [0.11.0]

- Child configuration finally visible and editable in the TUI: the Advanced configuration panel gains a "Child — project scope (.pi/delegate/config.json)" section (child model, thinking, tools; context toggle; project-trust toggle) and the dashboard gains a read-only "Child (project pins)" section (Model / Thinking / Tools / Context / Trust). Pins show `(inherited)`/`(role ceiling)`/`(parent)` when unset.
- Fixed a real persistence bug: `saveProjectConfig` dropped the `child` key silently (not in its known-key set), so project-level child config could never be written through the app. It is now written, with per-field merge semantics.
- New `application.ts` surface: `projectChildConfig(projectRoot)` getter (validated) and `patchProjectChildConfig(projectRoot, field, rawValue)` (merge-per-field; blank clears the field; validated — model/thinking ≤128 chars, tools comma-split identifier-ish, context standard|minimal, trustProject true|false).
- Visual evidence is now mandatory for UI changes (AGENTS.md): one screen capture of a terminal running the extension within pi per new option before acceptance. Evidence for this release lives in `.planning/evidence/capture/` (gitignored).

## [0.10.0]

- Standard project context for children: default child args no longer pass `--no-skills`/`--no-prompt-templates`/`--no-themes` (only `child.context: "minimal"` re-disables them). Children now see the same skills, prompt templates and themes as the main session.
- Project-level child config: `.pi/delegate/config.json` accepts a validated `child` object (`model`, `thinking`, `tools`, `trustProject`, `context`). Resolution is per-invocation > project > parent. The resolved config is persisted in the receipt (`childConfig`) and shown in `/delegate doctor`/`inspect`/`status`.
- Interactive TUI for every running child (foreground + background): the foreground panel accepts follow-up messages (enter), cancel (x / esc x2) and shows the child's live provider/model/effort from a cached `get_state` RPC response (fallback to the pinned display, labeled).
- Better parent guidance: foreground-vs-background decision table in the tool description and promptGuidelines, README, and role prompts.
- Every middle-of-run informational message (delegate question/note/handoff, background progress/result) renders through a shared event-card component instead of bare text.

## [0.9.0]

- Security: strict `toolCallId` allowlist in `ask.ts` (read + write paths) — path traversal refused, fails closed.
- Security: strict env allowlist for child spawns (`buildChildEnv`) — parent environment (secrets) no longer inherited.
- Correctness: removed `.unref()` from safety timers in `runner.ts` (hard/inactivity/handoff grace/enforce/kill escalation/handoff settle); only the periodic progress heartbeat stays unref'd. Header contract updated.
- Robustness: `run-store.ts` silent catches now emit a debug-gated diagnostic (never throws).
- Robustness: nested `progressReports` and `askParent` config validated field-by-field with diagnostics; `PI_DELEGATE_ASK_DIR` validated (absolute, stays inside agent dir, created 0700) and timeout/max clamped.
- Housekeeping: removed stray root `dbg3.mts`; README security notes; AGENTS.md stale line ref fixed.

## [0.8.0]

- Move the runtime code to `extensions/`. The pi entry is `./extensions/index.ts`.
- Import the shared UI parts from `@maheidem/pi-panel-kit`. The local copies are gone.
- Export `CONFIG_PATH` from `extensions/config.ts`. `/delegate paths` prints it.
- Use the canonical test runner and tarball test of the kit.
- Export `COMMAND_NAME` from `extensions/metadata.ts`. The command name stays `delegate`.
- Align `package.json` with the standard: every peer is `*`, the dev host packages match pi 1.6.1, `engines.node` is `>=18`.
- Stop tracking `.planning/`. The files stay on disk, ignored.
