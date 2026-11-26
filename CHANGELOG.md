# Changelog

## [Unreleased]

- Move the runtime code to `extensions/`. The pi entry is `./extensions/index.ts`.
- Import the shared UI parts from `@maheidem/pi-panel-kit`. The local copies are gone.
- Export `CONFIG_PATH` from `extensions/config.ts`. `/delegate paths` prints it.
- Use the canonical test runner and tarball test of the kit.
- Export `COMMAND_NAME` from `extensions/metadata.ts`. The command name stays `delegate`.
- Align `package.json` with the standard: every peer is `*`, the dev host packages match pi 1.6.1, `engines.node` is `>=18`.
- Stop tracking `.planning/`. The files stay on disk, ignored.
