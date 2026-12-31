import * as path from "node:path";
import {
	normalizeHostToolPath,
	normalizeMapKey,
	relativeInside,
	resolveUnfolded,
} from "../path-utils.js";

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
		path.isAbsolute(named) ? named : resolveUnfolded(named, folder),
	);
}

export function toRunnerDisplayPath(cwd: string, filePath: string): string {
	const cwdKey = normalizeMapKey(resolveUnfolded(cwd));
	const fileKey = resolveRunnerPath(cwd, filePath);
	return relativeInside(cwdKey, fileKey) || fileKey;
}
