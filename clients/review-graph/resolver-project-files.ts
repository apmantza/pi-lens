import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readBoundedFile } from "../bounded-file-read.js";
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
	} catch {
		// none: "unavailable" never reads as fresh, so the next build asks again.
		return "unavailable";
	}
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
		files.set(file, resolverProjectFileSignature(file));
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
		if (
			signature === "unavailable" ||
			resolverProjectFileSignature(file) !== signature
		)
			return false;
	}
	return true;
}

function workspaceMembersFresh(stamp: WorkspaceMembersStamp): boolean {
	const current = resolverProjectFileSignature(stamp.dir, true);
	if (stamp.signature === "unavailable" || current === "unavailable")
		return false;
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
		fingerprint = createHash("sha256")
			.update(JSON.stringify([...files].sort()))
			.digest("hex");
		fingerprints.set(files, fingerprint);
	}
	return fingerprint;
}
