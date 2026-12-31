/**
 * Paths a tool reports, typed (#6375). Each type is a plain string at run time
 * and an opaque interface to `tsc`, so a raw string, a key and a folder cannot
 * stand in for one another. Every function delegates to the owner in
 * `path-utils.ts`; the casts here are the only producers.
 */
import * as path from "node:path";
import { isUncPath, normalizeMapKey, resolveUnfolded } from "./path-utils.js";

declare const pathKeyBrand: unique symbol;
declare const baseDirBrand: unique symbol;
declare const diskPathBrand: unique symbol;

/** Identity for Map/Set keys and `===`. */
export interface PathKey {
	readonly [pathKeyBrand]: true;
}

/** The folder a tool resolves its relative paths against, spelled as given. */
export interface BaseDir {
	readonly [baseDirBrand]: true;
}

/** A native path for a syscall or a diagnostic. */
export interface DiskPath {
	readonly [diskPathBrand]: true;
}

export type ResolveResult =
	| { readonly ok: true; readonly disk: DiskPath }
	| { readonly ok: false; readonly reason: "unc" };

export function toolBaseDir(folder: string): BaseDir {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return folder as unknown as BaseDir;
}

/**
 * The file `reported` names from `base`. A network path from a local folder is
 * refused before any filesystem call: opening it would contact the host it
 * names. A tool whose own folder is on a share names its files that way.
 */
export function resolveReported(
	base: BaseDir,
	reported: string,
): ResolveResult {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	const folder = base as unknown as string;
	if (isUncPath(reported) && !isUncPath(folder))
		return { ok: false, reason: "unc" };
	const disk = path.isAbsolute(reported)
		? reported
		: resolveUnfolded(reported, folder);
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return { ok: true, disk: disk as unknown as DiskPath };
}

export function diskPathForSyscall(disk: DiskPath): string {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return disk as unknown as string;
}

export function pathKeyOf(disk: DiskPath): PathKey {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return normalizeMapKey(diskPathForSyscall(disk)) as unknown as PathKey;
}
