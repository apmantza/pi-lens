// #6475 slice 3: the one edit a nightly cell measures. It does what production
// does after a write tool: the file is on disk, the post-write pipeline syncs
// it (`resyncLspFile`), then the dispatch lsp runner judges it. No wait, scope
// or save option is restated here; a change to any of them changes the cell.
//
// The runner returns findings in the dispatcher's shape and drops the touch's
// confirmation, so the driver also hands back what the runner's own
// `touchFile` call was sent and resolved.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const RUNNER_TOUCH_SOURCE = "dispatch-lsp-runner";

/**
 * The flags an operator would have set for this cell: an opt-in auxiliary the
 * fixture names is on, and `primaryOnly` switches the default-on ones off.
 */
function flagsFor(profiles, auxiliaryServerIds, primaryOnly) {
	return (flag) => {
		for (const profile of profiles) {
			if (profile.killSwitchFlag === flag) return primaryOnly;
			if (profile.optInFlag === flag)
				return !primaryOnly && auxiliaryServerIds.includes(profile.serverId);
		}
		return undefined;
	};
}

/**
 * The wait for the auxiliaries' clients before the send, from the row
 * production logged for the touch labelled `source`; undefined with none.
 * `wanted` are the auxiliaries that apply to the file: one with no client is
 * `notReady`, so a server that cannot start is named.
 */
export function readinessFromRows(rows, { source, wanted = [] }) {
	const row = rows.findLast(
		(r) => r.phase === "auxiliary_readiness" && r.metadata?.source === source,
	);
	if (!row) return undefined;
	const { serverIds = [], coldServerIds = [] } = row.metadata;
	return {
		ms: row.durationMs,
		ready: serverIds,
		cold: coldServerIds,
		notReady: wanted.filter((id) => !serverIds.includes(id)),
	};
}

/** `readiness` as a report row prints it. */
export function describeReadiness({ ms, ready, cold, notReady }) {
	const named = [
		["", ready],
		["cold=", cold],
		["not-ready=", notReady],
	].flatMap(([label, ids]) =>
		ids.length > 0 ? [`${label}${ids.join("+")}`] : [],
	);
	return `${ms}ms(${named.join(" ")})`;
}

/**
 * One edit's `primaryMs`, from the rows production logged for it: the write to
 * the runner's touch, plus that touch, less its wait for the auxiliaries after
 * the primary answered. A row set that cannot say gives the reason instead.
 */
export function primaryFromRows(rows, { source, offsetMs, profiles }) {
	const unreadable = (reason) => ({
		primaryMs: null,
		auxMs: null,
		unreadable: reason,
	});
	const touches = rows.filter(
		(row) => row.phase === "lsp_touch_file" && row.metadata?.source === source,
	);
	if (touches.length !== 1)
		return unreadable(`${touches.length} lsp_touch_file rows for ${source}`);
	const [{ durationMs, metadata }] = touches;
	if (!Array.isArray(metadata.serverIds))
		return unreadable(
			`lsp_touch_file names no answering server (${metadata.failureKind})`,
		);
	const waits = rows.filter((row) => row.phase === "lsp_aux_wait_outcome");
	const awaitsAux =
		metadata.clientScope === "with-auxiliary" &&
		metadata.serverIds.some((id) => profiles.some((p) => p.serverId === id));
	if (waits.length !== (awaitsAux ? 1 : 0))
		return unreadable(
			`${waits.length} lsp_aux_wait_outcome rows for a ${metadata.clientScope} touch`,
		);
	// The `aggregate` shape is one wait over every server, with no primary in it.
	if (awaitsAux && waits[0].metadata?.waitShape !== "aux_grace")
		return unreadable(
			`lsp_aux_wait_outcome waitShape ${waits[0].metadata?.waitShape} records no primary answer time`,
		);
	const auxMs = awaitsAux ? waits[0].durationMs : 0;
	const primaryMs = Math.round(offsetMs + durationMs - auxMs);
	// An auxiliary's finding arrives when that server answered, not when the
	// primary did.
	const outcomes = awaitsAux ? (waits[0].metadata.outcomes ?? []) : [];
	const arrivals = outcomes.map((o) => [
		o.serverId,
		Math.round(primaryMs + o.elapsedMs),
	]);
	return {
		primaryMs,
		auxMs,
		unreadable: null,
		...(arrivals.length > 0 && {
			auxArrivalMs: Object.fromEntries(arrivals),
			// A time alone is no answer: a silent or cut-off wait has one too.
			auxOutcome: Object.fromEntries(
				outcomes.map((o) => [o.serverId, o.outcome]),
			),
		}),
	};
}

// Bytes before the mark that tell its file from a new one under the same name.
const MARK_TAIL_BYTES = 256;

/** The `length` bytes of `file` that end at `end`; undefined when it is shorter. */
function bytesBefore(file, end, length) {
	let fd;
	try {
		fd = fs.openSync(file, "r");
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
	try {
		if (fs.fstatSync(fd).size < end) return undefined;
		const bytes = Buffer.alloc(length);
		fs.readSync(fd, bytes, 0, length, end - length);
		return bytes;
	} finally {
		fs.closeSync(fd);
	}
}

const sizeOf = (file) => (fs.existsSync(file) ? fs.statSync(file).size : 0);
const tailAt = (file, size) =>
	bytesBefore(file, size, Math.min(size, MARK_TAIL_BYTES));

/**
 * The rows the latency log gained since `mark()`, for `file` or for every file.
 * The mark survives one rollover to `latency.log.1` (ndjson-logger); when the
 * marked file is gone, `since` throws, so a lost row never reads as absent.
 */
export function latencyRows(latency) {
	const flushed = async () => {
		await latency.flushLatencyLog();
		return latency.getLatencyLogPath();
	};
	return {
		async mark() {
			const log = await flushed();
			const backup = `${log}.1`;
			const size = sizeOf(log);
			return {
				size,
				tail: size > 0 ? tailAt(log, size) : undefined,
				// An empty log has no bytes to find again: a changed backup is
				// then the only trace of a rollover.
				backup: size > 0 ? undefined : tailAt(backup, sizeOf(backup)),
			};
		},
		async since({ size, tail, backup }, file) {
			const log = await flushed();
			const rolled = `${log}.1`;
			const holds = (path) =>
				bytesBefore(path, size, tail.length)?.equals(tail) === true;
			const read = (path, from) =>
				fs.existsSync(path) ? fs.readFileSync(path).subarray(from) : "";
			let text;
			if (size === 0) {
				const now = tailAt(rolled, sizeOf(rolled));
				const changed = now && !(backup && now.equals(backup));
				text = `${changed ? read(rolled, 0) : ""}${read(log, 0)}`;
			} else if (holds(log)) text = `${read(log, size)}`;
			else if (holds(rolled)) text = `${read(rolled, size)}${read(log, 0)}`;
			else
				throw new Error(
					"the latency log rolled over past the mark: cannot tell which rows followed it",
				);
			const subject = file && latency.normalizeLoggedPath(file);
			return text.split("\n").flatMap((line) => {
				try {
					const row = JSON.parse(line);
					return row.pid === process.pid && (!file || row.filePath === subject)
						? [row]
						: [];
				} catch {
					return [];
				}
			});
		},
	};
}

/**
 * Build `driveEdit(file, content, options)` over the given production entry
 * points. It resolves `{ touched, options, result, timing }`: the runner's
 * touch result, the options it was sent with, the runner's verdict, and
 * `{ wholeMs, primaryMs, auxMs, unreadable }`, both times from the write
 * (`wholeMs` to the runner's return, `primaryMs` as `primaryFromRows`).
 * `touched` and `options` are undefined when the runner sent no local touch.
 *
 * `traceSource` renames the runner touch's log label, so one touch's
 * `lsp_touch_file` row can be told from the next one's.
 */
export function createEditDriver({
	lsp,
	resyncLspFile,
	createDispatchContext,
	lspRunner,
	FactStore,
	profiles,
	rows,
	enabledAuxiliaries = () => [],
}) {
	// Every auxiliary an edit with these options waits for.
	const auxiliariesFor = (
		file,
		{ auxiliaryServerIds = [], primaryOnly = false } = {},
	) =>
		enabledAuxiliaries(
			flagsFor(profiles, auxiliaryServerIds, primaryOnly),
			file,
		);
	// A read that fails costs the number it was for, never the edit; said once.
	let reported = false;
	const attempt = async (what, read) => {
		try {
			return { value: await read() };
		} catch (error) {
			const failure = `${what} read failed: ${error?.message ?? error}`;
			if (!reported) console.error(`[drive-edit] ${failure}`);
			reported = true;
			return { failure };
		}
	};
	// An auxiliary's own answer, from the write. Production starts its wait after
	// the primary decided, so the row alone reads an early answer as the primary's.
	const ownArrivals = async (file, arrivals, wroteAt) => {
		// A cached read: acquiring the clients would restart one that died.
		const answers = await lsp.readCachedDiagnosticsForServers?.(
			file,
			new Set(Object.keys(arrivals)),
		);
		for (const [id, { publishedAt }] of answers ?? [])
			if (publishedAt >= wroteAt)
				arrivals[id] = Math.min(arrivals[id], publishedAt - wroteAt);
	};
	async function driveEdit(
		file,
		content,
		{ cwd, auxiliaryServerIds = [], primaryOnly = false, traceSource },
	) {
		const getFlag = flagsFor(profiles, auxiliaryServerIds, primaryOnly);
		const mark = await attempt("latency log", () => rows.mark());
		const wroteAt = Date.now();
		const startedAt = performance.now();
		let touchedAt = startedAt;
		fs.writeFileSync(file, content);
		const readStamp = performance.now();
		const touch = { touched: undefined, options: undefined };
		const owned = Object.getOwnPropertyDescriptor(lsp, "touchFile");
		const original = lsp.touchFile;
		lsp.touchFile = async (filePath, text, options) => {
			if (options?.source !== RUNNER_TOUCH_SOURCE)
				return original.call(lsp, filePath, text, options);
			touchedAt = performance.now();
			touch.options = traceSource
				? { ...options, source: traceSource }
				: options;
			touch.touched = await original.call(lsp, filePath, text, touch.options);
			return touch.touched;
		};
		try {
			await resyncLspFile(
				file,
				content,
				true,
				false,
				getFlag,
				() => {},
				readStamp,
			);
			const result = await lspRunner.run(
				createDispatchContext(file, cwd, { getFlag }, new FactStore(), false),
			);
			const wholeMs = Math.round(performance.now() - startedAt);
			const read = mark.failure
				? mark
				: await attempt("latency log", () => rows.since(mark.value, file));
			const logged = read.value ?? [];
			const primary = read.failure
				? { primaryMs: null, auxMs: null, unreadable: read.failure }
				: primaryFromRows(logged, {
						source: touch.options?.source,
						offsetMs: touchedAt - startedAt,
						profiles,
					});
			if (primary.auxArrivalMs)
				await attempt("auxiliary publication time", () =>
					ownArrivals(file, primary.auxArrivalMs, wroteAt),
				);
			const readiness = readinessFromRows(logged, {
				source: touch.options?.source,
				wanted: auxiliariesFor(file, { auxiliaryServerIds, primaryOnly }),
			});
			return {
				...touch,
				result,
				timing: { wholeMs, ...primary, ...(readiness && { readiness }) },
			};
		} finally {
			if (owned) Object.defineProperty(lsp, "touchFile", owned);
			else delete lsp.touchFile;
		}
	}
	driveEdit.auxiliaryIds = new Set(profiles.map((p) => p.serverId));
	driveEdit.auxiliariesFor = auxiliariesFor;
	driveEdit.rows = rows;
	// An unjudged touch that starts those servers, and how long it waited.
	driveEdit.warmAuxiliaries = async (file, source, wanted, send) => {
		const mark = await attempt("latency log", () => rows.mark());
		const value = await send();
		const read = mark.failure
			? mark
			: await attempt("latency log", () => rows.since(mark.value, file));
		return {
			value,
			readiness: readinessFromRows(read.value ?? [], { source, wanted }),
		};
	};
	return driveEdit;
}

/**
 * #6541: `driveDelete(file, cwd)`, one file deleted as the agent's bash call
 * deletes it: both production bash hooks around the delete, over the built
 * modules. The hooks alone decide who hears of it.
 */
export async function loadDeleteDriver(repoRoot) {
	const load = (name) =>
		import(pathToFileURL(path.join(repoRoot, "dist", "clients", name)).href);
	const [toolCall, toolResult, coordinator, cache] = await Promise.all([
		load("runtime-tool-call.js"),
		load("runtime-tool-result.js"),
		load("runtime-coordinator.js"),
		load("cache-manager.js"),
	]);
	const runtime = new coordinator.RuntimeCoordinator();
	const cacheManager = new cache.CacheManager(false);
	let calls = 0;
	return async (file, cwd) => {
		runtime.projectRoot = cwd;
		const input = { command: `rm "${file}"` };
		const toolCallId = `drive-delete-${process.pid}-${++calls}`;
		const shared = {
			getFlag: () => undefined,
			dbg: () => {},
			runtime,
			cacheManager,
			resetLSPService: () => {},
			readGuard: runtime.readGuard,
			sessionId: "drive-delete",
		};
		await toolCall.handleToolCall({
			...shared,
			event: { toolName: "bash", toolCallId, input },
			ctx: { cwd },
			lensEnabled: true,
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
		});
		fs.unlinkSync(file);
		await toolResult.handleToolResult({
			...shared,
			event: {
				toolName: "bash",
				toolCallId,
				input,
				content: [{ type: "text", text: "" }],
			},
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
		});
	};
}

/** The driver over the built production modules (`npm run build:dist`). */
export async function loadEditDriver(repoRoot, lsp) {
	const load = (...parts) =>
		import(pathToFileURL(path.join(repoRoot, "dist", ...parts)).href);
	const [
		pipeline,
		dispatcher,
		runner,
		facts,
		auxiliary,
		logger,
		paths,
		config,
	] = await Promise.all([
		load("clients", "pipeline.js"),
		load("clients", "dispatch", "dispatcher.js"),
		load("clients", "dispatch", "runners", "lsp.js"),
		load("clients", "dispatch", "fact-store.js"),
		load("clients", "dispatch", "auxiliary-lsp.js"),
		load("clients", "latency-logger.js"),
		load("clients", "path-utils.js"),
		load("clients", "lsp", "config.js"),
	]);
	return createEditDriver({
		lsp,
		resyncLspFile: pipeline.resyncLspFile,
		createDispatchContext: dispatcher.createDispatchContext,
		lspRunner: runner.default,
		FactStore: facts.FactStore,
		profiles: auxiliary.AUXILIARY_LSP_PROFILES,
		enabledAuxiliaries: (getFlag, file) => {
			// The servers the service would ask: a disabled one is left out.
			const applies = config.getServersForFileWithConfig(file);
			return auxiliary
				.enabledAuxiliaryLspServerIds(getFlag, file)
				.filter((id) => applies.some((server) => server.id === id));
		},
		rows: latencyRows({
			...logger,
			normalizeLoggedPath: paths.normalizeLoggedPath,
		}),
	});
}
