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
import { hasKindExtension } from "./file-kinds.js";
import { goPackageFiles } from "./lsp/implicit-scope.js";
import { pathsEqual, relativeInside } from "./path-utils.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import { SEED_COPY_PREFIX } from "./dispatch/pre-edit-seed.js";
import { processCutShort } from "./dispatch/runners/utils/spawn-outcome.js";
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

/** The ones that name what a package's own `.go` files include or embed. */
const GO_LIST_OTHER_FILES = [
	"CFiles",
	"CXXFiles",
	"MFiles",
	"HFiles",
	"FFiles",
	"SFiles",
	"SwigFiles",
	"SwigCXXFiles",
	"SysoFiles",
	"EmbedFiles",
	"TestEmbedFiles",
];

interface GoListed {
	Error?: unknown;
	[files: string]: unknown;
}

const listedFiles = (listed: GoListed, fields: readonly string[]) =>
	fields.flatMap((field) => (listed[field] as string[] | undefined) ?? []);

/** One package's `go list -json`; no readable report names nothing. `undefined`: cut. */
async function goList(
	cwd: string,
	pkg: string,
	fields: readonly string[],
	tags: readonly string[] = [],
	deadlineAt?: number,
): Promise<GoListed | undefined> {
	const goExe = await goClient.findGoPathAsync();
	if (!goExe) return {};
	const args = ["list", "-e", "-json=" + ["Error", ...fields].join(",")];
	if (tags.length > 0) args.push("-tags", tags.join(","));
	const run = await safeSpawnAsync(goExe, [...args, pkg], {
		cwd,
		timeout: 30_000,
		...(deadlineAt !== undefined && { deadlineAt }),
	});
	try {
		return JSON.parse(run.stdout ?? "") as GoListed;
	} catch {
		// none: no file is named, and the caller's own run states the failure.
		return processCutShort(run) ? undefined : {};
	}
}

/** The other `.go` files of the file's directory. */
const goSiblings = (filePath: string) =>
	goPackageFiles(path.dirname(filePath))?.filter(
		(file) => !pathsEqual(file, filePath),
	);

/**
 * The files of its directory a copy of `filePath` needs beside it to be judged
 * as part of its package (#6775): the other `.go` files, and what `go list`
 * says they include or embed. External tests (`package x_test`) come only with
 * one of their own: they import the package on disk, where a name only its
 * tests export is missing, and would break the copy. `undefined`: `go list`
 * was cut, so a missing file could pass for an error of this one.
 */
export async function goFilesBeside(
	filePath: string,
): Promise<string[] | undefined> {
	const dir = path.dirname(filePath);
	const listed = await goList(dir, ".", [
		"XTestEmbedFiles",
		...GO_LIST_FILES,
		...GO_LIST_OTHER_FILES,
	]);
	if (!listed) return undefined;
	const itself = (name: string) =>
		pathsEqual(path.resolve(dir, name), filePath);
	const external = listedFiles(listed, ["XTestGoFiles"]);
	const isExternal = external.some(itself);
	const names = [
		...(goSiblings(filePath) ?? []).map((file) => path.basename(file)),
		...listedFiles(listed, [...GO_LIST_FILES, ...GO_LIST_OTHER_FILES]),
		...(isExternal ? listedFiles(listed, ["XTestEmbedFiles"]) : []),
	];
	return names.filter(
		(name) => !itself(name) && (isExternal || !external.includes(name)),
	);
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
	const listed =
		(await goList(root, pkg, GO_LIST_FILES, buildTags, deadlineAt)) ?? {};
	const loads = listedFiles(listed, GO_LIST_FILES).some((name) =>
		pathsEqual(path.resolve(root, pkg, name), filePath),
	);
	return loads && !listed.Error ? pkg : filePath;
}

const GO_NAME = String.raw`[\p{L}_][\p{L}\p{Decimal_Number}_]*`;
/**
 * A type named without a package, so declared in the file's own: a sibling may
 * add its methods. The compiler's predeclared types take none.
 */
const GO_LOCAL_TYPE = String.raw`\*?(?!(?:any|bool|byte|comparable|complex64|complex128|error|float32|float64|int|int8|int16|int32|int64|map|rune|string|uint|uint8|uint16|uint32|uint64|uintptr)\b)${GO_NAME}(?:\[.*\])?`;

/** go/types' own wording (go 1.27) for a name or method it does not find. */
const GO_UNSEEN = [
	`^undefined: ${GO_NAME}$`,
	String.raw`^\S.* undefined \(type ${GO_LOCAL_TYPE} has no (?:field or )?method `,
	String.raw`(?:^|: |\n\t)${GO_LOCAL_TYPE} does not (?:implement|satisfy) .*\(missing method `,
	String.raw`^impossible type .* cannot have dynamic type ${GO_LOCAL_TYPE} \(missing method `,
].map((form) => new RegExp(form, "su"));
/** In a test file: a name the tested package may export from another test. */
const GO_TESTED_NAME = new RegExp(
	String.raw`^undefined: ${GO_NAME}\.${GO_NAME}$`,
	"u",
);
/** A file only the given bytes embed, so the list for the copy missed it. */
const GO_NOT_EMBEDDED = /^pattern .*: no matching files found$/;

/**
 * Whether a compile error of `filePath` may only say what its run did not see
 * (#6775). A file built `alone` lacks its siblings, so any name or method they
 * could declare; a copy of given bytes, in the folder made for it,
 * lacks the test-only names of the package on disk and a newly embedded file.
 * Any wording not listed is the file's own error, so an unknown one is
 * reported.
 */
export function goErrorUnjudged(
	message: string,
	filePath: string,
	alone: boolean,
): boolean {
	const folder = path.basename(path.dirname(filePath));
	const copied = folder.startsWith(`.${SEED_COPY_PREFIX}`);
	if (copied && GO_NOT_EMBEDDED.test(message)) return true;
	const forms = [
		...(alone ? GO_UNSEEN : []),
		...(filePath.endsWith("_test.go") && (alone || copied)
			? [GO_TESTED_NAME]
			: []),
	];
	return (
		forms.some((form) => form.test(message)) &&
		goSiblings(filePath)?.length !== 0
	);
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
		return hasKindExtension(filePath, "go");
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
