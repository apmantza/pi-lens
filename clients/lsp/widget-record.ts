/**
 * #6758: the one way a language-server answer becomes a file's widget record.
 * The tools that read such an answer differ in what they know about it; each
 * difference is an input of {@link reconcileFromLsp}, never a second copy.
 */
import type { FileRole } from "../file-role.js";
import { retagAuxiliaryDiagnostics } from "../dispatch/auxiliary-lsp.js";
import type { Diagnostic } from "../dispatch/types.js";
import { convertLspDiagnostics } from "../dispatch/utils/lsp-diagnostics.js";
import { reconcileScanDiagnostics } from "../widget-state.js";
import type { LSPDiagnostic } from "./client.js";

export interface LspRecordCoverage {
	/** Which tool read the answer; a provenance label, never identity (#692). */
	scanOrigin: "lsp_diagnostics" | "lens_diagnostics_full";
	cwd: string;
	fileRole: FileRole;
	/**
	 * What the retag reads inline suppressions from. The workspace sweep passes
	 * "": it applied them before it returned the answer.
	 */
	content: string;
	/** Read after `narrow`, so a token reserved there keeps its order. */
	writeIndex: () => number | undefined;
	/** When the answer was read (epoch ms); undefined means now (#1093). */
	observedAt: number | undefined;
	/** The check did not finish: add its rows, replace nothing. */
	incomplete: boolean;
	/** The servers whose stored rows this answer does not speak for (#6536). */
	keep: (rows: readonly Diagnostic[]) => ReadonlySet<string>;
}

export interface LspRecord {
	/** False when the store refused the write; never true for an incomplete one. */
	written: boolean;
	/** The rows handed to the store. */
	rows: Diagnostic[];
}

/**
 * Convert, retag, narrow and write one file's answer. Synchronous without
 * `narrow`, so a caller that has no second step gains no await. Throws what its
 * steps throw: each caller records its own failed verdict.
 */
export function reconcileFromLsp(
	file: string,
	diags: LSPDiagnostic[],
	coverage: LspRecordCoverage,
): LspRecord;
export function reconcileFromLsp(
	file: string,
	diags: LSPDiagnostic[],
	coverage: LspRecordCoverage & {
		/** Drop rows the store must not hold before the write. */
		narrow: (rows: Diagnostic[]) => Promise<Diagnostic[]>;
	},
): Promise<LspRecord>;
export function reconcileFromLsp(
	file: string,
	diags: LSPDiagnostic[],
	coverage: LspRecordCoverage & {
		narrow?: (rows: Diagnostic[]) => Promise<Diagnostic[]>;
	},
): LspRecord | Promise<LspRecord> {
	const retagged = retagAuxiliaryDiagnostics(
		convertLspDiagnostics(diags, file, { scanOrigin: coverage.scanOrigin }),
		diags,
		coverage.content,
		{ cwd: coverage.cwd, fileRole: coverage.fileRole },
	);
	const write = (rows: Diagnostic[]): LspRecord => ({
		written:
			reconcileScanDiagnostics(
				file,
				rows,
				true,
				coverage.writeIndex(),
				coverage.observedAt,
				coverage.incomplete,
				coverage.keep(rows),
				// Strict: `undefined` (a double older than the boolean return) is
				// not a write.
			) === true,
		rows,
	});
	return coverage.narrow
		? coverage.narrow(retagged).then(write)
		: write(retagged);
}
