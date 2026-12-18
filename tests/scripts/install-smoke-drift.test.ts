import { describe, expect, it } from "vitest";
import {
	buildInstallSmokeDriftBody,
	buildInstallSmokeDriftComment,
	decideAction,
	buildInstallSmokeRedBody,
	decideRunAction,
	firstFailingStep,
	hasDrift,
	isCleanRun,
	isUnacquiredMacosLeg,
	isValidReport,
	redJobs,
	redSetMarker,
	scheduledRedTitle,
} from "../../scripts/lib/install-smoke-drift.mjs";

const cleanReport = {
	version: "0.86.0",
	steps: [
		{ name: "pin devDependency + install", outcome: "success" as const },
		{ name: "build:dist", outcome: "success" as const },
		{ name: "npm pack", outcome: "success" as const },
		{ name: "install tarball", outcome: "success" as const },
		{ name: "install-selftest", outcome: "success" as const },
	],
};

const failingReport = {
	version: "0.86.0",
	steps: [
		{ name: "pin devDependency + install", outcome: "success" as const },
		{ name: "build:dist", outcome: "failure" as const },
		{ name: "npm pack", outcome: "skipped" as const },
		{ name: "install tarball", outcome: "skipped" as const },
		{ name: "install-selftest", outcome: "skipped" as const },
	],
};

// The very first step (resolving @latest itself) failing, with everything
// after it consequently "skipped" -- this must NOT read as a clean run.
// Before the CLI included this step in its report, a total registry failure
// during resolution left every OTHER outcome "skipped" (never "failure"),
// so hasDrift() saw no failure at all and the nightly lane silently closed
// (or never opened) its tracker on the exact failure it exists to catch.
const resolveFailedReport = {
	version: "unknown",
	steps: [
		{ name: "resolve @latest", outcome: "failure" as const },
		{ name: "install deps (ci)", outcome: "skipped" as const },
		{ name: "build:dist", outcome: "skipped" as const },
	],
};

// Round-2 review F1 fixtures. Reviewer's own probe attacks, reproduced here
// as reports rather than through a spawned CLI + stubbed `gh` (that
// end-to-end reproduction lives in notify-install-smoke-drift.test.ts) --
// this file pins the DECISION, that file pins the WIRING to `gh`.

// Attack A: concurrency's cancel-in-progress interrupts a nightly MID-RUN --
// the step running at the moment of cancellation reads "cancelled", nothing
// after it ever ran ("skipped"), and everything before it kept its real
// (successful) outcome. No step is "failure".
const cancelledMidRunReport = {
	version: "0.86.0",
	steps: [
		{ name: "resolve @latest", outcome: "success" as const },
		{ name: "install deps (ci)", outcome: "cancelled" as const },
		{ name: "pin devDependency (no-save)", outcome: "skipped" as const },
		{ name: "download grammars", outcome: "skipped" as const },
		{ name: "build:dist", outcome: "skipped" as const },
		{ name: "npm pack", outcome: "skipped" as const },
		{ name: "install tarball", outcome: "skipped" as const },
		{ name: "install-selftest", outcome: "skipped" as const },
	],
};

// Attack B: cancelled before any step ran at all.
const cancelledBeforeStartReport = {
	version: "unknown",
	steps: [
		{ name: "resolve @latest", outcome: "cancelled" as const },
		{ name: "install deps (ci)", outcome: "skipped" as const },
		{ name: "pin devDependency (no-save)", outcome: "skipped" as const },
	],
};

// Attack C: the workflow step that invokes this script forgot to wire one
// (or all) of the outcome env vars -- a caller defect, not a run state.
const missingEnvReport = {
	version: "unknown",
	steps: [
		{ name: "resolve @latest", outcome: "" },
		{ name: "install deps (ci)", outcome: "" },
	],
};

describe("isCleanRun / isValidReport / decideAction (#2613 review F1)", () => {
	it("isCleanRun is true only when EVERY step succeeded", () => {
		expect(isCleanRun(cleanReport)).toBe(true);
		expect(isCleanRun(failingReport)).toBe(false);
		expect(isCleanRun(cancelledMidRunReport)).toBe(false);
		expect(isCleanRun(cancelledBeforeStartReport)).toBe(false);
	});

	it("isValidReport rejects any step whose outcome isn't one of the four real GitHub Actions values", () => {
		expect(isValidReport(cleanReport)).toBe(true);
		expect(isValidReport(cancelledMidRunReport)).toBe(true);
		expect(isValidReport(missingEnvReport)).toBe(false);
	});

	// The exact table the round-2 rail asked for, built from decideAction --
	// every (drift/clean/mixed/invalid) shape maps to exactly one action.
	it.each([
		["all success (clean)", cleanReport, "close-if-open"],
		["a real failure", failingReport, "file-or-refresh"],
		[
			"resolve itself failed, rest skipped",
			resolveFailedReport,
			"file-or-refresh",
		],
		["cancelled mid-run (attack A)", cancelledMidRunReport, "no-action"],
		[
			"cancelled before any step (attack B)",
			cancelledBeforeStartReport,
			"no-action",
		],
		["env vars missing (attack C)", missingEnvReport, "unknown"],
	] as const)("%s -> %s", (_label, report, expected) => {
		expect(decideAction(report)).toBe(expected);
	});
});

describe("firstFailingStep / hasDrift (#2613)", () => {
	it("returns null and false for an all-success report", () => {
		expect(firstFailingStep(cleanReport)).toBeNull();
		expect(hasDrift(cleanReport)).toBe(false);
	});

	it("names the FIRST failing step and reports drift", () => {
		expect(firstFailingStep(failingReport)).toBe("build:dist");
		expect(hasDrift(failingReport)).toBe(true);
	});

	it("reports drift when only the FIRST step (resolve) failed and everything after it was skipped", () => {
		expect(firstFailingStep(resolveFailedReport)).toBe("resolve @latest");
		expect(hasDrift(resolveFailedReport)).toBe(true);
	});
});

describe("buildInstallSmokeDriftBody (#2613)", () => {
	it("names the installed version and the failing step", () => {
		const body = buildInstallSmokeDriftBody(failingReport);
		expect(body).toContain("@earendil-works/pi-coding-agent@0.86.0");
		expect(body).toContain("Installed version: **0.86.0**");
		expect(body).toContain(
			"The nightly `strict-install.yml` workflow's advisory lane installed",
		);
		expect(body).toContain(
			"auto-refreshed by the nightly `strict-install.yml` workflow",
		);
		expect(body).not.toContain("`install-smoke`");
		expect(body).toContain("Failing step: **build:dist**");
		expect(body).toContain("| build:dist | failure |");
		expect(body).toContain("closed automatically once a nightly run");
	});

	it("includes the run link when provided", () => {
		const body = buildInstallSmokeDriftBody(failingReport, {
			runUrl: "https://example.test/run/1",
		});
		expect(body).toContain("Workflow run: https://example.test/run/1");
	});
});

describe("buildInstallSmokeDriftComment (#2613)", () => {
	it("names the installed version and failing step", () => {
		expect(buildInstallSmokeDriftComment(failingReport)).toBe(
			"Still failing: installed 0.86.0, failing step: build:dist.",
		);
	});
});

// ── Scheduled-run job table (#6238) ─────────────────────────────────────────
//
// Recurrence: 7 of 14 scheduled install-smoke runs (2026-11-30 to 2026-12-15)
// were red because macOS legs were `cancelled` with no step run, and the step
// table above reads a cancelled-only mix as "no action", so nobody was told.
// The job table admits a short list of known-good conclusions and refuses
// everything else.

const j = (
	name: string,
	conclusion: string | null,
	steps = 5,
	labels: string[] = ["ubuntu-latest"],
) => ({ name, conclusion, steps, labels });
const macUnacquired = (name: string) =>
	j(name, "cancelled", 0, ["macos-latest"]);

describe("decideRunAction: the scheduled-run outcome table (#6238)", () => {
	it.each([
		[
			"every job success",
			[j("a", "success"), j("b", "success")],
			1,
			"success",
			"close-if-open",
		],
		[
			"success + skipped (an `if:` skip is ordinary)",
			[j("a", "success"), j("lsp", "skipped")],
			1,
			"success",
			"close-if-open",
		],
		[
			"one failure",
			[j("a", "success"), j("b", "failure")],
			1,
			"failure",
			"file-or-refresh",
		],
		[
			"cancelled-only: an unacquired macOS leg, attempt 1 -> the one retry",
			[j("a", "success"), macUnacquired("m")],
			1,
			"failure",
			"retry",
		],
		[
			"cancelled-only: several unacquired macOS legs, attempt 1 -> the one retry",
			[macUnacquired("m1"), macUnacquired("m2"), j("a", "success")],
			1,
			"failure",
			"retry",
		],
		[
			"cancelled-only, attempt 2 -> notice (the mix the old table ignored)",
			[j("a", "success"), macUnacquired("m")],
			2,
			"failure",
			"file-or-refresh",
		],
		[
			"cancelled-only, attempt 3 -> notice (a retry is never issued past attempt 1)",
			[j("a", "success"), macUnacquired("m")],
			3,
			"failure",
			"file-or-refresh",
		],
		[
			"a macOS leg cancelled after it started is not a shortage",
			[j("a", "success"), j("m", "cancelled", 3, ["macos-latest"])],
			1,
			"failure",
			"file-or-refresh",
		],
		[
			"an unacquired ubuntu leg is outside the macOS-only retry",
			[j("a", "success"), j("u", "cancelled", 0)],
			1,
			"failure",
			"file-or-refresh",
		],
		[
			"a failure beside an unacquired macOS leg is never rerun",
			[j("f", "failure"), macUnacquired("m")],
			1,
			"failure",
			"file-or-refresh",
		],
		[
			"all jobs success but the run is not success: red",
			[j("a", "success")],
			1,
			"failure",
			"file-or-refresh",
		],
		["no job at all: red", [], 1, "failure", "file-or-refresh"],
		[
			"only skipped jobs: red",
			[j("a", "skipped")],
			1,
			"success",
			"file-or-refresh",
		],
		[
			"a missing run conclusion with green jobs: red",
			[j("a", "success")],
			1,
			undefined,
			"file-or-refresh",
		],
	] as const)("%s", (_label, jobs, attempt, runConclusion, expected) => {
		expect(
			decideRunAction({ jobs: [...jobs], runConclusion, attempt }).action,
		).toBe(expected);
	});

	// Gate fails closed on what it does not recognise (principles 1): the
	// admitted list is exactly {success, skipped}; each other value is red.
	it.each([
		"failure",
		"cancelled",
		"timed_out",
		"startup_failure",
		"action_required",
		"stale",
		"neutral",
		"queued",
		"in_progress",
		"Success",
		" success",
		"",
		"some-future-value",
		null,
		undefined,
	])("conclusion %j is red and named", (conclusion) => {
		const { action, red } = decideRunAction({
			jobs: [j("a", "success"), j("bad", conclusion as string | null)],
			runConclusion: "failure",
			attempt: 2,
		});
		expect(action).toBe("file-or-refresh");
		expect(red.map((r) => r.name)).toEqual(["bad"]);
	});

	// Recurrence (review F3 on #6260): the gate admitted a value through
	// String(), so a one-element array printed as "success" and read clean.
	// Unreachable from `gh api` JSON, but a gate admits the literal, not what a
	// value prints as.
	it.each([
		["a one-element array", ["success"]],
		["a boxed string", Object("success")],
		["an array holding skipped", ["skipped"]],
	])(
		"a conclusion that only prints as a clean one (%s) is red",
		(_label, conclusion) => {
			const { action, red } = decideRunAction({
				jobs: [j("a", "success"), j("bad", conclusion as unknown as string)],
				runConclusion: "success",
				attempt: 2,
			});
			expect(action).toBe("file-or-refresh");
			expect(red.map((r) => r.name)).toEqual(["bad"]);
		},
	);

	// Recurrence (review F7 on #6260): a mutation that dropped the `cancelled`
	// test from the retry predicate survived every cell, so a macOS leg that
	// failed or timed out before running a step would have been rerun as if no
	// runner had been acquired. Only a `cancelled` leg is a shortage.
	it.each([
		"failure",
		"timed_out",
		"startup_failure",
		"action_required",
		"success",
		"skipped",
		"",
		null,
		undefined,
	])(
		"a macOS leg with no step and conclusion %j is not an unacquired leg",
		(conclusion) => {
			expect(
				isUnacquiredMacosLeg(j("m", conclusion as string, 0, ["macos-latest"])),
			).toBe(false);
		},
	);

	it.each(["failure", "timed_out", "startup_failure"])(
		"a first attempt red only for a stepless macOS leg that %s is noticed, never rerun",
		(conclusion) => {
			const { action } = decideRunAction({
				jobs: [j("a", "success"), j("m", conclusion, 0, ["macos-latest"])],
				runConclusion: "failure",
				attempt: 1,
			});
			expect(action).toBe("file-or-refresh");
		},
	);

	it("a stepless cancelled leg asking for a macOS runner is the one unacquired shape", () => {
		expect(isUnacquiredMacosLeg(j("m", "cancelled", 0, ["macos-latest"]))).toBe(
			true,
		);
		expect(
			isUnacquiredMacosLeg(j("m", "cancelled", 0, ["macos-15-intel"])),
		).toBe(true);
		expect(isUnacquiredMacosLeg(j("m", "cancelled", 1, ["macos-latest"]))).toBe(
			false,
		);
		expect(
			isUnacquiredMacosLeg(j("u", "cancelled", 0, ["ubuntu-latest"])),
		).toBe(false);
	});

	it("names every red job, in the order GitHub reported them", () => {
		const red = redJobs(
			[j("z", "failure"), j("a", "success"), macUnacquired("m")],
			"failure",
		);
		expect(red.map((r) => r.name)).toEqual(["z", "m"]);
		expect(red.map((r) => r.unacquired)).toEqual([false, true]);
	});
});

describe("redSetMarker (#6238)", () => {
	// Recurrence: one notice per distinct red set per day, not one per job or
	// per GitHub ordering.
	it("is the same for the same set in any order, and differs by set and by day", () => {
		const a = [{ name: "x" }, { name: "y" }];
		expect(redSetMarker(a, "2026-12-15")).toBe(
			redSetMarker([...a].reverse(), "2026-12-15"),
		);
		expect(redSetMarker(a, "2026-12-15")).not.toBe(
			redSetMarker([{ name: "x" }], "2026-12-15"),
		);
		expect(redSetMarker(a, "2026-12-15")).not.toBe(
			redSetMarker(a, "2026-12-16"),
		);
	});

	// #6324 F3: identity hashes must not depend on the host locale. Code-unit
	// order puts uppercase before lowercase; localeCompare reorders them.
	it("hashes mixed-case job names in code-unit order, not locale order", async () => {
		const { createHash } = await import("node:crypto");
		const key = createHash("sha256")
			.update(["B", "Z", "a", "b"].join("\n"))
			.digest("hex")
			.slice(0, 12);
		const red = [{ name: "b" }, { name: "a" }, { name: "Z" }, { name: "B" }];
		expect(redSetMarker(red, "2026-12-15")).toBe(
			`<!-- scheduled-red set=${key} day=2026-12-15 -->`,
		);
		const localeKey = createHash("sha256")
			.update(["a", "B", "b", "Z"].join("\n"))
			.digest("hex")
			.slice(0, 12);
		expect(key).not.toBe(localeKey);
	});
});

describe("one tracker per scheduled workflow (#6238, review F1 on #6260)", () => {
	// Recurrence: grammar-health.yml has the same unnotified shape as
	// install-smoke.yml; a shared title would let one workflow's clean run
	// close the other's tracker.
	it("the title carries the workflow's name, so two workflows never share one", () => {
		expect(scheduledRedTitle("install-smoke")).toBe(
			"install-smoke: a scheduled job failed or was cancelled",
		);
		expect(scheduledRedTitle("Grammar health (nightly)")).toBe(
			"Grammar health (nightly): a scheduled job failed or was cancelled",
		);
	});

	it("the body names the workflow it reports", () => {
		const body = buildInstallSmokeRedBody(
			[{ name: "m", conclusion: "failure", unacquired: false }],
			{ workflow: "Grammar health (nightly)", attempt: 2, day: "2026-12-15" },
		);
		expect(body).toContain("The scheduled `Grammar health (nightly)` run");
		expect(body).not.toContain("install-smoke.yml");
	});
});
