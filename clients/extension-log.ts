/**
 * Terminal-safe diagnostic sink for the in-pi extension path (#1333).
 *
 * pi owns the terminal: it runs the TTY in raw mode and repaints with
 * cursor-addressed diffs, so ANY byte an extension writes to stdout/stderr
 * lands mid-frame and desyncs pi's model of the screen — the layout stays
 * broken until a full repaint. `clients/`, `tools/`, `index.ts` and `i18n.ts`
 * are all reachable from the extension entry, so none of them may call
 * `console.*` or `process.std*.write`. (`mcp/`, `scripts/` and `bin/` DO own
 * their stdout contract and keep their writes.)
 *
 * This module is the general-purpose replacement sink: one `createNdjsonLogger`
 * instance over `<global pi-lens dir>/extension.log`, per the single-writer
 * invariant in AGENTS.md. Subsystems that already own a log (tree-sitter,
 * review-graph, cascade, latency, sessionstart) route to THAT log instead —
 * this file is for the areas that had no sink at all.
 *
 * Three-channels rule (#482/#484/#485): everything written here is
 * LOG-audience. A genuinely user-facing degradation must ALSO reach the human
 * through the host's own render path (`ctx.ui.notify` / a display-only session
 * entry) — never a raw write.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { isTestMode } from "./env-utils.js";
import { getGlobalPiLensLogDir } from "./probe-home-state.js";
import { getMaxLogSizeMB } from "./log-rotation-limits.js";
import { createNdjsonLogger } from "./ndjson-logger.js";
import { getProcessSingleton } from "./process-singletons.js";
import { getTurnId } from "./turn-context.js";

export const EXTENSION_LOG_FILE = path.join(
	getGlobalPiLensLogDir(),
	"extension.log",
);

const writer = createNdjsonLogger({
	filePath: EXTENSION_LOG_FILE,
	maxBytes: getMaxLogSizeMB() * 1024 * 1024,
});

/**
 * `error`/`warn` mirror the console methods they replaced; `debug` is the level
 * the previously verbose-gated client loggers write at (the gate is preserved
 * at the call site — see `createSubsystemLogger`).
 */
export type ExtensionLogLevel = "error" | "warn" | "debug";

export interface ExtensionLogEntry {
	/** Owning area, e.g. `dispatch`, `format`, `lens-config`. */
	subsystem: string;
	message: string;
	/** Defaults to `error` (the level every migrated ungated site wrote at). */
	level?: ExtensionLogLevel;
	metadata?: Record<string, unknown>;
	turnId?: string;
}

export function logExtension(entry: ExtensionLogEntry): void {
	if (isTestMode()) return;
	writer.log({
		ts: new Date().toISOString(),
		pid: process.pid,
		turnId: getTurnId(),
		level: entry.level ?? "error",
		subsystem: entry.subsystem,
		message: entry.message,
		...(entry.metadata ? { metadata: entry.metadata } : {}),
	});
}

/**
 * Drop-in replacement for the `verbose ? (msg) => console.error(...) : () => {}`
 * shape that ~20 clients hand-rolled. The returned value is CALLABLE (so the
 * `this.log = createSubsystemLogger("ruff")` migration is a one-line swap) and
 * also carries explicit `error`/`warn`/`debug` methods.
 *
 * Gating stays at the call site: `verbose ? createSubsystemLogger(x) : noop`
 * keeps the exact same "written only when verbose" semantics — what changed is
 * the SINK, not the gate, so turning verbose on can never corrupt the frame.
 */
export interface SubsystemLogger {
	(message: string, metadata?: Record<string, unknown>): void;
	error(message: string, metadata?: Record<string, unknown>): void;
	warn(message: string, metadata?: Record<string, unknown>): void;
	debug(message: string, metadata?: Record<string, unknown>): void;
}

export function createSubsystemLogger(
	subsystem: string,
	defaultLevel: ExtensionLogLevel = "debug",
): SubsystemLogger {
	const at =
		(level: ExtensionLogLevel) =>
		(message: string, metadata?: Record<string, unknown>): void => {
			logExtension({ subsystem, message, level, metadata });
		};
	const logger = at(defaultLevel) as SubsystemLogger;
	logger.error = at("error");
	logger.warn = at("warn");
	logger.debug = at("debug");
	return logger;
}

/** No-op with the `SubsystemLogger` shape, for the verbose-off branch. */
export function noopSubsystemLogger(): SubsystemLogger {
	// SAFETY: `SubsystemLogger` is a callable with `error`/`warn`/`debug`
	// properties. TypeScript cannot type a function literal that gains its
	// properties on the following lines, so the cast runs ahead of the three
	// assignments that complete the shape. Every member of the interface is
	// assigned before `noop` escapes this function.
	const noop = (() => {}) as unknown as SubsystemLogger;
	noop.error = () => {};
	noop.warn = () => {};
	noop.debug = () => {};
	return noop;
}

export function getExtensionLogPath(): string {
	return EXTENSION_LOG_FILE;
}

/** Resolve once all enqueued extension-log writes are on disk (tests/shutdown). */
export function flushExtensionLog(): Promise<void> {
	return writer.flush();
}

/** Teardown-only: force queued entries to disk before the process exits. */
export function flushExtensionLogSync(): void {
	writer.flushSync();
}

// --- Defense in depth: the console reroute -----------------------------------

const CONSOLE_METHODS = [
	"log",
	"info",
	"warn",
	"error",
	"debug",
	"trace",
	"dir",
] as const;

type ConsoleMethod = (typeof CONSOLE_METHODS)[number];

type ConsoleFn = (...args: unknown[]) => void;

/**
 * The one console guard of the process (#6749). Every `/reload` evaluates this
 * module again; a guard per copy wrapped the previous copy's wrapper, so the
 * console held every copy ever loaded. The first user builds the wrappers and
 * its log is their sink (every copy appends to the same file); a later copy
 * adopts them. Nothing here may hold a reference to a later copy, so its share
 * is two counts, and the store carries `true`, never a function.
 */
interface ConsoleGuard {
	/** Copies that installed the guard; the last to leave restores. */
	users: number;
	/** Copies whose module-evaluation window is open (0 or 1 in practice). */
	moduleLoadWindows: number;
	/** The capture window every copy shares, so any copy's window captures. */
	storage: AsyncLocalStorage<true> | undefined;
	/** What is on `console` now, and what an exact restore puts back. */
	readonly patches: Map<
		ConsoleMethod,
		{ original: ConsoleFn; replacement: ConsoleFn }
	>;
	/** The first user's {@link wrapConsoleMethod}. */
	wrap: typeof wrapConsoleMethod;
}

const consoleGuard = getProcessSingleton(
	"console-guard",
	1,
	(): ConsoleGuard => ({
		users: 0,
		moduleLoadWindows: 0,
		storage: undefined,
		patches: new Map(),
		wrap: wrapConsoleMethod,
	}),
);

/** The dispatcher that stands in for `original` on `console` (#1434). */
function wrapConsoleMethod(
	method: ConsoleMethod,
	original: ConsoleFn,
): ConsoleFn {
	return (...args) => {
		if (!isConsoleCaptureActive()) {
			original.apply(console, args);
			return;
		}
		logExtension({
			subsystem: "console",
			level:
				method === "warn" ? "warn" : method === "error" ? "error" : "debug",
			message: formatConsoleArgs(args),
			metadata: { method },
		});
	};
}

/** Whether THIS copy is one of the guard's users. */
let consoleGuardInstalled = false;

/**
 * The async capture window (#1434).
 *
 * The guard must catch pi-lens's own writes without swallowing the host's. pi's
 * one-shot CLI commands print through `console.log`, so a permanent global
 * reroute makes `pi list` print nothing in any project whose cwd loads the
 * extension first. The store answers "is pi-lens executing right now?" and
 * `AsyncLocalStorage` carries that answer into every promise, timer and
 * callback created inside the window — so an async handler still captures after
 * an `await`, while host code outside the window keeps its real sink.
 *
 * Built LAZILY (S1b, #1434 review): an active `AsyncLocalStorage` enables an
 * async_hooks init hook for every promise in the process on Node 22 — the same
 * hazard `tree-sitter-client.ts`'s `parseCacheMeasurement.disable()` comment
 * documents — so constructing one at module scope taxes every `await` in the
 * host even when the kill switch (`PI_LENS_CONSOLE_GUARD=0`) or test mode means
 * the guard never installs and nothing ever reads the store. Construction is
 * deferred to the first `runInConsoleCaptureWindow` call, and only happens once
 * `installConsoleGuard()` has actually installed (never under the kill switch
 * or test mode, since `consoleGuardInstalled` stays false in both).
 */
function getConsoleCaptureStorage(): AsyncLocalStorage<true> | undefined {
	if (!consoleGuardInstalled) return undefined;
	consoleGuard.storage ??= new AsyncLocalStorage<true>();
	return consoleGuard.storage;
}

/**
 * Module evaluation is the one window `AsyncLocalStorage` cannot wrap: the
 * module graph is evaluated by the loader, not by a pi-lens call. It is
 * synchronous, so a plain flag is enough (#1333's original concern — a
 * transitively loaded dependency writing during its own init). This copy's flag;
 * the guard counts the open ones.
 */
let moduleLoadWindowOpen = false;

/**
 * True while pi-lens owns execution, so console writes belong in the log.
 *
 * `consoleGuard.storage` may not have been constructed yet (S1b) — that state
 * means "no window was ever opened through `runInConsoleCaptureWindow`", i.e.
 * the same as an empty store, so it reads as "no window" rather than throwing.
 */
export function isConsoleCaptureActive(): boolean {
	return (
		consoleGuard.moduleLoadWindows > 0 ||
		consoleGuard.storage?.getStore() === true
	);
}

/**
 * Open the module-evaluation window. Called by `clients/console-guard-install.ts`
 * before any other pi-lens module evaluates.
 *
 * The window closes explicitly at the end of `index.ts`. The backstop below
 * closes it anyway if that never runs (an import throws, or the entry changes
 * shape), because a leaked window would capture the host's output — the very
 * bug this design fixes. Module evaluation is synchronous, so the end of the
 * current macrotask is always past it. The timer is unref'd, so it can never
 * hold a one-shot CLI process open (defect shape 4).
 */
export function openModuleLoadConsoleWindow(): void {
	if (moduleLoadWindowOpen) return;
	moduleLoadWindowOpen = true;
	consoleGuard.moduleLoadWindows += 1;
	const backstop = setImmediate(closeModuleLoadConsoleWindow);
	backstop.unref?.();
}

/** Close the module-evaluation window. Idempotent. */
export function closeModuleLoadConsoleWindow(): void {
	if (!moduleLoadWindowOpen) return;
	moduleLoadWindowOpen = false;
	consoleGuard.moduleLoadWindows -= 1;
}

/**
 * Run `fn` inside a capture window. Console writes from `fn`, and from anything
 * `fn` schedules, go to the extension log instead of the terminal.
 *
 * When the guard was never installed (kill switch or test mode), there is
 * nothing for a window to gate — `installConsoleGuard`'s own dispatcher is the
 * only reader of `isConsoleCaptureActive()`, and it short-circuits before that
 * call in both cases. Skip constructing the `AsyncLocalStorage` (S1b) and run
 * `fn` directly.
 */
export function runInConsoleCaptureWindow<T>(fn: () => T): T {
	const storage = getConsoleCaptureStorage();
	if (!storage) return fn();
	return storage.run(true, fn);
}

/** A rule put around every function pi-lens hands to the host. */
export type EntryPointWrapper = (fn: ConsoleFn) => ConsoleFn;

function inCaptureWindow<T extends ConsoleFn | ((...args: never[]) => unknown)>(
	fn: T,
): T {
	// SAFETY: the wrapper forwards `this` and every argument to `fn` unchanged
	// and returns its result unchanged, so it is call-compatible with `T` at
	// runtime. TypeScript cannot prove that for a generic `T` it did not
	// construct, because a variadic `(...args: unknown[]) => unknown` is not
	// assignable to an arbitrary function type. The invariant is the
	// pass-through itself: change the body to alter arguments or the return
	// value and this cast stops being true.
	return function (this: unknown, ...args: unknown[]): ReturnType<T> {
		return runInConsoleCaptureWindow(() =>
			(fn as (...a: unknown[]) => unknown).apply(this, args),
		) as ReturnType<T>;
	} as unknown as T;
}

/**
 * True for every host API member that can hand pi-lens's own functions back to
 * the host to be called later: `on(event, handler)` and any `register*`
 * method (`registerTool`, `registerCommand`, `registerMessageRenderer`,
 * `registerShortcut`, `registerFlag`, `registerMarkdownTransformer`,
 * `registerEntryRenderer`, `registerProvider`, and any the host adds later).
 *
 * This is a DENY-LIST, not an allow-list (#1434 S1a review): every member
 * matching this predicate gets its function arguments wrapped, with no
 * per-method exemption. The earlier allow-list form (only `on` and
 * `registerTool`) let the 9 `registerCommand` call sites and
 * `registerMessageRenderer` bypass the window, regressing #1333 for those
 * paths — a host callback fired for one of them would still write straight to
 * the terminal.
 */
function isCaptureSeam(prop: PropertyKey): boolean {
	return (
		prop === "on" || (typeof prop === "string" && prop.startsWith("register"))
	);
}

/**
 * True for a host SCHEMA value that happens to be callable.
 *
 * A tool definition's `parameters` is DATA the host reads, not a pi-lens
 * callback — but the schema builder pi-lens imports is host-provided
 * (`clients/deps/typebox.ts`: the host resolves the bare `typebox`
 * specifier), and on a host whose builders are ArkType-style the schema is a
 * FUNCTION. `@oh-my-pi/pi-coding-agent` rewrites an extension's `typebox`
 * import to its own `src/extensibility/legacy-typebox.ts`, which re-exports
 * `@oh-my-pi/omptype`'s builders; those return a callable whose prototype
 * carries `toJsonSchema`/`assert`. `inCaptureWindow` returns a plain rest
 * wrapper with neither, so the host falls off its ark branch, the wire schema
 * degrades to `undefined`, and every xd:// device renders `type Args =
 * unknown` and rejects every call with `root: schema must be an object or
 * boolean` (#3195).
 *
 * The predicate IS the host's own, copied from `@oh-my-pi/pi-ai@18.2.4`
 * `src/utils/schema/wire.ts:21-27` (`isArkSchema`) — the same test the host's
 * `applyToolProxy` (`@oh-my-pi/pi-coding-agent@18.2.4`
 * `src/extensibility/tool-proxy.ts:26`) uses to leave a callable schema
 * unbound for exactly this hazard ("`bind()` … drops the schema surface …
 * so a bound schema later stringifies to `undefined`"). Matching it means
 * pi-lens declines to wrap precisely the values the host reads as schemas,
 * and still wraps everything else.
 * `tests/clients/pi-host-callable-schema-contract.test.ts` asserts against
 * that upstream predicate (and against a fixture measured from a real
 * `@oh-my-pi/omptype@18.2.4` schema), not against this copy of it.
 *
 * Deliberately NOT an allow-list of handler keys (`execute`, `renderResult`,
 * `handler` — the measured set today): that is `isCaptureSeam`'s #1434 S1a
 * mistake one level down (defect shape 34, spelling enumerator). The host's
 * own `ToolDefinition` already declares `onSession`, `renderCall` and
 * `shellEnv`, and `registerCommand` takes `getArgumentCompletions`; the day
 * pi-lens adopts one of those, an allow-list drops its console capture
 * SILENTLY — the #1333 regression this seam exists to prevent — while this
 * predicate keeps wrapping it.
 */
function isCallableSchema(value: unknown): boolean {
	return (
		typeof value === "function" &&
		typeof (value as { toJsonSchema?: unknown }).toJsonSchema === "function" &&
		typeof (value as { assert?: unknown }).assert === "function"
	);
}

/**
 * Wrap every function value found in `value`, in place. Handles the two
 * shapes a `register*`/`on` call takes today: a function passed directly
 * (`on(event, handler)`, `registerMessageRenderer(type, fn)`), and a
 * function ONE level inside a plain options/definition object
 * (`options.handler`, `tool.execute`).
 *
 * Only the property walk screens for a callable schema (#3195): every
 * function pi-lens passes as a register argument DIRECTLY is a handler
 * (`on`, `registerMessageRenderer`), measured across the whole activation,
 * so a schema can only ever arrive as a property of a definition object.
 *
 * Deliberately NOT recursive past that one level (#1434 perf review): a tool
 * definition's `parameters`/`schema` is a large, deeply nested TypeBox object
 * that holds no functions, but walking its full tree on every `registerTool`
 * call — across every tool, on every extension activation, across the many
 * test files that re-activate the extension per case — measurably slowed
 * activation (a wiring test tripped its 5s budget under transform load; see
 * the commit body for the measured before/after). Checking only the
 * argument's own top-level keys is O(keys), independent of how deep an
 * unrelated nested value's own structure goes, and covers every shape
 * PI-LENS actually registers (`options.handler`, `tool.execute` — never two
 * levels deep). It does NOT cover every shape the host's `ExtensionAPI` type
 * permits: `registerProvider`'s `config.oauth.*` callbacks sit two levels
 * deep and `config.models[]` sits behind a skipped array. pi-lens never
 * calls `registerProvider`; extend the descent if that changes (same known-
 * gap convention as the `pi.events` note in AGENTS.md).
 *
 * Mutates the object in place rather than copying — a spread copy would drop
 * non-enumerable or prototype-carried members of a definition object (defect
 * shape 5), and these definitions are pi-lens's own, built just above the
 * register call.
 */
function wrapFunctionsInPlace<T>(value: T, enter: EntryPointWrapper): T {
	if (typeof value === "function") {
		return inCaptureWindow(enter(value as ConsoleFn)) as T;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return value;
	}
	const obj = value as Record<string, unknown>;
	for (const key of Object.keys(obj)) {
		const propValue = obj[key];
		if (typeof propValue === "function" && !isCallableSchema(propValue)) {
			assignWrapped(obj, key, enter(propValue as ConsoleFn));
		}
	}
	return value;
}

/**
 * Assign a wrapped function back onto `obj[key]`, degrading instead of
 * throwing or dropping the registration when the property resists (S2b).
 * ESM is always strict mode, so assigning into a non-writable data property
 * throws a `TypeError`; `Object.defineProperty` is tried next (it can
 * redefine a configurable-but-non-writable property); if both fail the
 * property is frozen solid, so the ORIGINAL unwrapped function is left in
 * place — the registration still succeeds, just without the console-capture
 * net for that one callback, which is strictly better than the tool/command
 * never registering at all.
 */
function assignWrapped(
	obj: Record<string, unknown>,
	key: string,
	fn: ConsoleFn,
): void {
	const wrapped = inCaptureWindow(fn);
	try {
		obj[key] = wrapped;
		return;
	} catch {
		// Non-writable data property — fall through to defineProperty.
	}
	try {
		Object.defineProperty(obj, key, {
			value: wrapped,
			writable: true,
			configurable: true,
			enumerable: true,
		});
	} catch {
		// Frozen solid: leave the original unwrapped function in place rather
		// than throwing (which would abort the whole register call) or silently
		// dropping it.
	}
}

/**
 * Wrap the host extension API so every pi-lens entry point runs in a capture
 * window.
 *
 * pi calls our event handlers and tool bodies from its own async context, so a
 * window opened during registration does not reach them. Wrapping every
 * `register*`/`on` seam (see `isCaptureSeam`) covers every current and future
 * handler from one place, instead of a hand-maintained list of call sites.
 * Everything else forwards untouched, except it is bound to `target` (S3a) so
 * a destructured reference (`const { getFlag } = pi`) keeps working, and
 * wrapper functions are memoized per-proxy in `wrapperCache` (S3b) so
 * `proxy.on === proxy.on` — code that compares handler identity, or a test
 * asserting a mock was called with a specific function reference across two
 * reads of the same property, sees a stable value.
 *
 * `enter` wraps each entry point once more, inside its window: the activation's
 * own rule for every call pi makes into it.
 */
export function withConsoleCaptureWindows<T extends object>(
	api: T,
	enter: EntryPointWrapper = (fn) => fn,
): T {
	const wrapperCache = new Map<PropertyKey, unknown>();
	const proxy: T = new Proxy(api, {
		get(target, prop) {
			// A non-configurable, non-writable OWN data property is a proxy
			// invariant: the get trap MUST return the exact value the target
			// holds, or the engine throws a TypeError on read. Degrade to the raw
			// value instead of tripping that invariant (S2a) — a frozen host API
			// loses the capture window for that member, but keeps working.
			const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
			if (
				descriptor &&
				descriptor.writable === false &&
				descriptor.configurable === false
			) {
				return descriptor.value;
			}
			const cached = wrapperCache.get(prop);
			if (cached !== undefined) return cached;
			const value = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			const method = value as (...args: unknown[]) => unknown;
			// A host that returns `this` for chaining would hand back the raw API,
			// so a chained `on(...).on(...)` would register an unwrapped handler.
			// Keep the proxy on the chain.
			const keepProxy = <TResult>(result: TResult): TResult | T =>
				Object.is(result, target) ? proxy : result;
			// Pass-through members are cached too (S3a/S3b: `proxy.getFlag ===
			// proxy.getFlag`), but the cached wrapper re-reads `target[prop]` on
			// EVERY call rather than closing over `method` -- a plain
			// `method.bind(target)` pins the function reference captured at first
			// access, so a host (or a test simulating one) that reassigns its own
			// method after registration would silently keep calling the stale one.
			// Re-reading keeps the cached wrapper's identity stable while staying
			// live to whatever `target[prop]` currently is.
			const wrapper = isCaptureSeam(prop)
				? (...args: unknown[]) => {
						const wrapped = args.map((arg) => wrapFunctionsInPlace(arg, enter));
						return keepProxy(method.apply(target, wrapped));
					}
				: (...args: unknown[]) => {
						const current = Reflect.get(target, prop, target) as (
							...a: unknown[]
						) => unknown;
						return current.apply(target, args);
					};
			wrapperCache.set(prop, wrapper);
			return wrapper;
		},
	});
	return proxy;
}

function formatConsoleArgs(args: unknown[]): string {
	return args
		.map((arg) => {
			if (typeof arg === "string") return arg;
			if (arg instanceof Error) return arg.stack ?? arg.message;
			try {
				return JSON.stringify(arg) ?? String(arg);
			} catch {
				return String(arg);
			}
		})
		.join(" ");
}

/**
 * Patch every console method on the extension entry path so a transitively
 * loaded dependency cannot write raw bytes into pi's frame — the pi-side
 * mirror of `mcp/server.ts`'s `console.log = console.error` guard, which
 * protects the JSON-RPC stdout channel for the same structural reason.
 *
 * The patch is a DISPATCHER, not a permanent reroute (#1434). It sends a write
 * to the extension log only while pi-lens owns execution; every other write
 * goes to the original console method. pi's own one-shot CLI commands print
 * through `console.log`, so an unconditional reroute silenced them: `pi list`
 * exited 0 with no output in any project whose cwd loaded the extension first.
 *
 * This is a NET, not the fix: pi-lens's own sites are migrated to real sinks
 * with real schemas. Idempotent, and inert under test mode (vitest owns the
 * console) and under `PI_LENS_CONSOLE_GUARD=0`.
 *
 * One patch per process: a second copy adopts the wrappers it finds. It patches
 * only a method that is not currently ours, which is the first install, a method
 * another extension replaced since, or one an older pi-lens build (before
 * #6749) wrapped by itself; that wrapper stays below ours and passes through.
 *
 * Returns true when this call made this copy a user of the guard.
 */
export function installConsoleGuard(): boolean {
	if (consoleGuardInstalled) return false;
	if (isTestMode()) return false;
	if (process.env.PI_LENS_CONSOLE_GUARD === "0") return false;
	consoleGuardInstalled = true;
	if (consoleGuard.users === 0) consoleGuard.wrap = wrapConsoleMethod;
	consoleGuard.users += 1;
	// SAFETY: re-views `console` as a string-keyed record so the loop below can
	// read and replace methods by name. `ConsoleMethod` is the union of keys
	// that exist on `Console`, and each read is guarded by `typeof current ===
	// "function"` before use, so a host whose console lacks a method is skipped
	// rather than patched with undefined.
	const target = console as unknown as Record<ConsoleMethod, unknown>;
	for (const method of CONSOLE_METHODS) {
		const current = target[method];
		if (typeof current !== "function") continue;
		if (current === consoleGuard.patches.get(method)?.replacement) continue;
		const original = current as ConsoleFn;
		const replacement = consoleGuard.wrap(method, original);
		consoleGuard.patches.set(method, { original, replacement });
		target[method] = replacement;
	}
	return true;
}

/**
 * Restore the exact console methods captured at install time, once no other live
 * copy still uses the guard.
 *
 * A method someone else patched after us is left alone — restoring it would
 * clobber their replacement. Returns true when this copy was a user.
 */
export function uninstallConsoleGuard(): boolean {
	if (!consoleGuardInstalled) return false;
	consoleGuardInstalled = false;
	consoleGuard.users -= 1;
	if (consoleGuard.users > 0) return true;
	// SAFETY: same re-view as `installConsoleGuard`. Only keys the guard
	// recorded at install time are written back, and only when the current
	// value is still the guard's replacement, so a method someone else patched
	// afterwards is left alone.
	const target = console as unknown as Record<ConsoleMethod, unknown>;
	for (const [method, { original, replacement }] of consoleGuard.patches) {
		if (target[method] === replacement) target[method] = original;
	}
	consoleGuard.patches.clear();
	return true;
}

/** Test-only: uninstall the guard and close every open capture window. */
export function _resetConsoleGuardForTests(): void {
	uninstallConsoleGuard();
	closeModuleLoadConsoleWindow();
	consoleGuard.storage = undefined;
}
