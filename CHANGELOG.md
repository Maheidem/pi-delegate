# Changelog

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
