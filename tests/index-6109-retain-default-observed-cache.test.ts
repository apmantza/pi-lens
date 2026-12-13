/**
 * #6109: `contextInjection.retain` defaults to on for a request whose session
 * has already been served a prompt from the provider's own cache, and stays off
 * for one whose provider never reports a cache read.
 *
 * Recurrence prevented: a self-hosted engine behind a public hostname
 * (`openai-completions` against `https://qwen.example.dev/v1`) reads as remote
 * to every model fact the other defaults use (#5770, #5852, #5931), so each
 * injection rode one request and the next one re-processed everything after it.
 * One session's `cache_usage` rows: `cacheRead 292643 → 0` with
 * `injectedCharsSinceLastTurn: 825`, and later `431023 → 0`. The provider HAD
 * served that prefix, and said so (`cacheRead > 0`); the default never read it.
 *
 * Every cell runs a real `AgentSession` through `tests/support/pi-session.ts`
 * and reads what the PROVIDER received. The scripted provider answers the
 * second request from its own cache, which is what makes the evidence real
 * here: the first request reports no read, every later one does.
 *
 * Does not prove: a provider that reports a cache read without serving one, or
 * a real llama.cpp/Qwen server (the scripted provider answers whatever `api`,
 * `provider` and `baseUrl` labels the model object carries).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshotAdvisoryProvenance } from "../clients/advisory-provenance.js";
import { CacheManager } from "../clients/cache-manager.js";
import { resolveRetainInjections } from "../clients/context-injection-ledger.js";
import { flushAllNdjsonWriters } from "../clients/ndjson-logger.js";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.js";
import {
	fauxAssistantMessage,
	type PiProviderRequest,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

const OPENAI = "openai-completions";
/** A self-hosted engine the operator reaches through a public hostname. */
const SELF_HOSTED = "https://qwen.example.dev/v1";
const SELF_HOSTED_PROVIDER = "ubuntu-local";
const EARLY = "RETAIN_DEFAULT_6109_EARLY";
const LATE = "RETAIN_DEFAULT_6109_LATE";
const DEFAULT_ROW = "context_injection_retain_default";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Stage the turn-end finding the next request consumes, once. */
function seedFinding(cwd: string, marker: string): void {
	const file = path.join(cwd, `unchanged-${marker}.ts`);
	fs.writeFileSync(file, "export const unchanged = true;\n");
	new CacheManager().writeCache(
		"turn-end-findings",
		{
			content: `${marker} blocking finding`,
			provenance: snapshotAdvisoryProvenance({
				cwd,
				runtime: new RuntimeCoordinator(),
				generation: 1,
				files: [{ path: file, role: "affected" }],
			}),
		},
		cwd,
	);
}

const count = (
	request: PiProviderRequest | undefined,
	marker: string,
): number =>
	request === undefined ? 0 : JSON.stringify(request).split(marker).length - 1;

/**
 * An extension loaded before pi-lens that rewrites every assistant usage to
 * report a cache read of zero, leaving the write the scripted provider
 * reports: the shape of a provider that never serves a prompt from its cache.
 */
function zeroCacheReadExtension(): string {
	const file = path.join(fixture.root, "zero-cache-read.mjs");
	fs.writeFileSync(
		file,
		[
			"export default function (pi) {",
			'	pi.on("message_end", (event) => {',
			"		const usage = event?.message?.usage;",
			'		if (event?.message?.role === "assistant" && usage) usage.cacheRead = 0;',
			"	});",
			"}",
			"",
		].join("\n"),
	);
	return file;
}

async function start(
	name: string,
	options: { prompts: number; provider?: string; zeroCacheReads?: boolean },
): Promise<PiSession> {
	const cwd = path.join(fixture.root, name, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	return startPiSession({
		...(options.zeroCacheReads
			? { extraExtensions: { before: [zeroCacheReadExtension()] } }
			: {}),
		root: fixture.root,
		cwd,
		startupMode: "quick",
		// The evidence rule IS the subject here: leave the retention default to
		// the compiled one instead of the harness's isolation pin.
		retainInjectionsDefault: true,
		modelApi: OPENAI,
		modelBaseUrl: SELF_HOSTED,
		modelProvider: options.provider ?? SELF_HOSTED_PROVIDER,
		responses: Array.from({ length: options.prompts }, (_, index) =>
			fauxAssistantMessage(`answer ${index}`),
		),
	});
}

async function defaultRows(handle: PiSession) {
	await flushAllNdjsonWriters();
	const { rows, skipped } = await handle.latencyRows();
	expect(skipped).toBe(0);
	const sessionId = handle.session.sessionManager.getSessionId();
	return rows.filter(
		(row) =>
			row.phase === DEFAULT_ROW &&
			(row.metadata as { sessionId?: string } | undefined)?.sessionId ===
				sessionId,
	);
}

describe("#6109 contextInjection.retain defaults on once the provider served a cache hit", () => {
	it("retains from the request after the first reported cache read, and not before", async () => {
		const handle = await start("observed", { prompts: 5 });
		try {
			// Request 1 reports no cache read, so request 2 decides with NO
			// evidence: the finding rides that one request only.
			await handle.prompt("first question");
			seedFinding(handle.cwd, EARLY);
			await handle.prompt("second question");
			expect(count(handle.requests[1], EARLY)).toBe(1);

			// Request 2's answer reports a cache read. Request 3 decides WITH
			// evidence, but request 2's finding was never retained — retention is
			// not retroactive, so nothing is re-sent.
			await handle.prompt("third question");
			expect(count(handle.requests[2], EARLY)).toBe(0);

			// From here the finding is retained: request 4 carries it, and request
			// 5 carries it again, byte for byte, in place.
			seedFinding(handle.cwd, LATE);
			await handle.prompt("fourth question");
			expect(count(handle.requests[3], LATE)).toBe(1);
			await handle.prompt("fifth question");
			expect(count(handle.requests[4], LATE)).toBe(1);

			const rows = await defaultRows(handle);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.metadata).toMatchObject({
				api: OPENAI,
				rule: "observed-cache",
			});
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("does not carry the evidence to another model on the same session", async () => {
		// The hit is evidence about ONE endpoint. A mid-session model switch is a
		// different cache, so the new model gets the default back (off) rather
		// than re-sending the previous model's blocks to it.
		const handle = await start("model-switch", { prompts: 6 });
		try {
			// Three requests: the first reports no cache read, the second reports
			// the hit that request three decides with.
			await handle.prompt("first question");
			await handle.prompt("second question");
			await handle.prompt("third question");
			// The fourth request carries the finding WITH evidence live, so it is
			// retained; the fifth proves the first model re-sends it.
			seedFinding(handle.cwd, LATE);
			await handle.prompt("fourth question");
			await handle.prompt("fifth question");
			expect(count(handle.requests[4], LATE)).toBe(1);

			await handle.switchModel({}, OPENAI, SELF_HOSTED);
			await handle.prompt("sixth question");
			expect(count(handle.requests[5], LATE)).toBe(0);
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("keeps a model's evidence when the session switches away and back", async () => {
		// PR #6111 review: one remembered endpoint meant model B's hit replaced
		// model A's, so switching back to A dropped the blocks A had retained
		// until A reported another hit.
		const handle = await start("switch-back", { prompts: 7 });
		try {
			await handle.prompt("first question");
			await handle.prompt("second question");
			await handle.prompt("third question");
			seedFinding(handle.cwd, LATE);
			await handle.prompt("fourth question");
			await handle.prompt("fifth question");
			// Control: model A retains the finding.
			expect(count(handle.requests[4], LATE)).toBe(1);

			// Model B has no evidence of its own yet, so its first request carries
			// nothing retained; its answer reports B's own cache read.
			await handle.switchModel({}, OPENAI, SELF_HOSTED);
			await handle.prompt("sixth question");
			expect(count(handle.requests[5], LATE)).toBe(0);

			// Back on model A: its evidence still stands, so the block it retained
			// is re-sent.
			await handle.switchModel({}, OPENAI, SELF_HOSTED);
			await handle.prompt("seventh question");
			expect(count(handle.requests[6], LATE)).toBe(1);
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("does not retain for a provider that reports a cache read of zero on every turn", async () => {
		// The provider still reports cache writes; beside a reported read of
		// zero a write is not evidence, so the default stays off throughout.
		const handle = await start("never-cached", {
			prompts: 5,
			zeroCacheReads: true,
		});
		try {
			await handle.prompt("first question");
			await handle.prompt("second question");
			await handle.prompt("third question");
			seedFinding(handle.cwd, LATE);
			await handle.prompt("fourth question");
			expect(count(handle.requests[3], LATE)).toBe(1);
			await handle.prompt("fifth question");
			expect(count(handle.requests[4], LATE)).toBe(0);
			expect(await defaultRows(handle)).toHaveLength(0);
		} finally {
			await handle.dispose();
		}
	}, 60_000);
});

describe("#6109 resolveRetainInjections reads the evidence only when nothing chose", () => {
	const model = {
		api: OPENAI,
		provider: SELF_HOSTED_PROVIDER,
		baseUrl: SELF_HOSTED,
	};

	it.each([
		[
			"unset, no evidence",
			{ value: undefined, source: "default" as const },
			false,
			false,
		],
		[
			"unset, evidence",
			{ value: undefined, source: "default" as const },
			true,
			true,
		],
		[
			"explicit false, evidence",
			{ value: false, source: "cli" as const },
			true,
			false,
		],
		[
			"explicit true, no evidence",
			{ value: true, source: "global" as const },
			false,
			true,
		],
	])("%s", (_name, setting, observedCacheHit, expected) => {
		expect(
			resolveRetainInjections(setting, model, "session-1", observedCacheHit),
		).toBe(expected);
	});
});
