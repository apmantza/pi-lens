/**
 * Go Client for pi-lens
 *
 * Provides Go type checking and linting via gopls and go vet.
 *
 * Requires: gopls (go install golang.org/x/tools/gopls@latest)
 * Docs: https://pkg.go.dev/golang.org/x/tools/gopls
 */

import { createSubsystemLogger } from "./extension-log.js";
import * as path from "node:path";
import { pathsEqual, relativeInside } from "./path-utils.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import {
	type ToolchainAvailability,
	createToolchainAvailability,
} from "./dispatch/runners/utils/toolchain-availability.js";

// --- Common install paths ---

const GO_WINDOWS_PATHS = [
	"C:\\Program Files\\Go\\bin\\go.exe",
	"C:\\Go\\bin\\go.exe",
	"go.exe", // PATH
];

/** Budget for the PATH candidate's `go version` probe, ms. */
const PROBE_TIMEOUT_MS = 3_000;

const GO_UNIX_PATHS = [
	"/usr/local/go/bin/go",
	"/usr/bin/go",
	"go", // PATH
];

// --- The package a Go tool is given ---

/**
 * The argument that names `filePath`'s package to a Go tool run from the module
 * root (#263, #6775). A Go tool given one file compiles it alone, so symbols of
 * its sibling files read as `undefined:`. `undefined` for a file outside
 * `root`, which no `./` argument names.
 */
export function goPackageArg(
	root: string,
	filePath: string,
): string | undefined {
	const relative = relativeInside(root, filePath);
	if (relative === undefined) return undefined;
	const slash = relative.lastIndexOf("/");
	return slash < 0 ? "." : `./${relative.slice(0, slash)}`;
}

/** The `go list` fields that name the files a build of a package loads. */
const GO_LIST_FILES = [
	"GoFiles",
	"CgoFiles",
	"TestGoFiles",
	"XTestGoFiles",
] as const;

type GoListed = { Error?: unknown } & Partial<
	Record<(typeof GO_LIST_FILES)[number], string[]>
>;

/** One package's `go list -json`; no report, or a load error, names no file. */
function loadedFiles(stdout: string): string[] {
	try {
		const listed = JSON.parse(stdout) as GoListed;
		if (listed.Error) return [];
		return GO_LIST_FILES.flatMap((field) => listed[field] ?? []);
	} catch {
		// none: an unreadable answer is the file alone, which its run reports.
		return [];
	}
}

/**
 * What a lint of `filePath` is given: its package's argument, or the file
 * itself (#6775). The package needs positive evidence: `go list`, with the
 * build tags the linter uses, names the file among the files it loads. No tags
 * (`undefined`: unknown), no go, a failed or cut `go list`, and a directory no
 * argument can name (`Error` in the answer) all answer the file.
 */
export async function goLintTarget(
	root: string,
	filePath: string,
	buildTags: readonly string[] | undefined,
	deadlineAt: number,
): Promise<string> {
	const pkg = goPackageArg(root, filePath);
	if (pkg === undefined || buildTags === undefined) return filePath;
	const goExe = await goClient.findGoPathAsync();
	if (!goExe) return filePath;
	const tags = buildTags.length > 0 ? ["-tags", buildTags.join(",")] : [];
	const fields = ["Error", ...GO_LIST_FILES].join(",");
	const listed = await safeSpawnAsync(
		goExe,
		["list", "-e", ...tags, "-json=" + fields, pkg],
		{ cwd: root, timeout: 30_000, deadlineAt },
	);
	// A failed or cut run leaves no whole report, so no file is named.
	const loads = loadedFiles(listed.stdout ?? "").some((name) =>
		pathsEqual(path.resolve(root, pkg, name), filePath),
	);
	return loads ? pkg : filePath;
}

// --- Client ---

export class GoClient {
	/**
	 * Availability lifecycle, behind the shared transient-aware latch (#1476).
	 * The PATH candidate is resolved by spawning `go version` with a 3 s budget,
	 * so a host stall could latch "no Go toolchain" for the whole session and
	 * silently disable every Go diagnostic until restart.
	 */
	private readonly availability: ToolchainAvailability;
	private log: (msg: string) => void;

	constructor(verbose = false) {
		this.log = verbose ? createSubsystemLogger("go") : () => {};
		this.availability = createToolchainAvailability({
			tool: "go",
			label: "Go",
			windowsPaths: GO_WINDOWS_PATHS,
			unixPaths: GO_UNIX_PATHS,
			probeArgs: ["version"],
			budgetMs: PROBE_TIMEOUT_MS,
			log: (msg) => this.log(msg),
		});
	}

	/**
	 * Find go executable path (async — probes PATH candidates off the event loop).
	 */
	async findGoPathAsync(): Promise<string | null> {
		return this.availability.findPath();
	}

	/**
	 * Check if Go is installed (cached)
	 */
	async isGoAvailableAsync(): Promise<boolean> {
		return this.availability.isAvailable();
	}

	/**
	 * Check if a file is a Go file
	 */
	isGoFile(filePath: string): boolean {
		return path.extname(filePath).toLowerCase() === ".go";
	}

	/** Forget the memoized go path and latched availability verdict — #2455. */
	resetAvailability(): void {
		this.availability.reset();
	}
}

/**
 * The one `GoClient` this process owns (#2455 fix round 4, F2).
 *
 * `GoClient` is not stateless: it wraps a `createToolchainAvailability` latch
 * whose probe-class "missing" verdict never expires (`isLatchingOutcome`), and
 * `resetGoAvailability` below re-arms exactly ONE such latch. Round 2 shipped
 * with two instances — `dispatch/runners/go-vet.ts` built one for the runner
 * and `bootstrap.ts` built another for `BootstrapClients.goClient`, which is
 * the object `handleSessionStart` reads for its "Active tools" line. The
 * session reset cleared the runner's copy and left the session-start copy
 * latched, so a go toolchain installed between sessions stayed invisible on
 * the surface a user actually sees. One instance, in the module that owns the
 * class, is what makes the reset total; `tests/clients/toolchain-client-singleton.test.ts`
 * holds the line.
 */
export const goClient = new GoClient();

/**
 * Forget `goClient`'s memoized go path and latched availability verdict —
 * #2455. Same #1496/#1535 shape as `resetZizmorTokenAvailability`; wired into
 * `handleSessionStart` beside it (`clients/runtime-session.ts`) so a go
 * toolchain installed mid-process is observed by the next session instead of
 * staying "missing" for the rest of the process's life.
 *
 * This module — not `go-vet.ts` — because the reset must sit beside the single
 * instance it clears (#2455 fix round 4, F2). It was invisible to the
 * session-state sweep before round 2, but not for the reason an earlier draft
 * of this comment gave (#2455 fix round 3, F4): the sweep skips any file
 * exporting no reset at all, so widening the container predicate to "any class
 * declared in `clients/`" could not have surfaced it. Adding this reset is
 * what made the file visible — the fix preceded the detection, and the
 * pair-with-reset blind spot (MISS 3 in `SWEEP_HEURISTIC_LIMITS`) is unchanged.
 */
export function resetGoAvailability(): void {
	goClient.resetAvailability();
}
