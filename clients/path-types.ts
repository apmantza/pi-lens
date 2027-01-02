/**
 * Paths a tool reports, typed (#6375). Each type is a plain string at run time
 * and an opaque interface to `tsc`, so a raw string, a key and a folder cannot
 * stand in for one another. Every function delegates to the owner in
 * `path-utils.ts`; the casts here are the only producers.
 */
import * as path from "node:path";
import {
	decodeFileUri,
	isUncPath,
	normalizeMapKey,
	resolveUnfolded,
	toDisplayPath,
	toProjectRelativePath,
	uriKey,
} from "./path-utils.js";

declare const pathKeyBrand: unique symbol;
declare const baseDirBrand: unique symbol;
declare const diskPathBrand: unique symbol;
declare const shownPathBrand: unique symbol;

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

/** A path as a person or an agent reads it: text, not a key or a file to open. */
export interface ShownPath {
	readonly [shownPathBrand]: true;
	toString(): string;
}

export type ResolveResult =
	| { readonly ok: true; readonly disk: DiskPath }
	| { readonly ok: false };

/**
 * The file a server's address names, as it spells it: the one to open, show or
 * send back. Text that is not a file URI is returned as it is.
 */
export function diskPathOfUri(uri: string): DiskPath {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return (decodeFileUri(uri) ?? uri) as unknown as DiskPath;
}

/** `uriKey` typed, for a map that holds only keys. */
export function keyOfUri(uri: string): PathKey {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return uriKey(uri) as unknown as PathKey;
}

export function toolBaseDir(folder: string): BaseDir {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return folder as unknown as BaseDir;
}

const isNetworkPath = (spelled: string) =>
	// `\\?\C:\` is a local drive in device spelling.
	isUncPath(spelled) && !/^[\\/]{2}\?[\\/][A-Za-z]:/.test(spelled);

/** Windows also gives a rooted path with no drive the folder's drive. */
function diskFrom(base: BaseDir, spelled: string): DiskPath {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	const folder = base as unknown as string;
	const disk =
		process.platform !== "win32" && path.isAbsolute(spelled)
			? spelled
			: resolveUnfolded(spelled, folder);
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return disk as unknown as DiskPath;
}

/** pi-lens's own path, not a tool's report: nothing refuses it. */
export function ownDiskPath(base: BaseDir, own: string): DiskPath {
	return diskFrom(base, own);
}

/**
 * The file `reported` names from `base`. A network path is not one of the
 * tool's files when neither its folder nor `target` is on a network, so it is
 * refused before any filesystem call.
 */
export function resolveReported(
	base: BaseDir,
	reported: string,
	target: DiskPath,
): ResolveResult {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	const folder = base as unknown as string;
	if (
		isNetworkPath(reported) &&
		!isNetworkPath(folder) &&
		!isNetworkPath(diskPathForSyscall(target))
	)
		return { ok: false };
	return { ok: true, disk: diskFrom(base, reported) };
}

export function diskPathForSyscall(disk: DiskPath): string {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return disk as unknown as string;
}

export function pathKeyOf(disk: DiskPath): PathKey {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return normalizeMapKey(diskPathForSyscall(disk)) as unknown as PathKey;
}

/**
 * The key of a path a store recorded as absolute. Anything else is no key:
 * a relative row has no folder here, and one is never guessed.
 */
export function revivePathKey(stored: unknown): PathKey | undefined {
	if (typeof stored !== "string" || !path.isAbsolute(stored)) return undefined;
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return normalizeMapKey(stored) as unknown as PathKey;
}

/** A key as a store writes it (a record's field name) or a message prints it. */
export function pathKeyText(key: PathKey): string {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return key as unknown as string;
}

/**
 * `file` as text, seen from `base`: relative inside it (in the caller's own
 * spelling through a link), else the whole path, never `../..`; native
 * separators.
 */
export function showPath(base: BaseDir, file: string): ShownPath {
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	const folder = base as unknown as string;
	const shown = toDisplayPath(toProjectRelativePath(file, folder));
	// SAFETY: every brand here is a plain string at run time; only this module casts it.
	return shown as unknown as ShownPath;
}

/**
 * The one wording for paths a caller named that are not on disk (#6883), so no
 * tool answers "no matches" for them. A caller that went on without them
 * prefixes "⚠ Skipped ".
 */
export function notFoundOnDisk(
	base: BaseDir,
	missing: readonly string[],
): string {
	const shown = missing.slice(0, 10).map((file) => showPath(base, file));
	const more =
		missing.length > shown.length
			? ` (+${missing.length - shown.length} more)`
			: "";
	return `${missing.length} path(s) not found on disk: ${shown.join(", ")}${more}`;
}
