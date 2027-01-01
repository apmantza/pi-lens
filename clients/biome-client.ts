/**
 * Biome Client for pi-lens
 *
 * All-in-one: formatting + linting for JS/TS/JSX/TSX/CSS/JSON
 * Replaces Prettier with 15-50x faster Rust-based tool.
 *
 * Requires: npm install @biomejs/biome (or npx @biomejs/biome)
 * Docs: https://biomejs.dev/
 */

import { createSubsystemLogger } from "./extension-log.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { isFileKind } from "./file-kinds.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import { probeToolAsync } from "./tool-probe.js";
import { createSingleFlight } from "./single-flight.js";
import { autofixFailure } from "./file-utils.js";
import { biomeConfigArgs, getAutofixCapability } from "./tool-policy.js";
import { resolveToolCwd } from "./tool-cwd.js";
import {
	type ClientAvailabilityResult,
	resolveInstalledToolCommand,
	resolveManagedToolClient,
} from "./dispatch/runners/utils/runner-helpers.js";
import {
	type AvailabilityCause,
	type AvailabilityOutcome,
	type ProbeEvidence,
	classifyProbeFailure,
	describeInstallAttempt,
	createAvailabilityLatch,
	logAvailabilityDecision,
	startHostStallSampler,
} from "./dispatch/runners/utils/availability-policy.js";

// --- Client ---

const PROBE_TIMEOUT_MS = 10_000;

export class BiomeClient {
	/**
	 * Availability memo, backed by the shared transient-aware latch (#1476).
	 *
	 * Biome is the hot-path formatter: before this, ANY probe failure — a
	 * timeout included — collapsed to `{ outcome: "missing" }`, which both
	 * triggered an install and latched `false` for the life of the process. One
	 * slow first format then disabled formatting until restart.
	 */
	private readonly availabilityLatch = createAvailabilityLatch();
	/** Cause of the last probe, read when the resolution comes back. */
	private lastProbeCause: AvailabilityCause | null = null;
	/**
	 * Measurements of the last failed probe, held until the latch decides how
	 * long the verdict lasts. The decision record is emitted after that, so it
	 * can carry `retryAfterMs` — a latch you can see is worth little if the
	 * retry schedule is not greppable beside it (#1474).
	 */
	private lastProbeElapsedMs = 0;
	private lastProbeHostStallMs = 0;
	/** Raw facts from the last probe, carried into the decision record (#1500). */
	private lastProbeEvidence: ProbeEvidence | undefined;
	// The managed path returned by ensureTool; the shared resolver keeps it
	// below this project's own shim and above the managed-directory lookup.
	private autoInstalledBinaryPath: string | null = null;
	/**
	 * At-most-one probe/auto-install in flight, via the shared primitive
	 * (#1753). One instance owns one question, so the key is a constant.
	 */
	private readonly ensureFlight = createSingleFlight<boolean>();
	private log: (msg: string) => void;

	constructor(verbose = false) {
		this.log = verbose ? createSubsystemLogger("biome") : () => {};
	}

	/**
	 * The installed biome for `cwd`: the project's own shim, else the managed
	 * or a global one. `null` when there is none: biome never runs through
	 * `npx`, which reads no project `biome.json` (#5410).
	 *
	 * In monorepos, callers should pass the project / sub-package root for the
	 * edited file (typically `path.dirname(absolutePath)`). Omitting `cwd`
	 * falls back to `process.cwd()`, which is wrong when pi is invoked from
	 * a different directory than the file being edited.
	 */
	private async getBiomeBinary(cwd?: string): Promise<{ cmd: string } | null> {
		const resolved = await resolveInstalledToolCommand(
			cwd ?? process.cwd(),
			"biome",
			this.autoInstalledBinaryPath,
		);
		return resolved.command ? { cmd: resolved.command } : null;
	}

	/**
	 * Ensure Biome is available, auto-installing if necessary.
	 * Prefer this over isAvailable() for auto-install behavior.
	 *
	 * Re-entrancy safe: concurrent first-time callers share one flight, so
	 * probing/auto-install isn't duplicated. The share and the clear-in-finally
	 * belong to `singleFlight` (#1753); this method owns only the latch
	 * short-circuit above it. #1690 exists because the hand-rolled clear here
	 * was never exercised by a test.
	 *
	 * The memo returns `null` when the last verdict was transient and its
	 * cooldown expired, which re-enters the probe: "biome is not installed" is a
	 * fact worth caching, "the probe timed out" is a moment worth retrying.
	 */
	async ensureAvailable(): Promise<boolean> {
		const memo = this.availabilityLatch.read();
		if (memo !== null) return memo;
		return this.ensureFlight.run("biome", () => this.doEnsureAvailable());
	}

	/**
	 * Probe `biome --version` and classify the failure through the shared
	 * policy. Only a durable verdict (`missing` / `non-installable`) may reach
	 * the install branch of `resolveManagedToolClient`; a transient one returns
	 * as `transient`, which that seam passes straight back without installing.
	 */
	private async probeBiome(): Promise<ClientAvailabilityResult<true>> {
		// The probe budget is enforced by a HOST-side timer, so a stalled event
		// loop expires it while the child is still healthy. Measure the stall
		// that overlapped the window and let the classifier see it (#1467).
		const sampler = startHostStallSampler();
		const startedAt = Date.now();
		let result: Awaited<ReturnType<typeof probeToolAsync>>;
		let hostStallMs: number;
		try {
			// The presence probe asks whether biome answers at all, so it goes
			// through the probe seam, with no cwd (#2894).
			const binary = await this.getBiomeBinary();
			// Nothing installed: installable, and nothing to spawn.
			if (!binary) {
				this.lastProbeCause = "not-found";
				return { outcome: "missing" };
			}
			result = await probeToolAsync(binary.cmd, ["--version"], {
				timeout: PROBE_TIMEOUT_MS,
			});
		} finally {
			hostStallMs = sampler.stop();
		}
		const elapsedMs = Date.now() - startedAt;

		if (!result.error && result.status === 0) {
			this.lastProbeCause = "ok";
			logAvailabilityDecision({
				tool: "biome",
				verdict: "available",
				outcome: "success",
				cause: "ok",
				elapsedMs,
				latched: true,
				hostStallMs,
				budgetMs: PROBE_TIMEOUT_MS,
				classifiedBy: "probe",
			});
			return { outcome: "success", value: true };
		}

		// `unclassifiedFailureOutcome: "missing"` preserves the pre-#1476
		// meaning of a plain non-zero exit: still "missing", still installable.
		// Only the timeout/abort arm changes.
		const { outcome, cause, evidence } = classifyProbeFailure(result, {
			hostStallMs,
			unclassifiedFailureOutcome: "missing",
		});
		// `classifyProbeFailure` is typed over the full outcome union but never
		// returns "success" for a failed probe; narrow it for the seam's type.
		const failureOutcome: Exclude<AvailabilityOutcome, "success"> =
			outcome === "success" ? "non-installable" : outcome;
		this.lastProbeCause = cause;
		this.lastProbeElapsedMs = elapsedMs;
		this.lastProbeHostStallMs = hostStallMs;
		this.lastProbeEvidence = evidence;
		// The record is emitted by `doEnsureAvailable`, once the latch has said how
		// long this verdict holds.
		return { outcome: failureOutcome };
	}

	private async doEnsureAvailable(): Promise<boolean> {
		const resolved = await resolveManagedToolClient({
			toolId: "biome",
			cwd: process.cwd(),
			probe: () => this.probeBiome(),
			acceptInstalled: (installedPath) => {
				this.autoInstalledBinaryPath = installedPath;
				return true;
			},
		});
		if (resolved.outcome === "success") {
			this.availabilityLatch.noteAvailable();
			// The probe itself logs a clean hit. This arm is the other way to
			// succeed — the install repaired a durable miss — and it needs its own
			// record, or "biome went missing and came back" reads as silence.
			if (this.lastProbeCause !== null && this.lastProbeCause !== "ok") {
				logAvailabilityDecision({
					tool: "biome",
					verdict: "available",
					outcome: "success",
					cause: "ok",
					elapsedMs: this.lastProbeElapsedMs,
					latched: true,
					hostStallMs: this.lastProbeHostStallMs,
					budgetMs: PROBE_TIMEOUT_MS,
					classifiedBy: "caller",
					evidence: {
						install: "succeeded",
						binary: "biome",
						source: "managed-dir",
					},
				});
			}
			return true;
		}
		// A transient probe expires; a durable verdict is remembered for the
		// session exactly as before.
		const cause = this.lastProbeCause ?? "not-found";
		const retryAfterMs = this.availabilityLatch.noteUnavailable(
			resolved.outcome,
			cause,
		);
		// `missing` IS the install-failure arm (#1500 review). `resolveManagedToolClient`
		// only reaches the installer when the probe said `missing`, so every `missing`
		// verdict here has already been through it — declined, cooling down, or tried
		// and failed, which is what `describeInstallAttempt` separates. The earlier
		// marker sat on the `non-installable` arm instead, and that arm cannot happen
		// for biome at all: its `acceptInstalled` always accepts. So the one row that
		// needed the fact was the one shipping without it.
		let installEvidence: ProbeEvidence | undefined;
		if (resolved.outcome === "missing") {
			const { getInstallAttempt } = await import("./installer/index.js");
			installEvidence = describeInstallAttempt(getInstallAttempt("biome"));
		}
		const evidence = { ...this.lastProbeEvidence, ...installEvidence };
		logAvailabilityDecision({
			tool: "biome",
			verdict: "unavailable",
			outcome: resolved.outcome,
			cause,
			elapsedMs: this.lastProbeElapsedMs,
			latched: resolved.outcome !== "transient",
			hostStallMs: this.lastProbeHostStallMs,
			...(retryAfterMs > 0 && { retryAfterMs }),
			budgetMs: PROBE_TIMEOUT_MS,
			// Per arm: a probe-derived verdict says `probe`, while a verdict asserted
			// by the install seam — or a cause that fell back because no probe ran —
			// says `caller`.
			classifiedBy:
				this.lastProbeCause === null || resolved.outcome === "non-installable"
					? "caller"
					: "probe",
			...(Object.keys(evidence).length > 0 && { evidence }),
		});
		if (resolved.outcome === "transient") {
			this.log(
				"biome availability probe timed out; will retry (not installing)",
			);
		}
		return false;
	}

	/**
	 * Check if a file is supported by Biome
	 */
	isSupportedFile(filePath: string): boolean {
		return isFileKind(filePath, ["jsts", "json", "css"]);
	}

	private rootFor(absolutePath: string, cwd: string | undefined): string {
		return resolveToolCwd("runner", "biome", absolutePath, {
			...(cwd !== undefined && { cwd }),
		}).cwd;
	}

	/**
	 * The biome that fixes THIS file, and the root it runs in, as
	 * `RuffClient.resolveCommandForFile`. The installed one at that root, else
	 * the installer's. `ensureAvailable` answers for `process.cwd()` and only
	 * warms the session up; it never decides for a file.
	 *
	 * A repeated edit spawns nothing: the checker looks for a shim again, and
	 * `resolveManagedToolClient` holds a failed install in its cooldown.
	 */
	async resolveCommandForFile(
		filePath: string,
		cwd?: string,
	): Promise<{ cwd: string; command: string | null }> {
		const configCwd = this.rootFor(path.resolve(filePath), cwd);
		const resolved = await resolveManagedToolClient({
			toolId: "biome",
			cwd: configCwd,
			probe: async () => {
				const found = await this.getBiomeBinary(configCwd);
				return found
					? { outcome: "success", value: found.cmd }
					: { outcome: "missing" };
			},
			acceptInstalled: (installedPath) => installedPath,
		});
		return {
			cwd: configCwd,
			command: resolved.value ?? null,
		};
	}

	/**
	 * Async auto-fix variant for pipeline use (non-blocking spawn).
	 * `cwd` is the dispatch language root (used for config discovery); when
	 * omitted it defaults to the file's directory.
	 */
	async fixFileAsync(
		filePath: string,
		...args: [cwd?: string] | [cwd: string, biomeCommand: string | null]
	): Promise<{
		changed: boolean;
		fixed: number;
		error?: string;
		/** The tool's own first line when the fix run failed (#6828). */
		failed?: string | undefined;
	}> {
		const absolutePath = path.resolve(filePath);
		if (!fs.existsSync(absolutePath)) {
			return {
				changed: false,
				fixed: 0,
				error: "File not found",
			};
		}

		try {
			const before = await fs.promises.readFile(absolutePath, "utf-8");
			const configCwd = this.rootFor(absolutePath, args[0]);
			const binary =
				args.length === 2
					? args[1]
					: (await this.resolveCommandForFile(absolutePath, args[0])).command;
			if (!binary) {
				return {
					changed: false,
					fixed: 0,
					error: "Biome not available",
				};
			}
			// Shared config-args seam (#1247): the lint runner consumes the same
			// builder, so `lint --write` can never drift to biome's default
			// config when a user config or the package fallback exists.
			const result = await safeSpawnAsync(
				binary,
				[
					"lint",
					"--write",
					// A refused config also exits 1, and prints no report.
					"--reporter=json",
					...biomeConfigArgs(configCwd),
					absolutePath,
				],
				{ timeout: 15000, cwd: configCwd },
			);

			const after = await fs.promises.readFile(absolutePath, "utf-8");
			const changed = before !== after;

			if (changed) {
				this.log(`Fixed issue(s) in ${path.basename(filePath)}`);
			}

			const failed = autofixFailure(result, getAutofixCapability("biome"));
			return {
				changed,
				fixed: changed ? 1 : 0,
				failed,
			};
		} catch (err) {
			return {
				changed: false,
				fixed: 0,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}
}
