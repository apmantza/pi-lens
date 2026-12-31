/**
 * The one owner of "this diagnostics check must not write" (#5310).
 *
 * Every linter that can fix answers in {@link READ_ONLY_CHECK_ROWS}: a project
 * setting must never turn a diagnostics-only runner into a fixer. The table is
 * keyed by `AutofixToolName`, so a new fixing tool does not compile until it
 * states how its check stays read-only.
 *
 * Rows:
 * - `flags`: command-line arguments that outrank the project config. The
 *   runner keeps its own spawn, budget and output cap; this module only
 *   returns the command and arguments with the flags placed.
 * - `stdin`: the tool reads the target's bytes from stdin under its own path
 *   (`--stdin <path>`), so a project fix setting rewrites its in-memory copy
 *   and never the file. This module returns the command, arguments and input;
 *   the runner passes the input to its spawn.
 * - `child`: a package-owned child process (config/read-only-check/run.mjs)
 *   runs the tool's own API with fixing forced off. The package is located
 *   beside the resolved command, else pi-lens's managed copy when already
 *   installed (the installer's store-only lookup; it never starts an install).
 *   A candidate entry the command admission refuses is dropped before the
 *   managed fallback. When neither has an admitted package the check is
 *   `not-checked`, which the runner maps to a stated skip, never a clean result
 *   and never the plain command. Call {@link readOnlyChildInvocation} for these
 *   rows; {@link readOnlyCheckInvocation} handles every other row.
 * - `cannot`: no project setting makes the check write; the reason names the
 *   documentation or probe.
 */
import { NO_NODE_MESSAGE, nodeProgram } from "../../../node-runtime.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { readBoundedFileAsync } from "../../../bounded-file-read.js";
import {
	findCommandOnPath,
	findExactCommandOnPath,
} from "../../../command-path.js";
import { getToolPath } from "../../../installer/index.js";
import { readProjectJson } from "../../../json-cache-read.js";
import { resolvePackagePath } from "../../../package-root.js";
import { realpathOrResolve, walkUpDirs } from "../../../path-utils.js";
import {
	isRefusedCommandPath,
	recordProjectCommandRefusal,
} from "../../../session-repository.js";
import type { AutofixToolName } from "../../../tool-policy.js";

export type ReadOnlyCheckRow =
	| {
			mode: "flags";
			/** Arguments that beat the project's own fix setting. */
			flags: string[];
			/** `after-subcommand` keeps `run`/`check` first; `append` adds after args. */
			placement: "after-subcommand" | "append";
			evidence: string;
	  }
	| {
			mode: "stdin";
			evidence: string;
	  }
	| {
			mode: "child";
			/** The package whose API runs with fixing forced off. */
			packageName: string;
			/** Installer registry id used for the managed-copy store lookup. */
			installerId: string;
			evidence: string;
	  }
	| {
			mode: "cannot";
			reason: string;
	  };

/**
 * One row per fixing tool. `flags` rows carry arguments probed against the real
 * binary or its documented option parser; `cannot` rows name the docs or probe
 * that shows the tool has no config key for fixing.
 */
export const READ_ONLY_CHECK_ROWS = {
	biome: {
		mode: "cannot",
		reason:
			"biome lint writes only with --write/--fix; biome.json rejects fix as an unknown key (biome 2.6.11 probe)",
	},
	eslint: {
		mode: "cannot",
		reason:
			"ESLint fixes only with --fix; .eslintrc rejects fix as an unexpected top-level property (eslint 6.4.0 probe)",
	},
	ruff: {
		mode: "flags",
		flags: ["--no-fix", "--no-fix-only"],
		placement: "after-subcommand",
		evidence:
			"ruff 0.17.3 probe: a config with fix = true / fix-only = true writes without these flags (#5119)",
	},
	stylelint: {
		mode: "child",
		packageName: "stylelint",
		installerId: "stylelint",
		evidence:
			"stylelint 13.13.1/15.11.0/16.23.1 and 18.3.0 probes: 15+ config fix: true is beaten by resolveConfig + lint(config fix:false); 13 has no resolveConfig and lint without override matches the CLI; clean, findings, syntax-error and missing-config findings and exit codes match",
	},
	sqlfluff: {
		mode: "cannot",
		reason:
			"sqlfluff lint never writes; fixes are the separate `sqlfluff fix` command (sqlfluff 4.6.0 probe; CLI docs)",
	},
	rubocop: {
		mode: "stdin",
		evidence:
			"RuboCop 1.70.0 and 1.93.0 probes: --stdin <path> with the bytes on stdin keeps the file unchanged and reports findings under .rubocop -A; 1.70.0 rejects --diff, so stdin replaces it. Lint/ScriptPermission is not checked by the diagnostics pass (RuboCop skips it under --stdin)",
	},
	ktlint: {
		mode: "cannot",
		reason:
			"ktlint 1.8.0 probe: plain run left Bad.kt unchanged and reported op-spacing; only --format rewrote it; .editorconfig has no format toggle",
	},
	ktfmt: {
		mode: "cannot",
		reason:
			"ktfmt has no check mode: it formats in place when the formatter stage invokes it, and no diagnostics runner runs it (Main.kt/ParsedArgs.kt)",
	},
	"rust-clippy": {
		mode: "cannot",
		reason:
			"clippy 0.1.100 (Rust 1.100.1) probe: clippy.toml rejects fix = true as an unknown field; plain cargo clippy left src/main.rs unchanged, only --fix rewrote it",
	},
	"dart-analyze": {
		mode: "cannot",
		reason:
			"dart analyze 3.14.5 probe: left bad.dart unchanged and reported invalid_assignment and avoid_print; fixes are the separate `dart fix --apply` command (dart.dev/tools/dart-fix)",
	},
	"golangci-lint": {
		mode: "flags",
		flags: ["--fix=false"],
		placement: "after-subcommand",
		evidence:
			"golangci-lint 1.64.8 and 2.14.0 probes: issues.fix: true with gofmt rewrote main.go without --fix=false; with --fix=false bytes stayed unchanged and the gofmt finding was reported",
	},
	detekt: {
		mode: "cannot",
		reason:
			"detekt 1.23.8 probe with the formatting plugin: NoTrailingSpaces autoCorrect: true left Bad.kt unchanged without --auto-correct; only --auto-correct rewrote it (config cannot enable it)",
	},
	markdownlint: {
		mode: "child",
		packageName: "markdownlint-cli2",
		installerId: "markdownlint",
		evidence:
			"markdownlint-cli2 0.24.2: main({optionsOverride:{fix:false}}) keeps bytes and findings under config fix: true (#5119 probe)",
	},
	oxlint: {
		mode: "cannot",
		reason:
			"oxlint fixes only with --fix/--fix-suggestions; .oxlintrc.json rejects fix as an unknown field (oxlint 1.97.0 probe)",
	},
} as const satisfies Record<AutofixToolName, ReadOnlyCheckRow>;
interface ReadOnlyBaseRequest<K extends AutofixToolName> {
	tool: K;
	command: string;
	cwd: string;
	args: string[];
}

type ReadOnlyNonChildTool = Exclude<AutofixToolName, ReadOnlyChildTool>;

/** Request for a `flags`, `stdin` or `cannot` row; `stdin` requires the file. */
export type ReadOnlyCheckRequest = {
	[K in ReadOnlyNonChildTool]: ReadOnlyBaseRequest<K> &
		((typeof READ_ONLY_CHECK_ROWS)[K]["mode"] extends "stdin"
			? { filePath: string }
			: { filePath?: string });
}[ReadOnlyNonChildTool];

/** Request for a `child` row. */
export type ReadOnlyChildRequest = ReadOnlyBaseRequest<ReadOnlyChildTool>;

export type ReadOnlyCheckResult =
	| { kind: "spawn"; command: string; args: string[]; input?: Buffer }
	| {
			kind: "not-checked";
			reason: string;
			skipReason: "read-only-check-unavailable" | "runtime-missing";
	  };

/** The package entry to import, or null when no candidate names `packageName`. */
function packageEntryAt(dir: string, packageName: string): string | null {
	try {
		const read = readProjectJson<{
			name?: unknown;
			exports?: unknown;
			main?: unknown;
			module?: unknown;
		}>(path.join(dir, "package.json"));
		if (read.kind !== "ok") return null;
		const manifest = read.value;
		if (manifest.name !== packageName) return null;
		const entryPath = resolvePackageEntry(dir, manifest);
		if (!entryPath) return null;
		if (fs.statSync(entryPath).isFile()) return entryPath;
	} catch {
		// none: a directory with no readable manifest or entry is not the package
	}
	return null;
}

/**
 * Resolve the package's importable entry from `exports` (string or condition
 * map), falling back to `main` / `module`. Handles both markdownlint-cli2's
 * string export and stylelint's `{ types, default }` condition.
 */
function resolvePackageEntry(
	dir: string,
	manifest: { exports?: unknown; main?: unknown; module?: unknown },
): string | null {
	let root: unknown = manifest.exports;
	if (root !== undefined) {
		for (let depth = 0; depth < 4; depth += 1) {
			if (root === undefined || root === null) break;
			if (typeof root === "string") return path.resolve(dir, root);
			if (typeof root !== "object" || Array.isArray(root)) break;
			const map = root as Record<string, unknown>;
			const next =
				map["."] ??
				map.default ??
				map.import ??
				map.require ??
				map.node ??
				undefined;
			if (next === undefined && depth === 0 && !("." in map)) {
				// `exports` is itself a condition map (`{ import, require }`).
				root = map;
				continue;
			}
			root = next;
		}
	}
	if (typeof manifest.main === "string")
		return path.resolve(dir, manifest.main);
	if (typeof manifest.module === "string")
		return path.resolve(dir, manifest.module);
	return null;
}

/** Candidate package roots beside a command path, including its link target. */
function packageDirsBeside(commandPath: string, packageName: string): string[] {
	const shimDir = path.dirname(commandPath);
	const dirs = [
		path.join(shimDir, "..", packageName),
		path.join(shimDir, "node_modules", packageName),
	];
	let depth = 0;
	for (const dir of walkUpDirs(path.dirname(realpathOrResolve(commandPath)))) {
		dirs.push(dir);
		depth += 1;
		if (depth >= 5) break;
	}
	return dirs;
}

/**
 * Locate a child-row package: beside the resolved command, else pi-lens's
 * managed copy when already installed. No install, no PATH search beyond the
 * command resolution the runner already made.
 */
async function locateChildPackage(
	command: string,
	packageName: string,
	installerId: string,
): Promise<string | null> {
	const commandPaths: string[] = [];
	const resolved = /[\\/]/.test(command)
		? command
		: findCommandOnPath(command, process.platform === "win32");
	if (resolved) commandPaths.push(resolved);
	if (process.platform === "win32" && !/[\\/]/.test(command)) {
		const anchor = findExactCommandOnPath(command);
		if (anchor && anchor !== resolved) commandPaths.push(anchor);
	}
	const admittedEntry = (commandPath: string): string | null => {
		for (const dir of packageDirsBeside(commandPath, packageName)) {
			const entry = packageEntryAt(dir, packageName);
			if (!entry) continue;
			if (isRefusedCommandPath(entry)) {
				recordProjectCommandRefusal(entry);
				continue;
			}
			return entry;
		}
		return null;
	};
	for (const commandPath of commandPaths) {
		const entry = admittedEntry(commandPath);
		if (entry) return entry;
	}
	const managed = await getToolPath(installerId, { storeOnly: true });
	if (managed) return admittedEntry(managed);
	return null;
}

/** The command line for a `flags` row, with subcommand placement kept. */
function withFlags(
	args: readonly string[],
	row: Extract<ReadOnlyCheckRow, { mode: "flags" }>,
): string[] {
	if (row.placement === "append") return [...args, ...row.flags];
	// `after-subcommand` keeps `run [--fix=false]` / `check [--no-fix]` valid.
	return args.length > 0
		? [args[0] as string, ...row.flags, ...args.slice(1)]
		: [...row.flags];
}

export type ReadOnlySpawn = Extract<ReadOnlyCheckResult, { kind: "spawn" }>;
export type ReadOnlyNotChecked = Extract<
	ReadOnlyCheckResult,
	{ kind: "not-checked" }
>;

/** Tools whose row is `child`, so their callers must handle `not-checked`. */
export type ReadOnlyChildTool = {
	[
		K in AutofixToolName
	]: (typeof READ_ONLY_CHECK_ROWS)[K]["mode"] extends "child" ? K : never;
}[AutofixToolName];

/**
 * Return what to spawn for a read-only diagnostics check of a `flags`, `stdin`
 * or `cannot` row. A `child` row must call {@link readOnlyChildInvocation}.
 */
export async function readOnlyCheckInvocation(
	request: ReadOnlyCheckRequest,
): Promise<ReadOnlySpawn> {
	const row = READ_ONLY_CHECK_ROWS[request.tool];
	if (row.mode === "cannot") {
		return { kind: "spawn", command: request.command, args: request.args };
	}
	if (row.mode === "flags") {
		return {
			kind: "spawn",
			command: request.command,
			args: withFlags(request.args, row),
		};
	}
	if (!request.filePath) {
		throw new Error(`read-only check for ${request.tool} needs filePath`);
	}
	const read = await readBoundedFileAsync(
		path.resolve(request.cwd, request.filePath),
	);
	if (read.kind !== "ok") throw read.error;
	return {
		kind: "spawn",
		command: request.command,
		args: [...request.args, "--stdin", request.filePath],
		// The bytes, not the text: a source may declare another encoding.
		input: read.bytes,
	};
}

/**
 * Return what to spawn for a read-only diagnostics check of a `child` row, or
 * `not-checked` when its package is unavailable.
 */
export async function readOnlyChildInvocation(
	request: ReadOnlyChildRequest,
): Promise<ReadOnlySpawn | ReadOnlyNotChecked> {
	const row = READ_ONLY_CHECK_ROWS[request.tool];
	const entry = await locateChildPackage(
		request.command,
		row.packageName,
		row.installerId,
	);
	if (!entry) {
		return {
			kind: "not-checked",
			skipReason: "read-only-check-unavailable",
			reason: `no ${row.packageName} package sits beside ${request.command} or in the managed tools tree`,
		};
	}
	const node = nodeProgram(request.cwd);
	if (node === undefined) {
		return {
			kind: "not-checked",
			skipReason: "runtime-missing",
			reason: NO_NODE_MESSAGE,
		};
	}
	return {
		kind: "spawn",
		command: node,
		args: [
			resolvePackagePath(import.meta.url, "config/read-only-check/run.mjs"),
			request.tool,
			entry,
			request.cwd,
			...request.args,
		],
	};
}
