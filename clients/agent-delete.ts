/**
 * #6541: a deletion pi-lens saw happen is a disk change. The one publish for
 * every route the agent has (`rm`, `git rm`, `mv`, a bridge `delete`, a
 * `rename_file`, a workspace edit), for a file and for a folder.
 *
 * Before it each route told the language server by hand and nobody else: the
 * project sequence did not move, so knip replayed its answer, and an importer
 * kept its clean row or its old finding. A folder reached no server at all,
 * because no server is asked about a path with no extension.
 */
import * as nodeFs from "node:fs";
import * as path from "node:path";
import { BoundedFifoMap } from "./bounded-cache.js";
import type { BlockerLedger, InlineBlockerRecord } from "./blocker-ledger.js";
import { extractDeletedPathsFromCommand } from "./bash-file-access.js";
import { judgeConfirmedDelete } from "./confirmed-delete.js";
import { hashContentBytes } from "./content-stamp.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { ensureDiskChangeSubscribers } from "./disk-change-subscribers.js";
import {
	DISK_CHANGE_MAX_RECORDED_PATHS,
	type DiskChangeRuntime,
	publishDiskChange,
} from "./disk-changes.js";
import { isReadableSourceFile } from "./file-kinds.js";
import { type GonePath, markImportersOfGone } from "./gone-importers.js";
import { logLatency } from "./latency-logger.js";
import type { LspCapabilities } from "./lsp/capabilities.js";
import { peekOwnedLspService } from "./lsp/service-singleton.js";
import {
	isWithinForm,
	normalizeEphemeralMapKey,
	normalizeMapKey,
	relativeInside,
} from "./path-utils.js";

/** What a delete needs of the session runtime. */
export interface AgentDeleteRuntime extends DiskChangeRuntime {
	readonly blockers?: BlockerLedger;
}

/** The read guard's part: what the agent read or wrote, and dropping it. */
export interface AgentDeleteReadGuard {
	hasKnownPath(filePath: string): boolean;
	getTrackedPaths?(): string[];
	forgetPath(filePath: string): void;
}

export interface AgentDeletes {
	root: string;
	/** Absolute paths, each a file or a folder that is gone from disk. */
	gone: readonly string[];
	/**
	 * Absolute paths the same change created or wrote. A blocked file whose
	 * bytes are at one of them was renamed, not deleted.
	 */
	arrived?: readonly string[];
	/** The route, for the publish's `sources`. */
	source: string;
	runtime?: AgentDeleteRuntime | undefined;
	readGuard?: AgentDeleteReadGuard | undefined;
	/** False under `--no-lsp`: no server is told, every other store is. */
	lsp?: boolean;
}

/**
 * The files pi-lens knew at or under each gone path: read or written by the
 * agent, open in a server, or stamped by a look at the closed files. One pass
 * over what is in memory; no stat, no walk.
 */
function knownFilesUnder(
	gone: readonly string[],
	root: string,
	readGuard: AgentDeleteReadGuard | undefined,
): GonePath[] {
	const targets = gone.map((filePath) => ({
		filePath,
		// Folded as `keyOf` folds: on Windows it lowercases every known file.
		key: normalizeEphemeralMapKey(normalizeMapKey(filePath)),
		files: new Map<string, string>(),
	}));
	// A folder's files share their folder's real path. Asked per file, a folder
	// of 5000 blocked the event loop for 400 ms (#6541).
	const folders = new Map<string, string>();
	const keyOf = (file: string): string => {
		const dir = path.dirname(file);
		let folder = folders.get(dir);
		if (folder === undefined) {
			folder = normalizeMapKey(dir);
			folders.set(dir, folder);
		}
		return normalizeEphemeralMapKey(path.join(folder, path.basename(file)));
	};
	const service = peekOwnedLspService<LspCapabilities>();
	for (const known of [
		...(service?.getOpenDocumentPaths(root) ?? []),
		...(readGuard?.getTrackedPaths?.() ?? []),
		...(service?.getStampedPaths?.() ?? []),
	]) {
		const key = keyOf(known);
		for (const target of targets)
			if (isWithinForm(key, target.key) && !target.files.has(key))
				target.files.set(key, known);
	}
	return targets.map(({ filePath, key, files }) => {
		// The path itself, for a file; a folder's own name is no document.
		if (files.size === 0 && isReadableSourceFile(filePath))
			files.set(key, filePath);
		return { filePath, files: [...files.values()] };
	});
}

/**
 * Where the bytes a finding is about may be now: each arrived file, or file at
 * the same place under an arrived folder, that holds them. The recorded hash
 * decides, so `cp` then `rm` is found as `mv` is. Two moved files with the same
 * bytes cannot be told apart, so each destination is named.
 */
function movedToAmong(
	arrived: readonly string[],
	gone: readonly string[],
): (blocked: InlineBlockerRecord) => string[] {
	return ({ filePath, recordedHash, recordedSize }) => {
		if (recordedHash === undefined) return [];
		const key = normalizeMapKey(filePath);
		const inside =
			gone
				.map((dir) => relativeInside(normalizeMapKey(dir), key))
				.find((relative) => relative !== undefined) ?? "";
		const places = new Set<string>();
		for (const place of arrived)
			for (const candidate of [place, path.join(place, inside)])
				try {
					const stat = nodeFs.statSync(candidate);
					if (
						stat.isFile() &&
						stat.size === recordedSize &&
						hashContentBytes(nodeFs.readFileSync(candidate)) === recordedHash
					)
						places.add(candidate);
				} catch {
					// none: not this one, it is gone again or not readable.
				}
		return [...places];
	};
}

/**
 * Publish deletes the caller confirmed. Awaited by every route: the footer
 * draws synchronously and the next command may be a commit, so the importers
 * are marked before this returns. Never throws.
 */
export async function publishAgentDeletes(args: AgentDeletes): Promise<void> {
	if (args.gone.length === 0) return;
	const started = Date.now();
	try {
		ensureDiskChangeSubscribers();
		// First: any read of the ledger drops the record of a missing file.
		if (args.arrived?.length)
			args.runtime?.blockers?.carryMovedBlockers(
				movedToAmong(args.arrived, args.gone),
			);
		const paths = knownFilesUnder(args.gone, args.root, args.readGuard);
		// A path that is back keeps what was read of it since: the bridge forgot
		// it when it was told, and this can run after its next record.
		const forget = (file: string): void => {
			if (!nodeFs.existsSync(file)) args.readGuard?.forgetPath(file);
		};
		for (const { filePath, files } of paths) {
			for (const file of files) forget(file);
			if (!files.includes(filePath)) forget(filePath);
		}
		for (
			let from = 0;
			from < paths.length;
			from += DISK_CHANGE_MAX_RECORDED_PATHS
		) {
			const chunk = paths.slice(from, from + DISK_CHANGE_MAX_RECORDED_PATHS);
			await publishDiskChange(
				{
					root: args.root,
					origin: "agent-delete",
					sources: [args.source],
					kind: "observed",
					paths: chunk.map(({ filePath }) => filePath),
					...(args.lsp === false
						? {}
						: {
								pathChanges: chunk.flatMap(({ files }) =>
									files.map((filePath) => ({
										filePath,
										type: "deleted" as const,
									})),
								),
							}),
				},
				args.runtime,
			);
		}
		const { marked, judged } = await markImportersOfGone(
			args.root,
			paths,
			args.runtime?.blockers,
		);
		logLatency({
			type: "phase",
			phase: "agent_delete_published",
			filePath: args.root,
			durationMs: Date.now() - started,
			result: `${args.source}:${paths.length}`,
			metadata: {
				gone: paths.length,
				files: paths.reduce((sum, { files }) => sum + files.length, 0),
				importersMarked: marked,
				filesJudged: judged,
			},
		});
	} catch (cause) {
		recordDegradationOnce({
			kind: "agent-delete-publish-failed",
			subject: args.source,
			reason: `a delete did not reach every store, so a file that imported it may keep its old answer: ${cause instanceof Error ? cause.message : String(cause)}`,
		});
	}
}

/**
 * The delete operands that were on disk before their command ran, by call id.
 * After it a gone path is no evidence: `rm -f ghost` deletes nothing. A path
 * the agent never read has no other trace, and its importer may read clean.
 */
const operandsBefore = new BoundedFifoMap<string, readonly string[]>(64);

/** The gates the bash route shares with the bridge's delete facet. */
export interface AgentDeleteGates {
	isExternalOrVendorFile(filePath: string): boolean;
	isPathIgnoredByProject(filePath: string): boolean;
}

/** `tool_call`: note which delete operands of `command` exist. */
export function noteDeleteOperands(
	callId: string | undefined,
	command: string,
	cwd: string,
): void {
	if (callId === undefined) return;
	const present = extractDeletedPathsFromCommand(command, cwd).filter(
		(operand) => {
			try {
				return (
					nodeFs.lstatSync(operand).isDirectory() ||
					isReadableSourceFile(operand)
				);
			} catch {
				// none: not there, or not known (`package.json/x` is ENOTDIR). A throw
				// from here let the whole command past every guard of the hook.
				return false;
			}
		},
	);
	if (present.length > 0) operandsBefore.set(callId, present);
}

/** `tool_result`: the operands of `command` it deleted. */
export function takeDeletedOperands(
	callId: string | undefined,
	command: string,
	cwd: string,
	gates: AgentDeleteGates,
	readGuard: AgentDeleteReadGuard | undefined,
): string[] {
	const before = new Set(
		callId === undefined ? [] : (operandsBefore.get(callId) ?? []),
	);
	if (callId !== undefined) operandsBefore.delete(callId);
	return extractDeletedPathsFromCommand(command, cwd).filter(
		(operand) =>
			judgeConfirmedDelete(operand, {
				...gates,
				hasKnownPath: (p) =>
					before.has(p) || readGuard?.hasKnownPath(p) === true,
				existsSync: (p) => nodeFs.existsSync(p),
			}) === "confirmed",
	);
}
