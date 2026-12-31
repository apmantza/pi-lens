import * as path from "node:path";
import {
	normalizeHostToolPath,
	normalizeMapKey,
	relativeInside,
} from "../path-utils.js";

/**
 * The file `filePath` names, as a map key. A relative name belongs to `folder`,
 * the one its reporter ran in: no other folder is searched and the disk is not
 * asked (#6375).
 */
export function resolveRunnerPath(folder: string, filePath: string): string {
	// #4576: a host spelling (`~/x`, `file://…`) is normalized once at entry.
	const named = normalizeHostToolPath(filePath);
	// #4689: an absolute spelling goes to `normalizeMapKey` as it is.
	// `path.resolve` folds a `..` after a directory link lexically, where the
	// kernel opens the link target's parent.
	return normalizeMapKey(
		path.isAbsolute(named) ? named : path.resolve(folder, named),
	);
}

export function toRunnerDisplayPath(cwd: string, filePath: string): string {
	const cwdKey = normalizeMapKey(path.resolve(cwd));
	const fileKey = resolveRunnerPath(cwd, filePath);
	return relativeInside(cwdKey, fileKey) || fileKey;
}
