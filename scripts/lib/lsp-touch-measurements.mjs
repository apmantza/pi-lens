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
]);
export const TOUCH_TRACE_SAMPLE_CONFIG = "existing-budget-touches-v1";
export const TRACE_PREFIX = "LSP_PRODUCTION_TRACE ";
export const DIRTY_TAIL_PREFIX = "LSP_DIRTY_TAIL ";
const CONFIRMATIONS = new Set(["confirmed", "inconclusive", "partial"]);

export function dirtyTailSampleConfig(n) {
	return `dirty-edit-tail-${DIRTY_TAIL_LOAD_MODE}-n${n}-v1`;
}

function nonEmptyString(value) {
	return typeof value === "string" && value.length > 0;
}

function identityFields(row) {
	return {
		fixture: row?.fixture ?? null,
		launch: row?.launch ?? null,
		serverName: row?.serverName ?? null,
		serverVersion: row?.serverVersion ?? null,
		loadMode: row?.loadMode ?? null,
		sampleConfig: row?.sampleConfig ?? null,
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
}) {
	const base = identityFields({
		fixture,
		launch,
		serverName,
		serverVersion,
		loadMode,
		sampleConfig,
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
		inconclusiveReason = incompleteReason ?? "incomplete-samples";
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
	} else if (!CONFIRMATIONS.has(metadata.confirmation)) {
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

function normalizeParsedRow(kind, row) {
	if (!row || typeof row !== "object") return null;
	const normalized = { ...row };
	const observed = row.evidence === "observed";
	if (kind === "trace") {
		const valid =
			observed &&
			hasIdentity(row) &&
			typeof row.diagnosticsTimedOut === "boolean" &&
			typeof row.primaryAnswered === "boolean" &&
			CONFIRMATIONS.has(row.confirmation) &&
			nonEmptyString(row.stage) &&
			subjectOk(row.subject) &&
			(!row.wireTruncated || row.wireTruncated === false) &&
			Array.isArray(row.wireSends) &&
			row.wireSends.every(validWireSend);
		if (!valid) {
			normalized.evidence = "inconclusive";
			normalized.inconclusiveReason =
				row.inconclusiveReason ?? "missing-evidence";
			normalized.stage = null;
		}
		return normalized;
	}
	const valid =
		observed &&
		hasIdentity(row) &&
		Number.isInteger(row.n) &&
		row.n > 0 &&
		Array.isArray(row.samplesMs) &&
		row.samplesMs.length === row.n &&
		row.samplesMs.every(finiteNonNegative) &&
		finiteNonNegative(row.p50) &&
		finiteNonNegative(row.p99) &&
		finiteNonNegative(row.max);
	if (!valid) {
		normalized.evidence = "inconclusive";
		normalized.inconclusiveReason =
			row.inconclusiveReason ?? "missing-evidence";
		normalized.p50 = null;
		normalized.p99 = null;
		normalized.max = null;
	}
	return normalized;
}

function subjectOk(subject) {
	return (
		subject &&
		Number.isInteger(subject.pid) &&
		nonEmptyString(subject.filePath) &&
		nonEmptyString(subject.source)
	);
}

export function parseTouchMeasurementRows(text) {
	const traces = [];
	const dirtyTails = [];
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
		} else continue;
		let parsed;
		try {
			parsed = JSON.parse(payload);
		} catch {
			skipped += 1;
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
	return { traces, dirtyTails, skipped };
}

export function carryNightKey(row) {
	if (!hasIdentity(row)) return null;
	return JSON.stringify([
		row.fixture,
		row.launch,
		row.loadMode,
		row.sampleConfig,
	]);
}

export function compareCarryNights(currentRows = [], previousRows = []) {
	const previousByKey = new Map();
	for (const row of previousRows) {
		const key = carryNightKey(row);
		if (key === null) continue;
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
	const absent = [...previousByKey.values()].flat();
	return { matched, fresh, absent };
}
