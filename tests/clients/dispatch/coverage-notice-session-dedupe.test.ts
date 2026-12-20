/**
 * #6145: the long coverage notice explains a cause once per session, not once
 * per file, while every edit keeps the short unchecked verdict.
 *
 * Drives the real `createDispatchContext` and `dispatchForFile` over several
 * files of one kind. The unavailable cause is a stand-in primary runner that
 * states `not-installed` (the same shape pyright's missing tool produces), and
 * the partial cause is a primary reporting an unconfirmed scanner.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import type {
	RunnerGroup,
	RunnerResult,
} from "../../../clients/dispatch/types.js";
import { skipped } from "../../../clients/dispatch/types.js";
import { setupTestEnvironment } from "../test-utils.js";
import { asRunner } from "../../support/runner-double.js";

const GROUPS: RunnerGroup[] = [{ mode: "all", runnerIds: ["lsp"] }];
const FLAGS = { getFlag: () => false };

let env: ReturnType<typeof setupTestEnvironment>;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-coverage-dedupe-");
	resetDegradationLedger();
	clearCoverageNoticeState();
});

afterEach(() => env.cleanup());

function writeFile(name: string): string {
	const file = path.join(env.tmpDir, name);
	fs.writeFileSync(file, "const value = 1;\n");
	return file;
}

async function dispatch(
	name: string,
	result: RunnerResult,
	options: { adopted?: boolean; sessionId?: string } = {},
) {
	const registry = new RunnerRegistry();
	registry.register(
		asRunner({
			id: "lsp",
			appliesTo: ["jsts"],
			priority: 1,
			async run() {
				return result;
			},
		}),
	);
	const ctx = createDispatchContext(
		writeFile(name),
		env.tmpDir,
		FLAGS,
		new FactStore(),
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		options.sessionId,
		options.adopted ? "adopted" : undefined,
	);
	return dispatchForFile(ctx, GROUPS, registry);
}

describe("coverage notice is explained once per kind and cause (#6145)", () => {
	it("shows one long unavailable notice across files and the short verdict on every edit", async () => {
		const cause = skipped("not-installed");
		const first = await dispatch("a.ts", cause);
		const second = await dispatch("b.ts", cause);
		const third = await dispatch("c.ts", cause);
		const notice = "Pi-lens jsts analysis unavailable";
		const verdict = "not checked (lsp: not installed)";

		expect(first.output).toContain(notice);
		expect(first.output).toContain("lsp: not installed");
		expect(second.output).not.toContain(notice);
		expect(third.output).not.toContain(notice);
		for (const result of [first, second, third]) {
			expect(result.verdict).toEqual({ checked: false, reason: verdict });
		}
		// One bounded record for the distinct skip event, not one per file.
		const rows = getDegradationSummary().find(
			(entry) => entry.kind === "runner-skip-cause",
		);
		expect(rows?.count).toBe(1);
		expect(rows?.latestReasons).toEqual([
			{
				subject: "lsp:not-installed",
				reason: "lsp did not run: not installed",
			},
		]);
	});

	it("notifies again when the same kind's cause changes", async () => {
		const missing = await dispatch("a.ts", skipped("not-installed"));
		const unchanged = await dispatch("b.ts", skipped("not-installed"));
		const changed = await dispatch("c.ts", skipped("install-disabled"));

		expect(missing.output).toContain("Pi-lens jsts analysis unavailable");
		expect(unchanged.output).not.toContain("Pi-lens jsts analysis unavailable");
		expect(changed.output).toContain("Pi-lens jsts analysis unavailable");
		expect(changed.output).toContain("managed install is off");
		expect(changed.verdict).toEqual({
			checked: false,
			reason:
				"not checked (lsp: not installed, and the managed install is off (PI_LENS_DISABLE_TOOL_INSTALL=1))",
		});
		const rows = getDegradationSummary().find(
			(entry) => entry.kind === "runner-skip-cause",
		);
		expect(rows?.latestReasons.map((entry) => entry.subject).sort()).toEqual([
			"lsp:install-disabled",
			"lsp:not-installed",
		]);
	});

	it("names a demoted auxiliary as demoted with its measured cause once per session, without a turn-end promise", async () => {
		const demoted: RunnerResult = {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			unconfirmedServerIds: ["opengrep"],
			demotedServerIds: ["opengrep"],
			demotedServerCauses: {
				opengrep: "5 consecutive waits reached 90% of its 2000 ms wait budget",
			},
		};
		const first = await dispatch("a.ts", demoted);
		const second = await dispatch("b.ts", demoted);
		const otherServer = await dispatch("c.ts", {
			...demoted,
			unconfirmedServerIds: ["typos"],
			demotedServerIds: ["typos"],
			demotedServerCauses: {
				typos: "5 consecutive waits reached 90% of its 2000 ms wait budget",
			},
		});
		const otherCause = await dispatch("d.ts", {
			...demoted,
			demotedServerCauses: {
				opengrep: "5 consecutive waits reached 90% of its 1500 ms wait budget",
			},
		});

		expect(first.output).toContain("coverage: opengrep demoted");
		expect(first.output).toContain(
			"5 consecutive waits reached 90% of its 2000 ms wait budget",
		);
		expect(first.output).not.toContain("findings arrive at turn end");
		expect(first.output).not.toContain("opengrep deferred");
		expect(second.output).not.toContain("coverage: opengrep demoted");
		expect(second.verdict).toEqual({
			checked: false,
			reason:
				"opengrep demoted — 5 consecutive waits reached 90% of its 2000 ms wait budget (diagnostics are incomplete)",
		});
		expect(otherServer.output).toContain("coverage: typos demoted");
		expect(otherCause.output).toContain("coverage: opengrep demoted");
		expect(otherCause.output).toContain("1500 ms wait budget");
	});

	it("keys the partial notice by the silent and deferred server sets across files", async () => {
		const partial = (deferred: boolean): RunnerResult => ({
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			unconfirmedServerIds: ["opengrep"],
			...(deferred && { deferredServerIds: ["opengrep"] }),
		});
		const silentA = await dispatch("a.ts", partial(false));
		const silentB = await dispatch("b.ts", partial(false));
		const deferred = await dispatch("c.ts", partial(true));

		expect(silentA.output).toContain("coverage: opengrep silent");
		expect(silentB.output).not.toContain("coverage: opengrep silent");
		expect(silentB.verdict).toEqual({
			checked: false,
			reason: "opengrep silent (diagnostics are incomplete)",
		});
		expect(deferred.output).toContain("coverage: opengrep deferred");
		expect(deferred.verdict).toEqual({
			checked: false,
			reason: "opengrep deferred (diagnostics are incomplete)",
		});
	});

	it("explains the same unavailable cause once per dispatch session, not across live sessions", async () => {
		const cause = skipped("not-installed");
		const notice = "Pi-lens jsts analysis unavailable";
		const primaryFirst = await dispatch("primary-a.ts", cause, {
			sessionId: "session-primary",
		});
		const primaryNext = await dispatch("primary-b.ts", cause, {
			sessionId: "session-primary",
		});
		const secondaryFirst = await dispatch("secondary-a.ts", cause, {
			sessionId: "session-secondary",
		});
		const secondaryNext = await dispatch("secondary-b.ts", cause, {
			sessionId: "session-secondary",
		});

		expect(primaryFirst.output).toContain(notice);
		expect(primaryNext.output).not.toContain(notice);
		expect(secondaryFirst.output).toContain(notice);
		expect(secondaryNext.output).not.toContain(notice);
	});

	it("explains the same partial cause once per dispatch session, not across live sessions", async () => {
		const partial: RunnerResult = {
			status: "succeeded",
			diagnostics: [],
			semantic: "none",
			unconfirmedServerIds: ["opengrep"],
		};
		const notice = "coverage: opengrep silent";
		const primaryFirst = await dispatch("primary-a.ts", partial, {
			sessionId: "session-primary",
		});
		const primaryNext = await dispatch("primary-b.ts", partial, {
			sessionId: "session-primary",
		});
		const secondaryFirst = await dispatch("secondary-a.ts", partial, {
			sessionId: "session-secondary",
		});

		expect(primaryFirst.output).toContain(notice);
		expect(primaryNext.output).not.toContain(notice);
		expect(secondaryFirst.output).toContain(notice);
	});

	it("keeps the short unchecked verdict visible on every adopted-root edit", async () => {
		const cause = skipped("not-installed");
		const first = await dispatch("a.ts", cause, { adopted: true });
		const second = await dispatch("b.ts", cause, { adopted: true });

		for (const result of [first, second]) {
			expect(result.output).not.toContain("Pi-lens jsts analysis unavailable");
			expect(result.verdict).toEqual({
				checked: false,
				reason: "not analyzed (not checked (lsp: not installed))",
			});
		}
	});
});

describe("coverage notice once-keys carry the dispatch session (#6368 T1/T2)", () => {
	it("gives a concurrent secondary its own still-running line for a file the primary reported in flight (T1)", async () => {
		const deferred: RunnerResult = {
			status: "deferred",
			diagnostics: [],
			semantic: "none",
		};
		const primary = await dispatch("shared-inflight.ts", deferred, {
			sessionId: "session-primary",
		});
		const secondary = await dispatch("shared-inflight.ts", deferred, {
			sessionId: "session-secondary",
		});
		const reason =
			"the primary check is still running (findings arrive at turn end if it lands)";
		expect(primary.verdict).toEqual({ checked: false, reason });
		expect(secondary.verdict).toEqual({ checked: false, reason });
	});

	it("gives a concurrent secondary its own disabled-primary notice (T2)", async () => {
		const disabled: RunnerResult = {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			primaryUnavailableCause: "disabled",
			disabledPrimaryServerIds: ["jsts-ls"],
		};
		const primary = await dispatch("disabled-a.ts", disabled, {
			sessionId: "session-primary",
		});
		const secondary = await dispatch("disabled-b.ts", disabled, {
			sessionId: "session-secondary",
		});
		expect(primary.output).toContain("lsp.disabledServers");
		expect(secondary.output).toContain("lsp.disabledServers");
	});
});
