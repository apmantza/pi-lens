/**
 * #6506: opengrep's language server keeps the text it first read for a file
 * path until the process ends (`Range.hmemo`), so a rule that reads a
 * metavariable's text answers later edits from old bytes: a finding is lost, a
 * fixed one stays, lines drift. A new path gets a fresh read, so this
 * transport wrapper gives every version its own private workspace folder at
 * the same relative path, and tells the server with
 * `workspace/didChangeWorkspaceFolders`.
 *
 * The client keeps real paths. A didOpen/didChange gets a publish carrying the
 * document version, or `onNotCovered` when the server has nothing to say about
 * it: it scanned and published nothing (ignored, targeted by no rule), or the
 * version was replaced or closed. A failure (a copy, a file outside the root,
 * the private folder, a missed deadline, a crash) answers nothing, so it reads
 * as a missing answer.
 *
 * The scan needs `onlyGitDirty: false` (`servers/auxiliary.ts`). The server's
 * default is true, and below a git repository that ignores the pi-lens home it
 * then skips every copy (measured on 1.30.0 and 2.2.0).
 *
 * One folder change is in flight at a time. Edits queue while it runs, the
 * newest text per file wins, and all waiting files share the next folder.
 */

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import * as path from "node:path";
import { recordDegradationOnce } from "../degradation-ledger.js";
import type {
	StreamMessageReader,
	StreamMessageWriter,
} from "../deps/vscode-jsonrpc.js";
import { getGlobalPiLensDir } from "../file-utils.js";
import { logLatency } from "../latency-logger.js";
import { onProcessExit } from "../module-copy-hooks.js";
import { pathToUri, realpathOrResolve, relativeInside } from "../path-utils.js";
import {
	diskPathForSyscall,
	diskPathOfUri,
	keyOfUri,
	ownDiskPath,
	type PathKey,
	pathKeyOf,
	toolBaseDir,
} from "../path-types.js";
import { realIsPidAlive } from "../pid-liveness.js";

/** Versions scanned before the client is replaced. Resident memory, 2.2.0:
 * 200 MB at start, 437 MB after 30 large edits, 541 MB after about 325 (#6506),
 * so 500 versions keeps one server near 650 MB. */
export const VERSION_LIMIT = 500;

/**
 * How long after the scan's `$/progress` end a publish is still waited for.
 * The server ends the progress and publishes from the same function, with only
 * the formatting of its own results between (observed 0 to 1 ms). Passing it
 * reads "not covered", never clean; a publish that arrives later is still
 * forwarded for its version until the next folder change.
 */
export const SETTLE_MS = 500;

/** A scan, or the rule load, past this is unanswered and the server is killed. */
export const SCAN_DEADLINE_MS = 60_000;

/** After `semgrep/rulesRefreshed`, how long the server's own start-up scan has
 * to show itself before edits are sent without it. */
const STARTUP_SCAN_WAIT_MS = 5_000;

const IGNORE_FILES = [".semgrepignore", ".gitignore"];
const SESSION_DIR = /^(\d+)-[0-9a-f]{8}$/;

export interface TransportWrapperArgs {
	reader: StreamMessageReader;
	writer: StreamMessageWriter;
	root: string;
	serverId: string;
	/** Kill the server process: its crash is the existing breaker's business. */
	kill: () => void;
	/** No publication will answer this version of `uri`. */
	onNotCovered: (uri: string, version: number) => void;
}

export interface WrappedTransport {
	reader: StreamMessageReader;
	writer: StreamMessageWriter;
	/** True once the server has spent its versions and is idle. */
	recycleDue(): boolean;
	dispose(): void;
}

export type TransportWrapper = (args: TransportWrapperArgs) => WrappedTransport;

// Every message is untrusted JSON; the fields read are checked where it matters.
// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC envelope
type Message = any;

interface Version {
	uri: string;
	version: number;
	text: string;
	/** Published or reported not covered. */
	settled?: boolean;
	/** Its document was closed: nothing of it is delivered. */
	closed?: boolean;
}

interface Scan {
	dir: string;
	batch: Version[];
	/** Keyed by the private copy's path. */
	files: Map<PathKey, Version>;
	unanswered: Set<PathKey>;
	tokens: Set<unknown>;
	timer?: ReturnType<typeof setTimeout>;
	settle?: ReturnType<typeof setTimeout>;
}

const liveSessionDirs = new Set<string>();

/** Remove the copies of dead processes; `rm` never follows a symlink. */
async function removeStaleSessions(base: string): Promise<void> {
	for (const name of await readdir(base)) {
		const pid = SESSION_DIR.exec(name)?.[1];
		if (pid === undefined || realIsPidAlive(Number(pid))) continue;
		const entry = path.join(base, name);
		if ((await lstat(entry)).isSymbolicLink()) await unlink(entry);
		else await rm(entry, { recursive: true, force: true });
	}
}

/** The server process whose folder is live keeps this copy alive. */
function removeLiveSessionDirs(): void {
	for (const live of liveSessionDirs)
		rmSync(live, { recursive: true, force: true });
}

/**
 * A removal failed, so exit has to try again. The server is gone by then and no
 * longer keeps this copy alive, so the listener must.
 */
function retryRemovalAtExit(): void {
	if (!process.listeners("exit").includes(removeLiveSessionDirs))
		process.once("exit", removeLiveSessionDirs);
}

/** The private folder of one server process, or undefined when unsafe. */
async function createSessionDir(
	recordFailure: (what: string, reason: string) => void,
): Promise<string | undefined> {
	const base = path.join(getGlobalPiLensDir(), "opengrep-roots");
	await mkdir(base, { recursive: true, mode: 0o700 });
	if (!(await lstat(base)).isDirectory()) {
		recordFailure("unsafe-base", `${base} is not a real directory`);
		return undefined;
	}
	await removeStaleSessions(base).catch((error) =>
		recordFailure("stale-cleanup-failed", String(error)),
	);
	const dir = path.join(
		base,
		`${process.pid}-${randomBytes(4).toString("hex")}`,
	);
	await mkdir(dir, { mode: 0o700 });
	liveSessionDirs.add(dir);
	onProcessExit(removeLiveSessionDirs);
	return dir;
}

export const opengrepPrivateRoot: TransportWrapper = ({
	reader,
	writer,
	root,
	serverId,
	kill,
	onNotCovered,
}) => {
	const recordFailure = (what: string, reason: string): void => {
		recordDegradationOnce({
			kind: "lsp-private-root",
			subject: `${serverId}:${what}`,
			reason,
		});
	};
	const queue = new Map<PathKey, Version>();
	let deliver: (message: Message) => void = () => {};
	let session: Promise<string | undefined> | undefined;
	let sessionDir: string | undefined;
	let initializeId: unknown;
	let folders = false;
	let previousDir: string | undefined;
	let scan: Scan | undefined;
	/** The finished scan, kept until the next one for a late publish. */
	let finished: Scan | undefined;
	let scans = 0;
	let versions = 0;
	let ready = false;
	let rulesSeen = false;
	let startupToken: unknown;
	let startupTimer: ReturnType<typeof setTimeout> | undefined;
	let dead = false;

	const toServer = (message: Message): void => {
		void writer.write(message).catch(() => {
			// none: a dead pipe reaches the client's own close and exit handlers
		});
	};
	const notCovered = (entry: Version): void => {
		entry.settled = true;
		onNotCovered(entry.uri, entry.version);
	};
	const deadline = (what: string): ReturnType<typeof setTimeout> => {
		const timer = setTimeout(() => {
			recordFailure("deadline", `${what} passed ${SCAN_DEADLINE_MS} ms`);
			dispose();
			kill();
		}, SCAN_DEADLINE_MS);
		timer.unref?.();
		return timer;
	};
	let loading: ReturnType<typeof setTimeout> | undefined;

	const becomeReady = (): void => {
		if (ready || dead) return;
		ready = true;
		clearTimeout(loading);
		clearTimeout(startupTimer);
		void pump();
	};

	const removeDir = (dir: string): void => {
		// Off the exit sweep only once gone: an exit mid-removal still removes it.
		void rm(dir, { recursive: true, force: true })
			.then(() => liveSessionDirs.delete(dir))
			.catch((error) => {
				retryRemovalAtExit();
				recordFailure("remove-failed", String(error));
			});
	};

	const finish = (done: Scan): void => {
		if (scan !== done) return;
		clearTimeout(done.timer);
		clearTimeout(done.settle);
		for (const copy of done.unanswered) {
			const entry = done.files.get(copy)!;
			if (!entry.closed) notCovered(entry);
		}
		finished = done;
		scan = undefined;
		removeDir(done.dir);
		void pump();
	};

	/** Write one version at `relative` below `dir`; returns the copy's path. */
	const copyVersion = async (
		dir: string,
		relative: string,
		text: string,
	): Promise<string> => {
		const parts = relative.split("/");
		const copy = path.join(dir, ...parts);
		await mkdir(path.dirname(copy), { recursive: true, mode: 0o700 });
		// The ignore files of the root and of every folder above the file.
		let below = "";
		for (const part of parts) {
			for (const name of IGNORE_FILES) {
				const at = path.join(below, name);
				let rules: Buffer;
				try {
					rules = await readFile(path.join(root, at));
				} catch (error) {
					// none: absent is the normal case; anything else is rethrown
					if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
					throw error;
				}
				await writeFile(path.join(dir, at), rules, { mode: 0o600 });
			}
			below = path.join(below, part);
		}
		await writeFile(copy, text, { mode: 0o600 });
		return copy;
	};

	async function pump(): Promise<void> {
		if (!ready || dead || scan || queue.size === 0) return;
		const batch = [...queue.values()];
		queue.clear();
		const current: Scan = {
			dir: "",
			batch,
			files: new Map(),
			unanswered: new Set(),
			tokens: new Set(),
		};
		scan = current;
		// Armed before the copies, so a hung write is bounded too.
		current.timer = deadline("a scan");
		const base = await session;
		if (base) current.dir = path.join(base, String(++scans));
		for (const entry of batch) {
			if (dead) break;
			try {
				if (!base || !folders)
					throw new Error(
						base ? "no workspace folder support" : "no private folder",
					);
				const file = diskPathForSyscall(diskPathOfUri(entry.uri));
				// The root and the file can be spelled two ways (Windows 8.3
				// names, a symlinked parent); the identities decide then.
				const relative =
					relativeInside(root, path.resolve(file)) ??
					relativeInside(realpathOrResolve(root), realpathOrResolve(file));
				if (!relative) {
					recordFailure("outside-root", `${file} is outside ${root}`);
					continue;
				}
				const copy = await copyVersion(current.dir, relative, entry.text);
				const key = pathKeyOf(ownDiskPath(toolBaseDir(current.dir), copy));
				current.files.set(key, entry);
				current.unanswered.add(key);
			} catch (error) {
				recordFailure("copy-failed", String(error));
			}
		}
		if (dead) {
			// A copy in flight at dispose can have made the folder again.
			if (base) {
				liveSessionDirs.add(base);
				removeDir(base);
			}
			return;
		}
		if (current.files.size === 0) {
			finish(current);
			return;
		}
		versions += current.files.size;
		finished = undefined;
		const folder = (dir: string) => ({ uri: pathToUri(dir), name: "scan" });
		toServer({
			jsonrpc: "2.0",
			method: "workspace/didChangeWorkspaceFolders",
			params: {
				event: {
					added: [folder(current.dir)],
					removed: previousDir ? [folder(previousDir)] : [],
				},
			},
		});
		previousDir = current.dir;
	}

	const enqueue = (entry: Version): void => {
		const key = keyOfUri(entry.uri);
		const replaced = queue.get(key);
		if (replaced) notCovered(replaced);
		queue.set(key, entry);
		void pump();
	};

	/** The server's copy of a closed document's scan must not answer the next
	 * one, whose versions restart. */
	const close = (uri: string): void => {
		const key = keyOfUri(uri);
		for (const entry of [
			queue.get(key),
			...(scan?.batch ?? []),
			...(finished?.batch ?? []),
		]) {
			if (!entry || entry.closed) continue;
			if (keyOfUri(entry.uri) !== key) continue;
			entry.closed = true;
			if (!entry.settled) notCovered(entry);
		}
		queue.delete(key);
	};

	const onPublish = (params: Message): void => {
		const copy = keyOfUri(String(params?.uri));
		// The first publish for a version counts. Any later one, and any for an
		// older folder (the server republishes `[]` for them), is dropped.
		const owner = [scan, finished].find((at) => at?.unanswered.has(copy));
		const entry = owner?.files.get(copy);
		if (!owner || !entry) return;
		owner.unanswered.delete(copy);
		if (!entry.closed) {
			entry.settled = true;
			deliver({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: { ...params, uri: entry.uri, version: entry.version },
			});
		}
		if (owner === scan && owner.unanswered.size === 0) finish(owner);
	};

	const onProgress = (params: Message): void => {
		const kind = params?.value?.kind;
		const token = params?.token;
		if (!ready) {
			if (rulesSeen && kind === "begin") startupToken = token;
			else if (kind === "end" && token === startupToken) becomeReady();
			return;
		}
		if (!scan) return;
		if (kind === "begin") scan.tokens.add(token);
		else if (kind === "end" && scan.tokens.has(token)) {
			const ended = scan;
			ended.settle = setTimeout(() => finish(ended), SETTLE_MS);
			ended.settle.unref?.();
		}
	};

	const fromServer = (message: Message): void => {
		switch (message?.method) {
			case "textDocument/publishDiagnostics":
				onPublish(message.params);
				return;
			case "workspace/workspaceFolders":
				toServer({
					jsonrpc: "2.0",
					id: message.id,
					result: previousDir
						? [{ uri: pathToUri(previousDir), name: "scan" }]
						: [],
				});
				return;
			case "semgrep/rulesRefreshed":
				rulesSeen = true;
				deliver(message);
				if (!ready) {
					startupTimer = setTimeout(becomeReady, STARTUP_SCAN_WAIT_MS);
					startupTimer.unref?.();
				}
				return;
			case "$/progress":
				onProgress(message.params);
				break;
		}
		const capabilities =
			message?.id === initializeId ? message?.result?.capabilities : undefined;
		if (capabilities) {
			folders = Boolean(
				capabilities.workspace?.workspaceFolders?.changeNotifications,
			);
			if (!folders)
				recordFailure(
					"no-folder-support",
					"server takes no workspace folder changes",
				);
			// Full text each time, no save, and nothing that names a real path.
			capabilities.textDocumentSync = { openClose: true, change: 1 };
			delete capabilities.codeActionProvider;
			delete capabilities.hoverProvider;
		}
		deliver(message);
	};

	/** The root becomes an empty private folder, so no project walk runs. */
	const initialize = async (message: Message): Promise<void> => {
		initializeId = message.id;
		loading = deadline("the rule load");
		session = createSessionDir(recordFailure).catch((error) => {
			recordFailure("write-failed", String(error));
			return undefined;
		});
		const base = await session;
		sessionDir = base;
		// Disposed while the folder was being made: nothing else will remove it.
		if (dead && base) return removeDir(base);
		const empty = path.join(
			base ?? path.join(getGlobalPiLensDir(), "opengrep-roots", "none"),
			"0",
		);
		if (base) await mkdir(empty, { mode: 0o700 });
		previousDir = empty;
		await writer.write({
			...message,
			params: {
				...message.params,
				rootPath: empty,
				rootUri: pathToUri(empty),
				workspaceFolders: [{ uri: pathToUri(empty), name: "scan" }],
			},
		});
	};

	const onSend = (message: Message): Promise<void> => {
		const document = message.params?.textDocument;
		switch (message.method) {
			case "initialize":
				return initialize(message);
			case "textDocument/didOpen":
				enqueue({
					uri: document.uri,
					version: document.version,
					text: document.text,
				});
				return Promise.resolve();
			case "textDocument/didChange":
				enqueue({
					uri: document.uri,
					version: document.version,
					text: message.params.contentChanges.at(-1).text,
				});
				return Promise.resolve();
		}
		switch (message.method) {
			// Nothing that names a real path, and no save: the folder change scans.
			case "textDocument/didClose":
				close(document.uri);
				return Promise.resolve();
			case "textDocument/didSave":
			case "workspace/didChangeWatchedFiles":
			case "workspace/didCreateFiles":
			case "workspace/didRenameFiles":
			case "workspace/didDeleteFiles":
			case "workspace/didChangeWorkspaceFolders":
				return Promise.resolve();
		}
		return writer.write(message);
	};

	function dispose(): void {
		if (dead) return;
		dead = true;
		clearTimeout(loading);
		clearTimeout(startupTimer);
		clearTimeout(scan?.timer);
		clearTimeout(scan?.settle);
		queue.clear();
		// Synchronous, so the copies are gone when the shutdown returns.
		if (!sessionDir) return;
		try {
			rmSync(sessionDir, { recursive: true, force: true });
			liveSessionDirs.delete(sessionDir);
		} catch (error) {
			retryRemovalAtExit();
			recordFailure("remove-failed", String(error));
		}
	}

	return {
		reader: Object.assign(Object.create(reader), {
			listen(callback: (message: Message) => void) {
				deliver = callback;
				return reader.listen(fromServer);
			},
		}) as StreamMessageReader,
		writer: Object.assign(Object.create(writer), {
			write: onSend,
		}) as StreamMessageWriter,
		recycleDue: () =>
			versions >= VERSION_LIMIT && !scan && queue.size === 0 && !dead,
		dispose,
	};
};

/** Recorded by the registry when it replaces a client that asked for it. */
export function logRecycle(serverId: string, root: string): void {
	logLatency({
		type: "phase",
		phase: "lsp_server_recycle",
		filePath: root,
		durationMs: 0,
		metadata: { serverId, versionLimit: VERSION_LIMIT },
	});
}
