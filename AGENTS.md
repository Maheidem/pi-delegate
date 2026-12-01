# AGENTS.md — @maheidem/pi-delegate

This repo is the pi extension "delegate". Its command is `/delegate` (see `extensions/metadata.ts`).
It follows the pi extension standard of the `pi-extension-builder` skill.

## Rules for a change

- Keep `extensions/index.ts` as the only pi adapter. Put behaviour in `extensions/application.ts` and the Pi-free domain modules.
- Import UI parts from `@maheidem/pi-panel-kit`. Do not copy kit files into `extensions/ui/`. `extensions/ui/running-view.ts` and `extensions/ui/peek-view.ts` are delegate screens and stay here.
- Get the config path from `getAgentDir()`. Export it as `CONFIG_PATH` from `extensions/config.ts`. `PI_DELEGATE_AGENT_DIR` is a test override of the agent dir. Keep it.
- Keep the command name, the 6 tool names (`delegate`, `delegate_status`, `delegate_send`, `delegate_answer`, and the child tools `handoff`, `ask_parent`) and their parameters.
- Keep the role prompts in `roles/`. `extensions/roles.ts` reads them one level above `extensions/`.
- Put all tests in `tests/`. `npm test` runs `tests/run.mjs` and never starts a live pi. `npm run test:e2e` (`tests/e2e.mjs`) starts real pi sessions and makes model calls.
- Keep `.planning/` out of git.
- Visual evidence is mandatory. Any change that adds or alters a TUI/UI option must be
  backed by a screen capture of a terminal running the extension within pi — one capture
  per new option — before it is accepted. `npm test` or green output is not evidence.
  - Capture into `.planning/evidence/capture/shots/` (gitignored) while working: the `.ans`
    beside each PNG, and a `README.md` manifest one level up (what changed, how it was
    captured, what each shot proves, bugs found, caveats). Copy the `.ans` files too — they
    are the text layer the release check runs on.
  - Durable layer: the shots are attached to the version's **GitHub release** (step 6
    below). The repo is public. Capture in a sandbox (temp `PI_DELEGATE_AGENT_DIR`, temp
    project), never the live config. The repo checkout path and the pi install path are
    expected in shots and are fine; a credential or a private address is not.
  - Before uploading, run the release check and treat an empty result set as a failure:
    `ls shots/*.ans >/dev/null && ! grep -lE 'npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|192\.168\.[0-9]+\.[0-9]+|10\.0\.0\.[0-9]+' shots/*.ans`
    — it fails when the `.ans` files are missing or when a shot holds a token, an API key,
    or a private IP. Do not upload on failure; recapture.

## Release steps

1. Run `npm run typecheck` and `npm test`.
2. Run `npm version <minor|patch> --no-git-tag-version` and add a `## [x.y.z]` section to `CHANGELOG.md`.
3. Commit, then tag `vX.Y.Z`.
4. After the owner explicitly says to release, commit, push, and run `npm publish` (including the OTP step — the owner provides or approves the OTP).
5. After the publish succeeds, run `pi install npm:@maheidem/pi-delegate@<x.y.z>` and check the version of the store copy.
6. Create the GitHub release with the visual evidence attached:
   `gh release create vX.Y.Z --title "vX.Y.Z" --notes-file <changelog section> .planning/evidence/capture/shots/*.png`
   (the repo is public — run the home-path / local-IP check from "Rules for a change" first).
   Releases exist from v0.14.0 on; older tags are intentionally left without one.

## Domain facts

- pi runs the store copy of the package, not this checkout. Check the version with `grep '"version"' ~/.pi/agent/npm/node_modules/@maheidem/pi-delegate/package.json`. Do not trust the `node_modules` of another project: a stale `github:` dependency once left a 0.1.0 copy there (removed 2026-09-03).
- After an install, run `/reload` in each affected session. `/delegate status` shows the version that runs.
- The run store (`<agent dir>/delegate/runs/`) deletes the oldest terminal receipts at startup (default `maxRuns: 50`). Old evidence can disappear between turns.
  - The session JSONL is the durable layer. The delegate tool results in the session can rebuild a receipt (see the `pi-session-forensics` skill). A one-off repair records a `curationNote` on the receipt.
- `npm run test:e2e` needs a working default model (local oMLX). `E2E_SCENARIOS=D,F` selects a subset.
  - The harness removes `npm:@maheidem/pi-delegate` from its isolated copy of the agent settings. Thus the source under test is the only delegate copy that loads.
  - The harness copies the package, with `node_modules/@maheidem/pi-panel-kit`, into a temporary workspace.
- The `model` field of a delegate receipt is NOT proof of the child model. `extensions/run-store.ts:106` stores `model: request.parentModel` always. A pinned child still records the PARENT model (`mac-m3/qwen3.8-flash@adaptive` appeared while the children ran `local-mac/Qwen3.8-27B`).
  - Use `lsof -nP -a -p <pid> -i` for the truth. The oMLX peer shows local (`127.0.0.1:8123` = Qwen3.8-27B) or remote (`10.0.0.2:8123` = qwen3.8-flash).
  - macOS `lsof` needs `-a` to AND `-p` with `-i`. It does not show the argv of a child.
