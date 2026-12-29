/**
 * #5310. RuboCop's `--stdin <path>` check keeps the file read-only under a
 * project `.rubocop` holding `-A`, on versions both before and after
 * `--diff` existed. The captured 1.70.0 and 1.93.0 outputs include the
 * corrected source RuboCop prints after the JSON report; only the first
 * complete JSON value is the report.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { setProjectTrustState } from "../../../../clients/project-trust.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

interface Fixture {
	provenance: { version: string };
	exitCode: number;
	stdout: string;
	stderr: string;
}

function fixture(version: string): Fixture {
	return JSON.parse(
		fs.readFileSync(
			path.resolve(`tests/fixtures/rubocop-stdin/${version}.json`),
			"utf8",
		),
	) as Fixture;
}

// Bytes that are not UTF-8: a decoded copy would reach RuboCop altered.
const SOURCE = Buffer.from(
	'# encoding: Shift_JIS\ndef greet\n  x=1\n  x\nend\nputs "\x95\x5c"\n',
	"latin1",
);

let env: ReturnType<typeof setupTestEnvironment>;
let filePath: string;
let recordedInputs: Array<string | Buffer | undefined>;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-rubocop-stdin-");
	filePath = path.join(env.tmpDir, "bad.rb");
	fs.writeFileSync(filePath, SOURCE);
	fs.writeFileSync(
		path.join(env.tmpDir, ".rubocop.yml"),
		"AllCops:\n  NewCops: disable\n",
	);
	fs.writeFileSync(path.join(env.tmpDir, ".rubocop"), "-A\n");
	recordedInputs = [];
	vi.stubEnv("PATH", env.tmpDir);
	setProjectTrustState("trusted");
	resetDispatchAvailabilityState();
	safeSpawnAsync.mockReset();
});

afterEach(() => {
	vi.unstubAllEnvs();
	setProjectTrustState("unknown");
	env.cleanup();
});

for (const version of ["1.70.0", "1.93.0"]) {
	it(`keeps bad.rb untouched and reports findings from the ${version} captured output`, async () => {
		const captured = fixture(version);
		expect(captured.stdout).toContain("====================");
		safeSpawnAsync.mockImplementation(
			async (
				_cmd: string,
				args: string[],
				options?: { input?: string | Buffer },
			) => {
				if (args.includes("--version")) {
					return {
						error: null,
						status: 0,
						stdout: `${version}\n`,
						stderr: "",
					};
				}
				if (args.includes("--stdin")) {
					recordedInputs.push(options?.input);
					return {
						error: null,
						status: captured.exitCode,
						stdout: captured.stdout,
						stderr: captured.stderr,
					};
				}
				// The plain command is what this change removes; make its write
				// visible to the snapshot if a mutation restores it.
				fs.writeFileSync(filePath, "# plain command wrote the file\n");
				return { error: null, status: 0, stdout: "{}", stderr: "" };
			},
		);
		const runner = (
			await import("../../../../clients/dispatch/runners/rubocop.js")
		).default;

		const result = await runner.run(
			makeRunnerCtx(filePath, env.tmpDir, { kind: "ruby" }) as never,
		);

		const executeArgs = safeSpawnAsync.mock.calls
			.map((call) => call[1] as string[])
			.filter((args) => !args.includes("--version"));
		expect(executeArgs).toEqual([
			["--format", "json", "--no-color", "--stdin", filePath],
		]);
		expect(recordedInputs).toEqual([SOURCE]);
		expect(fs.readFileSync(filePath)).toEqual(SOURCE);
		expect(result.diagnostics.map((d) => d.rule)).toContain(
			"Layout/SpaceAroundOperators",
		);
		expect(result.diagnostics).toHaveLength(7);
	});
}

it("reports a missing stdin target as unchecked, never clean", async () => {
	safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) => {
		if (args.includes("--version")) {
			return { error: null, status: 0, stdout: "1.93.0\n", stderr: "" };
		}
		throw new Error("the missing file must not reach the work spawn");
	});
	fs.rmSync(filePath);
	const { dispatchForFile, RunnerRegistry } =
		await import("../../../../clients/dispatch/dispatcher.js");
	const runner = (
		await import("../../../../clients/dispatch/runners/rubocop.js")
	).default;
	const registry = new RunnerRegistry();
	registry.register(runner);

	const result = await dispatchForFile(
		makeRunnerCtx(filePath, env.tmpDir, { kind: "ruby" }) as never,
		[{ mode: "fallback", runnerIds: ["rubocop"] }],
		registry,
	);

	// The dispatcher turns the mock's throw into "unchecked" too, so count spawns.
	expect(
		safeSpawnAsync.mock.calls.filter(
			(call) => !(call[1] as string[]).includes("--version"),
		),
	).toEqual([]);
	expect(result.verdict.checked).toBe(false);
	expect(
		result.warnings.some((w) => w.message.includes("not a clean result")),
	).toBe(true);
});
