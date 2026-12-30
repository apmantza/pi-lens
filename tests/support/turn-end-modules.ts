import * as path from "node:path";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
} from "./sweep-kit.js";

/**
 * Every turn-end module under `clients/turn-end/`, repo-relative, read from
 * disk. A source guard over the turn end takes its files from here, so code
 * that moves into a new module stays in its view (#6758).
 */
export function turnEndModules(repoRoot: string): string[] {
	const files = listSourceFiles(path.join(repoRoot, "clients/turn-end"), {
		skipTests: true,
	});
	assertNonEmptyScan("turn-end modules", files.length, 6);
	return files.map((file) => relativePosix(repoRoot, file)).sort();
}
