/**
 * Process-side hooks that do not keep the module copy behind them alive (#6749).
 *
 * WHY. Every `/reload` evaluates a fresh copy of pi-lens, and the bundle is one
 * function: any closure of a copy that the process still holds keeps the whole
 * copy, about 6 MB of code and up to 20 MB once a session used its caches. A
 * `process.once("exit", …)` holds its copy for good, and a 20-minute idle
 * eviction timer holds it for 20 minutes.
 *
 * HOW. The first copy owns the one exit listener and starts the timers; all it
 * is handed is a `WeakRef` to the registering copy's table of callbacks. The
 * table belongs to that copy, so a callback runs for as long as its copy is
 * alive by any other means: pi's live session, a running worker, a pending
 * timer or a child process. No caller has to know whether a copy is "closed", so an in-process
 * subagent's load cannot disturb its parent.
 *
 * WHAT MAY USE THIS. Work that only matters while something else still holds
 * the copy: evicting its caches, or flushing a write whose worker or debounce
 * timer is itself a strong reference. A callback that must run whatever happens
 * keeps the plain timer or listener.
 */
import { getProcessSingleton } from "./process-singletons.js";

type Callback = () => void;
type Timer = ReturnType<typeof setTimeout>;

/** One copy's callbacks. Module scope of that copy is what holds them. */
interface CopyCallbacks {
	readonly exit: Set<Callback>;
	/** Weak by timer, so a cleared or fired timer frees what it closed over. */
	readonly timers: WeakMap<Timer, Callback>;
}

interface ModuleCopyHooks {
	runAtExit(copy: WeakRef<CopyCallbacks>): void;
	startTimer(copy: WeakRef<CopyCallbacks>, ms: number): Timer;
}

const processHooks = getProcessSingleton(
	"module-copy-hooks",
	1,
	(): ModuleCopyHooks => {
		let copies: WeakRef<CopyCallbacks>[] = [];
		let listening = false;
		return {
			runAtExit(copy) {
				if (!listening) {
					listening = true;
					process.once("exit", () => {
						runAll(copies.flatMap((ref) => [...(ref.deref()?.exit ?? [])]));
					});
				}
				copies = [...copies.filter((ref) => ref.deref()), copy];
			},
			startTimer(copy, ms) {
				const timer: Timer = setTimeout(
					() => copy.deref()?.timers.get(timer)?.(),
					ms,
				);
				return timer;
			},
		};
	},
);

/** Run each in turn; one callback's throw must not cost the next its flush. */
function runAll([next, ...rest]: Callback[]): void {
	if (!next) return;
	try {
		next();
	} finally {
		runAll(rest);
	}
}

const callbacks: CopyCallbacks = { exit: new Set(), timers: new WeakMap() };
let callbacksRef: WeakRef<CopyCallbacks> | undefined;

/** Built on first use: a test counts every `WeakRef` a module load constructs. */
function thisCopy(): WeakRef<CopyCallbacks> {
	callbacksRef ??= new WeakRef(callbacks);
	return callbacksRef;
}

/**
 * Run `callback` at process exit, once, if this copy is still alive then.
 * Registering the same function again is a no-op, so callers keep no latch.
 */
export function onProcessExit(callback: Callback): void {
	if (callbacks.exit.size === 0) processHooks.runAtExit(thisCopy());
	callbacks.exit.add(callback);
}

/**
 * An unref'd `setTimeout` for idle eviction. It never keeps the process, nor
 * this module copy, alive.
 */
export function setIdleTimer(callback: Callback, ms: number): Timer {
	const timer = processHooks.startTimer(thisCopy(), ms);
	timer.unref?.();
	callbacks.timers.set(timer, callback);
	return timer;
}
