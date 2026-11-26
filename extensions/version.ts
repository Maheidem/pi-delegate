/**
 * delegate — loaded-version provenance (R7).
 *
 * A running Pi session keeps whatever extension code it loaded at startup;
 * newer npm-store installs only apply after /reload. Every result header
 * and /delegate status therefore carries the version actually executing,
 * so "stale copy in this process" is self-evident instead of mysterious.
 *
 * Thin wrapper over `extensionVersion` of @maheidem/pi-panel-kit. The
 * public name and the return string do not change. The package.json path
 * is resolved from THIS module's URL, one level above extensions/.
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { extensionVersion } from "@maheidem/pi-panel-kit";

export function delegateVersion(): string {
	return extensionVersion({
		packageJsonPath: path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"),
	});
}
