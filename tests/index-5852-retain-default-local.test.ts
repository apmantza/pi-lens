/**
 * #5852: `contextInjection.retain` defaults to on for a request whose model is
 * served locally (a base URL on this machine or its own network, or pi's own
 * llama.cpp provider), and stays off for every remote endpoint; an explicit
 * setting wins either way.
 *
 * Recurrence prevented: a plegma Qwen worker (`openai-completions` against a
 * local llama.cpp server) lost its cached prefix on 11 of 184 turns, each
 * after an injection, until a ~208k-token prompt needed a full prefill and
 * the lane died on its client timeout (#5827 session, 2026-12-01). The #5770
 * default covered `anthropic-messages` only, so that session paid for the
 * flag's own text ("a local llama.cpp or Qwen server") without ever getting
 * it. The host test is a gate: a spoofed or unreadable URL (userinfo,
 * `localhost.` prefix, a public `172.32` address, an IPv4-mapped literal) must
 * read remote, because a wrong yes re-sends blocks that cost input tokens on a
 * provider with no prefix cache.
 *
 * Every session cell runs a real `AgentSession` through
 * `tests/support/pi-session.ts` and reads what the PROVIDER received: the
 * finding is staged once, so the request after the injecting one carries it
 * again only when retained. The host table below it calls the classifier for
 * the spellings a session cell would repeat for no new signal.
 *
 * Does not prove: a real llama.cpp server or pi's own llama.cpp extension
 * (the scripted provider answers whatever `baseUrl` and `provider` labels the
 * model object carries; what is pinned is that pi-lens reads them off
 * `ctx.model` per request), or a hostname that resolves to a private address
 * (a name other than `localhost` is never classified).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshotAdvisoryProvenance } from "../clients/advisory-provenance.js";
import { CacheManager } from "../clients/cache-manager.js";
import { isLocalEndpoint } from "../clients/context-injection-ledger.js";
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
const MARKER = "RETAIN_DEFAULT_5852_FINDING";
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

const count = (request: PiProviderRequest, marker = MARKER): number =>
	JSON.stringify(request).split(marker).length - 1;

/** An explicit `contextInjection.retain` in the global config the session loads. */
function stubConfig(name: string, retain: boolean): void {
	const configPath = path.join(fixture.root, `${name}-config.json`);
	fs.writeFileSync(
		configPath,
		JSON.stringify({ contextInjection: { retain } }),
	);
	vi.stubEnv("PI_LENS_CONFIG_PATH", configPath);
}

async function start(
	name: string,
	options: {
		baseUrl?: string | null;
		provider?: string;
		prompts: number;
	},
): Promise<PiSession> {
	const cwd = path.join(fixture.root, name, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	return startPiSession({
		root: fixture.root,
		retainInjectionsDefault: true,
		cwd,
		startupMode: "quick",
		modelApi: OPENAI,
		...(options.baseUrl !== undefined ? { modelBaseUrl: options.baseUrl } : {}),
		...(options.provider ? { modelProvider: options.provider } : {}),
		responses: Array.from({ length: options.prompts }, (_, index) =>
			fauxAssistantMessage(`answer ${index}`),
		),
	});
}

/**
 * Warm turn, injecting turn, then one quiet turn: the injecting request must
 * carry the finding, and the quiet one carries it again only when retained.
 */
async function injectThenQuiet(
	handle: PiSession,
): Promise<{ injecting: PiProviderRequest; quiet: PiProviderRequest }> {
	await handle.prompt("first question");
	seedFinding(handle.cwd, MARKER);
	await handle.prompt("second question");
	await handle.prompt("third question");
	const [, injecting, quiet] = handle.requests;
	return { injecting, quiet };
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

/**
 * #6109: the rules the default decided with, in order. A remote endpoint still
 * gets no local rule; the evidence rule fires on the request AFTER the scripted
 * provider answered from its cache, which is one request too late to re-send a
 * finding, so nothing is retained.
 */
async function ruleNames(
	handle: PiSession,
): Promise<Array<string | undefined>> {
	const rows = await defaultRows(handle);
	return rows.map(
		(row) => (row.metadata as { rule?: string } | undefined)?.rule,
	);
}

describe("#5852 contextInjection.retain defaults on for a locally served model", () => {
	it.each([
		["localhost", "http://localhost:8080/v1"],
		["127.0.0.1", "http://127.0.0.1:8081/v1"],
		["ipv6-loopback", "http://[::1]:8081/v1"],
		["a 10.x address", "http://10.1.2.3:8080/v1"],
		["a 192.168.x address", "https://192.168.1.20/v1"],
	])(
		"retains on openai-completions at %s and names the local-endpoint rule once",
		async (name, baseUrl) => {
			const handle = await start(`local-${name}`, { baseUrl, prompts: 3 });
			try {
				const { injecting, quiet } = await injectThenQuiet(handle);
				expect(count(injecting)).toBe(1);
				expect(count(quiet)).toBe(1);
				// One row for the session, though three requests resolved the default.
				const rows = await defaultRows(handle);
				expect(rows).toHaveLength(1);
				expect(rows[0]?.metadata).toMatchObject({
					api: OPENAI,
					rule: "local-endpoint",
				});
			} finally {
				await handle.dispose();
			}
		},
		60_000,
	);

	it.each([
		["a public host", "https://api.example.com/v1"],
		["an empty URL", ""],
		["an unparsable URL", "not a url"],
		["userinfo naming a loopback host", "http://127.0.0.1@evil.example/v1"],
		["a name that starts with localhost.", "http://localhost.evil.example/v1"],
		["a public 172.x address", "http://172.32.0.1/v1"],
	])(
		"does not retain on openai-completions at %s",
		async (name, baseUrl) => {
			const handle = await start(`remote-${name}`, { baseUrl, prompts: 3 });
			try {
				const { injecting, quiet } = await injectThenQuiet(handle);
				expect(count(injecting)).toBe(1);
				expect(count(quiet)).toBe(0);
				expect(await ruleNames(handle)).toEqual(["observed-cache"]);
			} finally {
				await handle.dispose();
			}
		},
		60_000,
	);

	it("does not retain when the model reports no base URL", async () => {
		const handle = await start("no-base-url", { baseUrl: null, prompts: 3 });
		try {
			const { injecting, quiet } = await injectThenQuiet(handle);
			expect(count(injecting)).toBe(1);
			expect(count(quiet)).toBe(0);
			expect(await ruleNames(handle)).toEqual(["observed-cache"]);
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("retains for pi's own llama.cpp provider whatever its base URL, naming the local-provider rule", async () => {
		// pi's llama.cpp server URL comes from LLAMA_BASE_URL and may be a
		// LAN or remote host; the provider id is the fact that it is llama.cpp.
		const handle = await start("llama-provider", {
			baseUrl: "https://llama.example.com/v1",
			provider: "llama.cpp",
			prompts: 3,
		});
		try {
			const { quiet } = await injectThenQuiet(handle);
			expect(count(quiet)).toBe(1);
			const rows = await defaultRows(handle);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.metadata).toMatchObject({ rule: "local-provider" });
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("an explicit contextInjection.retain: false wins on a local endpoint", async () => {
		stubConfig("explicit-false", false);
		const handle = await start("local-explicit-false", {
			baseUrl: "http://127.0.0.1:8081/v1",
			prompts: 3,
		});
		try {
			const { injecting, quiet } = await injectThenQuiet(handle);
			expect(count(injecting)).toBe(1);
			expect(count(quiet)).toBe(0);
			expect(await defaultRows(handle)).toHaveLength(0);
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("a lens-off session on a local endpoint writes no default row", async () => {
		// The #5770 review F1 shape: resolving the default before the lens-off
		// return would log "retention on by default" for a session that never
		// injected.
		const cwd = path.join(fixture.root, "local-lens-off", "proj");
		fs.mkdirSync(cwd, { recursive: true });
		const handle = await startPiSession({
			root: fixture.root,
			// About the default: leave retention to the compiled one (#6109).
			retainInjectionsDefault: true,
			cwd,
			startupMode: "quick",
			modelApi: OPENAI,
			modelBaseUrl: "http://127.0.0.1:8081/v1",
			flags: new Map([["no-lens-context", true]]),
			responses: [0, 1, 2].map((index) => fauxAssistantMessage(`a${index}`)),
		});
		try {
			const { injecting, quiet } = await injectThenQuiet(handle);
			expect(count(injecting)).toBe(0);
			expect(count(quiet)).toBe(0);
			expect(await defaultRows(handle)).toHaveLength(0);
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("follows a mid-session switch from a remote to a local endpoint", async () => {
		const handle = await start("switch-toward-local", {
			baseUrl: "https://api.example.com/v1",
			prompts: 5,
		});
		try {
			await handle.prompt("first question");
			seedFinding(handle.cwd, MARKER);
			await handle.prompt("second question");
			// Control: on the remote endpoint the finding reached its one request.
			await handle.prompt("third question");
			expect(count(handle.requests[2])).toBe(0);

			await handle.switchModel({}, OPENAI, "http://127.0.0.1:8081/v1");
			const later = "RETAIN_DEFAULT_5852_AFTER_SWITCH";
			seedFinding(handle.cwd, later);
			await handle.prompt("fourth question");
			await handle.prompt("fifth question");
			expect(count(handle.requests[3], later)).toBe(1);
			expect(count(handle.requests[4], later)).toBe(1);
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("stops retaining after a mid-session switch from a local to a remote endpoint", async () => {
		// The mirror of the switch above (#5853 review F2): a retention default
		// that stayed on after the model moved away would pass the other cell.
		const handle = await start("switch-away-from-local", {
			baseUrl: "http://127.0.0.1:8081/v1",
			prompts: 5,
		});
		try {
			await handle.prompt("first question");
			seedFinding(handle.cwd, MARKER);
			await handle.prompt("second question");
			// Control: on the local endpoint the finding is retained into the next request.
			await handle.prompt("third question");
			expect(count(handle.requests[2])).toBe(1);

			await handle.switchModel({}, OPENAI, "https://api.example.com/v1");
			const later = "RETAIN_DEFAULT_5852_AFTER_SWITCH_AWAY";
			seedFinding(handle.cwd, later);
			await handle.prompt("fourth question");
			await handle.prompt("fifth question");
			expect(count(handle.requests[3], later)).toBe(1);
			expect(count(handle.requests[4], later)).toBe(0);
		} finally {
			await handle.dispose();
		}
	}, 60_000);

	it("writes one row per rule when a switch changes which rule decides", async () => {
		// Recurrence prevented: one row per session would name the first rule
		// for the rest of the session, so a reader joining cache rows to it
		// would credit a local endpoint's retention to the Anthropic API.
		const cwd = path.join(fixture.root, "switch-rule", "proj");
		fs.mkdirSync(cwd, { recursive: true });
		const handle = await startPiSession({
			root: fixture.root,
			// About the default: leave retention to the compiled one (#6109).
			retainInjectionsDefault: true,
			cwd,
			startupMode: "quick",
			modelApi: "anthropic-messages",
			responses: [0, 1, 2].map((index) => fauxAssistantMessage(`a${index}`)),
		});
		try {
			await handle.prompt("first question");
			await handle.prompt("second question");
			await handle.switchModel({}, OPENAI, "http://127.0.0.1:8081/v1");
			await handle.prompt("third question");
			const rules = (await defaultRows(handle)).map(
				(row) => (row.metadata as { rule?: string }).rule,
			);
			expect(rules).toEqual(["api", "local-endpoint"]);
		} finally {
			await handle.dispose();
		}
	}, 60_000);
});

describe("#5852 isLocalEndpoint admits known local hosts only", () => {
	it.each([
		"http://localhost/v1",
		"http://LOCALHOST:11434/v1",
		"http://127.0.0.1:8080",
		"http://127.255.255.254/",
		"http://2130706433/", // canonicalised by URL to 127.0.0.1
		"http://0x7f.1/",
		"http://[::1]:8080/v1",
		"http://[0:0:0:0:0:0:0:1]/",
		"http://10.0.0.1/",
		"http://10.255.255.255/",
		"http://172.16.0.1/",
		"http://172.31.255.255/",
		"http://192.168.0.1/",
		"http://169.254.1.1/",
		"http://[fd12:3456::1]/",
		"http://[fc00::1]/",
		"http://[fe80::1]/",
		"http://[febf::1]/",
	])("admits %s", (url) => {
		expect(isLocalEndpoint(url)).toBe(true);
	});

	it.each([
		undefined,
		null,
		42,
		{},
		"",
		"not a url",
		"localhost:8080", // parses as scheme `localhost:`
		"ftp://127.0.0.1/",
		"file:///tmp/sock",
		"unix:///run/llama.sock",
		"https://api.openai.com/v1",
		"http://8.8.8.8/",
		"http://localhost.evil.example/",
		"http://evil-localhost/",
		"http://127.0.0.1.evil.example/",
		"http://127.0.0.1@evil.example/",
		"http://127.0.0.1:80@evil.example:8080/",
		"http://172.15.255.255/",
		"http://172.32.0.1/",
		"http://192.169.0.1/",
		"http://169.253.1.1/",
		// Each range has a refused neighbour that differs only in its first octet,
		// so dropping the first-octet test admits it. Recurrence (#5853 review F1):
		// widening 172.16/12, 192.168/16 or 169.254/16 passed the suite silently.
		"http://8.16.0.1/",
		"http://8.168.0.1/",
		"http://8.254.0.1/",
		"http://11.0.0.1/",
		"http://100.64.0.1/", // CGNAT: not a listed form
		"http://0.0.0.0/", // not a listed form
		"http://[::]/",
		"http://[::ffff:127.0.0.1]/", // IPv4-mapped: not a listed form
		"http://[2001:db8::1]/",
		"http://[fec0::1]/", // deprecated site-local
		"http://[fe00::1]/",
		"http://[fb00::1]/",
	])("refuses %j", (url) => {
		expect(isLocalEndpoint(url)).toBe(false);
	});

	// Recurrence (#5853 review F1): `URL.canParse` coerces its argument, so an
	// object whose string form is a loopback URL passes without the `typeof`
	// check, and a Symbol makes `canParse` throw into the context hook.
	it.each([
		["a URL object for a loopback address", new URL("http://127.0.0.1/")],
		["a symbol", Symbol("url")],
	])("refuses %s, which is not a string", (_name, baseUrl) => {
		expect(isLocalEndpoint(baseUrl)).toBe(false);
	});
});
