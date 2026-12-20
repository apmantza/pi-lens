/**
 * The host-exit ledger's questions, for a module that cannot import
 * `safe-spawn.ts` (#5699).
 *
 * `safe-spawn.ts` holds every LSP child a host spawned and SIGKILLs their
 * process groups when the host exits. `instance-registry.ts` must ask it
 * whether any child is still held (a quit keeps the registry row then) and
 * whether the exit kill confirmed every death (only then the row goes).
 * Before an explicit exit it also waits for the spawned commands' row work
 * (#5831).
 * Importing `safe-spawn.ts` there closes a module cycle, so `safe-spawn.ts`
 * provides its answers here when it loads, and the registry reads them here.
 *
 * Before `safe-spawn.ts` loads, the process has spawned no child, so it holds
 * none and nothing is left to end: the defaults answer exactly that. `mayHold`
 * is the exception: an absent provider or an older graph's provider without
 * it takes the conservative drain-then-check order, never early removal
 * (#6308 F5). The provider lives on a process singleton because the held
 * store does too: the exit handler of one evaluation must see the children of
 * every evaluation.
 */
import { getProcessSingleton } from "./process-singletons.js";

export interface HeldChildrenLedger {
	/** Whether any child is still held. */
	holds(): boolean;
	/** Whether any owned group is held, or a live owned command leader can
	 *  still leave one held when it exits. Optional additive method on the
	 *  version-2 cell shape; a provider from an older graph lacks it (#6308
	 *  F5). Synchronous and spawn-free. */
	mayHold?(): boolean;
	/** SIGKILL every held child's process group now; true when each death
	 *  is confirmed. Synchronous and spawn-free: it runs in `exit` handlers. */
	end(): boolean;
	/** Resolves once every spawned command's row write, and the removal
	 *  chained after it, has landed (#5831). That work starts off the
	 *  registry tail, so a tail join alone can return before such a removal
	 *  is queued. It reads the providing evaluation's work only. */
	settleOwnedRows(): Promise<unknown>;
	/** Run `release` (a registry row's removal) once `pid`'s process group is
	 *  gone: now when it is gone or not held, else when the held group ends
	 *  (#5985). */
	releaseWhenGroupGone(pid: number, release: () => void): void;
}

export interface OwnedChildLedger {
	write(entry: {
		pid: number;
		serverId: string;
		command: string;
		processStart?: string;
		spawnedAtMs?: number;
	}): Promise<void>;
	remove(pid: number): Promise<void>;
}

const FAMILY = "held-children.ledger";
/** Bump when the cell's shape changes. */
const VERSION = 2; // 2: releaseWhenGroupGone (#5985 B4); mayHold additive (#6308 F5)

function cell(): {
	ledger: HeldChildrenLedger | undefined;
	owned: OwnedChildLedger | undefined;
} {
	return getProcessSingleton(FAMILY, VERSION, () => ({
		ledger: undefined as HeldChildrenLedger | undefined,
		owned: undefined as OwnedChildLedger | undefined,
	}));
}

/** Called once by `safe-spawn.ts` at load. */
export function provideHeldChildrenLedger(ledger: HeldChildrenLedger): void {
	cell().ledger = ledger;
}

export function provideOwnedChildLedger(ledger: OwnedChildLedger): void {
	cell().owned = ledger;
}

export function recordOwnedChild(entry: {
	pid: number;
	serverId: string;
	command: string;
	processStart?: string;
	spawnedAtMs?: number;
}): Promise<void> {
	return cell().owned?.write(entry) ?? Promise.resolve();
}

export function removeOwnedChild(pid: number): Promise<void> {
	return cell().owned?.remove(pid) ?? Promise.resolve();
}

export function holdsChildren(): boolean {
	return cell().ledger?.holds() ?? false;
}

/** Whether any owned group is held or an owned leader is still live and can
 *  leave one held on exit: the question the quit removal asks before queueing
 *  it early (#6308 F5). A missing provider or method cannot prove nothing is
 *  held, so it answers true and the caller keeps the base ordering. */
export function mayHoldChildren(): boolean {
	const ledger = cell().ledger;
	if (!ledger?.mayHold) return true;
	return ledger.mayHold();
}

export function endHeldChildren(): boolean {
	return cell().ledger?.end() ?? true;
}

export function settleOwnedChildRows(): Promise<unknown> {
	return cell().ledger?.settleOwnedRows() ?? Promise.resolve();
}

/**
 * The owner rule (#5985): `release` runs once `pid`'s process group is gone.
 * With no provider the process holds no child, so it runs now.
 */
export function releaseWhenGroupGone(pid: number, release: () => void): void {
	const ledger = cell().ledger;
	if (ledger) ledger.releaseWhenGroupGone(pid, release);
	else release();
}
