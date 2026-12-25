/**
 * The tool-probe spawn seam (#2894).
 *
 * A sibling of `tool-cwd.ts`: that module owns where a child that READS A
 * PROJECT starts, this one owns the fact that a child which reads no project
 * starts nowhere in particular.
 *
 * It is a module of its own rather than another export on `safe-spawn.ts`
 * deliberately. Every availability test in this repo fakes the process
 * boundary with `vi.mock("clients/safe-spawn.js", … { safeSpawnAsync })`, and
 * a same-module helper would call the module's own unmocked binding — the
 * probe would spawn for real while the test believed it had the boundary. One
 * module hop keeps every existing double production-faithful.
 */

import * as fs from "node:fs";
import { join } from "node:path";
import { getGlobalPiLensDir } from "./file-utils.js";
import { getProjectTrustState } from "./project-trust.js";
import type { SafeSpawnOptions, SpawnResult } from "./safe-spawn.js";
import { safeSpawnAsync } from "./safe-spawn.js";

/**
 * What a tool probe may set. `cwd` is deliberately ABSENT — see
 * {@link probeToolAsync}.
 */
export type ProbeSpawnOptions = Omit<SafeSpawnOptions, "cwd">;

/**
 * ONE seam for a cache-only package-runner (npx/bunx/pnpm-dlx) fallback:
 * a pi-lens-owned cwd, created before use, plus `stripNpmConfig` so the
 * project's `.npmrc` and the shell's npm config are never read (#4193, #4268
 * acceptance 3). PR #4233 introduces the same helper; this is the one
 * construction site both call. Every npx fallback in the repo passes the
 * result to its child options; config-sensitive tools that must run with the
 * project cwd (formatters reading `.prettierignore`) resolve the package to a
 * binary here first and then spawn that binary with the project cwd, so the
 * neutral cwd never costs them config discovery.
 *
 * `stripNpmConfig` rather than an `env` copy is deliberate: the spawn seam
 * merges `process.env` underneath any `env` override, so removing a key from
 * the override cannot remove it from the child (`getSpawnEnvironment`; MED-8).
 * The flag makes the seam delete the `npm_config_*` keys after the merge.
 */
export function getIsolatedNpxSpawnOptions(): Pick<
	SafeSpawnOptions,
	"cwd" | "stripNpmConfig"
> {
	const cwd = join(getGlobalPiLensDir(), "tools");
	fs.mkdirSync(cwd, { recursive: true });
	return { cwd, stripNpmConfig: true };
}

/**
 * What a version probe adds in a project pi has not trusted: it starts in
 * pi-lens's own tools folder, so a tool that loads the config or plugins of its
 * working folder even for `--version` (ast-grep 0.45's `customLanguages`) finds
 * none, and it can say it runs no project code. Empty otherwise: a trusted
 * probe is the one it always was.
 */
export function untrustedProbeOptions(): Pick<
	SafeSpawnOptions,
	"cwd" | "stripNpmConfig" | "runsProjectCode"
> {
	if (getProjectTrustState() !== "untrusted") return {};
	return { ...getIsolatedNpxSpawnOptions(), runsProjectCode: false };
}

/**
 * Run a tool's own presence/version invocation — `<tool> --version`, `cl`,
 * `go version`, `which <pm>`, `Get-Module -ListAvailable …` — and hand back
 * the raw spawn result for the caller's availability policy to classify.
 *
 * ## The contract: a probe never gets a `cwd`
 *
 * A probe asks whether a binary exists and what it calls itself. The answer
 * does not depend on the directory the child starts in, so this seam passes
 * NONE — the child inherits the host's directory and nothing it reports is
 * read out of a project. Two starts name pi-lens's own folder instead: any
 * probe in an untrusted project ({@link untrustedProbeOptions}), and `npx`,
 * which reads the `.npmrc` of its folder. `npx` can download, so it never says
 * it runs no project code and an untrusted project refuses it. That is why the sweep in
 * `tests/clients/dispatch/runners/runner-spawn-cwd-sweep.test.ts` admits ONE
 * cwd-less spawn here instead of the 23 it admitted before: every one of those
 * sites re-decided the same thing in its own words, and 23 sentences a
 * reviewer has to re-read one at a time is how an admission table stops being
 * auditable (#2872 round 3 shipped 127 rows carrying two canned sentences,
 * four of them false where they were read).
 *
 * `cwd` is STRIPPED rather than merely left out of {@link ProbeSpawnOptions}:
 * the type stops an object literal from carrying one, and the destructure
 * below removes one that arrived inside an already-typed options object a
 * caller widened or spread. Both halves are guarded — deleting the
 * destructure changes this call's text, which retires the sweep's admission
 * row, and `tests/clients/probe-and-root-spawn-cwd.test.ts` reds on the
 * smuggled cwd reaching the child. A probe that genuinely needs to
 * run somewhere — `mix credo --version` needs a mix project, `cargo clippy
 * --version` needs a package, `eslint --version` resolves a project-local
 * binary — must call `safeSpawnAsync` directly and be admitted by that sweep
 * on its own reason.
 */
export async function probeToolAsync(
	command: string,
	args: readonly string[],
	options?: ProbeSpawnOptions,
): Promise<SpawnResult> {
	// Destructured away rather than overwritten with `undefined`: the key is
	// then genuinely ABSENT from what reaches the spawn, which is both what the
	// contract says and what `exactOptionalPropertyTypes` wants (a present
	// `cwd: undefined` is a strictness spike the `tests/config` ratchet counts).
	const { cwd: _strippedCwd, ...rest } = (options ?? {}) as SafeSpawnOptions;
	// #5413: a probe never arms the runner spawn-timeout cooldown (#1467).
	return safeSpawnAsync(command, [...args], {
		...rest,
		...(command === "npx"
			? getIsolatedNpxSpawnOptions()
			: untrustedProbeOptions()),
		cooldown: false,
	});
}
