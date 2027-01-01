// #6175 L5 slice 1a: measurement-only classifiers, artifact parser and
// carry-night identity for production touch traces and dirty-edit tails.
// No production verdict or wait policy is changed here.
import { lowerRankPercentile } from "./latency-log-phases.mjs";

export const DIRTY_TAIL_LANGS = new Set([
	"terraform",
	"cue",
	"dart",
	"gleam",
	"typst",
	"markdown",
]);
// 12 samples x 6 fixtures x worst-case 1500 ms = 108 s total (~18 s per
// fixture), inside the nightly 20-minute budget step and the 90 s per-server
// ceiling. Idle-only: foreground CPU burners would perturb the gating budget
// cells in this same process and cannot be bounded by the existing runner.
export const DIRTY_TAIL_SAMPLES = 12;
export const DIRTY_TAIL_LOAD_MODE = "idle";
export const TOUCH_TRACE_LANGS = new Set([
	"dockerfile-official",
	"cmake",
	"expert",
	"php",
	// #6136: their warm-clean cells sum several touches.
	"fish",
	"powershell",
	"vue",
]);
export const TOUCH_TRACE_SAMPLE_CONFIG = "existing-budget-touches-v2";
export const TRACE_PREFIX = "LSP_PRODUCTION_TRACE ";
export const DIRTY_TAIL_PREFIX = "LSP_DIRTY_TAIL ";
// #6475: one judged budget cell's first try (`primaryMs`, `wholeMs`, `auxMs`),
// its `retries` and `retryMs`, `serverVersion` and `platform`. A night
// from before it has none.
export const EDIT_TIMING_PREFIX = "LSP_EDIT_TIMING ";
const CONFIRMATIONS = new Set(["confirmed", "inconclusive", "partial"]);

export function dirtyTailSampleConfig(n) {
	return `dirty-edit-tail-${DIRTY_TAIL_LOAD_MODE}-n${n}-v2`;
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim().length > 0;
}

function identityFields(row) {
	return {
		fixture: row?.fixture ?? null,
		launch: row?.launch ?? null,
		serverName: row?.serverName ?? null,
		serverVersion: row?.serverVersion ?? null,
		loadMode: row?.loadMode ?? null,
		sampleConfig: row?.sampleConfig ?? null,
		editShape: row?.editShape ?? null,
	};
}

function hasIdentity(row) {
	return (
		nonEmptyString(row?.fixture) &&
		nonEmptyString(row?.launch) &&
		nonEmptyString(row?.loadMode) &&
		nonEmptyString(row?.sampleConfig)
	);
}

function finiteNonNegative(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function classifyDirtyTailRow({
	fixture,
	launch,
	serverName = null,
	serverVersion = null,
	loadMode = DIRTY_TAIL_LOAD_MODE,
	sampleConfig,
	expectedN,
	samples = [],
	incompleteReason = null,
	editShape = null,
}) {
	const base = identityFields({
		fixture,
		launch,
		serverName,
		serverVersion,
		loadMode,
		sampleConfig,
		editShape,
	});
	const finiteSamples = samples
		.map((sample) => sample?.ms)
		.filter(finiteNonNegative);
	let inconclusiveReason = null;
	if (!hasIdentity({ fixture, launch, loadMode, sampleConfig })) {
		inconclusiveReason = "missing-identity";
	} else if (!Number.isInteger(expectedN) || expectedN <= 0) {
		inconclusiveReason = "missing-expected-n";
	} else if (samples.length < expectedN) {
		inconclusiveReason = nonEmptyString(incompleteReason)
			? incompleteReason
			: "incomplete-samples";
	} else if (samples.length > expectedN) {
		inconclusiveReason = "sample-count-mismatch";
	} else if (
		samples.some(
			(sample) =>
				!(
					finiteNonNegative(sample?.ms) &&
					sample?.confirmed === true &&
					sample?.found === true &&
					sample?.error == null
				),
		)
	) {
		inconclusiveReason = "invalid-sample";
	} else if (
		loadMode === DIRTY_TAIL_LOAD_MODE &&
		sampleConfig !== dirtyTailSampleConfig(expectedN)
	) {
		inconclusiveReason = "sample-config-mismatch";
	}
	if (inconclusiveReason) {
		return {
			...base,
			expectedN: Number.isInteger(expectedN) ? expectedN : null,
			n: 0,
			attempted: samples.length,
			samplesMs: finiteSamples,
			p50: null,
			p99: null,
			max: null,
			evidence: "inconclusive",
			inconclusiveReason,
		};
	}
	const sorted = samples.map((sample) => sample.ms).sort((a, b) => a - b);
	return {
		...base,
		expectedN,
		n: sorted.length,
		attempted: samples.length,
		samplesMs: samples.map((sample) => sample.ms),
		p50: lowerRankPercentile(sorted, 0.5),
		p99: lowerRankPercentile(sorted, 0.99),
		max: sorted[sorted.length - 1],
		evidence: "observed",
		inconclusiveReason: null,
	};
}

function validWireSend(send) {
	return (
		send &&
		nonEmptyString(send.serverId) &&
		nonEmptyString(send.root) &&
		nonEmptyString(send.uri) &&
		nonEmptyString(send.method) &&
		Number.isInteger(send.wireOrdinal) &&
		send.wireOrdinal >= 1
	);
}

export function classifyTouchTraceRow({
	fixture,
	launch,
	serverName = null,
	serverVersion = null,
	loadMode = DIRTY_TAIL_LOAD_MODE,
	sampleConfig = TOUCH_TRACE_SAMPLE_CONFIG,
	subject,
	wireSends = [],
	wireTruncated = false,
	metadata = null,
	ownCount = 0,
}) {
	const base = identityFields({
		fixture,
		launch,
		serverName,
		serverVersion,
		loadMode,
		sampleConfig,
	});
	const sends = Array.isArray(wireSends)
		? wireSends.map((send) => ({ ...send, ordinalKind: "wire" }))
		: [];
	let inconclusiveReason = null;
	if (!hasIdentity({ fixture, launch, loadMode, sampleConfig })) {
		inconclusiveReason = "missing-identity";
	} else if (
		!subject ||
		!Number.isInteger(subject.pid) ||
		!nonEmptyString(subject.filePath) ||
		!nonEmptyString(subject.source)
	) {
		inconclusiveReason = "missing-subject";
	} else if (metadata?.source != null && metadata.source !== subject.source) {
		inconclusiveReason = "subject-mismatch";
	} else if (ownCount !== 1) {
		inconclusiveReason =
			ownCount === 0 ? "missing-touch-record" : "duplicate-touch-record";
	} else if (wireTruncated === true) {
		inconclusiveReason = "wire-truncated";
	} else if (!Array.isArray(wireSends) || !sends.every(validWireSend)) {
		inconclusiveReason = "invalid-wire-send";
	} else if (!metadata || typeof metadata !== "object") {
		inconclusiveReason = "missing-metadata";
	} else if (typeof metadata.diagnosticsTimedOut !== "boolean") {
		inconclusiveReason = "missing-diagnosticsTimedOut";
	} else if (typeof metadata.primaryAnswered !== "boolean") {
		inconclusiveReason = "missing-primaryAnswered";
	} else if (
		!CONFIRMATIONS.has(metadata.confirmation) &&
		!(
			metadata.confirmation == null &&
			metadata.diagnosticsTimedOut === true &&
			metadata.primaryAnswered === false
		)
	) {
		inconclusiveReason = "missing-confirmation";
	} else if (
		(metadata.diagnosticsTimedOut === true ||
			metadata.confirmation === "inconclusive") &&
		!nonEmptyString(metadata.inconclusiveReason)
	) {
		inconclusiveReason = "missing-inconclusiveReason";
	}
	const observed = inconclusiveReason === null;
	const timedOut = metadata?.diagnosticsTimedOut === true;
	const reason = nonEmptyString(metadata?.inconclusiveReason)
		? metadata.inconclusiveReason
		: null;
	return {
		...base,
		subject: subject ?? null,
		ownCount,
		wireSends: sends,
		wireTruncated: wireTruncated === true,
		evidence: observed ? "observed" : "inconclusive",
		diagnosticsTimedOut:
			typeof metadata?.diagnosticsTimedOut === "boolean"
				? metadata.diagnosticsTimedOut
				: null,
		inconclusiveReason: observed ? reason : inconclusiveReason,
		confirmation: CONFIRMATIONS.has(metadata?.confirmation)
			? metadata.confirmation
			: null,
		primaryAnswered:
			typeof metadata?.primaryAnswered === "boolean"
				? metadata.primaryAnswered
				: null,
		stage: observed ? (timedOut ? reason : "touch-return") : null,
		metadata: metadata ?? null,
	};
}

// Reuse the producer classifiers as the evidence validator. Artifact summaries
// must agree with the classifier's answer; retained metadata is not a second truth.
function normalizeParsedRow(kind, row) {
	if (!row || typeof row !== "object") return null;
	let validated;
	let fields;
	if (kind === "trace") {
		validated = classifyTouchTraceRow({
			...row,
			...identityFields(row),
			ownCount: row.ownCount === undefined ? 1 : row.ownCount,
		});
		fields = [
			"wireTruncated",
			"wireSends",
			"diagnosticsTimedOut",
			"primaryAnswered",
			"confirmation",
			"stage",
			"inconclusiveReason",
		];
	} else {
		validated = classifyDirtyTailRow({
			...row,
			...identityFields(row),
			samples: Array.isArray(row.samplesMs)
				? row.samplesMs.map((ms) => ({ ms, confirmed: true, found: true }))
				: [],
		});
		fields = ["n", "attempted", "p50", "p99", "max", "inconclusiveReason"];
	}
	if (
		row.evidence === "observed" &&
		validated.evidence === "observed" &&
		fields.every(
			(field) =>
				JSON.stringify(row[field]) === JSON.stringify(validated[field]),
		)
	)
		return { ...row };
	return {
		...row,
		evidence: "inconclusive",
		inconclusiveReason: nonEmptyString(row.inconclusiveReason)
			? row.inconclusiveReason
			: "missing-evidence",
		...(kind === "trace"
			? { stage: null }
			: { p50: null, p99: null, max: null }),
	};
}

export function parseTouchMeasurementRows(text) {
	const traces = [];
	const dirtyTails = [];
	const editTimings = [];
	let skipped = 0;
	for (const line of String(text ?? "").split(/\r?\n/)) {
		let kind = null;
		let payload = null;
		if (line.startsWith(TRACE_PREFIX)) {
			kind = "trace";
			payload = line.slice(TRACE_PREFIX.length);
		} else if (line.startsWith(DIRTY_TAIL_PREFIX)) {
			kind = "dirty-tail";
			payload = line.slice(DIRTY_TAIL_PREFIX.length);
		} else if (line.startsWith(EDIT_TIMING_PREFIX)) {
			kind = "edit-timing";
			payload = line.slice(EDIT_TIMING_PREFIX.length);
		} else continue;
		let parsed;
		try {
			parsed = JSON.parse(payload);
		} catch {
			skipped += 1;
			continue;
		}
		if (kind === "edit-timing") {
			if (Number.isFinite(parsed?.wholeMs)) editTimings.push(parsed);
			else skipped += 1;
			continue;
		}
		const row = normalizeParsedRow(kind, parsed);
		if (!row) {
			skipped += 1;
			continue;
		}
		if (kind === "trace") traces.push(row);
		else dirtyTails.push(row);
	}
	const subjects = new Map();
	for (const row of traces) {
		if (!row.subject) continue;
		const key = JSON.stringify([
			row.subject.pid,
			row.subject.filePath,
			row.subject.source,
		]);
		const prior = subjects.get(key);
		if (prior) {
			for (const duplicate of [prior, row]) {
				duplicate.evidence = "inconclusive";
				duplicate.inconclusiveReason = "duplicate-subject";
				duplicate.stage = null;
			}
		} else subjects.set(key, row);
	}
	return { traces, dirtyTails, editTimings, skipped };
}

export function carryNightKey(row) {
	if (!hasIdentity(row)) return null;
	return JSON.stringify([
		row.fixture,
		row.launch,
		row.loadMode,
		row.sampleConfig,
		// #6474: a server that publishes on change answers each edit shape
		// at its own speed. A trace row carries none.
		row.editShape ?? null,
	]);
}

export function compareCarryNights(currentRows = [], previousRows = []) {
	const previousByKey = new Map();
	const unkeyedPrevious = [];
	for (const row of previousRows) {
		const key = carryNightKey(row);
		if (key === null) {
			unkeyedPrevious.push(row);
			continue;
		}
		if (!previousByKey.has(key)) previousByKey.set(key, []);
		previousByKey.get(key).push(row);
	}
	const matched = [];
	const fresh = [];
	for (const row of currentRows) {
		const key = carryNightKey(row);
		if (key === null) {
			fresh.push(row);
			continue;
		}
		const prior = previousByKey.get(key);
		if (prior?.length) {
			matched.push({ key, current: row, previous: prior[0] });
			prior.shift();
		} else fresh.push(row);
	}
	const absent = [...previousByKey.values()].flat().concat(unkeyedPrevious);
	return { matched, fresh, absent };
}
