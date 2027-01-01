/**
 * #4483, #5553: a file's linters over bytes its edit has not touched. The
 * pre-edit capture (`capturePreEditLinterFindings`) and its late answer install
 * what they find as the file's seed (`pre-edit-seed.ts`); the commit gate's
 * staged read in `integration.ts` borrows the lanes. The hook's bound, its
 * degradation record and its log row are `clients/pre-edit-capture.ts`, which
 * must not load a runner.
 */

import { diskPathForSyscall, ownDiskPath, toolBaseDir } from "../path-types.js";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { randomBytes } from "node:crypto";
import { safeSpawnAsync, spawnAbortScope } from "../safe-spawn.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { logLatency } from "../latency-logger.js";
import {
	resolveAnalysisRoot,
	type AnalysisRootMode,
} from "../analysis-root.js";
import { resolveLanguageRootForFile } from "../language-profile.js";
import {
	existingRealPath,
	isUnderDir,
	normalizeMapKey,
	realpathOrResolve,
} from "../path-utils.js";
import {
	checkToolAvailability,
	createDispatchContext,
	deltaBaselineFactKey,
	dispatchForFile,
	isAttributeGeneratedFile,
	isPromotableWarning,
	isSecretScanRunner,
} from "./dispatcher.js";
import { sessionFacts } from "./session-facts.js";
import { FactStore } from "./fact-store.js";
import {
	classifyObservedRunner,
	flightTail,
	runnerFlightKey,
} from "./collect-later-tier.js";
import { earlierLookFactKey } from "./earlier-look.js";
import {
	isPreEditSeedRunner,
	onlyMayHaveChanged,
	type PreEditBytes,
	wasEditSeen,
	installPreEditAnswer,
	notePreEditAbsent,
	notePreEditUnknown,
	SEED_COPY_PREFIX,
} from "./pre-edit-seed.js";
import { isUnconfiguredLinter } from "./language-lint.js";
import type { DispatchContext, DispatchResult, PiAgentAPI } from "./types.js";
import { resolveRunnerPath } from "./runner-context.js";
import {
	getDispatchGroupsForKind,
	sessionRunnerRegistry,
	withSpotbugsGroup,
} from "./runner-selection.js";

/**
 * #4483: file facts for the pre-edit capture. Its own store, so a capture
 * the `tool_call` bound abandoned can never write the old bytes' facts over
 * the ones the file's real dispatch is using. Tool availability still reads
 * and warms the shared session facts (`hasTool` in
 * `capturePreEditLinterFindings`): it is keyed by command, not by content.
 * Cleared with them at `session_start`.
 */
const preEditCaptureFacts = new FactStore("pre-edit-capture");
/** #4543: retain live slots through teardown, including across session reset. */
const preEditCapturesInFlight = new Map<string, AbortController>();

const MAX_PRE_EDIT_CAPTURES = 4;
/** Settles once the checks of a file's writes that still run are over. */
type WritesChecked = (filePath: string) => Promise<unknown>;
/** #4483: the old texts kept until their linters answer. */
const lateAnswers = new Set<{ stop(): void }>();
/**
 * The end of the turn that runs now. An edit must not pay for a late answer, so
 * the linters are asked once its turn is over. A capture takes it when it starts:
 * its linters may stop only after that end.
 */
let turn = newTurn();
function newTurn() {
	let end: (checked: WritesChecked) => void = () => {};
	const ended = new Promise<WritesChecked>((resolve) => {
		end = resolve;
	});
	return { end, ended };
}
const MAX_LATE_ANSWER_BYTES = 1024 * 1024;

/** The session ended: nobody waits for its late answers. */
export function stopLateAnswers(): void {
	for (const { stop } of lateAnswers) stop();
	lateAnswers.clear();
}

/** A new session: its files have no capture yet, and the old ones stop. */
export function resetPreEditCaptures(): void {
	for (const controller of preEditCapturesInFlight.values()) controller.abort();
	stopLateAnswers();
	preEditCaptureFacts.clearAll();
}

/** A turn ended: its writes are over, save the checks `checked` waits for. */
export function askLateAnswers(checked: WritesChecked): void {
	turn.end(checked);
	turn = newTurn();
}

/** #4483: why a pre-edit capture did not seed the file. */
export type PreEditCaptureSkip =
	| "no-delta"
	| "outside-session-root"
	| "already-dispatched"
	/** A capture of the file is still running (one the bound abandoned). */
	| "in-flight"
	| "capacity"
	| "no-kind"
	| "generated"
	| "no-linter"
	| "unreadable"
	/** #5616: `before` found no earlier copy (a file the write created). */
	| "absent-before"
	/** #5616: the earlier bytes could not be written beside the file. */
	| "copy-unwritable";

/** #4483: what one pre-edit capture did, for the `tool_call` record. */
export type PreEditCaptureOutcome =
	| {
			outcome: "seeded";
			/** Blocking linter findings installed as the seed. */
			seeded: number;
			/** Linter runners the capture ran. */
			runners: string[];
	  }
	| { outcome: "skipped"; reason: PreEditCaptureSkip }
	| {
			/** The runs finished but their findings no longer describe the file
			 *  as it is before its first dispatch, so nothing was installed. */
			outcome: "discarded";
			reason:
				| "bytes-changed"
				| "already-dispatched"
				| "session-replaced"
				| "aborted";
	  };

/**
 * #4483: run the file's inline linters over the bytes still on disk before
 * its first edit this session, and install their blocking findings as the
 * file's pre-edit seed (clients/dispatch/pre-edit-seed.ts).
 *
 * Called from the `tool_call` of a classified write or edit, and (#5553) of
 * each writer that names a file it is about to change, under the caller's
 * bound, before the write. Only linter runners run (no language server, type
 * checker or scanner), plus the edit-gated ast-grep and tree-sitter lanes
 * when the writer is `spanless`, and not one the observed tier has moved to
 * collect-later. The seed is installed only while
 * it still describes the file before its first dispatch: no delta baseline
 * or seed exists yet, the file still holds the bytes the runs read, and the
 * session is the one that started the capture. A capture the caller stopped
 * waiting for therefore installs nothing once the host has written. Its linters
 * are asked again about the bytes it read, after the turn ({@link answerLate}).
 *
 * #5616: `before` supplies the bytes when the write has already happened (a
 * script write credited at `tool_result`, whose file was clean, so its HEAD
 * copy is what it held); the file itself holds the write. The lanes lint
 * those bytes as `prepareSeedLaneRun` says (#5621).
 */
export async function capturePreEditLinterFindings(
	filePath: string,
	workspaceRoot: string,
	pi: PiAgentAPI,
	session: { isCurrent(): boolean },
	signal?: AbortSignal,
	/** #5553: the writer names no edit span, so the edit-gated lanes read the
	 *  whole file and are seeded with the linters. */
	spanless = false,
	before?: (signal?: AbortSignal) => Promise<PreEditBytes>,
): Promise<PreEditCaptureOutcome> {
	if (pi.getFlag("no-delta")) return { outcome: "skipped", reason: "no-delta" };
	const analysisRootMode = resolveAnalysisRoot(filePath, workspaceRoot);
	if (analysisRootMode === "none" || analysisRootMode === "adopted")
		return { outcome: "skipped", reason: "outside-session-root" };
	const projectRoot = nodePath.resolve(workspaceRoot);
	const dispatchCwd = resolveLanguageRootForFile(filePath, workspaceRoot);
	// The dispatch's own key path (`createDispatchContext`'s), so a later write
	// pays two map lookups here and nothing else.
	const keyPath = normalizeMapKey(resolveRunnerPath(dispatchCwd, filePath));
	const baselineKey = deltaBaselineFactKey(keyPath);
	const dispatched = () =>
		sessionFacts.hasBoundedSessionFact(baselineKey) ||
		sessionFacts.wasBoundedSessionFactEvicted(baselineKey);
	const unknown = (reason: Parameters<typeof notePreEditUnknown>[2]) =>
		notePreEditUnknown(sessionFacts, keyPath, reason, spanless);
	if (preEditCapturesInFlight.has(keyPath))
		return { outcome: "skipped", reason: "in-flight" };
	// An earlier writer may have changed the bytes with no dispatch yet, so the
	// file is asked about once.
	if (dispatched() || wasEditSeen(sessionFacts, keyPath))
		return { outcome: "skipped", reason: "already-dispatched" };
	// #6625: noted before the limit and before any lane is picked. A file whose
	// every linter runs late has no lane, and turn end must still know this
	// write created it.
	if (!before && !nodeFs.existsSync(resolveRunnerPath(dispatchCwd, filePath))) {
		notePreEditAbsent(sessionFacts, keyPath);
		return { outcome: "skipped", reason: "absent-before" };
	}
	if (preEditCapturesInFlight.size >= MAX_PRE_EDIT_CAPTURES) {
		recordDegradationOnce({
			kind: "pre-edit-capture-incomplete",
			subject: "pre-edit",
			reason: "capacity",
		});
		unknown("over-limit");
		return { outcome: "skipped", reason: "capacity" };
	}
	// The capture runs under its own 1500 ms bound, so a runner the observed
	// tier has moved to collect-later stays out of it.
	// The late run asks the same linters, also one that the write's own check
	// has found slow by then.
	let asked: string[] = [];
	const admit = (id: string): boolean =>
		asked.includes(id) || classifyObservedRunner(projectRoot, id) === "inline";
	unknown("no-answer");
	const lanes: SeedLaneArgs = [
		filePath,
		dispatchCwd,
		projectRoot,
		analysisRootMode,
		pi,
		spanless,
		preEditCaptureFacts,
		admit,
	];
	const turnEnd = turn.ended;
	// The write may have landed before a capture this late read a byte.
	const readInTime = before !== undefined || signal?.aborted !== true;
	const prepared = await prepareSeedLaneRun(
		lanes,
		before && { dir: nodePath.dirname(filePath), read: () => before(signal) },
	);
	if ("skip" in prepared) {
		const { skip } = prepared;
		if (skip !== "unreadable" && skip !== "copy-unwritable")
			unknown("no-capture");
		return { outcome: "skipped", reason: skip };
	}
	const run = prepared.run;
	const { ctx } = run;
	asked = run.groups.flatMap((g) => g.runnerIds);
	const install = (
		from: SeedLaneRun,
		result: DispatchResult,
		late?: boolean,
	) => {
		const silent = new Set(result.inconclusiveSources?.runnerIds);
		const ran = new Set(result.latencyReport?.runners.map((r) => r.runnerId));
		const answered = asked.filter((id) => ran.has(id) && !silent.has(id));
		const old = installPreEditAnswer(sessionFacts, keyPath, spanless, {
			content: from.content,
			blockers: result.blockers,
			warnings:
				pi.getFlag("lens-warnings-as-errors") === true
					? result.warnings.filter((d) => isPromotableWarning(d))
					: [],
			asked,
			answered: new Set(answered),
			...(late && { late }),
		});
		return { old, runners: answered.join(",") };
	};
	const tooLate = (
		reason: "aborted" | "already-dispatched" | "bytes-changed",
	) => {
		// A reset stops the capture through its own controller.
		if (readInTime && !controller.signal.aborted && session.isCurrent())
			void answerLate(run, lanes, {
				session,
				turnEnd,
				install: (late, answer) => install(late, answer, true),
				apart: () => onlyMayHaveChanged(sessionFacts, keyPath),
				written: async () => {
					await Promise.allSettled(
						asked.map(async (id) =>
							flightTail(runnerFlightKey(projectRoot, id)),
						),
					);
					return dispatched();
				},
				overLimit: () => unknown("over-limit"),
			});
		return { outcome: "discarded" as const, reason };
	};
	const controller = new AbortController();
	const captureSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	preEditCapturesInFlight.set(keyPath, controller);
	try {
		const result = await spawnAbortScope.run(captureSignal, () =>
			dispatchSeedLanes(run, preEditCaptureFacts),
		);
		if (captureSignal.aborted) return tooLate("aborted");
		if (!session.isCurrent())
			return { outcome: "discarded", reason: "session-replaced" };
		if (dispatched()) return tooLate("already-dispatched");
		// The bytes the lanes read, still there (a copy's lanes read the copy; a
		// content run read bytes the file never held).
		if (run.bytesOnDisk) {
			let now: Buffer | undefined;
			try {
				now = nodeFs.readFileSync(ctx.filePath);
			} catch {
				now = undefined;
			}
			if (!now?.equals(run.before)) return tooLate("bytes-changed");
		}
		const { old: seeded } = install(run, result);
		// #6636: what the linters said of the file's warnings before the edit.
		sessionFacts.setBoundedSessionFact(
			earlierLookFactKey(keyPath),
			preEditCaptureFacts.getBoundedSessionFact(
				earlierLookFactKey(ctx.filePath),
			),
		);
		return { outcome: "seeded", seeded, runners: asked };
	} finally {
		preEditCapturesInFlight.delete(keyPath);
		dropSeedCopy(run);
	}
}

/**
 * #4483: the linters of a capture that ended too late, asked once more about the
 * bytes it read, when the write's own linters are done. Nothing waits for the
 * answer. It only settles what the edit's dispatches could not tell the age of,
 * so it installs no earlier look. A write that no dispatch checked by the end of
 * its turn failed or was refused: the bytes go, and the age stays unknown.
 */
async function answerLate(
	{ before, content }: SeedLaneRun,
	lanes: SeedLaneArgs,
	to: {
		session: { isCurrent(): boolean };
		/** The end of the turn that the capture started in. */
		turnEnd: Promise<WritesChecked>;
		install(run: SeedLaneRun, result: DispatchResult): LateAnswerCounts;
		/** Whether a dispatch checked the write, once no asked linter runs. */
		written(): Promise<boolean>;
		overLimit(): void;
		/** Whether the file is all that may have changed since the session began. */
		apart(): boolean;
	},
): Promise<void> {
	if (before.length > MAX_LATE_ANSWER_BYTES) return to.overLimit();
	const [filePath, dispatchCwd] = lanes;
	const dir = nodePath.dirname(filePath);
	const admit = lanes[7];
	const lateLanes: SeedLaneArgs = [...lanes];
	lateLanes[7] = (id) =>
		admit(id) && sessionRunnerRegistry.get(id)?.configIsCode?.(dir) !== true;
	let started = Date.now();
	const controller = new AbortController();
	let run: SeedLaneRun | undefined;
	const late = {
		stop() {
			controller.abort();
			if (run) dropSeedCopy(run);
		},
	};
	lateAnswers.add(late);
	const ask = async (): Promise<
		Partial<LateAnswerCounts> & { result: string }
	> => {
		// Text that is not UTF-8 cannot be given back as it was.
		if (!Buffer.from(content, "utf8").equals(before))
			return { result: "not-utf8" };
		const checked = await to.turnEnd;
		await checked(filePath);
		const written = await to.written();
		if (controller.signal.aborted || !to.session.isCurrent())
			return { result: "session-ended" };
		if (!written) return { result: "not-written" };
		if (!to.apart()) return { result: "project-changed" };
		started = Date.now();
		const prepared = await prepareSeedLaneRun(lateLanes, {
			dir,
			read: async () => ({ content }),
		});
		if ("skip" in prepared) return { result: prepared.skip };
		run = prepared.run;
		const answer = await dispatchSeedLanes(run, preEditCaptureFacts);
		if (controller.signal.aborted || !to.session.isCurrent())
			return { result: "session-ended" };
		if (!nodeFs.existsSync(resolveRunnerPath(dispatchCwd, filePath)))
			return { result: "file-gone" };
		if (!to.apart()) return { result: "project-changed" };
		return { result: "answered", ...to.install(run, answer) };
	};
	try {
		// The caller's own scope has ended by now: each child would be refused.
		const { result, ...metadata } = await spawnAbortScope
			.run(controller.signal, ask)
			.catch((failure: unknown) => ({
				result: `failed: ${failure instanceof Error ? failure.message : String(failure)}`,
			}));
		if (!controller.signal.aborted && to.session.isCurrent())
			logLatency({
				type: "phase",
				phase: "pre_edit_late_answer",
				filePath,
				durationMs: Date.now() - started,
				result,
				metadata,
			});
	} finally {
		if (run) dropSeedCopy(run);
		lateAnswers.delete(late);
	}
}

/** What a late answer said, for its log row. */
interface LateAnswerCounts {
	/** Findings that were there before the edit and are still there. */
	old: number;
	/** The linters that gave a verdict. */
	runners: string;
}

/** What {@link selectSeedLanes} takes, but the copy's place. */
type SeedLaneArgs = [
	filePath: string,
	dispatchCwd: string,
	projectRoot: string,
	analysisRootMode: AnalysisRootMode,
	pi: PiAgentAPI,
	spanless: boolean,
	facts: FactStore,
	admit: (runnerId: string) => boolean,
];

/** One file's run of the seeded lanes, built by {@link prepareSeedLaneRun}. */
interface SeedLaneRun {
	ctx: DispatchContext;
	groups: ReturnType<typeof withSpotbugsGroup>;
	/** The bytes the lanes read. */
	before: Buffer;
	content: string;
	/** Whether the lanes read them from `ctx.filePath` (the file or its copy). */
	bytesOnDisk: boolean;
	/** The copy written for the run; the caller removes it. */
	copy?: SeedCopy;
}

/** Where a copy of given bytes goes. */
interface SeedCopy {
	file: string;
	/** What is made in the file's directory: `file` itself, or its folder. */
	root: string;
}

/**
 * #5616, #5621: bytes the file does not hold, for a run that lints them.
 * `read` supplies them (HEAD's copy of a credited write, an index blob), and
 * `dir` is where a copy would sit when a lane needs one. `movedFrom` is the
 * path a replayed `git mv` takes the file from, still on disk.
 */
interface GivenBytes {
	dir: string;
	movedFrom?: string | undefined;
	read(): Promise<PreEditBytes>;
}

/**
 * #4483, #5553: the lanes a capture runs over one file's bytes. The pre-edit
 * capture seeds with their blockers; the commit gate's staged-delta read
 * (`collectStagedLaneBlockers`) judges them. `admit` keeps a runner (the
 * capture keeps the inline tier); `copyDir` is where a copy of given bytes
 * would be written, judged with `filePath`'s kind and lanes. It is returned
 * as `copy` only when a selected runner reads the disk (no
 * `lintsGivenContent`, #5621) and takes the lanes' path then; otherwise the
 * lanes keep `filePath` and take the bytes as content. `skip` is why no lane
 * applies. Reads no bytes (#5616: a credited script write's seed reads its
 * HEAD copy only once a lane applies).
 */
function selectSeedLanes(
	filePath: string,
	dispatchCwd: string,
	projectRoot: string,
	analysisRootMode: AnalysisRootMode,
	pi: PiAgentAPI,
	spanless: boolean,
	facts: FactStore,
	admit: (runnerId: string) => boolean,
	copyDir?: string,
):
	| { skip: PreEditCaptureSkip }
	| {
			ctx: DispatchContext;
			groups: SeedLaneRun["groups"];
			copy?: SeedCopy;
	  } {
	const created = createDispatchContext(
		filePath,
		dispatchCwd,
		pi,
		facts,
		true,
		undefined,
		projectRoot,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		analysisRootMode,
	);
	const base: DispatchContext = {
		...created,
		deltaMode: false,
		preEditCapture: true,
		hasTool: (command) => checkToolAvailability(command),
	};
	const kind = base.kind;
	if (!kind) return { skip: "no-kind" };
	const attributeGenerated = isAttributeGeneratedFile(base);
	if (base.fileRole === "generated" && !attributeGenerated)
		return { skip: "generated" };
	const groups = withSpotbugsGroup(
		kind,
		getDispatchGroupsForKind(kind, pi),
		base,
	).flatMap((group) => {
		const runnerIds = group.runnerIds.filter(
			(id) =>
				isPreEditSeedRunner(id, spanless) &&
				admit(id) &&
				(!attributeGenerated || isSecretScanRunner(id)),
		);
		return runnerIds.length > 0 ? [{ ...group, runnerIds }] : [];
	});
	if (groups.length === 0)
		return { skip: attributeGenerated ? "generated" : "no-linter" };
	// An unregistered id reads the disk too: refusing it content is the safe side.
	const readsDisk = groups.some((group) =>
		group.runnerIds.some(
			(id) => sessionRunnerRegistry.get(id)?.lintsGivenContent !== true,
		),
	);
	if (copyDir === undefined || !readsDisk) return { ctx: base, groups };
	const readsPackage = groups.some((group) =>
		group.runnerIds.some((id) => sessionRunnerRegistry.get(id)?.packageFiles),
	);
	const copy = seedCopyAt(copyDir, filePath, readsPackage);
	return {
		ctx: { ...base, filePath: normalizeMapKey(copy.file) },
		groups,
		copy,
	};
}

/** Remove the copy a run wrote, if it wrote one. */
export function dropSeedCopy({ copy }: { copy?: SeedCopy }): void {
	if (copy) nodeFs.rmSync(copy.root, { force: true, recursive: true });
}

/**
 * The place of one run's copy of given bytes in `dir`: beside the file or,
 * for a kind judged by package (`packageFiles`, #6775), under the file's own
 * name in a folder. Go tools pass over a folder whose name starts with a dot
 * unless it is named to them, so no other run or build sees the copy.
 */
function seedCopyAt(
	dir: string,
	filePath: string,
	ownFolder: boolean,
): SeedCopy {
	const id = SEED_COPY_PREFIX + randomBytes(4).toString("hex");
	const name = nodePath.basename(filePath);
	const root = nodePath.join(dir, ownFolder ? `.${id}` : `${id}.${name}`);
	return { root, file: ownFolder ? nodePath.join(root, name) : root };
}

/** The most one copy takes along; a larger package is refused, not judged. */
const SEED_SIBLING_BYTES = 64 * 1024 * 1024;

/**
 * Write `content` to `copy`, with the named files of `dir` beside it as the
 * disk has them (#5621, #6775). `false`: not written, and nothing is left. A
 * link out of `dir` is not followed, and no copy is judged without the file.
 */
async function writeGivenBytes(
	copy: SeedCopy,
	content: string,
	dir: string,
	siblings: readonly string[],
): Promise<boolean> {
	try {
		if (copy.root !== copy.file) nodeFs.mkdirSync(copy.root);
		nodeFs.writeFileSync(copy.file, content, { flag: "wx" });
		const files = siblings.map((name) => {
			const from = existingRealPath(nodePath.join(dir, name));
			if (!from || !isUnderDir(from, dir))
				throw new Error("sibling not copied: " + name);
			return { name, from, bytes: nodeFs.statSync(from).size };
		});
		if (files.reduce((sum, { bytes }) => sum + bytes, 0) > SEED_SIBLING_BYTES)
			throw new Error("package not copied: " + dir);
		for (const { name, from } of files) {
			const to = nodePath.join(copy.root, name);
			nodeFs.mkdirSync(nodePath.dirname(to), { recursive: true });
			const mode = nodeFs.constants.COPYFILE_FICLONE;
			await nodeFs.promises.copyFile(from, to, mode);
		}
		return true;
	} catch {
		// none: the caller's `copy-unwritable` is the record. A write that fails
		// after the file was created (a size limit, a full disk) leaves a partial
		// copy the exclude line hides from `git status`, so it goes too.
		dropSeedCopy({ copy });
		return false;
	}
}

/**
 * #5621: keep a seed copy out of `git add -A`. Adds one pattern for its name
 * to the repository's local exclude file (`info/exclude` of the common git
 * dir, which a linked worktree shares), once and only when absent: never a
 * tracked `.gitignore`, never committed. Outside a repository there is nothing
 * to do. A file that cannot be read or written does not stop the copy (the run
 * is worth more than the exclusion); the failure is one record per session.
 * The read and the append run with no await between them, so two seeds of one
 * process cannot both append.
 */
async function ensureSeedCopyExcluded(
	dir: string,
	copy: SeedCopy,
): Promise<void> {
	const pattern = `${copy.root === copy.file ? "" : "."}${SEED_COPY_PREFIX}*`;
	try {
		const found = await safeSpawnAsync(
			"git",
			["rev-parse", "--git-common-dir"],
			{ cwd: dir, timeout: 5000, resourceLabel: "seed-copy-exclude" },
		);
		const exited = found.status;
		// git missing, timed out or killed gives no exit code: no answer, so the
		// record below says so.
		if (exited === null)
			throw new Error("git rev-parse gave no answer: " + String(found.failure));
		// A non-zero exit is "not a repository": nothing to exclude from.
		if (exited !== 0) return;
		// Relative to `dir` unless git gave an absolute path (a linked worktree).
		// Through the system: node folds a `..` in a folder it creates. The
		// common dir exists, so its real path holds even with no `info/` yet.
		const common = diskPathForSyscall(
			ownDiskPath(toolBaseDir(dir), found.stdout.trim()),
		);
		const excludeFile = nodePath.join(
			realpathOrResolve(common),
			"info",
			"exclude",
		);
		const held = nodeFs.existsSync(excludeFile)
			? nodeFs.readFileSync(excludeFile, "utf8")
			: "";
		if (held.split(/\r?\n/).some((line) => line.trim() === pattern)) return;
		nodeFs.mkdirSync(nodePath.dirname(excludeFile), { recursive: true });
		nodeFs.appendFileSync(
			excludeFile,
			(held === "" || held.endsWith("\n") ? "" : "\n") + pattern + "\n",
		);
	} catch (failure) {
		recordDegradationOnce({
			kind: "seed-exclude-unwritable",
			subject: "info/exclude",
			reason: `the seed copy is not excluded from git: ${failure instanceof Error ? failure.message : String(failure)}`,
		});
	}
}

/**
 * {@link selectSeedLanes}, then the bytes the lanes lint, read once. From
 * disk, or `given` (#5616, #5621): handed to the lanes as `ctx.givenContent`
 * when every runner takes content (`lintsGivenContent`), so nothing is written
 * beside the file; otherwise written where {@link seedCopyAt} says for the
 * one run, which a linter that reads the disk reads under the project's
 * config. The caller drops the copy ({@link dropSeedCopy}).
 */
export async function prepareSeedLaneRun(
	args: SeedLaneArgs,
	given?: GivenBytes,
): Promise<{ skip: PreEditCaptureSkip } | { run: SeedLaneRun }> {
	const [filePath] = args;
	const lanes = selectSeedLanes(...args, given?.dir);
	if ("skip" in lanes) return lanes;
	if (!given) {
		let before: Buffer;
		try {
			before = nodeFs.readFileSync(lanes.ctx.filePath);
		} catch {
			return { skip: "unreadable" };
		}
		return {
			run: {
				...lanes,
				before,
				content: before.toString("utf8"),
				bytesOnDisk: true,
			},
		};
	}
	const earlier = await given.read();
	if (earlier === "absent") return { skip: "absent-before" };
	if (earlier === "unreadable") return { skip: "unreadable" };
	const { content } = earlier;
	const before = Buffer.from(content, "utf8");
	const { copy } = lanes;
	if (copy === undefined)
		return {
			run: {
				...lanes,
				ctx: { ...lanes.ctx, givenContent: content },
				before,
				content,
				bytesOnDisk: false,
			},
		};
	// The directory a `git mv` will make has no siblings yet: its source's do.
	const beside =
		given.dir === nodePath.dirname(filePath)
			? filePath
			: (given.movedFrom ?? filePath);
	const dir = nodePath.dirname(beside);
	const siblings = new Set<string>();
	for (const id of lanes.groups.flatMap((group) => group.runnerIds)) {
		// Turned off by the configuration: it reads no copy, so it may refuse none.
		if (lanes.ctx.disabledRunnerIds?.has(id)) continue;
		if (isUnconfiguredLinter(lanes.ctx.configuredLint, id)) continue;
		const needs = sessionRunnerRegistry.get(id)?.packageFiles;
		if (!needs) continue;
		const files = await needs({ ...lanes.ctx, filePath: beside });
		if (!files) return { skip: "copy-unwritable" };
		for (const name of files)
			if (nodePath.join(dir, name) !== given.movedFrom) siblings.add(name);
	}
	await ensureSeedCopyExcluded(given.dir, copy);
	if (!(await writeGivenBytes(copy, content, dir, [...siblings])))
		return { skip: "copy-unwritable" };
	return { run: { ...lanes, before, content, bytesOnDisk: true } };
}

/** Dispatch the lanes of a prepared run, releasing the file's facts after. */
export async function dispatchSeedLanes(
	{ ctx, groups, content }: SeedLaneRun,
	facts: FactStore,
): Promise<DispatchResult> {
	facts.clearFileFactsFor(ctx.filePath);
	facts.setFileFact(ctx.filePath, "file.content", content);
	try {
		return await dispatchForFile(
			ctx,
			groups,
			sessionRunnerRegistry,
			undefined,
			{
				dedupeCoverageNotice: false,
			},
		);
	} finally {
		facts.endDispatchFor(ctx.filePath);
	}
}
