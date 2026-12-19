/**
 * Environment / config input helpers.
 *
 * Small, dependency-free utilities used by logger modules and runtime tuning
 * knobs to keep duplicated env-handling expressions in a single place. Its one
 * import, `bounded-cache.ts`, is itself a dependency leaf.
 */

import { BoundedFifoMap } from "./bounded-cache.js";

/**
 * True when pi-lens should suppress side-effecting log writes — e.g. inside
 * the vitest test runner, or when callers explicitly set `PI_LENS_TEST_MODE=1`.
 *
 * Resolution:
 *   - `PI_LENS_TEST_MODE === "1"` → true (explicit opt-in)
 *   - `VITEST` set and `PI_LENS_TEST_MODE !== "0"` → true (vitest default, with explicit opt-out)
 *   - otherwise false
 *
 * Replaces the boolean previously duplicated verbatim in ~10 logger modules.
 */
export function isTestMode(): boolean {
	if (process.env.PI_LENS_TEST_MODE === "1") return true;
	if (isVitestProcess() && process.env.PI_LENS_TEST_MODE !== "0") return true;
	return false;
}

/** Boolean diagnostic switch: only the literal "1" turns it on (#5419). */
export function isPublishDebugEnabled(): boolean {
	return process.env.PILENS_PUB_DEBUG === "1";
}

/** Raw Vitest runner marker (the real-pi and logging-opt-out lanes). */
export function isVitestProcess(): boolean {
	return Boolean(process.env.VITEST);
}

/**
 * The ONE test-seam gate (#6008): three explicit openers —
 * `PI_LENS_TEST_MODE=1`, a Vitest runner (`VITEST`), or the explicit scanner
 * harness opt-in `PI_LENS_TEST_SCANNER_HARNESS=1` — and no ambient
 * `NODE_ENV=test`. `PI_LENS_TEST_MODE=0` closes the runner marker even under
 * Vitest; the scanner harness opt-in stays explicit. A production process
 * honours no ambient test-only variable.
 */
export function isTestSeamEnabled(): boolean {
	if (process.env.PI_LENS_TEST_MODE === "1") return true;
	if (process.env.PI_LENS_TEST_SCANNER_HARNESS === "1") return true;
	if (process.env.PI_LENS_TEST_MODE === "0") return false;
	return isVitestProcess();
}

/** Named production exception: rpc-load-check runs the installed package with
 * VITEST/NODE_ENV cleared because it asserts on live logs, so PI_LENS_TEST_MODE=1
 * would silence every log it reads. The cost is one main-thread snapshot write. */
const TEST_ONLY_LIVE_IN_PRODUCTION = new Set([
	"PI_LENS_TEST_SNAPSHOT_WORKER_FAIL",
]);

/** The ONE read of a test-only environment variable; undefined outside tests. */
export function testOnlyEnv(name: string): string | undefined {
	if (!isTestSeamEnabled() && !TEST_ONLY_LIVE_IN_PRODUCTION.has(name))
		return undefined;
	return process.env[name];
}

/** Test-only positive integer knob, through the shared numeric rule. */
export function testOnlyPositiveIntEnv(
	name: string,
	fallback: undefined,
	max?: number,
	beyondSafe?: "default" | "max",
): number | undefined {
	if (!isTestSeamEnabled()) return fallback;
	return positiveIntEnv(name, fallback, max, beyondSafe);
}

/** Test-only non-negative integer knob, through the shared numeric rule. */
export function testOnlyNonNegativeIntEnv(
	name: string,
	fallback: number,
	max?: number,
): number;
export function testOnlyNonNegativeIntEnv(
	name: string,
	fallback: undefined,
	max?: number,
): number | undefined;
export function testOnlyNonNegativeIntEnv(
	name: string,
	fallback: number | undefined,
	max?: number,
): number | undefined {
	if (!isTestSeamEnabled()) return fallback;
	return nonNegativeIntEnv(name, fallback as number, max);
}

/**
 * The test npm script the installer runs instead of the package manager, or
 * `undefined` (#6166). The ONE read behind both `installer/index.ts` and
 * `installer/managed-tool-refresh.ts`.
 *
 * Deliberately NARROWER than `isTestMode()`: only an explicit
 * `PI_LENS_TEST_MODE=1` may swap the package-manager binary for `node <script>`.
 * A bare `VITEST` (what `isTestMode()` also accepts) must not, because a test
 * that merely runs under vitest, with a stray `PI_LENS_TEST_NPM_SCRIPT` in its
 * environment, would then run a script instead of a real install and read as a
 * pass. Read per call, never memoised.
 */
export function testNpmScriptOverride(): string | undefined {
	return process.env.PI_LENS_TEST_MODE === "1"
		? process.env.PI_LENS_TEST_NPM_SCRIPT
		: undefined;
}

/**
 * The ONE read of the tool-install kill switch (#5231). Every path that can
 * download or run an installer (the managed installer, govulncheck's
 * `go install`) asks here and answers "unavailable" without
 * spawning when it is true. `tests/config/install-kill-switch-census.test.ts`
 * pins each install spawn to a consult of this function.
 *
 * Read per call, never memoised: a test or a host that sets the variable after
 * import must still be honoured.
 */
export function isToolInstallDisabled(): boolean {
	return process.env.PI_LENS_DISABLE_TOOL_INSTALL === "1";
}

/**
 * The ONE read of the language-server install kill switch. Distinct from
 * {@link isToolInstallDisabled}: it gates LSP server installs only, so a user
 * can keep managed formatters while freezing server downloads.
 */
export function isLspInstallDisabled(): boolean {
	return process.env.PI_LENS_DISABLE_LSP_INSTALL === "1";
}

/**
 * Coerce an arbitrary input to a non-negative finite number, or 0 otherwise.
 * NOT for environment text: a `PI_LENS_*` number goes through
 * {@link nonNegativeIntEnv} or {@link positiveIntEnv}. This is for a number a
 * config file or an option already holds.
 *
 * Use this to gate config values before they flow into `Math.max` /
 * `Math.min` / `setTimeout`. `Number(undefined)` is `NaN`, and a single NaN
 * argument makes `Math.max` return NaN, which `setTimeout` silently treats
 * as 0 — see the runner-timeout-floor regression caught in PR #109.
 *
 * @example
 * ```ts
 * const floor = Math.max(
 *   positiveIntEnv("PI_LENS_KNOB_MS", 0),
 *   toPositiveFinite(loadedConfig?.knobMs),
 *   0,
 * );
 * ```
 */
export function toPositiveFinite(value: unknown): number {
	const num = typeof value === "number" ? value : Number(value);
	return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * The ONE text rule every numeric `PI_LENS_*` knob shares (#6166): the whole
 * value is a whole decimal number, an optional `ms` suffix and surrounding
 * spaces (`\d+` then an optional `ms`, trimmed). `12`, ` 12 ` and `12ms` are 12. Anything else
 * is refused, and a refused value is the knob's default: `10s`, `2m`, `2e5`,
 * `-5`, `12.5`, `Infinity`, `12MS` (the suffix is lower case) and `abc`. A unit
 * the text does not carry is never guessed (`10s` was 10 ms, `2m` was 2 ms and
 * `2e5` was 2 ms through a leading-integer parse, a 1000x shorter install
 * budget than the default and no record of it).
 *
 * A BLANK is not text the rule refuses: a variable that is set but empty or all
 * whitespace reads as unset, the default with no record (maintainer decision,
 * #6166, 2026-12-15; {@link knobText}).
 *
 * The rule trims first and then matches one optional `ms` group. A pattern with
 * a `\s*` on each side of the optional group shares its spaces between the two,
 * so a refused `1` + 64000 spaces + `x` took 2 s per read.
 *
 * What a zero means then decides the reader, and the rule applies to the parsed
 * integer, not the text:
 *
 * - {@link nonNegativeIntEnv}: zero is a VALUE (a debounce, grace or backoff
 *   that `0` switches off).
 * - {@link positiveIntEnv}: zero is INVALID (a timeout, budget, count or window
 *   where `0` would mean "no wait" or "nothing").
 *
 * An UNSET or blank variable is the default and says nothing. A set variable
 * the rule refuses is the default too, and the first one per knob lands in
 * {@link getInvalidEnvKnobs}, which the degradation ledger folds into its
 * `env-knob-invalid` row (once per knob per process: a boundary reset would
 * erase a refusal a module-load constant recorded before the first session).
 * A consumer never parses a `PI_LENS_*` number itself
 * (`tests/config/env-knob-parse-census.test.ts`).
 */
const KNOB_TEXT = /^(\d+)(?:\s*ms)?$/;

/**
 * The rule above, as the one function both readers call: the integer the whole
 * text names, or `undefined` for text the rule refuses (and for a digit string
 * too long to be finite, which names no number a timer or a count could use).
 * Pure: it records nothing. The readers record, because they know the knob's
 * name.
 */
function parseKnobInteger(raw: string): number | undefined {
	const match = KNOB_TEXT.exec(raw.trim());
	if (!match) return undefined;
	const parsed = Number(match[1]);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The text of a numeric knob, or `undefined` when it is unset or blank (empty
 * or only whitespace): both read as the default, silently (maintainer decision,
 * #6166, 2026-12-15). The ONE place the readers answer a blank, so the two
 * cannot disagree on it again (#5419).
 */
function knobText(name: string): string | undefined {
	const raw = process.env[name];
	return raw === undefined || raw.trim() === "" ? undefined : raw;
}

/** Names kept in the invalid-value tally; the numeric knobs number well under it. */
const MAX_INVALID_ENV_KNOBS = 128;
/** The raw text kept per knob; the ledger bounds it again at fold time. */
const INVALID_ENV_RAW_MAX = 80;

interface InvalidEnvKnob {
	readonly name: string;
	readonly raw: string;
	readonly rule: "non-negative" | "positive";
}

const invalidEnvKnobs = new BoundedFifoMap<string, InvalidEnvKnob>(
	MAX_INVALID_ENV_KNOBS,
);

function noteInvalidEnvKnob(
	name: string,
	raw: string,
	rule: InvalidEnvKnob["rule"],
): void {
	if (invalidEnvKnobs.has(name)) return;
	invalidEnvKnobs.set(name, {
		name,
		raw: raw.slice(0, INVALID_ENV_RAW_MAX),
		rule,
	});
}

/**
 * The knobs whose value was set and refused, one row per knob
 * (first raw value wins). Pulled by `degradation-ledger.ts` at read time: this
 * module is a dependency leaf of the loggers the ledger writes through, so it
 * cannot import the ledger without a no-client-cycles cycle (the same inversion
 * `getPathIdentityFallbacks` uses).
 */
export function getInvalidEnvKnobs(): readonly InvalidEnvKnob[] {
	return [...invalidEnvKnobs.values()];
}

/**
 * Test-only. The tally is process-lifetime on purpose, not re-armed at a
 * session boundary: a knob read at module load (a `const` another module
 * computes once) records its refusal before the first `session_start`, and a
 * boundary reset would erase the only record it will ever make. The tally
 * holds at most one row per knob name, so it stays bounded for the process.
 */
export function _resetInvalidEnvKnobsForTests(): void {
	invalidEnvKnobs.clear();
}

/**
 * The ONE read of a non-negative integer `PI_LENS_*` knob (#5419). An unset
 * variable is the default, and an explicit `0` is a value: a knob whose
 * documented setting is "0 disables" can be set to it. A value the text rule
 * refuses is the default and is recorded once ({@link getInvalidEnvKnobs}). A
 * value above `max` is `max`.
 *
 * `fallback` may be `undefined` for a knob whose absence is itself an answer
 * (a caller that chains to another source): the reader then returns
 * `undefined` for an unset or invalid value.
 *
 * Reads `process.env` on each call. A caller that stores the result keeps it
 * for its own lifetime.
 */
export function nonNegativeIntEnv(
	name: string,
	fallback: number,
	max?: number,
): number;
export function nonNegativeIntEnv(
	name: string,
	fallback: undefined,
	max?: number,
): number | undefined;
export function nonNegativeIntEnv(
	name: string,
	fallback: number | undefined,
	max: number = Number.POSITIVE_INFINITY,
): number | undefined {
	const raw = knobText(name);
	if (raw === undefined) return fallback;
	const parsed = parseKnobInteger(raw);
	if (parsed === undefined) {
		noteInvalidEnvKnob(name, raw, "non-negative");
		return fallback;
	}
	return Math.min(parsed, max);
}

/**
 * Node's largest timer delay (2^31-1 ms, about 24.8 days). A `setTimeout` or
 * `setInterval` delay above it is armed as 1 ms with a `TimeoutOverflowWarning`,
 * so an operator who writes "30 days" into an idle window gets an eviction one
 * millisecond after every use. A delay read from the environment is clamped to
 * it ({@link positiveIntEnv}'s `max`).
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * The delay to hand a timer: a finite `ms` capped at {@link MAX_TIMER_DELAY_MS}.
 * A read clamp bounds a knob, but a delay computed from it (a budget plus a
 * margin, a hold age minus the time already held) can still pass the ceiling,
 * so the cap goes where the computed delay is armed. A deadline compared with
 * `Date.now()` keeps its own value: the capped timer fires early and the
 * caller re-checks the deadline.
 *
 * A non-finite delay is returned unchanged, so the arm site sees exactly the
 * value it would have seen before the ceiling existed: Node arms `Infinity`
 * as a 1 ms timer, and a callee that owns the fallback for one — the installer
 * handing `safeSpawnAsync` a spawn budget — keeps that fallback (30 s) instead
 * of a 24.8-day ceiling hold.
 */
export function timerDelay(ms: number): number {
	return Number.isFinite(ms) && ms > MAX_TIMER_DELAY_MS
		? MAX_TIMER_DELAY_MS
		: ms;
}

/**
 * The ONE read of a positive-integer `PI_LENS_*` knob. An unset value is the
 * default; a value the text rule refuses, and a zero, is the default and is
 * recorded once ({@link getInvalidEnvKnobs}). A value above `max` is `max`: a
 * timer knob passes {@link MAX_TIMER_DELAY_MS}, a count knob passes nothing.
 *
 * `fallback` may be `undefined` for a knob whose absence is itself an answer
 * (see {@link nonNegativeIntEnv}).
 *
 * `beyondSafe` says what an integer past `Number.MAX_SAFE_INTEGER` (finite, but
 * no longer exact) is: `"default"` for the idle windows, which never read one as
 * a value, and `"max"` for the LSP client's wait budgets, whose own copy of this
 * parse accepted it and which now read it as the ceiling.
 *
 * Reads `process.env` on each call. A caller that stores the result keeps it
 * for its own lifetime.
 */
export function positiveIntEnv(
	name: string,
	fallback: number,
	max?: number,
	beyondSafe?: "default" | "max",
): number;
export function positiveIntEnv(
	name: string,
	fallback: undefined,
	max?: number,
	beyondSafe?: "default" | "max",
): number | undefined;
export function positiveIntEnv(
	name: string,
	fallback: number | undefined,
	max: number = Number.MAX_SAFE_INTEGER,
	beyondSafe: "default" | "max" = "default",
): number | undefined {
	const raw = knobText(name);
	if (raw === undefined) return fallback;
	const parsed = parseKnobInteger(raw);
	if (parsed !== undefined && parsed > 0) {
		if (Number.isSafeInteger(parsed)) return Math.min(parsed, max);
		if (beyondSafe === "max") return max;
	}
	noteInvalidEnvKnob(name, raw, "positive");
	return fallback;
}

/**
 * Factory for the lazy-memoized "positive-integer env override, else a
 * default" getter pattern repeated across `startup-scan.ts` (#699, #758) and
 * originally documented as house style in `runtime-config.ts` / `slow-fs.ts` /
 * `subagent-mode.ts` (#763).
 *
 * `get()` reads `process.env[envName]` through {@link positiveIntEnv} the
 * first time it's called, memoizes the result (or `fallback` when the env var
 * is unset or refused), and returns the memo on every subsequent call. `_resetForTests()` clears the memo so a test can flip the env var and
 * observe a fresh read (matching the existing `_resetForTests` convention).
 *
 * Deliberately does NOT touch `process.env` until `get()` is first called —
 * that's the entire point of the lazy pattern: importing a module must never
 * have a side effect on process env at load time.
 *
 * @example
 * ```ts
 * const _ttl = lazyEnvNumber("PI_LENS_STARTUP_SCAN_VERDICT_TTL_MS", DEFAULT_TTL_MS);
 * export const getStartupScanVerdictTtlMs = _ttl.get;
 * export const _resetStartupScanVerdictTtlForTests = _ttl._resetForTests;
 * ```
 */
export function lazyEnvNumber(
	envName: string,
	fallback: number,
): { get(): number; _resetForTests(): void } {
	let memo: number | undefined;
	return {
		get(): number {
			memo ??= positiveIntEnv(envName, fallback);
			return memo;
		},
		_resetForTests(): void {
			memo = undefined;
		},
	};
}

/**
 * Whether optional spawn-bracket CPU/RSS sampling is enabled (#6358).
 * `PI_LENS_SPAWN_USAGE=0` disables it; any other value, including unset and
 * blank, leaves the default enabled. Literal "0" only (#5419 boolean knobs).
 * Read per call so tests and a host that sets it after import agree.
 */
export function isSpawnUsageSamplingEnabled(): boolean {
	return process.env.PI_LENS_SPAWN_USAGE !== "0";
}

/**
 * The ONE read of the agent-nudge kill switch (#6166). `PI_LENS_AGENT_NUDGE=0`
 * disables the accumulator, the injection and the cross-process touch record
 * together, so the producer (`recent-touches.ts`) and the consumer
 * (`agent-nudge.ts`) ask here instead of each holding its own memo that a test
 * could reset out of step with the other.
 *
 * Read lazily and memoized: importing a module must not touch `process.env`.
 */
let agentNudgeEnabled: boolean | undefined;

export function isAgentNudgeEnabled(): boolean {
	agentNudgeEnabled ??= process.env.PI_LENS_AGENT_NUDGE !== "0";
	return agentNudgeEnabled;
}

/** Test-only: the single reset behind both modules' own `_resetFor*Tests`. */
export function _resetAgentNudgeEnabledForTests(): void {
	agentNudgeEnabled = undefined;
}
