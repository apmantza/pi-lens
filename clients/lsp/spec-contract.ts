/**
 * The LSP 3.18 rules pi-lens's diagnostics verdicts depend on, as data.
 *
 * The client follows the specification by default. A server that behaves
 * otherwise declares a deviation from a named rule here, with what was
 * observed and where it was measured; an undeclared server is read as
 * conformant. The nightly conformance probe (`scripts/probe-lsp-conformance.mjs`)
 * iterates {@link RULE_IDS}, so every installed server gets one matrix row per
 * rule, and a rule whose probe has not landed yet reads `pending`.
 *
 * `defaultHandler` names the client behaviour that implements the rule for a
 * conformant server. The names are the keys of the client's handler table;
 * the client does not dispatch on them yet, and the per-server flags in
 * `server-traits.ts` and `wait-policy/strategies.ts` still decide behaviour
 * until they move onto deviations.
 *
 * This module imports nothing, so the built twin under `dist/` is importable
 * from scripts and tests without loading the client.
 */

/** A specification version a rule's behaviour was introduced in. */
export type SpecVersion = "3.0" | "3.15" | "3.16" | "3.17" | "3.18";

/** The probes the nightly runs; `pending` marks a rule with none yet. */
export type ProbeKey =
	| "initialize-raw"
	| "publish-version"
	| "republish-on-change";

export interface SpecRule {
	/** Stable id. A deviation and a matrix row name the rule by it. */
	readonly id: string;
	/** Anchor of the rule's section in the 3.18 specification page. */
	readonly section: `#${string}`;
	/** The `@since` of the behaviour the rule relies on. */
	readonly since: SpecVersion;
	/** What a conformant server does, in the specification's terms. */
	readonly expected: string;
	/** The client behaviour for a server that follows the rule. */
	readonly defaultHandler: string;
	/** The matrix probe that measures the rule, or `pending`. */
	readonly probe: ProbeKey | "pending";
}

export const SPEC_RULES = [
	{
		id: "INITIALIZE_RAW",
		section: "#initialize",
		since: "3.0",
		expected:
			"the initialize result carries the server's capabilities; serverInfo names the product and build, never a protocol level",
		defaultHandler: "NEGOTIATE_FROM_CAPABILITIES",
		probe: "initialize-raw",
	},
	{
		id: "PUBLISH_VERSION",
		section: "#textDocument_publishDiagnostics",
		since: "3.15",
		expected:
			"with versionSupport declared, every publish carries the version of the synced document it answers",
		defaultHandler: "BIND_BY_VERSION",
		probe: "publish-version",
	},
	{
		id: "REPUBLISH_ON_CHANGE",
		section: "#textDocument_publishDiagnostics",
		since: "3.0",
		expected:
			"after each change the server re-computes and publishes, the empty array included",
		defaultHandler: "COUNT_OWED_PUBLICATION",
		probe: "republish-on-change",
	},
	{
		id: "FIRST_PUBLISH",
		section: "#textDocument_publishDiagnostics",
		since: "3.0",
		expected:
			"the first publish after didOpen is the answer for the opened content",
		defaultHandler: "FIRST_PUBLISH_IS_ANSWER",
		probe: "pending",
	},
	{
		id: "STALE_AFTER_BURST",
		section: "#textDocument_didChange",
		since: "3.15",
		expected:
			"after two changes in a row, no publish for the older content arrives stamped as the newer version",
		defaultHandler: "DROP_SUPERSEDED_VERSION",
		probe: "pending",
	},
	{
		id: "RESEND_IDENTICAL_ANSWERED",
		section: "#textDocument_didChange",
		since: "3.0",
		expected:
			"a change that carries the bytes the server already holds is still a change: the server publishes for the new version",
		defaultHandler: "RESEND_EXPECTS_ANSWER",
		probe: "pending",
	},
	{
		id: "SAVE_CHANGES_ANSWER",
		section: "#textDocument_didSave",
		since: "3.0",
		expected:
			"the answer for synced content does not wait for didSave; a save adds no new content",
		defaultHandler: "ANSWER_WITHOUT_SAVE",
		probe: "pending",
	},
	{
		id: "PULL_UNCHANGED",
		section: "#textDocument_pullDiagnostics",
		since: "3.17",
		expected:
			"a pull with the previous resultId is answered `unchanged` when nothing changed, else a full report with a new resultId",
		defaultHandler: "REUSE_ON_UNCHANGED",
		probe: "pending",
	},
	{
		id: "PULL_RELATED_DOCUMENTS",
		section: "#diagnosticClientCapabilities",
		since: "3.17",
		expected:
			"with relatedDocumentSupport declared, a pull report may carry relatedDocuments, each replacing that document's diagnostics",
		defaultHandler: "APPLY_RELATED_DOCUMENTS",
		probe: "pending",
	},
	{
		id: "DIAGNOSTIC_REFRESH",
		section: "#diagnostic_refresh",
		since: "3.17",
		expected:
			"with refreshSupport declared, the server asks the client to pull again with workspace/diagnostic/refresh",
		defaultHandler: "REPULL_ON_REFRESH",
		probe: "pending",
	},
	{
		id: "SERVER_CANCELLED_RETRIGGER",
		section: "#textDocument_pullDiagnostics",
		since: "3.17",
		expected:
			"a pull cancelled with ServerCancelled (-32802) is asked again when data.retriggerRequest is true or absent",
		defaultHandler: "RETRIGGER_ONCE",
		probe: "pending",
	},
	{
		id: "POSITION_ENCODING",
		section: "#positionEncodingKind",
		since: "3.17",
		expected:
			"positions in both directions use the encoding the server chose from the client's offer",
		defaultHandler: "CONVERT_NEGOTIATED_ENCODING",
		probe: "pending",
	},
	{
		id: "MIDWRITE_RECOVERY",
		section: "#textDocument_publishDiagnostics",
		since: "3.0",
		expected:
			"a publish for new content replaces every diagnostic for the earlier content, a mid-write snapshot's included",
		defaultHandler: "REPLACE_ON_PUBLISH",
		probe: "pending",
	},
	{
		id: "WORKDONE_PROGRESS_READY",
		section: "#workDoneProgress",
		since: "3.15",
		expected:
			"analysis reported through work-done progress is finished when its `end` arrives",
		defaultHandler: "WAIT_FOR_PROGRESS_END",
		probe: "pending",
	},
] as const satisfies readonly SpecRule[];

/** A rule id, derived from the list, so a typo is a compile error. */
export type RuleId = (typeof SPEC_RULES)[number]["id"];

/** Every rule id, in list order: the population the nightly measures. */
export const RULE_IDS: readonly RuleId[] = SPEC_RULES.map((rule) => rule.id);

/** The probe that measures a rule, or `pending` when none has landed. */
export function ruleProbeKey(id: RuleId): ProbeKey | "pending" {
	const rule: SpecRule | undefined = SPEC_RULES.find((r) => r.id === id);
	return rule?.probe ?? "pending";
}

/**
 * One server's declared, measured deviation from one rule. `rule` repeats
 * the key it is filed under, so a deviation copied to the wrong rule does not
 * compile.
 */
export interface Deviation<R extends RuleId = RuleId> {
	readonly rule: R;
	/** What the server did instead, with the server version it was seen on. */
	readonly observed: string;
	/** Where it was measured. A deviation with no measurement has no form. */
	readonly measuredIn: {
		readonly probe: ProbeKey;
		readonly server: string;
		/** ISO date of the measurement. */
		readonly asOf: string;
		/** The artifact, wire log or issue that holds the measurement. */
		readonly evidence: string;
	};
}

/** A server's deviations, keyed by the rule each one departs from. */
export type ServerDeviations = {
	readonly [R in RuleId]?: Deviation<R>;
};

/** Anything that may declare deviations: a server definition. */
export interface DeviationBearer {
	readonly deviations?: ServerDeviations | undefined;
}

/**
 * The one read path for a deviation. `undefined` means the server declares
 * none for the rule, which is a claim that it follows the rule.
 */
export function deviationFor<R extends RuleId>(
	server: DeviationBearer | undefined,
	rule: R,
): Deviation<R> | undefined {
	return server?.deviations?.[rule];
}
