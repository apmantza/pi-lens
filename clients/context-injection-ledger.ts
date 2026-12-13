/**
 * Retained context injections (#4743, `--lens-retain-injections`; on by
 * default for the `anthropic-messages` API (#5770), the `claude-bridge` API
 * (#5931), a locally served model (#5852), and a session whose provider has
 * already served a cached prompt (#6109), off for every other request).
 *
 * pi rebuilds every provider request from its own transcript, and pi-lens's
 * findings ride ONE request: `context_with_system` returns an amended copy and
 * pi's stored messages never change. Request N+1 therefore no longer carries
 * N's injection where it sat, so it is not "N plus new content" and an engine
 * that caches by exact prefix (a local llama.cpp or Qwen server, measured at
 * a ~165k-token re-process per injection) loses everything after that point.
 *
 * The ledger keeps, per session, the rendered bytes each request injected and
 * where they sat, and re-sends them unchanged on later requests. Delivery is
 * untouched: findings are still consumed once, by the request that first
 * carries them. A retained entry is rendered text only; re-sending it reads
 * and writes no cache record.
 *
 * Invariants (the state table is in the #4743 PR body):
 *
 * - An entry is anchored to one message of pi's own transcript by its index
 *   and the rolling digest of the transcript up to it. It is re-sent only
 *   while that digest still matches; any other transcript (a compaction, a
 *   /tree move, another extension's rewrite) deletes it for good.
 * - The partition is the request ctx's stable session id. No id, no entry.
 * - Bounded by {@link RetainLimits}, defaulting to {@link MAX_RETAINED_ENTRIES}
 *   entries and {@link MAX_RETAINED_BYTES} rendered bytes per session and
 *   {@link MAX_RETAINED_SESSIONS} sessions (LRU); each is a config key
 *   (`contextInjection.retainMax*`), and `0` there means no cap. At a cap the
 *   NEW injection is delivered once, as without the flag, and not retained: the
 *   prefix then breaks at the newest point, the cheapest one.
 * - Each decline records one `context-injection-retain-declined` degradation
 *   per session and reason, and emits one operator warning per session through
 *   {@link notifyUserDegradation}.
 */
import { BoundedLruCache } from "./bounded-cache.js";
import {
	type RollingDigests,
	rollingDigestAt,
	rollingMessageDigests,
} from "./cache-observability.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { claimPhaseOncePerSession, logLatency } from "./latency-logger.js";
import type { ResolvedPiLensFlag } from "./lens-config.js";
import { resolveLensToolName } from "./tool-config.js";
import { notifyUserDegradation, type UserNotifier } from "./user-notify.js";

/**
 * The APIs whose requests retain by default (#5770, #5931). Any other API
 * keeps the flag's own default, off, unless the model is served locally
 * (#5852). Exact strings: a label that merely resembles one of these
 * (`anthropic-messages-v2`) is not the API.
 *
 * `claude-bridge` re-imports the session when an injected message vanishes
 * from pi's history (#5931): it discards the parked query and re-writes the
 * whole prompt cache, so retention defaults on for it as for the API whose
 * engine caches the prefix by default (#5770).
 */
const RETAIN_DEFAULT_APIS: ReadonlySet<string> = new Set([
	"anthropic-messages",
	"claude-bridge",
]);

/**
 * pi's own local provider id (`@earendil-works/pi-coding-agent`
 * `extensions/llama/provider.js`, `LLAMA_PROVIDER_ID`). pi marks nothing else
 * local: a `Model` carries only `api`, `provider` and `baseUrl`, so a locally
 * served model is told by that provider id or by its base URL's host (#5852).
 */
const LOCAL_PROVIDERS: ReadonlySet<string> = new Set(["llama.cpp"]);

/**
 * The first two octets of a canonical dotted IPv4 address, or undefined. `host`
 * is a `URL` hostname, which has already rejected an octet above 255.
 */
function ipv4Prefix(host: string): [number, number] | undefined {
	if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return undefined;
	const octets = host.split(".").map(Number);
	return [octets[0] as number, octets[1] as number];
}

/**
 * Whether a model's `baseUrl` names a host on this machine or its own network:
 * `localhost`, IPv4 loopback (127/8), RFC 1918 (10/8, 172.16/12, 192.168/16),
 * IPv4 link-local (169.254/16), IPv6 loopback (`::1`), unique-local
 * (fc00::/7) and link-local (fe80::/10). A gate (#5852): it admits that list
 * and nothing else, so a public name, a name that merely starts with
 * `localhost.`, an IPv4-mapped IPv6 literal, a missing or unparsable URL, and a
 * non-HTTP scheme are all remote. `URL` canonicalises the shorthand forms
 * (`2130706433`, `0x7f.1`, `[0:0:0:0:0:0:0:1]`) and drops userinfo, so
 * `http://127.0.0.1@evil.example/` has the host `evil.example`.
 */
export function isLocalEndpoint(baseUrl: unknown): boolean {
	if (typeof baseUrl !== "string" || !URL.canParse(baseUrl)) return false;
	const url = new URL(baseUrl);
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	const host = url.hostname;
	if (host === "localhost") return true;
	if (host.startsWith("[") && host.endsWith("]")) {
		if (host === "[::1]") return true;
		const first = host.slice(1, -1).split(":")[0] ?? "";
		const value = Number.parseInt(first, 16);
		return (value & 0xfe00) === 0xfc00 || (value & 0xffc0) === 0xfe80;
	}
	const prefix = ipv4Prefix(host);
	if (!prefix) return false;
	const [a, b] = prefix;
	return (
		a === 127 ||
		a === 10 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 169 && b === 254)
	);
}

/** The facts of `ctx.model` the default reads; every one may be absent. */
export interface RetainModelFacts {
	readonly api?: unknown;
	readonly provider?: unknown;
	readonly baseUrl?: unknown;
}

/**
 * Which unset-default rule turned retention on for a request (#5852, #6109).
 *
 * `observed-cache` is the one rule that does not read the model: a provider
 * that has already returned cached prompt tokens for this session caches by
 * prefix, whatever its API, vendor or hostname says. A self-hosted engine
 * behind a public hostname (`https://qwen.example.dev/v1`) is exactly the case
 * the model facts cannot name (#6109).
 */
type RetainDefaultRule =
	| "api"
	| "local-provider"
	| "local-endpoint"
	| "observed-cache";

function retainDefaultRule(
	model: RetainModelFacts | undefined,
	observedCacheHit: boolean,
): RetainDefaultRule | undefined {
	if (typeof model?.api === "string" && RETAIN_DEFAULT_APIS.has(model.api))
		return "api";
	if (
		typeof model?.provider === "string" &&
		LOCAL_PROVIDERS.has(model.provider)
	)
		return "local-provider";
	if (isLocalEndpoint(model?.baseUrl)) return "local-endpoint";
	if (observedCacheHit) return "observed-cache";
	return undefined;
}

/**
 * Whether THIS request retains, from the resolved `lens-retain-injections`
 * setting and the model as `ctx.model` reports it now (#5770, #5852).
 *
 * An explicit setting (the flag, or `contextInjection.retain` in either
 * direction) decides alone: only a setting that resolved to the registry
 * default, which nobody chose, falls back to the model. The default is on for
 * an `anthropic-messages` or `claude-bridge` API, for pi's own llama.cpp
 * provider, for a base URL on this machine or its own network
 * ({@link isLocalEndpoint}), and for a session whose provider has already
 * served a cached prompt (`observedCacheHit`, #6109); the rules answer in that
 * order. A model with none of those, or no facts at all, keeps today's
 * default, off. When a rule turned retention on, the session's first request it
 * decided writes one `context_injection_retain_default` latency row naming the
 * rule, so a reader can tell a default from a choice and which default.
 */
export function resolveRetainInjections(
	setting: Pick<ResolvedPiLensFlag, "value" | "source">,
	model: RetainModelFacts | undefined,
	sessionId: string | undefined,
	observedCacheHit: boolean,
): boolean {
	if (setting.source !== "default") return Boolean(setting.value);
	const rule = retainDefaultRule(model, observedCacheHit);
	if (!rule) return false;
	if (
		claimPhaseOncePerSession(
			"context_injection_retain_default",
			`${sessionId ?? "<none>"}:${rule}`,
		)
	)
		logLatency({
			type: "phase",
			phase: "context_injection_retain_default",
			filePath: "",
			durationMs: 0,
			metadata: { sessionId, api: model?.api, rule },
		});
	return true;
}

export const MAX_RETAINED_ENTRIES = 64;
export const MAX_RETAINED_BYTES = 256 * 1024;
export const MAX_RETAINED_SESSIONS = 32;

/** The caps on what the ledger keeps; `Infinity` is no cap. */
export interface RetainLimits {
	maxEntries: number;
	maxBytes: number;
	maxSessions: number;
}

export const DEFAULT_RETAIN_LIMITS: RetainLimits = {
	maxEntries: MAX_RETAINED_ENTRIES,
	maxBytes: MAX_RETAINED_BYTES,
	maxSessions: MAX_RETAINED_SESSIONS,
};

/** The limits a `contextInjection` config section asks for: unset keeps the default, `0` is no cap. */
export function retainLimitsFromConfig(
	section:
		| {
				retainMaxEntries?: number;
				retainMaxBytes?: number;
				retainMaxSessions?: number;
		  }
		| undefined,
): RetainLimits {
	const cap = (configured: number | undefined, fallback: number): number =>
		configured === undefined
			? fallback
			: configured === 0
				? Number.POSITIVE_INFINITY
				: configured;
	return {
		maxEntries: cap(
			section?.retainMaxEntries,
			DEFAULT_RETAIN_LIMITS.maxEntries,
		),
		maxBytes: cap(section?.retainMaxBytes, DEFAULT_RETAIN_LIMITS.maxBytes),
		maxSessions: cap(
			section?.retainMaxSessions,
			DEFAULT_RETAIN_LIMITS.maxSessions,
		),
	};
}

/** One message of a provider request, as pi's request hooks carry it. */
export type LedgerMessage = { role: string; content: unknown };

/** Appends injected text to a user prompt's content (index.ts owns the rule). */
export type AppendToUserContent = (
	content: string | unknown[],
	text: string,
) => string | unknown[];

type DeclineReason =
	| "entry-cap"
	| "byte-cap"
	| "no-session-id"
	| "transcript-not-hashable";

type RetainedEntry =
	| {
			kind: "user-text";
			anchor: number;
			prefixDigest: string;
			text: string;
			bytes: number;
	  }
	| {
			kind: "after";
			anchor: number;
			prefixDigest: string;
			messages: ReadonlyArray<LedgerMessage>;
			bytes: number;
	  };

/** What one request's rebuild did, and how to retain its new injection. */
export interface LedgerRebuild {
	/** pi's transcript with every still-valid entry re-applied. */
	readonly messages: LedgerMessage[];
	/** Positions where a re-sent span begins (for the divergence record). */
	readonly retainedPositions: readonly number[];
	readonly reemitted: number;
	readonly reemittedBytes: number;
	readonly pruned: number;
	/** Set when the rebuild could not verify the transcript. */
	readonly declined?: DeclineReason;
	/**
	 * #5240: true when a still-valid retained entry already carries `text`, so
	 * a repeat of it adds nothing a later request does not already re-send.
	 */
	holds(text: string): boolean;
	/**
	 * Add this request's NEW injection, anchored at pi's last transcript
	 * message. Returns the decline reason when it was not retained.
	 */
	retain(
		injection:
			| { kind: "user-text"; text: string }
			| { kind: "after"; messages: ReadonlyArray<LedgerMessage> },
	): DeclineReason | undefined;
}

export interface InjectionLedger {
	/**
	 * Re-apply `sessionId`'s entries to pi's own transcript `raw` (never
	 * mutated). A missing id returns `raw` with a retain that declines.
	 */
	rebuild(
		sessionId: string | undefined,
		raw: ReadonlyArray<LedgerMessage>,
		appendToUserContent: AppendToUserContent,
		notify?: UserNotifier,
	): LedgerRebuild;
	/** Forget a session's entries (context injection switched off). */
	clearSession(sessionId: string | undefined): void;
	/** Entries held for a session (test and record seam). */
	size(sessionId: string): number;
}

/**
 * The line every retained injection carries in its ORIGINAL bytes, so the
 * model reading it on a later request knows it is a snapshot.
 */
export function retainedSnapshotLabel(): string {
	const tool = resolveLensToolName("lens_diagnostics", "pi");
	return `[pi-lens snapshot: these findings are as of this turn and repeat unchanged in later requests; ${tool} shows the current state.]`;
}

function textBytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function messagesBytes(messages: ReadonlyArray<LedgerMessage>): number {
	let bytes = 0;
	for (const message of messages)
		bytes += textBytes(
			typeof message.content === "string"
				? message.content
				: (JSON.stringify(message.content) ?? ""),
		);
	return bytes;
}

function formatRetainDeclineWarning(reason: DeclineReason): string {
	const settingHint =
		reason === "entry-cap"
			? " Raise or disable the cap with contextInjection.retainMaxEntries."
			: reason === "byte-cap"
				? " Raise or disable the cap with contextInjection.retainMaxBytes."
				: "";
	return `pi-lens: context-injection retention declined (${reason}); later requests in this session lose the cached prefix past this point.${settingHint}`;
}

function recordDecline(
	sessionId: string,
	reason: DeclineReason,
	warnedSessions: BoundedLruCache<string, true>,
	notify?: UserNotifier,
): void {
	// One row per session and reason: the ledger's once-keys reset at the
	// primary session boundary, and the subject carries the session id.
	recordDegradationOnce({
		kind: "context-injection-retain-declined",
		subject: `${reason}:${sessionId}`,
		reason: `retained context injection declined (${reason}); the injection reached one request only`,
		metadata: { reason, sessionId },
	});
	// #5935: one operator warning per session at the first decline, through
	// the existing user-notify channel (bound to the declining request's own
	// ctx when provided).
	if (!warnedSessions.has(sessionId)) {
		warnedSessions.set(sessionId, true);
		notifyUserDegradation(
			formatRetainDeclineWarning(reason),
			"warning",
			notify ? { notifier: notify } : undefined,
		);
	}
}

export function createInjectionLedger(
	limits: RetainLimits = DEFAULT_RETAIN_LIMITS,
): InjectionLedger {
	const sessions = new BoundedLruCache<string, RetainedEntry[]>(
		limits.maxSessions,
	);
	const warnedSessions = new BoundedLruCache<string, true>(limits.maxSessions);

	const noSession = (
		raw: ReadonlyArray<LedgerMessage>,
		notify?: UserNotifier,
	): LedgerRebuild => ({
		messages: raw as LedgerMessage[],
		retainedPositions: [],
		reemitted: 0,
		reemittedBytes: 0,
		pruned: 0,
		holds: () => false,
		retain: () => {
			recordDecline("<no-session>", "no-session-id", warnedSessions, notify);
			return "no-session-id";
		},
	});

	const rebuild = (
		sessionId: string | undefined,
		raw: ReadonlyArray<LedgerMessage>,
		appendToUserContent: AppendToUserContent,
		notify?: UserNotifier,
	): LedgerRebuild => {
		if (!sessionId) return noSession(raw, notify);
		const held = sessions.get(sessionId) ?? [];
		let digests: RollingDigests | undefined;
		const rawDigests = (): RollingDigests => {
			digests ??= rollingMessageDigests(raw);
			return digests;
		};
		let declined: DeclineReason | undefined;
		let valid: RetainedEntry[] = [];
		if (held.length > 0) {
			if (rawDigests().complete) {
				for (const entry of held)
					if (
						rollingDigestAt(rawDigests(), entry.anchor) === entry.prefixDigest
					)
						valid.push(entry);
			} else {
				// Nothing can be verified, so nothing is re-sent, and entries that
				// cannot be re-sent here can never line up again.
				declined = "transcript-not-hashable";
				recordDecline(sessionId, declined, warnedSessions, notify);
			}
		}
		const pruned = held.length - valid.length;
		if (pruned > 0) {
			if (valid.length > 0) sessions.set(sessionId, valid);
			else sessions.delete(sessionId);
		}

		const byAnchor = new Map<number, RetainedEntry[]>();
		for (const entry of valid) {
			const list = byAnchor.get(entry.anchor);
			if (list) list.push(entry);
			else byAnchor.set(entry.anchor, [entry]);
		}
		// Nothing to re-send: hand pi's own list back, so the caller can tell
		// "unchanged" by identity and contribute nothing.
		const messages: LedgerMessage[] =
			valid.length === 0 ? (raw as LedgerMessage[]) : [];
		const retainedPositions: number[] = [];
		let reemittedBytes = 0;
		if (valid.length > 0)
			raw.forEach((message, index) => {
				const entries = byAnchor.get(index);
				if (!entries) {
					messages.push(message);
					return;
				}
				let content = message.content;
				let extended = false;
				for (const entry of entries) {
					if (entry.kind !== "user-text") continue;
					content = appendToUserContent(
						content as string | unknown[],
						entry.text,
					);
					extended = true;
					reemittedBytes += entry.bytes;
				}
				if (extended) retainedPositions.push(messages.length);
				// Copy on write: pi's own message object is never changed.
				messages.push(extended ? { ...message, content } : message);
				for (const entry of entries) {
					if (entry.kind !== "after") continue;
					retainedPositions.push(messages.length);
					messages.push(...structuredClone(entry.messages));
					reemittedBytes += entry.bytes;
				}
			});

		const retain: LedgerRebuild["retain"] = (injection) => {
			const anchor = raw.length - 1;
			const prefixDigest = rollingDigestAt(rawDigests(), anchor);
			if (prefixDigest === undefined) {
				const reason = "transcript-not-hashable";
				recordDecline(sessionId, reason, warnedSessions, notify);
				return reason;
			}
			const current = sessions.get(sessionId) ?? [];
			const bytes =
				injection.kind === "user-text"
					? textBytes(injection.text)
					: messagesBytes(injection.messages);
			const reason: DeclineReason | undefined =
				current.length >= limits.maxEntries
					? "entry-cap"
					: current.reduce((sum, entry) => sum + entry.bytes, 0) + bytes >
						  limits.maxBytes
						? "byte-cap"
						: undefined;
			if (reason) {
				recordDecline(sessionId, reason, warnedSessions, notify);
				return reason;
			}
			const entry: RetainedEntry =
				injection.kind === "user-text"
					? {
							kind: "user-text",
							anchor,
							prefixDigest,
							text: injection.text,
							bytes,
						}
					: {
							kind: "after",
							anchor,
							prefixDigest,
							messages: structuredClone(injection.messages),
							bytes,
						};
			sessions.set(sessionId, [...current, entry]);
			return undefined;
		};

		const holds: LedgerRebuild["holds"] = (text) =>
			valid.some((entry) =>
				entry.kind === "user-text"
					? entry.text.includes(text)
					: entry.messages.some(
							(message) =>
								typeof message.content === "string" &&
								message.content.includes(text),
						),
			);

		return {
			messages,
			retainedPositions,
			reemitted: valid.length,
			reemittedBytes,
			pruned,
			...(declined ? { declined } : {}),
			holds,
			retain,
		};
	};

	return {
		rebuild,
		clearSession: (sessionId) => {
			if (sessionId) {
				sessions.delete(sessionId);
				warnedSessions.delete(sessionId);
			}
		},
		size: (sessionId) => sessions.get(sessionId)?.length ?? 0,
	};
}
