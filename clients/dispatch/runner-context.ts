import * as path from "node:path";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { diskPathForSyscall, ownDiskPath, toolBaseDir } from "../path-types.js";
import {
	isAbsoluteFilePath,
	normalizeHostToolPath,
	normalizeMapKey,
	relativeInside,
	resolveUnfolded,
	toPosix,
} from "../path-utils.js";
import type { DispatchContext } from "./types.js";

/**
 * The file `filePath` names, as a map key. A relative name belongs to `folder`,
 * the one its reporter ran in: no other folder is searched and the disk is not
 * asked (#6375).
 */
export function resolveRunnerPath(folder: string, filePath: string): string {
	// #4576: a host spelling (`~/x`, `file://…`) is normalized once at entry.
	const named = normalizeHostToolPath(filePath);
	// #4689: no `..` is folded here; after a linked folder it names another file.
	return normalizeMapKey(
		diskPathForSyscall(ownDiskPath(toolBaseDir(folder), named)),
	);
}

export function toRunnerDisplayPath(cwd: string, filePath: string): string {
	const cwdKey = normalizeMapKey(resolveUnfolded(cwd));
	const fileKey = resolveRunnerPath(cwd, filePath);
	return relativeInside(cwdKey, fileKey) || fileKey;
}

function looksLikeDiagnosticCodePath(value: string): boolean {
	if (!value) return false;
	const text = value.trim();
	if (!text) return false;
	const base = path.basename(toPosix(text));
	if (/^lsp:\d+(?::\d+)?$/i.test(text) || /^lsp:\d+(?::\d+)?$/i.test(base)) {
		return true;
	}
	if (/^similarity[-:]/i.test(text) || /^similarity[-:]/i.test(base)) {
		return true;
	}
	if (
		/^[a-z-]+:\d+(?::\d+)?$/i.test(text) ||
		/^[a-z-]+:\d+(?::\d+)?$/i.test(base)
	) {
		return true;
	}
	return false;
}

export function normalizeDiagnosticFilePath(
	ctx: DispatchContext,
	rawPath?: string,
): string {
	if (typeof rawPath === "string" && looksLikeDiagnosticCodePath(rawPath)) {
		ctx.log(
			`runner path normalization: ignored diagnostic code-like path '${rawPath}', using current file`,
		);
		return resolveRunnerPath(ctx.cwd, ctx.filePath);
	}

	return resolveRunnerPath(ctx.cwd, rawPath || ctx.filePath);
}

/**
 * A relative diagnostic path is read from the session folder, which need not be
 * the one its runner's tool ran in (#6375). One record per runner and session.
 * The edited file's own spelling is not the runner's doing.
 */
export function noteRelativeRunnerPaths(
	editedPath: string,
	runnerId: string,
	diagnostics: readonly { filePath?: string }[],
): void {
	for (const { filePath } of diagnostics) {
		if (!filePath || filePath === editedPath) continue;
		if (isAbsoluteFilePath(normalizeHostToolPath(filePath))) continue;
		recordDegradationOnce({
			kind: "runner-relative-path",
			subject: runnerId,
			reason: `${runnerId} reported the relative path ${filePath}, read from the session folder`,
		});
	}
}
