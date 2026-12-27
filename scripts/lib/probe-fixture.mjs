// The per-fixture measurement step of scripts/probe-clean-signal.mjs, lifted out
// of that script (which executes on import) so its row attribution can be
// driven with injected collaborators. #3665 recurrence: the call site that
// resolved `row.serverId` was only exercised by the nightly, so a revert to the
// primary-by-role expression stayed green in every unit test.
import * as fs from "node:fs";
import * as path from "node:path";
import {
	classifyCleanBehavior,
	classifyFirstPublish,
	classifyPublish,
	COMPARABLE_FIRST_PUBLISH,
	resolveProbeServerId,
} from "./clean-signal.mjs";
import { isAuxiliary } from "../../dist/clients/lsp/server-traits.js";
import {
	launchVariantMismatch,
	readMeasuredDiagnosticMode,
} from "./lsp-fixture-workspace.mjs";
import { touchAnsweredDiagnostics } from "./touch-result.mjs";
import { PRISMA_NESTED } from "./lsp-phase-grid.mjs";

// Budgets (reuse the original probe's generosity — this is off the hot path).
const CLIENT_WAIT_MS = 30000; // cold spawn + initialize
const PROVE_LIVE_WAIT_MS = 8000; // first touch: cold analysis may be slow (match smoke-tools)
const STEP_WAIT_MS = 2500; // per-touch publish budget (matches the old probe)
const SETTLE_MS = 400; // let a late publish land + past the touch debounce

// #5960: the two silence windows (the fix, then a never-opened clean document),
// the control that proves their silence (#5960 r4), and the two repeats that
// measure an empty window again after the control (#5960 r5) each pay one touch
// budget and two settles. The script adds this to its per-server cap, so a
// slow-spawning server keeps the headroom it had before the phases existed
// instead of losing its whole row to the timeout.
export const SILENCE_PHASES_MS = 5 * (STEP_WAIT_MS + 2 * SETTLE_MS);

// A byte-changing, diagnostic-neutral edit: append a trailing comment line in the
// file's comment syntax (falls back to a blank line). Keeps the diagnostic SET
// unchanged so a re-publish is purely the server's clean-scan behavior. Shared
// with scripts/probe-save-verdict.mjs's `savedWrite` arm, which needs the same
// property for the same reason — one comment-syntax table, not a sibling.
//
// #6247: a Dockerfile and a CMakeLists.txt are known by name, not extension
// (`path.extname` reads "" and ".txt"), and `//` is not a comment in either: on
// tool-smoke run 49787728125 the docker servers read the `//` line as one more
// diagnostic, so a clean-to-clean edit looked like a change with findings.
export function commentFor(file) {
	const ext = path.extname(file).toLowerCase();
	const base = path.basename(file).toLowerCase();
	if (
		base === "dockerfile" ||
		base.startsWith("dockerfile.") ||
		base === "cmakelists.txt"
	)
		return "#";
	if (
		[
			".py",
			".rb",
			".sh",
			".zsh",
			".fish",
			".cmake",
			".dockerfile",
			".yaml",
			".yml",
			".toml",
			".tf",
			".ex",
			".exs",
			".nix",
			".ps1",
		].includes(ext)
	)
		return "#";
	if ([".lua", ".sql", ".hs", ".lean"].includes(ext)) return "--";
	if ([".clj", ".ml", ".mli"].includes(ext)) return ";;"; // best-effort; ocaml uses (* *) but a trailing line is harmless bytes
	return "//"; // js/ts/go/rust/c/cpp/java/kotlin/php/dart/zig/vue/svelte/prisma…
}

// #5960 r7: the two `touchFile` results a silence window may be read from, each
// with the exact keys it may carry. Admitted, never enumerated-bad (principles 1,
// "Gates fail closed"): every other value, `undefined` (no client took the send),
// a partial answer, a skipped or superseded send and every shape not yet written,
// means the touch did not put this content in front of this server and read the
// answer, so the window is unmeasured.
// #6083: the producer's shared primary-answer verdict rides every collecting
// touch beside `confirmation`, so both admitted shapes carry it: `true` on a
// conclusive answer, `false` on an inconclusive one. It is admitted as a key
// and checked for consistency below — a confirmed touch claiming
// `primaryAnswered: false` (or an inconclusive one claiming `true`) is not
// either admitted shape and stays unmeasured.
const ANSWERED_KEYS = ["diags", "binding", "confirmation", "primaryAnswered"];
const QUIET_DEADLINE_KEYS = [
	"diags",
	"binding",
	"inconclusive",
	"inconclusiveReason",
	"inconclusiveServerIds",
	"primaryAnswered",
	// #6669: a quiet deadline after a send overtook an unanswered one carries the
	// older answer it reused; the send still went out and the quiet deadline is
	// this server's own. A confirmed touch with this key stays refused: a reused
	// answer is not this send's answer.
	"reusedAnswer",
];

/**
 * Why a silence window's touch result cannot count as silence, or `undefined`
 * when it can. Admitted: (1) a conclusive answer (`confirmation: "confirmed"`
 * over a diagnostics list), and (2) the one inconclusive reason that IS the quiet
 * deadline of a ready server: the wait lapsed with nothing published
 * (`diagnostics-wait`), naming this server and no other. A server that says it
 * is still loading, a write that failed and a superseded send leave the trace
 * empty, which reads exactly like a quiet server. The control (#5960 r4) shows
 * the client can publish at the end, not that this window's text reached it, so
 * it cannot stand in for this verdict.
 *
 * @param {unknown} touched what `lsp.touchFile` resolved
 * @param {string} serverId the server the row measures
 * @returns {string | undefined}
 */
export function unmeasuredTouch(touched, serverId) {
	const result = /** @type {Record<string, unknown>} */ (touched ?? {});
	if (!Array.isArray(result.diags)) return "the touch returned no diagnostics";
	const only = (/** @type {string[]} */ keys) =>
		Object.keys(result).every((key) => keys.includes(key));
	if (
		result.confirmation === "confirmed" &&
		result.inconclusive === undefined &&
		result.primaryAnswered !== false &&
		only(ANSWERED_KEYS)
	)
		return undefined;
	const named = result.inconclusiveServerIds;
	if (
		result.inconclusive === true &&
		result.primaryAnswered !== true &&
		result.inconclusiveReason === "diagnostics-wait" &&
		Array.isArray(named) &&
		named.length > 0 &&
		named.every((id) => id === serverId) &&
		only(QUIET_DEADLINE_KEYS)
	)
		return undefined;
	return result.inconclusive === true
		? `the touch was inconclusive: ${String(result.inconclusiveReason)}`
		: "the touch did not answer this send";
}

/**
 * #5960 r3 F7: whether the row's smoke record marks its nested copy as needing a
 * sibling project root, which is the shared `PRISMA_NESTED` cell on the nested
 * phase or the clean phase. Identity against that record: a copied or inline
 * marker does not match, and the language name never decides.
 *
 * @param {{ phases?: Record<string, unknown> }} fx the fixture row
 * @returns {boolean}
 */
function needsSiblingProjectRoot(fx) {
	return [fx.phases?.secondProject, fx.phases?.confirmedClean].includes(
		PRISMA_NESTED,
	);
}

/**
 * #5960: the two silence windows, the control that proves them and the repeats
 * that measure them again. Every window runs on the client the dirty phase
 * already proved live, over the production `touchFile`, and drains the same
 * publish trace:
 *   - withdrawal: the fixture's fixed text (`kit.cleanText`) replaces the dirty
 *     file. A server that published the finding and then publishes the empty set
 *     withdraws it; one that stays silent for the window does not.
 *   - open-clean: the same fixed text in a document the client has never opened
 *     (a sibling directory, so its basename and extension still select the same
 *     server). A server that publishes nothing for it is silent on a clean open.
 * A window is skipped, never guessed, when it cannot be trusted: no fixed text, a
 * touch that threw, a touch whose own result is not an answer or the expected
 * quiet deadline (`unmeasuredTouch`: only its two admitted forms count), a row
 * whose nested copy needs a sibling project root (`needsSiblingProjectRoot`), a
 * sibling the registry does not map to this server, or a client that is not the
 * one that published the dirty finding (`baseline`, taken where that evidence was
 * drained) when the window closed (a crash, or a crash and a respawn, reads as
 * silence). A refused fix window ends the windows (the same unready
 * server would refuse the clean open); a window that already closed measured
 * keeps its reading.
 *
 * #5960 r4: a window that publishes is its own proof. An EMPTY window is silence
 * only if the same client, after the last window, publishes the dirty phase's
 * finding for a document it has never opened (`controlGap`): a hung or dead
 * server, a client of another root and a broken trace all fail it, and the
 * empty windows then read `unknown`. One control serves both windows because
 * the client is held by identity from before the fix window to after the
 * control. A row with no known finding or whose copy needs a sibling project
 * root has no control, so an empty window there stays `unknown`.
 *
 * #5960 r5: a passed control proves the client is ready, not that the window's
 * silence was a measurement (a server still loading without saying so, an
 * answer slower than the window). Each empty window is therefore measured again
 * on that ready client: the fixed text written into the control's document (a
 * second withdrawal reading) and into one more fresh sibling (a second
 * open-clean reading). Silence counts only if the repeat is empty too. And
 * every drain after a window also collects the publishes for every document the
 * phases opened (`windows`, one cursor, rows tagged by document): a publish for
 * an empty window's document at any time before the last window ends cancels its
 * silence. What this does not see: an answer slower than the rest of the probe.
 * Skipped windows leave their publishes `undefined`, which the classifier reads
 * as `unknown`; `notes` names each skip for the row's detail.
 *
 * #5960 r7: a window counts only with positive evidence at every step, and
 * everything else is `unknown`. Every read first awaits the logger's flush, then
 * drains, and a drain that did not read the log to its end taints every window
 * open at that moment for good (a later good read does not clear it). A publish
 * the document has moved past (`classifyPublish`: `stale`) is no evidence, and one
 * whose version cannot be read (`unreadable`) marks its window unmeasured.
 *
 * @returns {Promise<{ withdrawPubs?: Array<{ diags: number }>, openCleanPubs?: Array<{ diags: number }>, notes: string[] }>}
 */
async function measureSilencePhases({
	fx,
	absFile,
	serverId,
	knownFinding,
	touch,
	drainPublishTrace,
	flushPublishTrace,
	baseline,
	servingClient,
	servesFile,
	sleep,
	clock,
	mkdir,
}) {
	const notes = [];
	const fixed = fx.kit?.cleanText;
	if (typeof fixed !== "string" || fixed === "")
		return { notes: ["no fixed text"] };
	if (baseline === undefined)
		return { notes: ["no client held the dirty finding"] };
	const held = async (file) => (await servingClient(file)) === baseline;
	// Every document a window opened, and the publishes the trace attributed to
	// its latest window. One drain serves all of them: a publish that lands during
	// a later window is kept for the document it belongs to, not lost to the
	// later window's filter (#5960 r5).
	const windows = new Map();
	const collect = async () => {
		const rows = [];
		// The logger queues each publish row: write them out, then read with
		// nothing awaited in between (#5960 r7).
		await flushPublishTrace();
		const read = drainPublishTrace(rows, serverId, [...windows.keys()]);
		if (read !== true)
			for (const win of windows.values())
				win.unmeasured ??= "the publish trace could not be read";
		// A row for a document no window holds changes nothing. A publish whose
		// version cannot be read may be current, so its window cannot be measured.
		for (const row of rows) {
			const win = windows.get(row.document);
			if (!win) continue;
			const verdict = classifyPublish(row);
			if (verdict === "counts") win.pubs.push(row);
			else if (verdict === "unreadable")
				win.unmeasured ??= "a publish whose version cannot be read";
		}
	};
	const phaseWindow = async (file, content) => {
		const win = { pubs: [], closed: 0, unmeasured: undefined };
		// #5960 r3 F9: a window lasts STEP_WAIT_MS + 2 * SETTLE_MS from its start,
		// whatever the touch returned. `touch` treats STEP_WAIT_MS as a ceiling and
		// may answer earlier (marksman's strategy budget is 1.5 s), so the rest of
		// the span is slept here, not skipped. SILENCE_PHASES_MS budgets this length.
		const started = clock();
		// A publish that landed after the previous phase was drained (the mode
		// read can wait seconds) is not this phase's: it goes to the document it
		// names, or is dropped.
		await collect();
		windows.set(file, win);
		let touched;
		try {
			touched = await touch(content, STEP_WAIT_MS, file);
			await sleep(
				Math.max(
					2 * SETTLE_MS,
					started + STEP_WAIT_MS + 2 * SETTLE_MS - clock(),
				),
			);
		} finally {
			await collect();
			win.closed = win.pubs.length;
		}
		win.unmeasured ??= unmeasuredTouch(touched, serverId);
		return win;
	};
	const dir = path.dirname(absFile);
	const sibling = (name) => path.join(dir, name, path.basename(absFile));
	const openSibling = async (name) => {
		const file = sibling(name);
		mkdir(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, fixed);
		return file;
	};
	let fixWindow;
	let openWindow;
	const firstWindows = async () => {
		fs.writeFileSync(absFile, fixed);
		const fix = await phaseWindow(absFile, fixed);
		if (!(await held(absFile))) {
			notes.push("client gone after the fix window");
			return;
		}
		if (fix.unmeasured) {
			notes.push(`fix window not measured: ${fix.unmeasured}`);
			return;
		}
		fixWindow = fix;
		// #5960 r3 F7: a row whose smoke record says its nested copy needs a sibling
		// project root gets no clean sibling. The copy would join the row's own
		// project (Prisma reads every `.prisma` file as one schema), so the publish
		// reads an invalid document, and a control cannot refuse a NON-empty
		// window. Refused before the copy is written.
		if (needsSiblingProjectRoot(fx)) {
			notes.push(
				"clean-open window not measured: the nested copy needs a sibling project root",
			);
			return;
		}
		const open = await openSibling("clean-probe-open");
		if (!servesFile(open)) {
			notes.push("the registry does not serve the clean sibling");
			return;
		}
		const clean = await phaseWindow(open, fixed);
		if (!(await held(absFile)))
			notes.push("client gone after the clean-open window");
		else if (clean.unmeasured)
			notes.push(`clean-open window not measured: ${clean.unmeasured}`);
		else openWindow = clean;
	};
	try {
		await firstWindows();
	} catch (e) {
		// A touch that threw proves nothing about the window it was in; a window
		// that already closed alive keeps its reading.
		notes.push(`phase threw: ${e?.message ?? e}`);
	}
	// The control: the dirty text in a fresh sibling the client never opened, so a
	// server that says nothing when a set does not change still has a finding to
	// publish. The result stands only if that publish comes from the same client.
	const control = sibling("clean-probe-control");
	const controlGap = async () => {
		if (needsSiblingProjectRoot(fx))
			return "the nested copy needs a sibling project root";
		if (knownFinding === undefined)
			return "the dirty phase published no finding to put to it";
		try {
			mkdir(path.dirname(control), { recursive: true });
			fs.writeFileSync(control, knownFinding);
			const window = await phaseWindow(control, knownFinding);
			if (!(await held(control))) return "the serving client changed";
			return window.pubs.some((p) => p.diags > 0)
				? undefined
				: "the client published nothing for it";
		} catch (e) {
			return `the control threw: ${e?.message ?? e}`;
		}
	};
	// A repeat of one empty window on the client the control just proved ready:
	// `prepare` puts the fixed text where the repeat measures it. Returns the
	// window, or why the repeat could not be measured.
	const repeatOf = async (prepare) => {
		try {
			const file = await prepare();
			if (file === undefined) return "the registry does not serve the sibling";
			const window = await phaseWindow(file, fixed);
			return (await held(file)) ? window : "the serving client changed";
		} catch (e) {
			return `threw: ${e?.message ?? e}`;
		}
	};
	const result = { notes };
	const columns = [
		{
			key: "withdrawPubs",
			label: "fix",
			window: fixWindow,
			again: () =>
				repeatOf(async () => {
					fs.writeFileSync(control, fixed);
					return control;
				}),
		},
		{
			key: "openCleanPubs",
			label: "clean-open",
			window: openWindow,
			again: () =>
				repeatOf(async () => {
					const file = await openSibling("clean-probe-open-again");
					return servesFile(file) ? file : undefined;
				}),
		},
	].filter((column) => column.window !== undefined);
	// A window that published is its own proof; only the empty ones need more.
	for (const column of columns) {
		const window = column.window;
		if (!window) continue;
		if (window.closed > 0)
			result[column.key] = window.pubs.slice(0, window.closed);
	}
	const empty = columns.filter(
		(column) => column.window !== undefined && column.window.closed === 0,
	);
	if (empty.length > 0) {
		const gap = await controlGap();
		if (gap !== undefined)
			notes.push(`silence not proven, the control failed: ${gap}`);
		else {
			for (const column of empty) column.repeat = await column.again();
			// Judged after every window closed: a publish for an empty window's
			// document that landed at any point before this reads as late.
			for (const column of empty) {
				const { window, repeat } = column;
				if (!window) continue;
				if (typeof repeat === "string")
					notes.push(
						`silence not proven, the ${column.label} repeat ${repeat}`,
					);
				else if (window.unmeasured || repeat.unmeasured)
					notes.push(
						`silence not proven, the ${column.label} ${window.unmeasured ? "window" : "repeat"} not measured: ${window.unmeasured ?? repeat.unmeasured}`,
					);
				else if (window.pubs.length > 0)
					notes.push(
						`silence not proven, a publish for the ${column.label} window's document landed late`,
					);
				else if (repeat.pubs.length > 0)
					notes.push(
						`silence not proven, the ${column.label} repeat published after the control`,
					);
				else result[column.key] = [];
			}
		}
	}
	return result;
}

/**
 * The per-server deadline over one fixture's probe (#5960 r4 B, r5). The probe
 * writes into a row as it goes, so after a deadline that rejected it the row
 * kept changing: a window that closed late wrote its measured values into a row
 * the report already holds as timed out. The probe works on a private copy and
 * the row takes it only when the probe finished inside the deadline.
 *
 * The probe gets one expiry signal and one commit point (`run`). The signal
 * aborts at the deadline: the probe checks it before each touch, drain and
 * filesystem write, so an expired probe starts none (a touch already in flight
 * can still end late; the next step it would take throws). `run.commit()` is
 * the probe saying its base readings (mode, tier, first-publish) are complete:
 * a deadline or a throw after it keeps them and leaves only the two silence
 * columns `unknown`, with a note. Any other end before it (a throw, the
 * deadline) writes the unknown values the script reports.
 *
 * @param {(fx: any, dst: string, row: any, run: { signal: AbortSignal, commit: () => void }) => Promise<void>} probeFixture
 * @param {object} fx
 * @param {string} dst
 * @param {Record<string, unknown>} row the row the report holds
 * @param {number} ms
 * @returns {Promise<void>}
 */
export async function probeWithinDeadline(probeFixture, fx, dst, row, ms) {
	let timer;
	const expired = new AbortController();
	let committed = false;
	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const timeout = new Error(`per-server timeout after ${ms}ms`);
			expired.abort(timeout);
			reject(timeout);
		}, ms);
	});
	const own = { ...row };
	const run = {
		signal: expired.signal,
		commit: () => {
			committed = true;
		},
	};
	try {
		await Promise.race([probeFixture(fx, dst, own, run), deadline]);
		Object.assign(row, own);
	} catch (e) {
		if (committed)
			Object.assign(row, own, {
				withdrawal: "unknown",
				openClean: "unknown",
				detail: `${own.detail}; silence not measured: ${e?.message ?? e}`,
			});
		else
			Object.assign(row, {
				behavior: "unknown",
				tierLabel: "",
				withdrawal: "unknown",
				openClean: "unknown",
				detail: `error: ${e?.message ?? e}`,
			});
	} finally {
		clearTimeout(timer);
	}
}

/**
 * @param {object} deps the script's live collaborators: `lsp`, `repoRoot`,
 *   `install`, `ensureTool`, `initLSPConfig`, `getServersForFileWithConfig`,
 *   `bootstrapFixtureWorkspace`, `trustRefusal`, `drainPublishTrace`,
 *   `flushPublishTrace` (the logger's flush, awaited before a silence window
 *   reads the sink), `pubLogSize`, `sleep`, and `clock` (ms, defaults to the wall clock; a test
 *   passes its own so a window runs without a real wait).
 */
export function createProbeFixture(deps) {
	const {
		lsp,
		repoRoot,
		install,
		ensureTool,
		initLSPConfig,
		getServersForFileWithConfig,
		bootstrapFixtureWorkspace,
		trustRefusal,
		drainPublishTrace,
		flushPublishTrace,
		pubLogSize,
		sleep,
		clock = () => Date.now(),
	} = deps;
	return async function probeFixture(fx, dst, row, run) {
		// #5960 r5: the one place the probe asks whether its deadline passed. A step
		// that touches the server, moves the shared publish cursor or creates a
		// directory goes through `live`, so an expired probe starts none of them (a
		// plain file write into the removed workspace fails on its own). A touch
		// already in flight still returns late, and the next step it would take
		// throws.
		const live =
			(step) =>
			(...args) => {
				run?.signal.throwIfAborted();
				return step(...args);
			};
		// #5960 r7: the cursor reset is a step too: an expired probe moves no cursor.
		const drain = Object.assign(live(drainPublishTrace), {
			reset: live(drainPublishTrace.reset),
		});
		const mkdir = live(fs.mkdirSync);
		// `dst` is pre-created by the caller (mkdtemp'd BEFORE `withTimeout` starts
		// the race, so its `finally` can always clean it up, even if bootstrapping
		// itself times out) — pass it straight through as `workspace`.
		const { absFile } = await bootstrapFixtureWorkspace(fx, {
			initLSPConfig,
			repoRoot,
			workspace: dst,
		});
		const servers = getServersForFileWithConfig(absFile);
		row.serverId = resolveProbeServerId(fx, servers);
		// #5348: the registry's own role decides, not the fixture's declaration; a
		// server it does not list as an auxiliary stays comparable (fail closed).
		row.auxiliary = servers.some(
			(server) => server.id === row.serverId && isAuxiliary(server),
		);
		if (install && ensureTool) {
			for (const t of fx.tools ?? [])
				await ensureTool(t).catch(() => undefined);
		}
		if (!lsp.supportsLSP(absFile)) {
			row.mode = "no-lsp";
			row.detail = "no LSP server registered for this file";
			return;
		}

		const auxIds = fx.auxiliaryServerIds ?? [];
		const useAux = auxIds.length > 0;
		const touchOptions = {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: useAux ? "with-auxiliary" : "primary",
			...(useAux ? { auxiliaryServerIds: auxIds } : {}),
			maxClientWaitMs: CLIENT_WAIT_MS,
			source: "clean-probe",
		};
		const touch = live((content, diagWaitMs, file = absFile) =>
			lsp.touchFile(file, content, {
				...touchOptions,
				maxDiagnosticsWaitMs: diagWaitMs,
			}),
		);

		// The client that serves this row's server for `file`, held by object
		// identity: an id in `getAliveServerIds()` cannot tell a client from the one
		// that replaced it after a crash, or from another root's. The service looks it
		// up without spawning. It names the file's warm primary, so an auxiliary row
		// (no fixture of one carries fixed text today) finds no client of its own id
		// and reads `unknown`, the closed direction.
		const servingClient = async (file) => {
			const warm = await lsp.getWarmClientForFile?.(file);
			return warm?.info.id === row.serverId ? warm.client : undefined;
		};

		const dirtyContent = fs.readFileSync(absFile, "utf8");

		// PHASE-AWARE capture: one sink per phase, switched between touches (a
		// publish can land during touchFile, the settle window, or the capability
		// read, so the sink stays live across each phase's whole span):
		//   dirty phase — the first touch: cold spawn + initialize + first analysis
		//     (generous budget + settle, so a slow cold publish is both captured AND
		//     attributed to the dirty phase, not leaked into the next one);
		//   clean-transition phase — a byte-changing, diagnostic-neutral edit (the
		//     clean→clean analog): bytes differ so the file re-opens (the touch-notify
		//     debounce doesn't dedupe it) and the server re-scans, while the
		//     diagnostic SET is unchanged. Publish here (and whether it carries a
		//     version) is the discriminator.
		const dirtyPubs = [];
		const cleanPubs = [];
		let dirtyResult;
		// #5960 r7: the client that held the dirty finding, taken where that
		// evidence is drained (the mode read below can acquire another one).
		let dirtyClient;
		try {
			drain.reset(pubLogSize());
			dirtyResult = await touch(dirtyContent, PROVE_LIVE_WAIT_MS);
			await sleep(2 * SETTLE_MS);
			// Phase boundary: every publish written so far is the dirty touch's.
			// The trace is scoped to (server, THIS fixture's document) — several
			// live clients share a server id, and the sink's byte offset marks the
			// flush position, not the arrival position, so a foreign client's late
			// line can land inside this phase (#4615).
			drain(dirtyPubs, row.serverId, absFile);
			dirtyClient = await servingClient(absFile);

			fs.writeFileSync(
				absFile,
				`${dirtyContent}\n${commentFor(fx.file)} clean-probe edit\n`,
			);
			await sleep(SETTLE_MS);
			await touch(fs.readFileSync(absFile, "utf8"), STEP_WAIT_MS);
			await sleep(SETTLE_MS);
		} finally {
			drain(cleanPubs, row.serverId, absFile);
		}

		// #5348: this probe never runs a fixture's `setup`, so a fixture that
		// installs TypeScript 7 gets the classic launch and the trace above is
		// classic's. A row whose launch is not the expected one cannot be
		// attributed to the fixture's lang: it reads `unknown`, never a verdict.
		const variantMismatch = launchVariantMismatch(
			fx.expectLaunchVariant,
			fx.expectLaunchVariant ? await lsp.getCapabilitySnapshots(absFile) : [],
		);
		if (variantMismatch) {
			row.mode = "unknown";
			row.detail = `not measured: ${variantMismatch}`;
			return;
		}

		// #6014 r2: the mode is read once, here, after both touches: a first pull
		// that errors and a second that answers is `pull`, and one that lands
		// seconds late (rust-analyzer) is waited for. Both publish traces above
		// are already drained, so the wait adds nothing to either phase.
		const { mode, pullOutcome } = await readMeasuredDiagnosticMode(
			() => lsp.getWorkspaceDiagnosticsSupport(absFile),
			{ sleep },
		);
		row.mode = mode ?? "unknown";
		// #6014 r2 F5: a push-only read that came from failed pulls says so.
		const failedPull = pullOutcome === "failed" ? "; pull failed" : "";
		if (row.mode === "pull") {
			row.behavior = "n/a (pull)";
			row.tier = 1;
			row.tierLabel = "1";
			row.detail = "pull-mode: authoritative clean via textDocument/diagnostic";
			return;
		}

		const obs = {
			dirtyPublishes: dirtyPubs.length,
			dirtyVersioned: dirtyPubs.filter((p) => p.versioned).length,
			dirtyNonEmpty: dirtyPubs.filter((p) => p.diags > 0).length,
			cleanTransitionPublishes: cleanPubs.length,
			cleanTransitionVersioned: cleanPubs.filter((p) => p.versioned).length,
		};
		const dirtyDiagCount =
			touchAnsweredDiagnostics(dirtyResult, touchOptions, lsp)?.length ?? 0;
		// The base classification: behavior and tier do not read the silence
		// windows, so it is complete before they run (#5960 r5).
		const verdict = classifyCleanBehavior(obs);
		// #4514: a server trust kept from launching published nothing, which reads
		// exactly like a slow one. Name the refusal instead of "no publish
		// observed"; the row stays `unknown`, so the matrix merge never writes it.
		const refused =
			obs.dirtyPublishes === 0 && obs.cleanTransitionPublishes === 0
				? await trustRefusal?.()
				: undefined;
		if (refused) {
			if (row.mode === "unknown") row.mode = refused;
			row.detail = refused;
			return;
		}
		// #6014 r2: a mode the probe could not read (an advertised pull that
		// neither answered nor failed in time, or no client) claims nothing, so
		// the publish trace is not a push measurement: classified as one, rust
		// read `silent`, tier 3 and a false `silent-not-marked` drift. The row
		// keeps its `unknown` behavior and the matrix merge never writes it.
		if (row.mode === "unknown") {
			row.detail = `mode unknown (no pull outcome): no push behavior claimed — ${verdict.reason}`;
			return;
		}
		// #3310: the first-publish class comes from the dirty phase's publish ORDER,
		// which this trace already holds — no extra touch, no extra server time.
		const firstPublishVerdict = classifyFirstPublish(dirtyPubs);
		row.firstPublish = firstPublishVerdict.firstPublish;
		// #4615: a `clean: true` fixture's file carries no diagnostic, so ANY
		// comparable class from it is not a measurement of this axis — not only
		// `direct` (a finding-bearing publish) but equally `empty-first` (its own
		// empty publish, then a finding-bearing one): a clean file has no finding
		// to publish, so such a trace is another document's line, or the fixture's
		// `clean` flag is stale. Its own honest class is `empty-only`. Refuse the
		// class at the producer (the conservative reading) so nothing clean-authored
		// can be stored or handed to the matrix; `resolveTargetLangRows` refuses it
		// again at the seam, because the guard keys on who may AUTHOR the axis, not
		// on which class arrived.
		let firstPublishReason = firstPublishVerdict.reason;
		if (
			fx.clean &&
			COMPARABLE_FIRST_PUBLISH.has(firstPublishVerdict.firstPublish)
		) {
			row.firstPublish = "unknown";
			firstPublishReason = `refused (#4615): a clean fixture's file has no finding to publish, so this is not its measurement — ${firstPublishVerdict.reason}`;
		}
		row.behavior = verdict.behavior;
		row.tier = verdict.tier;
		row.tierLabel = verdict.tierLabel;
		row.withdrawal = verdict.withdrawal;
		row.openClean = verdict.openClean;
		const describe = (read, notes) =>
			`dirtyPubs=${obs.dirtyPublishes}(v:${obs.dirtyVersioned}) cleanPubs=${obs.cleanTransitionPublishes}(v:${obs.cleanTransitionVersioned}) dirtyDiags=${dirtyDiagCount} first-publish=${row.firstPublish} — ${read.reason}; ${firstPublishReason}${failedPull}; withdrawal=${read.withdrawal} open-clean=${read.openClean}${notes.length ? ` (${notes.join("; ")})` : ""}`;
		row.detail = describe(verdict, []);
		// #5960 r5: the base readings are complete. A deadline in the silence
		// phases keeps them and leaves only the two silence columns unknown.
		run?.commit();
		// #5960: only a push server whose dirty phase published is worth the
		// silence windows; one that never published reads `unknown` on both
		// columns whatever follows, so its time is not spent on them.
		if (dirtyPubs.length === 0) {
			row.detail = describe(verdict, ["no dirty publish"]);
			return;
		}
		const silence = await measureSilencePhases({
			fx,
			absFile,
			serverId: row.serverId,
			// The finding the dirty phase published, to put to the control.
			knownFinding: dirtyPubs.some((p) => p.diags > 0)
				? dirtyContent
				: undefined,
			touch,
			drainPublishTrace: drain,
			flushPublishTrace,
			baseline: dirtyClient,
			servingClient,
			servesFile: (file) =>
				lsp.supportsLSP(file) &&
				getServersForFileWithConfig(file).some(
					(server) => server.id === row.serverId,
				),
			sleep,
			clock,
			mkdir,
		});
		const measured = classifyCleanBehavior({
			...obs,
			withdrawPublishes: silence.withdrawPubs?.length,
			withdrawEmpty: silence.withdrawPubs?.filter((p) => p.diags === 0).length,
			openCleanPublishes: silence.openCleanPubs?.length,
		});
		row.withdrawal = measured.withdrawal;
		row.openClean = measured.openClean;
		row.detail = describe(measured, silence.notes);
	};
}
