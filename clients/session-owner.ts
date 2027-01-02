/**
 * Which session, in which folder, owns the work that runs now (#6895).
 *
 * One loaded pi-lens can serve more than one session. The first one is the
 * coordinator's. A call pi makes for another one runs inside a scope that names
 * that session and its folder, so an edit, its dependents and its findings are
 * judged and recorded under the session that made them. No scope means the
 * first session: a process with one session never opens one. Servers, the
 * search index and the dependency graph stay shared per project folder.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { isUnderDir, normalizeMapKey } from "./path-utils.js";

export interface SessionOwner {
	/** Absent on a record of the first session, which a fork carries on. */
	readonly sessionId?: string | undefined;
	/** The folder the session works in. */
	readonly root: string;
}

interface SessionScope extends SessionOwner {
	/** The file the call names, when it names one. */
	readonly filePath?: string | undefined;
}

/** Built on first use: an active store taxes every promise in the process. */
let scope: AsyncLocalStorage<SessionScope | undefined> | undefined;

/** One unnamed session until a host that can run more of them names it. */
let firstSession = (): SessionOwner => ({ root: "" });

/** Name the first session and its current folder, read at each use. */
export function setFirstSession(read: () => SessionOwner): void {
	firstSession = () => withSessionOwner(undefined, read);
}

/** The session that owns the running work. */
export function currentSessionOwner(): SessionOwner {
	const own = scope?.getStore();
	return own
		? { sessionId: own.sessionId, root: own.root }
		: { root: firstSession().root };
}

/** The folder a second session's running work is checked under. */
export function sessionWorkRoot(): string | undefined {
	const own = scope?.getStore();
	return own?.filePath === undefined
		? own?.root
		: rootForFile(own.filePath, own.root);
}

/** Run `run`, and all it starts, as `owner`; `undefined` is the first session. */
export function withSessionOwner<T>(
	owner: SessionScope | undefined,
	run: () => T,
): T {
	if (owner === scope?.getStore()) return run();
	scope ??= new AsyncLocalStorage();
	return scope.run(
		owner && { ...owner, root: normalizeMapKey(owner.root) },
		run,
	);
}

/** Run later work, such as a repaint, as the session that owns this moment. */
export function keepSessionOwner(): <T>(run: () => T) => T {
	const own = scope?.getStore();
	return (run) => withSessionOwner(own, run);
}

/**
 * The folder that checks `filePath` for the running session, whose own is
 * `root`. A second session's own files stay under its own folder, also in a call
 * that names one above it. A file outside that folder and inside the first
 * session's is the first's to judge: seen from a folder inside its project, a
 * file has no root and would go unchecked.
 */
export function rootForFile(filePath: string, root: string): string {
	const own = scope?.getStore();
	if (!own) return root;
	if (isUnderDir(filePath, own.root)) return own.root;
	const first = firstSession().root;
	return isUnderDir(filePath, first) ? first : root;
}

/** Run the work on one file that a command of this call wrote. */
export function runForFile<T>(filePath: string, run: () => T): T {
	const own = scope?.getStore();
	return own ? withSessionOwner({ ...own, filePath }, run) : run();
}

/** Whether a session other than the running one did the work of `owner`. */
export function isAnotherSession({ sessionId }: SessionOwner): boolean {
	const own = scope?.getStore();
	return own
		? sessionId !== own.sessionId
		: sessionId !== undefined && sessionId !== firstSession().sessionId;
}

/**
 * Whether work on `filePath` by `owner` belongs to the running session's
 * folder: both sessions work in that folder, or the file lies in it.
 */
export function isInOwnFolder(filePath: string, owner: SessionOwner): boolean {
	const { root } = currentSessionOwner();
	return root === owner.root || isUnderDir(filePath, root);
}
