import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readBoundedFile } from "../bounded-file-read.js";
import { CONTENT_HASH_MAX_BYTES, hashContentBytes } from "../content-stamp.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { getProjectIgnoreMatcher, isExcludedDirName } from "../file-utils.js";
import { readProjectJson } from "../json-cache-read.js";

interface WorkspaceMembersStamp {
	cwd: string;
	dir: string;
	signature: string;
	members: string[];
}

export type ResolverInputStamp = string | WorkspaceMembersStamp;
export type ResolverProjectFiles = ReadonlyMap<string, ResolverInputStamp>;
const scope = new AsyncLocalStorage<{
	files: Map<string, ResolverInputStamp>;
}>();
const fingerprints = new WeakMap<ResolverProjectFiles, string>();
const MAX_WORKSPACE_CANDIDATES = 5_000; // #262

export function resolverProjectFileSignature(
	file: string,
	trackDirectory = false,
): string {
	try {
		const stat = fs.statSync(file, { throwIfNoEntry: false });
		if (!stat) return "missing";
		return stat.isDirectory() && !trackDirectory
			? "directory"
			: `${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
	} catch (error) {
		// none: `unavailableStamp` records it and keeps the code in the stamp.
		return unavailableStamp(file, error);
	}
}

/**
 * A refusal is a stamp too: an unchanged one compares equal, so it does not
 * force a build each time, and a change of code or a success rebuilds.
 */
function unavailableStamp(file: string, error: unknown): string {
	const code = (error as NodeJS.ErrnoException | null)?.code ?? "unknown";
	recordDegradationOnce({
		kind: "project-file-unreadable",
		subject: file,
		reason: `${code}; the import graph could not read it, so nothing in it applies`,
	});
	return `unavailable:${code}`;
}

/**
 * A recorded file's stamp: `<stat>#<sha256>`, `<stat>#unavailable:<code>` when
 * it stats but cannot be read, or the stat alone when it has no bytes to hash
 * or too many. The stat is taken BEFORE the read, so a write in between leaves
 * an old stat and the next check compares the bytes again.
 */
function resolverInputStamp(file: string): string {
	const stat = resolverProjectFileSignature(file);
	if (stat === "directory" || stat.startsWith("unavailable:")) return stat;
	const read = readBoundedFile(file, {
		maxBytes: CONTENT_HASH_MAX_BYTES,
		ownRecord: true,
	});
	if (read.kind === "ok") return `${stat}#${hashContentBytes(read.bytes)}`;
	return read.kind === "unreadable"
		? `${stat}#${unavailableStamp(file, read.error)}`
		: stat;
}

function projectFileFresh(
	files: Map<string, ResolverInputStamp>,
	file: string,
	stamp: string,
): boolean {
	const cut = stamp.indexOf("#");
	const stat = resolverProjectFileSignature(file);
	if (cut < 0) return stat === stamp;
	const content = stamp.slice(cut);
	// A refused read is asked again: the stat need not move when it clears.
	if (!content.startsWith("#unavailable:") && stat === stamp.slice(0, cut))
		return true;
	const current = resolverInputStamp(file);
	if (!current.endsWith(content)) return false;
	// Same bytes: keep the new stat, so the next check reads nothing.
	files.set(file, current);
	return true;
}

export function hasWorkspaceManifest(root: string, track = true): boolean {
	return ["package.json", "Cargo.toml", "go.mod"].some((name) => {
		const file = path.join(root, name);
		return fs.existsSync(track ? observeResolverProjectFile(file) : file);
	});
}

function workspaceMembers(cwd: string, dir: string, track: boolean): string[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		// none: a workspace pattern may name a folder that is absent or unreadable.
		return [];
	}
	const matcher = getProjectIgnoreMatcher(cwd);
	return entries
		.filter(
			(entry) =>
				entry.isDirectory() &&
				!isExcludedDirName(entry.name) &&
				!matcher.isIgnored(path.join(dir, entry.name), true),
		)
		.slice(0, MAX_WORKSPACE_CANDIDATES)
		.map((entry) => path.join(dir, entry.name))
		.filter((root) => hasWorkspaceManifest(root, track));
}

export function readResolverWorkspaceMembers(
	cwd: string,
	dir: string,
): string[] {
	const files = scope.getStore()?.files;
	if (!files) return workspaceMembers(cwd, dir, false);
	const key = `${dir}\0${cwd}`;
	const signature = resolverProjectFileSignature(dir, true);
	const members = workspaceMembers(cwd, dir, true);
	if (!files.has(key)) files.set(key, { cwd, dir, signature, members });
	return members;
}

export function observeResolverProjectFile(file: string): string {
	const files = scope.getStore()?.files;
	if (files && !files.has(file)) {
		files.set(file, resolverInputStamp(file));
	}
	return file;
}

export function readResolverJson<T>(file: string, parse?: (text: string) => T) {
	return readProjectJson<T>(observeResolverProjectFile(file), parse);
}

export function readResolverText(file: string) {
	return readBoundedFile(observeResolverProjectFile(file));
}

export function withResolverProjectFiles<T>(
	files: Map<string, ResolverInputStamp>,
	read: () => T,
): T {
	return scope.run({ files }, read);
}

/** Identity of the current import-resolution pass, separate from its output. */
export function currentResolverPass(): object | undefined {
	return scope.getStore();
}

export function includeResolverProjectFiles(files: ResolverProjectFiles): void {
	const current = scope.getStore()?.files;
	if (!current) return;
	for (const [file, signature] of files) {
		if (!current.has(file)) current.set(file, signature);
	}
}

export function resolverProjectFilesFresh(
	files?: ResolverProjectFiles,
): boolean {
	if (!files) return false;
	for (const [file, signature] of files) {
		if (typeof signature !== "string") {
			if (!workspaceMembersFresh(signature)) return false;
			continue;
		}
		const map = files as Map<string, ResolverInputStamp>;
		if (!projectFileFresh(map, file, signature)) return false;
	}
	return true;
}

function workspaceMembersFresh(stamp: WorkspaceMembersStamp): boolean {
	const current = resolverProjectFileSignature(stamp.dir, true);
	if (current === stamp.signature) return true;
	// Newly listed directories matter only if they change workspace membership.
	const members = workspaceMembers(stamp.cwd, stamp.dir, false);
	return (
		members.length === stamp.members.length &&
		members.every((member, index) => member === stamp.members[index])
	);
}

function isWorkspaceMembersStamp(
	value: unknown,
): value is WorkspaceMembersStamp {
	if (typeof value !== "object" || value === null) return false;
	const stamp = value as Partial<WorkspaceMembersStamp>;
	return (
		typeof stamp.cwd === "string" &&
		path.isAbsolute(stamp.cwd) &&
		typeof stamp.dir === "string" &&
		path.isAbsolute(stamp.dir) &&
		typeof stamp.signature === "string" &&
		Array.isArray(stamp.members) &&
		stamp.members.every((member: unknown) => typeof member === "string")
	);
}

export function loadResolverProjectFiles(
	value: unknown,
): ResolverProjectFiles | undefined {
	if (!Array.isArray(value)) return undefined;
	const files = new Map<string, ResolverInputStamp>();
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2) return undefined;
		const [file, signature] = entry;
		if (
			typeof file !== "string" ||
			!path.isAbsolute(file) ||
			(typeof signature !== "string" && !isWorkspaceMembersStamp(signature))
		)
			return undefined;
		files.set(file, signature);
	}
	return files;
}

export function resolverProjectFilesFingerprint(
	files: ResolverProjectFiles,
): string {
	let fingerprint = fingerprints.get(files);
	if (fingerprint === undefined) {
		// A hashed file is named by its content alone, so a new stat over the
		// same bytes does not change the graph's identity.
		const identity = [...files].map(([file, stamp]) => [
			file,
			typeof stamp === "string" ? stamp.slice(stamp.indexOf("#") + 1) : stamp,
		]);
		fingerprint = createHash("sha256")
			.update(JSON.stringify(identity.sort()))
			.digest("hex");
		fingerprints.set(files, fingerprint);
	}
	return fingerprint;
}
