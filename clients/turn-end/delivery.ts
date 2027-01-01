/**
 * What the turn-end message says and what counts as told (#6758).
 *
 * `fit` sizes the composed message to the room there is: its text, and which
 * parts are in it whole, cut or left out. `deliver` judges it against the last
 * one, logs the turn's row, and writes every record that a told message owes.
 * Nothing after `fit` decides again whether a part was in the message.
 */

import { type PathKey, diskPathForSyscall } from "../path-types.js";
import {
	MAX_ADVISORY_AFFECTED_FILES,
	snapshotAdvisoryProvenance,
} from "../advisory-provenance.js";
import { fromTurnStateKey, turnStateFile } from "../cache-manager.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import { isReportedError, hasEntries } from "../dispatch/types.js";
import { hashText } from "../finding-identity.js";
import {
	type BlockerPartition,
	blockerPartitionFields,
	logCarriedDrops,
	readTurnEndGuardRecord,
	capAffectedFiles,
	standingTestText,
	type TurnEndFindingsCache,
	writeGitGuardRecord,
} from "../git-guard.js";
import { logLatency } from "../latency-logger.js";
import { emitLensTurnFindings } from "../lens-events.js";
import { normalizeMapKey, resolveUnfolded } from "../path-utils.js";
import { toRunnerDisplayPath } from "../dispatch/runner-context.js";
import {
	commitDeferredSkipCauses,
	waitingTurnEnd,
} from "../runtime-context.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import type { LineageHandle, SessionScope } from "../session-scope.js";
import {
	deliveryId,
	readDeliverySlot,
	type StagedTurnEnd,
	updateDeliverySlot,
} from "../turn-end-deliveries.js";
import { blockerPartsToSay, type settleRecordedBlockers } from "./blockers.js";
import type { settleTurnCascade } from "./cascade.js";
import { type ComposedPart, planDeliveryHolds } from "./delivery-holds.js";
import type { TurnEndDeps } from "./deps.js";
import type { LateDrain } from "./late-answers.js";
import { capTurnEndMessage, turnEndKeptChars } from "./message-cap.js";
import type { TurnEndMessage } from "./message.js";
import type { TakenByTurn, TurnExit, TurnWorklist } from "./settle.js";

type RecordedBlockers = ReturnType<typeof settleRecordedBlockers>;
type Cascade = Awaited<ReturnType<typeof settleTurnCascade>>;

/** The composed message, sized. */
export interface FittedMessage {
	message: TurnEndMessage;
	/** The tiers' texts. */
	blockers: string[];
	staleSecrets: string[];
	advisories: string[];
	resolved: string[];
	/** What this message carries, in order. */
	parts: ComposedPart[];
	/** What it stands for: its parts and the blocker lines left out of it. */
	standsFor: ComposedPart[];
	/** The parts before the cut, and how many chars of them the cap keeps. */
	joined: string;
	keptChars: number;
	/** The text the agent reads. */
	content: string;
	/** Which parts are in it, and what each hold owes. */
	holds: ReturnType<typeof planDeliveryHolds>;
}

/** What the turn end fixed at entry: who it is for, and what it took. */
export interface TurnIdentity {
	holdScope: LineageHandle;
	turnScope: SessionScope;
	turnScopeFence: ReturnType<SessionScope["capture"]>;
	taken: TakenByTurn;
	sessionId: string;
	address: string;
}

export interface DeliveryInputs {
	deps: TurnEndDeps;
	/** `writtenFileSet`: the files this turn wrote, one key. */
	worklist: TurnWorklist & { writtenFileSet: string };
	identity: TurnIdentity;
	cascade: Cascade;
	recorded: RecordedBlockers;
	late: LateDrain;
	/** What only the turn's latency row reads. */
	row: {
		startedAt: number;
		widgetDemotedFindingsRetired: number;
		resolvedFilesDropped: number;
	};
}

/**
 * Sizes the message to the turn-end cap. It marks the late rows it prints
 * (`message.rows.printed`) and settles no hold.
 */
export function fit(
	message: TurnEndMessage,
	turn: {
		runtime: RuntimeCoordinator;
		/** #4483: late errors older than the session, which ask for a fix. */
		olderBlockers: RecordedBlockers["older"];
	},
): FittedMessage {
	const resolved = message.texts("resolved");
	const blockers = message.texts("blocker");
	const staleSecrets = message.texts("stale-secret");
	const advisories = message.texts("advisory");
	const replayed = message.replays();
	const asIs = (raw: string): ComposedPart => ({ raw, text: raw });
	/** #6623: an error in the part asks for a fix. */
	const tellsError = (raw: string): boolean => {
		const split = message.rows.parts.get(raw)?.split;
		if (turn.olderBlockers.some(({ text }) => text === raw)) return true;
		return (
			split !== undefined &&
			(hasEntries(split.repeated) || split.listed.some(isReportedError))
		);
	};
	// Stale-secret parts sit between the two tiers and are NOT relabelled — they
	// ship the imperative preamble they were built with (#1622 review M2).
	// #6815: a blocker line of an untouched file does not ride along again.
	// Records, the gate's text and the message keep it.
	const newBlockers = blockerPartsToSay(turn.runtime, blockers, replayed);
	// `raw` is the entry as the producer pushed it, which is what a delivery
	// hold names (#3813); `text` is what the message carries.
	const composeParts = (said: readonly string[]): ComposedPart[] => [
		// #3218 criterion 2: the resolution lines ride FIRST, inside their
		// sized share, so the cap cuts neither a consumed retirement
		// (review-3776-verify V1) nor a live blocker (review-3776-r3 W1).
		// They are not a finding tier (no gate applies to a just-cleared
		// verdict), only a status line, and they are part of the block content
		// so an otherwise empty turn still delivers them ONCE (the coordinator
		// consumed them).
		...resolved.map(asIs),
		...said.map((raw) => ({
			raw,
			text: replayed.get(raw)?.text ?? raw,
		})),
		...staleSecrets.map(asIs),
		// #3814: a blocking late-runner finding never reaches `advisories`; it
		// rides the blocker replay. #6869: the heading only sets advisories apart
		// from something to act on; alone, they carry none. A told blocker left
		// out of `said` still prints the instruction, so the whole tier counts.
		...advisories.map((raw) => {
			const error = tellsError(raw);
			const apart =
				blockers.length + staleSecrets.length > 0 ||
				advisories.some(tellsError);
			const label = apart ? `ℹ️ Advisory${error ? "" : " (optional)"}:\n` : "";
			return { raw, label, text: `${label}${raw}` };
		}),
	];
	const newParts = composeParts(newBlockers);
	// With nothing else to say, the whole message is the dedupe's to judge.
	const parts = newParts.length > 0 ? newParts : composeParts(blockers);
	// #3813: judge every hold against what the cap keeps, before the message
	// is final: the marker names how many parts were held.
	const { joined, keptChars } = fitRows(message, parts);
	const holds = planDeliveryHolds({
		holds: message.holds,
		parts,
		keptChars,
		separatorLength: "\n\n".length,
	});
	return {
		message,
		blockers,
		staleSecrets,
		advisories,
		resolved,
		parts,
		standsFor: composeParts(blockers),
		joined,
		keptChars,
		content: capTurnEndMessage(joined, holds.heldCount, keptChars),
		holds,
	};
}

/**
 * #6623: the message, and what the cap keeps of it. A row is told only when its
 * whole text is kept, except the first listed row of the message (place and
 * rule are enough, or a row longer than a message repeats for ever). Any other
 * cut row ends the message before it, so no row shows in part and the next
 * message carries it whole. A cut part of which no row fits is left out with
 * its heading and waits for the next message, as a cut row does; a leading part
 * is the accepted residual. The heading of the part the cap cuts says how many
 * rows are here; that makes it longer, which can cut one more row, so the count
 * only goes down until it holds.
 */
function fitRows(
	message: TurnEndMessage,
	parts: ComposedPart[],
): { joined: string; keptChars: number } {
	for (let shown = Infinity; ;) {
		const joined = parts.map(({ text }) => text).join("\n\n");
		const capChars = turnEndKeptChars(joined);
		let keptChars = capChars;
		message.rows.printed.clear();
		let at = 0;
		let fits = true;
		let firstListed = true;
		for (const part of parts) {
			if (at >= keptChars) break;
			const end = at + part.text.length;
			const late = message.rows.parts.get(part.raw);
			if (late) {
				const { split, render } = late;
				const cutPart = end > keptChars;
				const { rows } = render(cutPart ? shown : undefined);
				const labelEnd = part.label?.length ?? part.text.indexOf("\n") + 1;
				const start = at + labelEnd;
				const printed: typeof rows = [];
				let stop = false;
				for (const row of rows) {
					const rowStart = start + row.start;
					const rowHead = start + row.headEnd;
					const rowEnd = start + row.end;
					const isFirstListed = row.listed && firstListed;
					if (row.listed) firstListed = false;
					if (cutPart && printed.length >= shown) {
						if (rowStart < keptChars) keptChars = rowStart;
						stop = true;
						break;
					}
					if (rowEnd <= keptChars) {
						printed.push(row);
						continue;
					}
					if (row.listed && isFirstListed && rowHead <= keptChars) {
						printed.push(row);
						stop = true;
						break;
					}
					stop = true;
					break;
				}
				for (const row of printed) {
					const rowTold = split.rowOf.get(row.finding);
					message.rows.printed.set(
						row.finding,
						rowTold && row.listed && start + row.end > keptChars
							? { ...rowTold, cut: true }
							: rowTold,
					);
				}
				if (cutPart && printed.length === 0 && at > 0) {
					keptChars = at - "\n\n".length;
					break;
				}
				if (cutPart && printed.length !== Math.min(shown, rows.length)) {
					shown = printed.length;
					const label = part.text.slice(0, labelEnd);
					part.text = label + render(shown).text;
					fits = false;
					break;
				}
				if (stop) break;
			} else if (end > keptChars) {
				break;
			}
			at = end + "\n\n".length;
		}
		if (fits) return { joined, keptChars };
	}
}

/** Delivers the fitted message, unless the agent was told all of it. */
export function deliver(
	fitted: FittedMessage,
	inputs: DeliveryInputs,
): TurnExit {
	const { deps, worklist, identity, recorded } = inputs;
	const { message, blockers, staleSecrets, advisories, resolved } = fitted;
	let heldSections = 0;
	recorded.commitSilentCounts();
	if (fitted.parts.length > 0) {
		deps.dbg(
			`turn_end: ${blockers.length} blocker section(s), ${advisories.length} advisory section(s) found, persisting for next context`,
		);
		const printedRows = [...message.rows.printed.values()].flatMap(
			(row) => row ?? [],
		);
		const verdict = judgeRepeat(fitted, inputs, printedRows);
		// #6368 T6: the skip-cause keys the kept message rendered ride the staged
		// record; the reading request that takes it commits them (never compose).
		const skipCauses = fitted.holds.reachedParts.flatMap((part) => {
			const key = message.skipKey(part.raw);
			return key === undefined ? [] : [key];
		});
		if (verdict.duplicate) {
			suppressRepeat(fitted, inputs, verdict, skipCauses);
			heldSections = settleHolds(fitted, inputs, true);
			logTurnEndRow(fitted, inputs, heldSections, "duplicate");
			return { kind: "duplicate", worklist };
		}
		// #1950 fix-round F1: this turn's content is confirmed NOT suppressed —
		// it is about to reach the agent — so NOW settle the holds: commit the
		// delivery-count increments the per-blocker loop only tentatively
		// computed, and hand back whatever the cap cut (#3813).
		heldSections = settleHolds(fitted, inputs, false);
		writeDelivered(fitted, inputs, verdict, printedRows, skipCauses);
	}
	logTurnEndRow(fitted, inputs, heldSections);
	return {
		kind: "end",
		worklist,
		blockers: blockers.length > 0,
		otherSections:
			advisories.length + staleSecrets.length + resolved.length > 0,
		findingsRetired: recorded.retiredCount() > 0,
		deliveryAddress: identity.address,
	};
}

/** The files the "Resolved" lines name. */
const resolvedFilesOf = ({ message, resolved }: FittedMessage): string[] =>
	resolved.flatMap((text) => [...message.speaksFor(text).cites]);

/** #5790: the commit gate's record holds only the parts that report a finding. */
const gateBlockersOf = ({ message, blockers }: FittedMessage): string[] =>
	blockers.filter((part) => message.reportsFinding(part));

const fileSeqByPathOf = (runtime: RuntimeCoordinator): Record<string, number> =>
	Object.fromEntries(
		runtime
			.getFileSeqEntries()
			.map(([filePath, seq]) => [
				normalizeMapKey(resolveUnfolded(filePath)),
				seq,
			]),
	);

const filesWithCascadeDiagnostics = (cwd: string, cascade: Cascade): string[] =>
	cascade.results.flatMap((result) =>
		result.neighbors
			.filter((neighbor) => neighbor.diagnostics.length > 0)
			.map((neighbor) => turnStateFile(cwd, neighbor.filePath)),
	);

interface RepeatVerdict {
	signature: string;
	cut: string | undefined;
	sameAsLast: boolean;
	duplicate: boolean;
}

/** Whether the agent was already told all of this message. */
function judgeRepeat(
	fitted: FittedMessage,
	{ deps, worklist, identity, late }: DeliveryInputs,
	printedRows: readonly unknown[],
): RepeatVerdict {
	const { message, parts, holds, joined, content } = fitted;
	const replayed = message.replays();
	// #4921: the delivered content names its blockers (file, rule, line,
	// message), so the content IS the identity of what the agent was told. The
	// turn's written-file set is not part of it: keying on it re-delivered an
	// unchanged blocker on every turn that wrote a different file. It stays
	// in the key only while a count-driven hold (#1950's drift cap) is in the
	// message, because that hold advances only on a delivery: suppressing its
	// repeats would stop the count short of the cap, and the record that the
	// cap retires would stay forever. A hold the cap
	// cut is not in the message (it stays pending, nothing advanced), so only
	// a part the hold plan counts reached counts (`reachedParts`: whole, or
	// the leading part the cap kept only a prefix of).
	const countDrivenFileSet = message.holds.some(
		(hold) =>
			hold.skipOnSuppressed === true &&
			holds.reachedParts.some((part) => part.raw === hold.part),
	)
		? worklist.writtenFileSet
		: "";
	// #5532: what the agent was TOLD is the section, not how this message words
	// it: the signature reads a blocker's one line as the section it stands for.
	// #6815: it names what the message stands for, the left-out lines too, and
	// is digested uncut: the cap would let a long part push a new one out of it.
	const keyText = (keyed: readonly ComposedPart[]): string =>
		keyed.map(({ raw, text }) => (replayed.has(raw) ? raw : text)).join("\n\n");
	const signature = `${countDrivenFileSet}::${hashText(keyText(fitted.standsFor))}`;
	// #6815: WHETHER all of it was sent is a second fact. A cut message stands
	// for parts the host never read, so only the same sent text repeats it.
	const cut =
		content === joined
			? undefined
			: hashText(capTurnEndMessage(keyText(parts), holds.heldCount));
	const { last } = readDeliverySlot(worklist.cwd, identity.address);
	const { transcript } = deps;
	const sameAsLast =
		last?.signature === signature && last.sessionId === identity.sessionId;
	const alreadySent =
		sameAsLast && (last.cut === undefined || last.cut === cut);
	// #5905: on pi, told means the transcript still replays it: the whole
	// message, or each of its blockers, at the lines they have now (the deferred
	// format moves them, #5998), from whichever entries show them (a fork
	// copies those, and a reminder brings them back after a compaction).
	const told =
		transcript === undefined
			? // #6162: a quiet turn has no file set to set two messages apart;
				// a late row it prints is news, as below.
				alreadySent && !(late.storedOnly && printedRows.length > 0)
			: // #6623: a late row it prints is news, though the words are the same:
				// its file was written since they were told.
				printedRows.length === 0 &&
				((alreadySent &&
					last.deliveryId !== undefined &&
					transcript.visible(last.deliveryId) &&
					// The cap cut that message: its rest is still to be told.
					parts.every((part) => replayed.get(part.raw)?.untold !== true)) ||
					(countDrivenFileSet === "" &&
						parts.every((part) => replayed.get(part.raw)?.known === true)));
	const duplicate =
		told &&
		// #3813: a retirement is an event, not a persisting finding. The
		// coordinator already consumed these entries, so an identical
		// second retirement on consecutive turns (same file, count and
		// ordinal) would be consumed and never shown (#3776 verify r3 F6).
		resolvedFilesOf(fitted).length === 0;
	return { signature, cut, sameAsLast, duplicate };
}

/** Each hold learns what became of its part; returns how many stay pending. */
function settleHolds(
	{ holds }: FittedMessage,
	{ deps, identity, late }: DeliveryInputs,
	suppressed: boolean,
): number {
	// From here on a hold has said what became of its part.
	identity.taken.unsettled = undefined;
	const outcome = holds.settle({
		suppressed,
		isCurrentSession: () => identity.holdScope.isCurrent(),
		onFault: (cause) => deps.dbg(`turn_end: delivery hold failed: ${cause}`),
	});
	late.logHolds();
	if (outcome.held > 0) {
		// One counted row per turn, never one per held part.
		incrementDegradationCount({
			kind: "turn-end-sections-held",
			subject: "turn-end",
			reason: `${outcome.held} one-shot section(s) cut by the turn-end cap, kept pending for the next turn`,
		});
	}
	return outcome.held;
}

function logTurnEndRow(
	fitted: FittedMessage,
	{ worklist, recorded, row }: DeliveryInputs,
	heldSections: number,
	delivery?: "duplicate",
): void {
	const { blockers, staleSecrets, advisories } = fitted;
	// #1622 review M2: a pending stale secret is NOT a clean turn. It gets its
	// own result rather than being promoted to `blockers_found`, which would
	// undo the demotion the freshness gate just made.
	let turnResult: "clean" | "blockers_found" | "stale_secrets_pending" =
		"clean";
	if (blockers.length > 0) turnResult = "blockers_found";
	else if (staleSecrets.length > 0) turnResult = "stale_secrets_pending";
	logLatency({
		type: "tool_result",
		toolName: "turn_end",
		filePath: worklist.cwd,
		durationMs: Date.now() - row.startedAt,
		result: turnResult,
		metadata: {
			fileCount: worklist.files.length,
			blockerSections: blockers.length,
			staleSecretSections: staleSecrets.length,
			advisorySections: advisories.length,
			// #3218 criterion 2: how many files this turn LISTED as resolved
			// (held-back entries are not counted), and how many retire events
			// fell past the cap. The line itself is in the delivered content;
			// these make the feature visible in latency.log even when the block
			// is suppressed or the agent reads only telemetry.
			resolvedBlockerFiles: resolvedFilesOf(fitted).length,
			resolvedBlockerFilesDropped: row.resolvedFilesDropped,
			// #3813: one-shot parts the cap cut that stay pending for the next turn.
			heldSections,
			// #1944 AC3: an empty advisory section on its own cannot say whether
			// the turn had nothing to report or dropped something. This counter
			// answers that from latency.log even when the payload is empty, and
			// the payload itself carries the retirement note when it is not.
			demotedFindingsRetired: recorded.retiredCount(),
			// #2275: the widget-footer store's own dependency-drift retirements —
			// a separate surface/counter from `demotedFindingsRetired` above,
			// since a widget retirement never touches the advisory parts or the
			// delivery slot's `last`, which `settleTurn` clears.
			widgetDemotedFindingsRetired: row.widgetDemotedFindingsRetired,
			// #4921: a turn whose content the agent already received is not
			// re-sent; this row, the turn's only one, is where that is visible.
			...(delivery === "duplicate" ? { deliverySuppressed: delivery } : {}),
		},
	});
}

function emitFindings(
	{ blockers, advisories, content }: FittedMessage,
	{ deps, worklist, identity }: DeliveryInputs,
): void {
	emitLensTurnFindings({
		cwd: worklist.cwd,
		filePaths: [...worklist.files],
		sessionId: identity.sessionId,
		turnIndex: deps.runtime.turnIndex,
		blockerSections: blockers.length,
		advisorySections: advisories.length,
		content,
	});
}

/** A message the agent already has: no new entry, but the records stay current. */
function suppressRepeat(
	fitted: FittedMessage,
	inputs: DeliveryInputs,
	verdict: RepeatVerdict,
	skipCauses: string[],
): void {
	const { deps, worklist, identity } = inputs;
	const { dbg, getFlag, runtime, cacheManager, sessionId } = deps;
	const { cwd } = worklist;
	const waiting = waitingTurnEnd(
		cacheManager,
		cwd,
		identity.sessionId,
		identity.address,
	);
	dbg(
		"turn_end: duplicate findings detected (same session), suppressing re-prompt",
	);
	// #6599: the tool results told all of it, so no entry repeats it; the
	// turn's bus event and the MCP-side dedupe see the turn all the same.
	if (!verdict.sameAsLast) {
		updateDeliverySlot(cwd, identity.address, {
			last: {
				signature: verdict.signature,
				cut: verdict.cut,
				sessionId: identity.sessionId,
			},
		});
		emitFindings(fitted, inputs);
	}
	if (getFlag("lens-guard")) {
		// #4738: read whatever its age; another session's sections ride along.
		const {
			stored: existingGuard,
			carried,
			dropped,
		} = readTurnEndGuardRecord(cacheManager, runtime, cwd, sessionId);
		if (existingGuard) {
			// #4733 r5 F21: this session's blocker sections lead the record, so
			// it is this session's; another session's are carried (#4738).
			const gateBlockers = gateBlockersOf(fitted);
			const own: BlockerPartition[] =
				gateBlockers.length > 0
					? [
							{
								sessionId: identity.sessionId,
								blockerContent: capTurnEndMessage(gateBlockers.join("\n\n")),
								blockingFiles: existingGuard.affectedFiles ?? [],
								blockerWrittenAt: Date.now(),
							},
						]
					: [];
			const blockers = blockerPartitionFields([...own, ...carried]);
			writeGitGuardRecord(cacheManager, runtime, cwd, {
				...(existingGuard as TurnEndFindingsCache),
				sessionId: blockers.owner ?? identity.sessionId,
				content: fitted.content,
				blockerContent: blockers.blockerContent,
				carriedBlockers: blockers.carriedBlockers,
				blockerWrittenAt: blockers.blockerWrittenAt,
				hasBlockers:
					blockers.owner !== undefined || existingGuard.testFailures === true,
				blockingFiles: blockers.blockingFiles,
				projectSeqStart: runtime.turnStartProjectSeq,
				projectSeqEnd: runtime.projectSeq,
				fileSeqByPath: fileSeqByPathOf(runtime),
				fileContentHashes: {},
				// #4921: this turn's content was already delivered (the signature
				// matched), so the rewrite keeps the record current for the gate
				// without handing the same text to the model again.
				consumed: true,
			});
			// #4750: the write, not the read, records what it left out.
			logCarriedDrops(cwd, dropped);
		}
	}
	// #6368 T6 / R8-F1: a suppressed-as-identical delivery commits its
	// rendered skip causes only when no message for this address is still
	// staged unread; an unread message commits at its own acknowledgement,
	// and an unread expiry commits nothing. The fence was captured at entry,
	// before any await.
	if (skipCauses.length > 0 && waiting === undefined)
		commitDeferredSkipCauses(
			identity.turnScope,
			skipCauses,
			`turn-end:deferred-skip-cause-ack:${identity.address}`,
			identity.turnScopeFence,
		);
}

/** What a delivered message says about itself to the host that reads it. */
function messageFieldsOf(
	{ message, holds, keptChars, ...fitted }: FittedMessage,
	{ deps, worklist, identity }: DeliveryInputs,
	printedRows: NonNullable<StagedTurnEnd["rows"]>,
	skipCauses: string[],
) {
	const replayed = message.replays();
	// How this message tells each blocker the cap lets through, for its
	// transcript entry. A pi delivery only: the MCP host has no transcript.
	const blockerDeliveries =
		deps.deliveryAddress === undefined
			? holds.reachedParts.flatMap<
					NonNullable<StagedTurnEnd["blockerDeliveries"]>[number]
				>((part) => {
					const blocker = replayed.get(part.raw);
					if (blocker === undefined) return [];
					const told = blocker.told(part.text.slice(0, keptChars));
					return [
						{
							filePath: blocker.filePath,
							...told,
							shown: told.id === "" ? "collapsed" : "full",
						},
					];
				})
			: undefined;
	const resolvedFiles = resolvedFilesOf({
		message,
		...fitted,
		holds,
		keptChars,
	});
	return {
		deliveryId: deliveryId(identity.address, Date.now()),
		...(printedRows.length === 0 ? {} : { rows: printedRows }),
		...(blockerDeliveries === undefined ? {} : { blockerDeliveries }),
		...(resolvedFiles.length === 0
			? {}
			: {
					resolvedFiles: resolvedFiles.map((file) =>
						toRunnerDisplayPath(worklist.cwd, file),
					),
				}),
		...(skipCauses.length > 0 ? { skipCauses } : {}),
	};
}

/**
 * #4617: the stamp binds the content to every file it speaks for, which a
 * no-write turn does not list as edited: the files a resolution retired and the
 * files its sections cite join the record's own affected list. Its input only:
 * `affectedFiles` and `blockingFiles` stay what the commit gate reads.
 */
function stampProvenance(
	fitted: FittedMessage,
	{ deps, worklist }: DeliveryInputs,
	affectedFiles: readonly string[],
	affectedTruncated = false,
) {
	const { cwd } = worklist;
	// #4954 F1, F5: only a part the hold plan counts delivered binds the
	// stamp. A part the cap cut, whole or part-way, is not the text the model
	// reads, so a change to its file leaves that text current.
	const subjects = fitted.holds.reachedParts.map((part) =>
		fitted.message.speaksFor(part.raw),
	);
	// #4962 r3: with no affected file, the citations are the stamp's only
	// subjects, so the stamp speaks for the message only when every part
	// the message carries is accounted for. A part that cited no file and
	// declared no fileless subject would read current whatever happened to
	// the files it reports, so the stamp is incomplete (`truncated`): never
	// current, and never proof of deletion.
	const unaccountedPartReached = subjects.some(
		(subject) => subject.cites.length === 0 && subject.noFile === undefined,
	);
	// #4617: a fileless part whose evidence an EARLIER turn captured is the
	// same complaint in a different shape — the message reports something the
	// stamp cannot vouch for — so it truncates the stamp whatever files the
	// turn edited.
	const carriedPartReached = subjects.some(
		(subject) => subject.noFile === "carried",
	);
	const filelessPartReached = subjects.some(
		(subject) => subject.noFile !== undefined,
	);
	// #4954 F6: a file only the text names is `cited`, so deleting it labels
	// the message historical and never drops it; the first role a path gets
	// wins, so a file the turn wrote and also cites stays `affected`.
	const byKey: Map<PathKey, { path: string; role: "affected" | "cited" }> =
		new Map();
	const add = (file: string, role: "affected" | "cited"): void => {
		const { key, disk } = fromTurnStateKey(cwd, file);
		if (!byKey.has(key))
			byKey.set(key, { path: diskPathForSyscall(disk), role });
	};
	for (const file of affectedFiles) add(file, "affected");
	for (const file of [
		...resolvedFilesOf(fitted),
		...subjects.flatMap((subject) => subject.cites),
	])
		add(file, "cited");
	const stamped = [...byKey.values()].slice(0, MAX_ADVISORY_AFFECTED_FILES);
	return snapshotAdvisoryProvenance({
		cwd,
		runtime: deps.runtime,
		generation: 0,
		files: stamped,
		...(filelessPartReached ? { filelessParts: true as const } : {}),
		truncated:
			affectedTruncated ||
			byKey.size > stamped.length ||
			carriedPartReached ||
			(affectedFiles.length === 0 && unaccountedPartReached),
	});
}

/** Stages the message and writes the record the commit gate and hosts read. */
function writeDelivered(
	fitted: FittedMessage,
	inputs: DeliveryInputs,
	verdict: RepeatVerdict,
	printedRows: NonNullable<StagedTurnEnd["rows"]>,
	skipCauses: string[],
): void {
	const { deps, worklist, identity, cascade } = inputs;
	const { getFlag, runtime, cacheManager, sessionId } = deps;
	const { cwd } = worklist;
	const { content } = fitted;
	const messageFields = messageFieldsOf(
		fitted,
		inputs,
		printedRows,
		skipCauses,
	);
	const fileSeqByPath = fileSeqByPathOf(runtime);
	// #4738: read whatever its age; another session's sections ride along,
	// under either flag.
	const {
		stored: existingGuard,
		carried,
		dropped,
	} = readTurnEndGuardRecord(cacheManager, runtime, cwd, sessionId);
	const gateBlockers = gateBlockersOf(fitted);
	// #5999 S1: this session's own copy, which no other session's turn end or
	// commit-gate write replaces. Written before the record: a process that
	// dies between the two leaves the copy no other session can replace.
	const stageOwnCopy = (staged: StagedTurnEnd): void => {
		// #6623: an error row counts as a blocker, and so do the failed tests
		// that a guard record adds to this turn's own content.
		const noBlocker =
			gateBlockers.length === 0 &&
			!printedRows.some(({ kind }) => kind === "error") &&
			staged.content === content;
		updateDeliverySlot(cwd, identity.address, {
			staged: noBlocker ? { ...staged, noBlocker } : staged,
			// #4921: the dedupe is per turn session (`last.sessionId`).
			last: {
				signature: verdict.signature,
				cut: verdict.cut,
				sessionId: identity.sessionId,
				deliveryId: staged.deliveryId,
			},
		});
	};
	const turnFiles = [
		...worklist.files,
		...filesWithCascadeDiagnostics(cwd, cascade),
	];
	if (getFlag("lens-guard") || carried.length > 0) {
		// With `--lens-guard` off this session claims nothing, so a record that
		// holds another session's blocker keeps theirs alone.
		const blockingContent =
			getFlag("lens-guard") && gateBlockers.length > 0
				? capTurnEndMessage(gateBlockers.join("\n\n"))
				: undefined;
		const affectedFiles = [
			...(existingGuard?.affectedFiles ?? []),
			...turnFiles,
		];
		const own: BlockerPartition[] = blockingContent
			? [
					{
						sessionId: identity.sessionId,
						blockerContent: blockingContent,
						blockingFiles: affectedFiles,
						blockerWrittenAt: Date.now(),
					},
				]
			: [];
		const blockers = blockerPartitionFields([...own, ...carried]);
		const staged: StagedTurnEnd = {
			content: [content, standingTestText(existingGuard, cwd)]
				.filter((value): value is string => !!value)
				.join("\n\n"),
			provenance: stampProvenance(fitted, inputs, affectedFiles),
			...messageFields,
		};
		stageOwnCopy(staged);
		writeGitGuardRecord(cacheManager, runtime, cwd, {
			...staged,
			blockerContent: blockers.blockerContent,
			blockingFiles: blockers.blockingFiles,
			carriedBlockers: blockers.carriedBlockers,
			blockerWrittenAt: blockers.blockerWrittenAt,
			hasBlockers:
				blockers.owner !== undefined || existingGuard?.testFailures === true,
			affectedFiles,
			sessionId: blockers.owner ?? identity.sessionId,
			// #4943: only this turn's session's next request takes the message,
			// whoever owns the blocker sections the record leads with.
			deliverTo: identity.address,
			projectSeqStart: runtime.turnStartProjectSeq,
			projectSeqEnd: runtime.projectSeq,
			fileSeqByPath,
			fileContentHashes: {},
			consumed: false,
			testFailures: existingGuard?.testFailures,
			testFailureContent: existingGuard?.testFailureContent,
			testFailureFiles: existingGuard?.testFailureFiles,
		});
	} else {
		const { files: affectedFiles, truncated: affectedFilesTruncated } =
			capAffectedFiles(turnFiles, cwd);
		const staged: StagedTurnEnd = {
			content,
			provenance: stampProvenance(
				fitted,
				inputs,
				affectedFiles,
				affectedFilesTruncated,
			),
			...messageFields,
		};
		stageOwnCopy(staged);
		cacheManager.writeCache(
			"turn-end-findings",
			{
				...staged,
				affectedFiles,
				affectedFilesTruncated,
				// #4943: only this turn's session's next request takes it.
				deliverTo: identity.address,
			},
			cwd,
		);
	}
	// #4750: either write above replaced the record; it, not the read,
	// records what it left out of the other sessions' sections.
	logCarriedDrops(cwd, dropped);
	emitFindings(fitted, inputs);
}
