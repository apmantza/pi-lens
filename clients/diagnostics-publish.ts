/**
 * Publishes `pilens:diagnostics` on pi's shared `pi.events` bus (#502).
 *
 * Sibling to `clients/bus-publish.ts` (the #482 `pilens:files:touched`
 * producer) rather than a new export crammed into that file: the two events
 * share the emit plumbing (`wireBusEmitter`) and the `PI_LENS_BUS_PUBLISH`
 * kill switch, but this producer owns its OWN piece of module state (the
 * previously-reported-paths set for clean-transition tracking, the seq
 * counter) that has nothing to do with files-touched.
 *
 * ## CONSUMER CONTRACT — staleness / replace semantics (2026-07-11 design, #502)
 *
 * Diagnostics are STATE; bus events are point-in-time snapshots of a slice of
 * that state. To guarantee a consumer can always reconstruct the latest
 * known picture from the event stream alone, this producer follows LSP
 * `publishDiagnostics` semantics:
 *
 * 1. **Full-replace per file, never a delta.** Every event carries the
 *    COMPLETE current diagnostic set for each file it mentions. An event
 *    mentioning path P replaces everything a consumer previously held for P
 *    — never merge/append across events for the same path.
 * 2. **Empty array = nothing held any more.** When a file this producer
 *    reported has no finding left and every check of it answered, or its record
 *    is gone (the file was deleted, a new session started), this producer emits
 *    `{path, diagnostics: []}` for it once. Silence never means clean (the #240
 *    doctrine, applied here on the producer side) — a consumer that stops
 *    hearing about a path has learned NOTHING about its current state.
 *    A file whose result is not known is listed in `unchecked` instead, with
 *    the reason. It is then left out of `files`, unless it also has known
 *    findings, which always show: then it is in both (#6884). Findings held
 *    for a file that is only in `unchecked` are out of date, not solved.
 * 3. **Monotonic `seq` + `ts` per emission.** `seq` increments once per
 *    message (module-level counter, process-lifetime
 *    monotonic — never reset except in tests). Out-of-order receipt resolves
 *    deterministically: higher `seq` always wins, lower is discarded.
 * 4. **`pilens:files:touched` (#482) is an INVALIDATION HINT, not new data.**
 *    Between an edit landing (a files:touched event) and the next
 *    diagnostics batch for that path, a consumer's previously-held
 *    diagnostics for that path are PROVISIONAL — the file has changed on
 *    disk but pi-lens hasn't re-analyzed it yet. Consumers that want to
 *    avoid rendering stale annotations across that window should treat a
 *    files:touched path as "diagnostics pending" until the next
 *    pilens:diagnostics event mentions it (at any seq).
 *
 * A consumer starts empty at every session start, also at `/resume`, `/fork`
 * and `/reload` (pi runs every extension again), so {@link announceEverything}
 * sends the whole record there. There is no request/replay.
 *
 * ## Emission seam (#6884)
 *
 * The findings record (clients/widget-state.ts) calls
 * {@link noteFindingsChanged} from its one change notice, and nothing else
 * sends this event. One microtask later the noted files are read back and
 * compared with what was sent last; only a difference is sent. The microtask
 * batches the writes of one step into one message and still runs before the
 * pipeline that wrote them returns.
 *
 * Versioning policy: frozen-additive, same discipline as #482. New optional
 * fields may be added under `v: 1`; a breaking change to an existing field's
 * meaning must bump `v`.
 */
import { capFindings } from "./findings-cap.js";
import { normalizeFilePath } from "./path-utils.js";
import {
	createBusPublisher,
	createLiveBusEmitter,
	type BusEmitFn,
	type BusEmitGetter,
} from "./live-bus-emitter.js";
import { getActivePrimaryRoot } from "./session-lifecycle.js";

export const BUS_DIAGNOSTICS_EVENT = "pilens:diagnostics";
export const BUS_DIAGNOSTICS_VERSION = 1;

/** Max diagnostics carried per file per event — aligned with the widget's own per-file storage cap (`MAX_STORED_DIAGNOSTICS_PER_FILE`, clients/widget-state.ts). */
export const MAX_DIAGNOSTICS_PER_FILE_EVENT = 12;

export interface PilensDiagnosticEntry {
	ruleId?: string;
	severity: "error" | "warning" | "info" | "hint";
	line?: number;
	col?: number;
	message: string;
	tool: string;
	fixable?: boolean;
}

interface PilensDiagnosticsFileEntry {
	/** Absolute, normalized path (forward slashes, canonical casing — same normalization as #482 `paths`). */
	path: string;
	/** Complete current diagnostic set for this file (full-replace; see CONSUMER CONTRACT above). Empty = nothing held any more. */
	diagnostics: PilensDiagnosticEntry[];
	/** Set when the true diagnostic count exceeded `MAX_DIAGNOSTICS_PER_FILE_EVENT` and this entry was capped. */
	truncated?: boolean;
}

/** A file whose current state is not known. Never to be read as clean. */
interface PilensUncheckedEntry {
	path: string;
	/** Why, in words: what did not answer, or `pending`. */
	reason: string;
}

/** Versioned payload for `pilens:diagnostics` (#502). See the module doc above for the contract. */
export interface PilensDiagnosticsPayload {
	v: typeof BUS_DIAGNOSTICS_VERSION;
	source: "pi-lens";
	cwd: string;
	/** Monotonic per-emission counter (process-lifetime; NOT persisted). Higher seq always wins on out-of-order receipt. */
	seq: number;
	/** Emission wall-clock time, ms since epoch. */
	ts: number;
	files: PilensDiagnosticsFileEntry[];
	/** #6884: files whose result is not known. Absent when there is none. */
	unchecked?: PilensUncheckedEntry[];
}

const liveEmitter = createLiveBusEmitter();
const publisher = createBusPublisher(liveEmitter, {
	module: "diagnostics-publish",
});
let seqCounter = 0;

/** What the findings record says of one file now. */
interface FileFindings {
	path: string;
	diagnostics: PilensDiagnosticEntry[];
	/** Why the file's result is not known, when it is not. */
	unchecked?: string | undefined;
}

/** The findings record, as this producer reads it. Keys are the record's own. */
export interface FindingsSource {
	keys(): Iterable<string>;
	read(key: string): FileFindings | undefined;
}

interface Announced {
	path: string;
	/** What was sent, serialized. Empty: must be sent again. */
	sent: string;
	/** Consumers were sent findings for it, and no empty list since. */
	hasRows: boolean;
}

/** What a consumer holds: every file whose last message was not an empty list. */
const announced = new Map<string, Announced>();
/**
 * Files changed since the last flush. Every flush empties it, except that a
 * message that did not get through leaves the empty lists it owed.
 */
let noted = new Set<string>();
/** The next flush compares the whole record: a message did not get through, or a session started. */
let compareAll = false;
let flushQueued = false;

/**
 * Wire the emit function from pi's `pi.events` bus. Called once at extension
 * factory time from index.ts, same call as `wireBusEmitter` (#482) — both
 * producers share the identical `pi.events.emit` binding.
 */
export function wireDiagnosticsBusEmitter(emitFn: BusEmitFn | undefined): void {
	liveEmitter.wire(emitFn);
}

export function wireDiagnosticsBusEmitterGetter(
	getter: BusEmitGetter | undefined,
): void {
	liveEmitter.wireGetter(getter);
}

/** Test-only: reset module state between test files. */
export function _resetDiagnosticsPublishForTests(): void {
	liveEmitter.reset();
	publisher.reset();
	seqCounter = 0;
	announced.clear();
	noted = new Set();
	compareAll = false;
}

function capDiagnostics(diagnostics: PilensDiagnosticEntry[]): {
	capped: PilensDiagnosticEntry[];
	truncated: boolean;
} {
	// Prioritize errors first (same "blockers first" spirit as the widget cap).
	const rank = (d: PilensDiagnosticEntry) => (d.severity === "error" ? 0 : 1);
	const { kept, hidden } = capFindings(
		diagnostics,
		MAX_DIAGNOSTICS_PER_FILE_EVENT,
		rank,
	);
	if (hidden.length === 0) return { capped: diagnostics, truncated: false };
	kept.sort((left, right) => rank(left) - rank(right));
	return { capped: kept, truncated: true };
}

/** The record changed for `keys`. Cheap and never throws: the work is in the flush. */
export function noteFindingsChanged(
	source: FindingsSource,
	keys: Iterable<string>,
): void {
	for (const key of keys) noted.add(key);
	if (flushQueued || (noted.size === 0 && !compareAll)) return;
	flushQueued = true;
	queueMicrotask(() => {
		flushQueued = false;
		flushFindings(source);
	});
}

/**
 * A session started: its consumers hold nothing, or what the replaced session
 * sent. Send every file that has something to say, and an empty list for each
 * file with findings that is gone.
 */
export function announceEverything(source: FindingsSource): void {
	for (const last of announced.values()) last.sent = "";
	compareAll = true;
	noteFindingsChanged(source, []);
}

/** The record has no finding for the file, and every check of it answered or it is gone. */
function holdsNothing(now: FileFindings | undefined): boolean {
	return !now?.diagnostics.length && now?.unchecked === undefined;
}

function flushFindings(source: FindingsSource): void {
	const explicit = noted;
	noted = new Set();
	const next = new Map<string, Announced | undefined>();
	const delivered = publisher.publish<PilensDiagnosticsPayload>({
		event: BUS_DIAGNOSTICS_EVENT,
		cwd: getActivePrimaryRoot() ?? process.cwd(),
		build: (cwd) => {
			const files: PilensDiagnosticsFileEntry[] = [];
			const unchecked: PilensUncheckedEntry[] = [];
			const keys = compareAll
				? new Set([...explicit, ...announced.keys(), ...source.keys()])
				: explicit;
			for (const key of keys) {
				const last = announced.get(key);
				const now = source.read(key);
				if (!now || holdsNothing(now)) {
					if (!last) continue;
					// A record that left without a notice proves nothing: an empty
					// list would call a file nobody checked clean.
					if (!now && !last.hasRows && !explicit.has(key)) {
						announced.delete(key);
						continue;
					}
					files.push({ path: last.path, diagnostics: [] });
					next.set(key, undefined);
					continue;
				}
				const { capped, truncated } = capDiagnostics(now.diagnostics);
				const path = normalizeFilePath(now.path);
				const sent = JSON.stringify([path, capped, truncated, now.unchecked]);
				if (last?.sent === sent) continue;
				if (capped.length > 0)
					files.push({
						path,
						diagnostics: capped,
						...(truncated && { truncated }),
					});
				if (now.unchecked !== undefined)
					unchecked.push({ path, reason: now.unchecked });
				next.set(key, {
					path,
					sent,
					hasRows: capped.length > 0 || last?.hasRows === true,
				});
			}
			if (next.size === 0) return undefined;
			seqCounter += 1;
			return {
				v: BUS_DIAGNOSTICS_VERSION,
				source: "pi-lens",
				cwd,
				seq: seqCounter,
				ts: Date.now(),
				files,
				...(unchecked.length > 0 && { unchecked }),
			};
		},
		emittedFields: (payload) => ({
			fileCount: payload.files.length,
			seq: payload.seq,
		}),
	});
	compareAll = !delivered;
	if (!delivered) {
		// The next flush compares everything, but cannot tell a deleted file from
		// one that left without a notice. Only files that consumers hold are kept,
		// so nothing grows while nobody listens.
		for (const key of explicit)
			if (announced.has(key) && holdsNothing(source.read(key))) noted.add(key);
		return;
	}
	for (const [key, entry] of next) {
		if (entry) announced.set(key, entry);
		else announced.delete(key);
	}
}
