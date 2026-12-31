/**
 * Supported pi host floor (#6362). 1.8.0 is the first pi that keeps the entries
 * a `turn_end` handler returns, which carry the findings (#5905).
 *
 * The host release string comes from the host package's own `package.json`,
 * read from disk without importing the host SDK. Importing the SDK costs about
 * 300 ms of module work, which is too much for extension load and must never
 * sit on `session_start`. This module owns the supported floor, the one
 * version parser, the one package-manifest reader, and the process-scoped UI
 * notice latch; the per-session degradation record is re-recorded by the
 * caller from the cached verdict after each session reset.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readProjectJson } from "./json-cache-read.js";
import { realpathOrResolve, walkUpDirs } from "./path-utils.js";
import { getProcessSingleton } from "./process-singletons.js";

export const MIN_SUPPORTED_PI_VERSION = "1.8.0";

const HOST_PACKAGE_NAME = ["@earendil-works", "pi-coding-agent"].join("/");
const HOST_FLOOR_FAMILY = "host-version-floor";
/** Raised with the minimum too: the cell caches a verdict judged against it. */
const HOST_FLOOR_VERSION = 3;

function parse(reported: unknown): [number, number, number, boolean] | null {
	if (typeof reported !== "string") return null;
	const match =
		/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
			reported.trim(),
		);
	if (!match) return null;
	return [
		Number(match[1]),
		Number(match[2]),
		Number(match[3]),
		match[4] !== undefined,
	];
}

type Release = NonNullable<ReturnType<typeof parse>>;

/** SemVer precedence: a prerelease sorts below its release. */
function isBelow(found: Release, floor: Release): boolean {
	return (
		found[0] < floor[0] ||
		(found[0] === floor[0] &&
			(found[1] < floor[1] ||
				(found[1] === floor[1] &&
					(found[2] < floor[2] ||
						(found[2] === floor[2] && found[3] && !floor[3])))))
	);
}

/**
 * Return one version-naming warning when the host is below the floor, else
 * undefined. SemVer 2.0 precedence sorts a prerelease below its release, and
 * the floor is a release, so a prerelease of the same core is below it. An
 * unreadable host release string is not refused here: it would make an unknown
 * host silently degrade, which is the state this floor removes.
 */
export function hostVersionRefusal(reported: unknown): string | undefined {
	const found = parse(reported);
	const floor = parse(MIN_SUPPORTED_PI_VERSION);
	if (!found || !floor) return undefined;
	if (!isBelow(found, floor)) return undefined;
	return `pi-lens requires pi ${MIN_SUPPORTED_PI_VERSION} or newer; found pi ${String(reported)}. An older pi drops the findings pi-lens gives the agent at the end of a turn. Upgrade pi.`;
}

export interface HostVersionFloorNotice {
	refusal?: string;
	unreadable?: string;
}

interface HostVersionFloorState {
	checked: boolean;
	refusal: string | undefined;
	unreadable: string | undefined;
	release: string | undefined;
	delivered: boolean;
}

interface HostPackageVersion {
	version?: string;
	error?: string;
}

/**
 * Ancestor directories of a file path, from nearest to root, that hold a
 * package manifest. The host CLI's own entry (`process.argv[1]`) sits inside
 * its package root in a Node install, and a Bun binary carries its manifest
 * beside `process.execPath`; checking the manifest name keeps a neighbouring
 * project's package from answering for the host.
 */
function manifestDirsForEntry(entryPath: string | undefined): string[] {
	if (!entryPath) return [];
	const dirs: string[] = [];
	for (const dir of walkUpDirs(path.dirname(realpathOrResolve(entryPath)))) {
		if (fs.existsSync(path.join(dir, "package.json"))) dirs.push(dir);
	}
	return dirs;
}

/**
 * Directories that may hold the running host package manifest, in priority
 * order. The host's documented `PI_PACKAGE_DIR` override is handled separately.
 */
function hostPackageCandidates(): string[] {
	const candidates: string[] = [];
	// oxlint-disable-next-line no-restricted-properties -- finds the host's own files, runs nothing
	const execDir = path.dirname(process.execPath);
	if (fs.existsSync(path.join(execDir, "package.json")))
		candidates.push(execDir);
	candidates.push(...manifestDirsForEntry(process.argv[1]));
	const moduleDir = path.dirname(fileURLToPath(import.meta.url));
	for (const dir of walkUpDirs(moduleDir)) {
		if (path.basename(dir) !== "node_modules") {
			const candidate = path.join(
				dir,
				"node_modules",
				"@earendil-works",
				"pi-coding-agent",
			);
			if (fs.existsSync(path.join(candidate, "package.json")))
				candidates.push(candidate);
		}
	}
	return candidates;
}

function readManifestVersion(
	dir: string,
	required: boolean,
): HostPackageVersion | undefined {
	const manifestPath = path.join(dir, "package.json");
	const read = readProjectJson<unknown>(manifestPath);
	if (read.kind === "missing") {
		return required ? { error: "host package manifest not found" } : undefined;
	}
	if (read.kind !== "ok") {
		return required
			? { error: "host package manifest is unreadable" }
			: undefined;
	}
	const parsed = read.value;
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return required
			? { error: "host package manifest is not a JSON object" }
			: undefined;
	}
	const manifest = parsed as { name?: unknown; version?: unknown };
	if (manifest.name !== HOST_PACKAGE_NAME) {
		return required
			? { error: "host package manifest names another package" }
			: undefined;
	}
	if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
		return { error: "host package manifest carries no version" };
	}
	return { version: manifest.version };
}

function readHostVersion(): HostPackageVersion {
	const override = process.env.PI_PACKAGE_DIR;
	if (override) {
		return (
			readManifestVersion(override, true) ?? {
				error: "host package manifest not found",
			}
		);
	}
	for (const dir of hostPackageCandidates()) {
		const read = readManifestVersion(dir, false);
		if (read !== undefined) return read;
	}
	return { error: "host package manifest not found" };
}

function hostVersionFloorState(): HostVersionFloorState {
	return getProcessSingleton(HOST_FLOOR_FAMILY, HOST_FLOOR_VERSION, () => ({
		checked: false,
		refusal: undefined as string | undefined,
		unreadable: undefined as string | undefined,
		release: undefined as string | undefined,
		delivered: false,
	}));
}

/**
 * Read the host version once per process and cache its verdict. Called at
 * extension activation so the manifest read stays off `session_start`.
 */
export function checkHostVersionFloor(): HostVersionFloorNotice {
	const state = hostVersionFloorState();
	if (!state.checked) {
		state.checked = true;
		const read = readHostVersion();
		if (read.error !== undefined) state.unreadable = read.error;
		else if (parse(read.version) === null)
			state.unreadable = "host package manifest version is not a version";
		else {
			state.release = read.version;
			state.refusal = hostVersionRefusal(read.version);
		}
	}
	const notice: HostVersionFloorNotice = {};
	if (state.refusal !== undefined) notice.refusal = state.refusal;
	if (state.unreadable !== undefined) notice.unreadable = state.unreadable;
	return notice;
}

/**
 * Whether the running host is `minimum` or newer. A host whose version cannot
 * be read is not: a feature gated on it stays off.
 */
export function isHostAtLeast(minimum: string): boolean {
	checkHostVersionFloor();
	const found = parse(hostVersionFloorState().release);
	const floor = parse(minimum);
	return found !== null && floor !== null && !isBelow(found, floor);
}

/**
 * Declare that no pi runs this process (the MCP server, its worker, the CLIs),
 * so a pi package installed near pi-lens never answers for a host.
 */
export function declareNoPiHost(): void {
	const state = hostVersionFloorState();
	state.checked = true;
	state.release = undefined;
	state.refusal = undefined;
	state.unreadable = "no pi host runs this process";
}

/**
 * Claim the process's one UI warning for a below-floor host. Returns the
 * refusal text on the first claim and undefined after; the per-session ledger
 * record uses `checkHostVersionFloor`'s cached verdict instead.
 */
export function claimHostVersionFloorWarning(): string | undefined {
	const notice = checkHostVersionFloor();
	const state = hostVersionFloorState();
	if (notice.refusal === undefined || state.delivered) return undefined;
	state.delivered = true;
	return notice.refusal;
}

/** Test-only: reset the process-scoped UI notice latch and cached read. */
export function _resetHostVersionFloorForTests(): void {
	const state = hostVersionFloorState();
	state.checked = false;
	state.refusal = undefined;
	state.unreadable = undefined;
	state.release = undefined;
	state.delivered = false;
}
