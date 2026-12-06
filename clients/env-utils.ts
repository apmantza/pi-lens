/**
 * Environment / config input helpers.
 *
 * Small, dependency-free utilities used by logger modules and runtime tuning
 * knobs to keep duplicated env-handling expressions in a single place.
 */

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
	if (process.env.VITEST && process.env.PI_LENS_TEST_MODE !== "0") return true;
	return false;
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
 *
 * Use this to gate config / env values before they flow into `Math.max` /
 * `Math.min` / `setTimeout`. `Number(undefined)` is `NaN`, and a single NaN
 * argument makes `Math.max` return NaN, which `setTimeout` silently treats
 * as 0 — see the runner-timeout-floor regression caught in PR #109.
 *
 * @example
 * ```ts
 * const floor = Math.max(
 *   toPositiveFinite(process.env.PI_LENS_KNOB_MS),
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
 * The ONE read of a non-negative integer `PI_LENS_*` knob (#5419). An unset,
 * blank or whitespace-only variable is the default, and an explicit `0` is a
 * value: a knob whose documented setting is "0 disables" can be set to it. A
 * non-numeric or negative value is the default. A fraction floors.
 *
 * Reads `process.env` on each call. A caller that stores the result keeps it
 * for its own lifetime.
 */
export function nonNegativeIntEnv(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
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
 * The ONE read of a positive-integer `PI_LENS_*` knob that is parsed as a
 * leading integer: `12ms` is 12, which `docs/environment-variables.md` states
 * for `PI_LENS_LSP_NAV_REQUEST_TIMEOUT_MS`. An unset, blank, zero, negative,
 * non-numeric or infinite value is the default. A value above `max` is `max`: a
 * timer knob passes {@link MAX_TIMER_DELAY_MS}, a count knob passes nothing.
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
	max: number = Number.MAX_SAFE_INTEGER,
	beyondSafe: "default" | "max" = "default",
): number {
	const parsed = Number.parseInt(process.env[name] ?? "", 10);
	if (!(parsed > 0)) return fallback;
	if (Number.isSafeInteger(parsed)) return Math.min(parsed, max);
	return beyondSafe === "max" && Number.isFinite(parsed) ? max : fallback;
}

/**
 * Factory for the lazy-memoized "positive-finite-number env override, else a
 * default" getter pattern repeated across `startup-scan.ts` (#699, #758) and
 * originally documented as house style in `runtime-config.ts` / `slow-fs.ts` /
 * `subagent-mode.ts` (#763).
 *
 * `get()` reads `process.env[envName]` through {@link toPositiveFinite} the
 * first time it's called, memoizes the result (or `fallback` when the env var
 * is unset/non-finite/non-positive), and returns the memo on every subsequent
 * call. `_resetForTests()` clears the memo so a test can flip the env var and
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
			if (memo !== undefined) return memo;
			const envValue = toPositiveFinite(process.env[envName]);
			memo = envValue > 0 ? envValue : fallback;
			return memo;
		},
		_resetForTests(): void {
			memo = undefined;
		},
	};
}
