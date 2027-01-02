/**
 * The one owner of a deferred drain batch's life on the bus (#6776).
 * `pilens:format:start`, `pilens:format:done` and the batch's
 * `pilens:files:touched` are sent here and nowhere else: `open` runs before the
 * drain's first write, and `close` sends `done` exactly once on every way out.
 */
import { publishFilesTouched } from "./bus-publish.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	type FormatDoneFailure,
	publishFormatDone,
	publishFormatStart,
} from "./format-events-publish.js";

type Kind = "autofix" | "format";

interface BatchRecord {
	filePath: string;
	kinds: ReadonlySet<Kind>;
	ownerSessionId?: string | undefined;
	queuedTurnIndex: number;
	queuedTurnId: string;
}

export function createDrainBatch(dbg: (msg: string) => void) {
	let opened:
		| { cwd: string; files: string[]; kinds: Kind[]; id: BatchRecord }
		| undefined;
	let closed = false;
	const changed = new Set<string>();
	// A batch that ran the format step keeps the `kinds` and `paths` its `done`
	// always had: the format step's. `changed` names the autofix's files too.
	let formatRan = false;
	const formatted = new Set<string>();
	const pending = new Set<string>();
	const unsettled = new Set<string>();
	const failed: FormatDoneFailure[] = [];
	const autofixFailures: FormatDoneFailure[] = [];
	// Written and not yet announced as files:touched, per reason.
	const written = {
		autofix: new Map<string, string[]>(),
		format: new Map<string, string[]>(),
	};
	const identity = (id: BatchRecord) => ({
		...(id.ownerSessionId === undefined
			? {}
			: { ownerSessionId: id.ownerSessionId }),
		turnIndex: id.queuedTurnIndex,
		batchId: id.queuedTurnId,
	});
	const announce = (reason: Kind): void => {
		const files = written[reason];
		if (!opened || files.size === 0) return;
		publishFilesTouched({
			reason,
			paths: [...files.keys()],
			cwd: opened.cwd,
			dbg,
			fixes: [...files].flatMap(([file, tools]) =>
				tools.map((tool) => ({ path: file, tool, kind: reason })),
			),
		});
		files.clear();
	};
	return {
		announce,
		formatting(): void {
			formatRan = true;
		},
		open(cwd: string, records: readonly BatchRecord[]): void {
			const id = records[0];
			if (!id) return;
			opened = {
				cwd,
				files: records.map((r) => r.filePath),
				kinds: [...new Set(records.flatMap((r) => [...r.kinds]))],
				id,
			};
			publishFormatStart({
				cwd,
				paths: opened.files,
				kinds: opened.kinds,
				...identity(id),
				dbg,
			});
		},
		changed(reason: Kind, file: string, tools: readonly string[]): void {
			changed.add(file);
			if (reason === "format") formatted.add(file);
			written[reason].set(file, [
				...(written[reason].get(file) ?? []),
				...tools,
			]);
		},
		failed(file: string, reason: string, formatter?: string): void {
			failed.push({
				path: file,
				reason,
				...(formatter === undefined ? {} : { formatter }),
			});
		},
		/** Apart from `failed`, which names formatters (#6889). */
		autofixFailed(file: string, reason: string): void {
			autofixFailures.push({ path: file, reason });
		},
		/** The file went back into the queue for a later drain. */
		requeued(file: string): void {
			pending.add(file);
		},
		/** A formatter the drain stopped waiting for may still write the file. */
		unsettled(file: string): void {
			pending.add(file);
			unsettled.add(file);
			recordDegradationOnce({
				kind: "deferred-format-unsettled",
				subject: opened?.id.queuedTurnId ?? file,
				reason:
					"the drain stopped waiting for a deferred formatter (budget or abort); the done event names the pending files and settled=false",
			});
		},
		/**
		 * Send `done` once. `late` are resyncs of formatters that outlived the
		 * hook bound: a settled batch waits for them. `interrupted`: the drain
		 * threw, so no file's outcome is known.
		 */
		close(late: readonly Promise<void>[] = [], interrupted = false): void {
			if (!opened || closed) return;
			closed = true;
			const { cwd, files, kinds, id } = opened;
			announce("autofix");
			announce("format");
			if (interrupted)
				for (const file of files) {
					pending.add(file);
					unsettled.add(file);
				}
			const settled = unsettled.size === 0;
			// A formatter's own late write (D4, #6776) would be announced here,
			// after `late` and before `done`.
			const send = () =>
				publishFormatDone({
					cwd,
					// Unsettled: the files whose outcome is not known, as before.
					paths: [...(!settled ? unsettled : formatRan ? formatted : changed)],
					kinds: formatRan ? ["format"] : kinds,
					...identity(id),
					settled,
					files,
					changed: [...changed],
					pending: [...pending],
					failed: failed.filter((f) => !unsettled.has(f.path)),
					autofixFailed: autofixFailures,
					dbg,
				});
			if (!settled || late.length === 0) send();
			else void Promise.all(late).then(send);
		},
	};
}
