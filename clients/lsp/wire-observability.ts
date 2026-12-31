/**
 * #6322: bounded JSON-RPC wire observability at the connection seam.
 *
 * Every LSP message the client sends or receives passes one wrapper: the
 * connection's reader/writer are observed raw (so unknown notifications and
 * cancellations are seen), the outbound request promise is bound to its wire
 * id (so replies and our deadline decisions share one outcome), and inbound
 * notification handlers are wrapped once at registration (so handler errors
 * are observed without any handler adding a counter).
 *
 * Records are bounded by construction: counters live per method (capped), a
 * method writes one first-seen latency record, and the client writes one
 * `lsp_wire_summary` record per server session when its connection disposes.
 * No per-message record exists.
 */
import type {
	Message,
	MessageConnection,
	MessageReader,
	MessageWriter,
} from "../deps/vscode-jsonrpc.js";
import { BoundedFifoMap } from "../bounded-cache.js";
import { logLatency, type LatencyEntry } from "../latency-logger.js";

export type WireDirection = "inbound" | "outbound";
export type WireKind = "request" | "response" | "notification";
export type WireOutcome =
	| "answered"
	| "server-error"
	| "timed-out"
	| "cancelled"
	| "late-answer-discarded"
	| "sent"
	| "handled"
	| "handler-error"
	| "unknown-method"
	| "result"
	| "error"
	| "unknown";

const KNOWN_OUTCOMES: Readonly<Record<string, ReadonlySet<string>>> = {
	"outbound.request": new Set([
		"answered",
		"server-error",
		"timed-out",
		"cancelled",
		"late-answer-discarded",
		"unknown",
	]),
	"outbound.notification": new Set(["sent", "unknown"]),
	"outbound.response": new Set(["result", "error", "unknown"]),
	"inbound.request": new Set([
		"handled",
		"handler-error",
		"unknown-method",
		"unknown",
	]),
	"inbound.notification": new Set([
		"handled",
		"handler-error",
		"unknown-method",
		"unknown",
	]),
	"inbound.response": new Set(["result", "error", "unknown"]),
};

/**
 * Fail-closed outcome classifier: an outcome the direction/kind table does
 * not list becomes `unknown`; nothing is dropped.
 */
export function classifyWireOutcome(
	direction: WireDirection,
	kind: WireKind,
	rawOutcome: unknown,
): WireOutcome {
	const allowed = KNOWN_OUTCOMES[`${direction}.${kind}`];
	if (typeof rawOutcome !== "string" || !allowed?.has(rawOutcome))
		return "unknown";
	return rawOutcome as WireOutcome;
}

export interface WireSummary {
	serverId: string;
	root: string;
	total: number;
	methods: Record<string, Record<string, number>>;
}

/** Bound on distinct methods retained per client session. */
export const MAX_WIRE_METHODS = 256;

/** Bounded FIFO cap on in-flight/timed-out outbound request entries. */
export const MAX_PENDING_OUTBOUND_REQUESTS = 256;

/** Bounded FIFO cap on unanswered inbound request entries. */
export const MAX_PENDING_INBOUND_REQUESTS = 256;

const OVERFLOW_METHOD = "<overflow>";
const UNKNOWN_METHOD = "<unknown>";
const MAX_WIRE_METHOD_LENGTH = 256;
const MAX_WIRE_ID_LENGTH = 256;
const TRUNCATED_MARKER = "<truncated>";

export interface WireObserverOptions {
	serverId: string;
	root: string;
	/** Test seam: replace the latency.log writer. */
	emit?: (entry: LatencyEntry) => void;
}

interface PendingOutbound {
	method: string;
	id?: string;
	outcome?: WireOutcome;
	counted: boolean;
	bound: boolean;
}

interface PendingInboundRequest {
	method: string;
	id?: string;
}

function normalizeMethod(method: unknown): string {
	if (typeof method !== "string" || method.length === 0) return UNKNOWN_METHOD;
	if (method.length <= MAX_WIRE_METHOD_LENGTH) return method;
	return `${method.slice(0, MAX_WIRE_METHOD_LENGTH - TRUNCATED_MARKER.length)}${TRUNCATED_MARKER}`;
}

function messageMethod(message: Message): string {
	return normalizeMethod((message as { method?: unknown }).method);
}

function normalizeId(id: unknown): string | undefined {
	if (typeof id !== "number" && typeof id !== "string") return undefined;
	const key = `${typeof id}:${id}`;
	if (key.length <= MAX_WIRE_ID_LENGTH) return key;
	return `${key.slice(0, MAX_WIRE_ID_LENGTH - TRUNCATED_MARKER.length)}${TRUNCATED_MARKER}`;
}

function messageId(message: Message): string | undefined {
	return normalizeId((message as { id?: unknown }).id);
}

function messageIsResponse(message: Message): boolean {
	const m = message as {
		method?: unknown;
		id?: unknown;
		result?: unknown;
		error?: unknown;
	};
	return (
		m.method === undefined &&
		(m.id === undefined || m.id === null || typeof m.id !== "object") &&
		("result" in m || "error" in m)
	);
}

function messageErrorCode(message: Message): number | string | undefined {
	const error = (message as { error?: { code?: unknown } }).error;
	const code = error?.code;
	return typeof code === "number" || typeof code === "string"
		? code
		: undefined;
}

function responseOutcome(message: Message): "result" | "error" | "unknown" {
	const m = message as { error?: unknown; result?: unknown };
	if (m.error !== undefined) return "error";
	if ("result" in m) return "result";
	return "unknown";
}

function requestOutcomeFromResponse(
	message: Message,
): "handled" | "handler-error" | "unknown-method" | "unknown" {
	const m = message as { error?: unknown; result?: unknown };
	if (m.error === undefined) return "result" in m ? "handled" : "unknown";
	const code = messageErrorCode(message);
	return String(code) === "-32601" ? "unknown-method" : "handler-error";
}

function isCancellationCode(code: number | string | undefined): boolean {
	return String(code) === "-32800" || String(code) === "-32802";
}

export class WireObserver {
	private readonly counts = new Map<string, Map<string, number>>();
	private readonly seenMethods = new Set<string>();
	private total = 0;
	private finished = false;
	private readonly outboundById = new BoundedFifoMap<string, PendingOutbound>(
		MAX_PENDING_OUTBOUND_REQUESTS,
	);
	private readonly outboundByPromise = new WeakMap<
		Promise<unknown>,
		PendingOutbound
	>();
	private readonly unboundOutbound: PendingOutbound[] = [];
	private readonly inboundRequests = new BoundedFifoMap<
		string,
		PendingInboundRequest
	>(MAX_PENDING_INBOUND_REQUESTS);
	private readonly overflowRecorded = new Set<"outbound" | "inbound">();
	private readonly notifications = new Map<string, "client" | "builtin">();
	private readonly emit: ((entry: LatencyEntry) => void) | undefined;

	constructor(private readonly options: WireObserverOptions) {
		this.emit = options.emit;
		for (const builtin of ["$/cancelRequest", "$/progress", "$/setTrace"]) {
			this.notifications.set(builtin, "builtin");
		}
	}

	recordOutcome(
		direction: WireDirection,
		kind: WireKind,
		method: string,
		rawOutcome: unknown,
	): void {
		this.addCount(
			normalizeMethod(method),
			direction,
			kind,
			classifyWireOutcome(direction, kind, rawOutcome),
		);
	}

	registerNotification(method: string): void {
		this.notifications.set(normalizeMethod(method), "client");
	}

	observeOutbound(message: Message): void {
		if (this.finished) return;
		const m = message as {
			method?: unknown;
			id?: unknown;
			result?: unknown;
			error?: unknown;
		};
		if (typeof m.method === "string") {
			const method = messageMethod(message);
			if (m.id !== undefined && m.id !== null) {
				const id = messageId(message);
				const pending: PendingOutbound = {
					method,
					...(id !== undefined ? { id } : {}),
					counted: false,
					bound: false,
				};
				if (pending.id !== undefined) {
					const existing = this.outboundById.get(pending.id);
					if (existing !== undefined) {
						this.outboundById.delete(pending.id);
						if (!existing.counted) {
							this.recordOutboundOutcome(existing, "unknown");
						}
						this.recordOutboundOutcome(pending, "unknown");
					} else {
						const evicted = this.outboundById.set(pending.id, pending);
						if (evicted.length > 0) {
							for (const [, entry] of evicted) {
								this.recordOutboundOutcome(entry, "unknown");
							}
							this.recordPendingOverflow("outbound");
						}
					}
				}
				this.unboundOutbound.push(pending);
				if (this.unboundOutbound.length > MAX_WIRE_METHODS) {
					this.unboundOutbound.splice(
						0,
						this.unboundOutbound.length - MAX_WIRE_METHODS,
					);
				}
				return;
			}
			// Outbound notification: sent/failed settles when the writer answers.
			return;
		}
		if (messageIsResponse(message)) {
			const id = messageId(message);
			const pending =
				id !== undefined ? this.inboundRequests.get(id) : undefined;
			const method = pending?.method ?? UNKNOWN_METHOD;
			this.addCount(
				method,
				"outbound",
				"response",
				classifyWireOutcome("outbound", "response", responseOutcome(message)),
			);
			if (pending && id !== undefined) {
				this.inboundRequests.delete(id);
				this.addCount(
					method,
					"inbound",
					"request",
					classifyWireOutcome(
						"inbound",
						"request",
						requestOutcomeFromResponse(message),
					),
				);
			}
		}
	}

	observeInbound(message: Message): void {
		if (this.finished) return;
		if (messageIsResponse(message)) {
			const id = messageId(message);
			const pending = id !== undefined ? this.outboundById.get(id) : undefined;
			const method = pending?.method ?? UNKNOWN_METHOD;
			this.addCount(
				method,
				"inbound",
				"response",
				classifyWireOutcome("inbound", "response", responseOutcome(message)),
			);
			this.settleOutboundFromResponse(pending, message);
			return;
		}
		const m = message as { method?: unknown; id?: unknown };
		if (typeof m.method !== "string") return;
		const method = messageMethod(message);
		if (m.id !== undefined && m.id !== null) {
			const id = messageId(message);
			if (id !== undefined) {
				const existing = this.inboundRequests.get(id);
				if (existing !== undefined) {
					this.inboundRequests.delete(id);
					const outcome = classifyWireOutcome("inbound", "request", "unknown");
					this.addCount(existing.method, "inbound", "request", outcome);
					this.addCount(method, "inbound", "request", outcome);
					return;
				}
				const evicted = this.inboundRequests.set(id, { method, id });
				if (evicted.length > 0) {
					for (const [, request] of evicted) {
						this.addCount(
							request.method,
							"inbound",
							"request",
							classifyWireOutcome("inbound", "request", "unknown"),
						);
					}
					this.recordPendingOverflow("inbound");
				}
			}
			return;
		}
		const registered = this.notifications.get(method);
		if (registered === "client") return;
		if (registered === "builtin") {
			this.addCount(
				method,
				"inbound",
				"notification",
				classifyWireOutcome("inbound", "notification", "handled"),
			);
			return;
		}
		this.addCount(
			method,
			"inbound",
			"notification",
			classifyWireOutcome("inbound", "notification", "unknown-method"),
		);
	}

	bindOutboundRequest(
		method: string,
		promise: Promise<unknown>,
	): PendingOutbound {
		const pending = this.takeUnbound(normalizeMethod(method));
		this.outboundByPromise.set(promise, pending);
		void promise.then(
			() => this.settleOutboundResolved(pending),
			(error: unknown) => {
				// none: the caller already observes this request rejection; this only
				// classifies its wire outcome before the caller handles it.
				this.settleOutboundRejected(pending, error);
			},
		);
		return pending;
	}

	markOutboundRequest(
		promise: Promise<unknown> | undefined,
		outcome: "timed-out" | "cancelled",
	): void {
		if (!promise) return;
		const pending = this.outboundByPromise.get(promise);
		if (!pending || pending.counted) return;
		this.recordOutboundOutcome(pending, outcome);
	}

	observeOutboundNotificationSettled(method: string, ok: boolean): void {
		this.addCount(
			normalizeMethod(method),
			"outbound",
			"notification",
			classifyWireOutcome("outbound", "notification", ok ? "sent" : "unknown"),
		);
	}

	observeInboundNotificationOutcome(
		method: string,
		outcome: "handled" | "handler-error",
	): void {
		this.addCount(
			normalizeMethod(method),
			"inbound",
			"notification",
			classifyWireOutcome("inbound", "notification", outcome),
		);
	}

	finish(): void {
		if (this.finished) return;
		for (const pending of this.outboundById.values()) {
			if (!pending.counted) {
				this.recordOutboundOutcome(pending, "unknown");
			}
		}
		for (const pending of this.inboundRequests.values()) {
			this.addCount(
				pending.method,
				"inbound",
				"request",
				classifyWireOutcome("inbound", "request", "unknown"),
			);
		}
		this.finished = true;
		this.inboundRequests.clear();
		this.outboundById.clear();
		this.unboundOutbound.length = 0;
		const entry: LatencyEntry = {
			type: "phase",
			phase: "lsp_wire_summary",
			filePath: this.options.root,
			durationMs: 0,
			metadata: {
				serverId: this.options.serverId,
				root: this.options.root,
				total: this.total,
				methods: this.summaryMethods(),
			},
		};
		if (this.emit) this.emit(entry);
		else
			logLatency({
				type: "phase",
				phase: "lsp_wire_summary",
				filePath: this.options.root,
				durationMs: 0,
				metadata: {
					serverId: this.options.serverId,
					root: this.options.root,
					total: this.total,
					methods: this.summaryMethods(),
				},
			});
	}

	summary(): WireSummary {
		return {
			serverId: this.options.serverId,
			root: this.options.root,
			total: this.total,
			methods: this.summaryMethods(),
		};
	}

	private summaryMethods(): Record<string, Record<string, number>> {
		return Object.fromEntries(
			Array.from(
				this.counts,
				([method, keys]) => [method, Object.fromEntries(keys)] as const,
			),
		);
	}

	private takeUnbound(method: string): PendingOutbound {
		for (let i = this.unboundOutbound.length - 1; i >= 0; i--) {
			const candidate = this.unboundOutbound[i];
			if (candidate === undefined) continue;
			if (!candidate.bound && candidate.method === method) {
				candidate.bound = true;
				this.unboundOutbound.splice(i, 1);
				return candidate;
			}
		}
		const fallback: PendingOutbound = {
			method,
			counted: false,
			bound: true,
		};
		return fallback;
	}

	private settleOutboundFromResponse(
		pending: PendingOutbound | undefined,
		message: Message,
	): void {
		if (!pending) return;
		const raw = responseOutcome(message);
		if (pending.counted) {
			if (pending.outcome === "timed-out" && raw !== "unknown") {
				this.transitionOutbound(pending, "timed-out", "late-answer-discarded");
			}
			return;
		}
		const outcome =
			raw === "error"
				? isCancellationCode(messageErrorCode(message))
					? "cancelled"
					: "server-error"
				: raw === "result"
					? "answered"
					: "unknown";
		this.recordOutboundOutcome(pending, outcome);
	}

	private settleOutboundResolved(pending: PendingOutbound): void {
		if (pending.counted) {
			if (pending.outcome === "timed-out") {
				this.transitionOutbound(pending, "timed-out", "late-answer-discarded");
			}
			return;
		}
		this.recordOutboundOutcome(pending, "answered");
	}

	private settleOutboundRejected(
		pending: PendingOutbound,
		error: unknown,
	): void {
		if (pending.counted) return;
		const code = (error as { code?: unknown } | null)?.code;
		const message =
			error instanceof Error ? error.message.toLowerCase() : String(error);
		let outcome: WireOutcome = "unknown";
		if (isCancellationCode(code as number | string | undefined)) {
			outcome = "cancelled";
		} else if (
			(typeof code === "number" && code < 0) ||
			(typeof code === "string" && /^-\d+$/.test(code))
		) {
			outcome = "server-error";
		} else if (message.includes("cancel")) {
			outcome = "cancelled";
		}
		this.recordOutboundOutcome(
			pending,
			classifyWireOutcome("outbound", "request", outcome),
		);
	}

	private recordOutboundOutcome(
		pending: PendingOutbound,
		outcome: WireOutcome,
	): void {
		if (pending.counted) return;
		pending.outcome = outcome;
		pending.counted = true;
		this.addCount(
			pending.method,
			"outbound",
			"request",
			classifyWireOutcome("outbound", "request", outcome),
		);
		if (outcome !== "timed-out" && pending.id !== undefined) {
			this.outboundById.delete(pending.id);
		}
	}

	private transitionOutbound(
		pending: PendingOutbound,
		from: WireOutcome,
		to: WireOutcome,
	): void {
		if (pending.outcome !== from) return;
		const method = this.boundedMethod(pending.method);
		const map = this.counts.get(method);
		const fromKey = `outbound.request.${from}`;
		const toKey = `outbound.request.${to}`;
		const current = map?.get(fromKey) ?? 0;
		if (current <= 1) map?.delete(fromKey);
		else map?.set(fromKey, current - 1);
		if (map) map.set(toKey, (map.get(toKey) ?? 0) + 1);
		pending.outcome = to;
		if (pending.id !== undefined) this.outboundById.delete(pending.id);
	}

	private recordPendingOverflow(map: "outbound" | "inbound"): void {
		if (this.finished || this.overflowRecorded.has(map)) return;
		this.overflowRecorded.add(map);
		const metadata = {
			serverId: this.options.serverId,
			map,
			cap:
				map === "outbound"
					? MAX_PENDING_OUTBOUND_REQUESTS
					: MAX_PENDING_INBOUND_REQUESTS,
		};
		if (this.emit) {
			this.emit({
				type: "phase",
				phase: "lsp_wire_pending_overflow",
				filePath: this.options.root,
				durationMs: 0,
				metadata,
			});
		} else {
			logLatency({
				type: "phase",
				phase: "lsp_wire_pending_overflow",
				filePath: this.options.root,
				durationMs: 0,
				metadata,
			});
		}
	}

	private boundedMethod(method: string): string {
		if (this.counts.has(method)) return method;
		if (this.counts.size < MAX_WIRE_METHODS) return method;
		return OVERFLOW_METHOD;
	}

	private addCount(
		method: string,
		direction: WireDirection,
		kind: WireKind,
		outcome: WireOutcome,
	): void {
		if (this.finished) return;
		const bounded = this.boundedMethod(method);
		let map = this.counts.get(bounded);
		if (!map) {
			map = new Map();
			this.counts.set(bounded, map);
			if (!this.seenMethods.has(bounded)) {
				this.seenMethods.add(bounded);
				if (this.emit) {
					this.emit({
						type: "phase",
						phase: "lsp_wire_method_first_seen",
						filePath: this.options.root,
						durationMs: 0,
						metadata: {
							serverId: this.options.serverId,
							method: bounded,
							direction,
							kind,
						},
					});
				} else {
					logLatency({
						type: "phase",
						phase: "lsp_wire_method_first_seen",
						filePath: this.options.root,
						durationMs: 0,
						metadata: {
							serverId: this.options.serverId,
							method: bounded,
							direction,
							kind,
						},
					});
				}
			}
		}
		const key = `${direction}.${kind}.${outcome}`;
		map.set(key, (map.get(key) ?? 0) + 1);
		this.total += 1;
	}
}

const observersByConnection = new WeakMap<MessageConnection, WireObserver>();

export function createWireObserver(options: WireObserverOptions): WireObserver {
	return new WireObserver(options);
}

export function observeMessageWriter(
	writer: MessageWriter,
	observer: WireObserver,
): MessageWriter {
	const wrapped = Object.create(writer) as MessageWriter;
	Object.assign(wrapped, {
		write(message: Message): Promise<void> {
			const m = message as { method?: unknown; id?: unknown };
			const isNotification =
				typeof m.method === "string" && (m.id === undefined || m.id === null);
			const isRequest =
				typeof m.method === "string" && m.id !== undefined && m.id !== null;
			if (isRequest) observer.observeOutbound(message);
			let result: Promise<void>;
			try {
				result = writer.write(message);
			} catch (error) {
				if (isNotification) {
					observer.observeOutboundNotificationSettled(
						messageMethod(message),
						false,
					);
				}
				throw error;
			}
			if (isNotification) {
				const method = messageMethod(message);
				void Promise.resolve(result).then(
					() => observer.observeOutboundNotificationSettled(method, true),
					() => {
						// none: the write failure already reaches the caller; this only
						// settles the counter as unknown.
						observer.observeOutboundNotificationSettled(method, false);
					},
				);
			} else if (!isRequest) {
				observer.observeOutbound(message);
			}
			return result;
		},
	});
	return wrapped;
}

export function observeMessageReader(
	reader: MessageReader,
	observer: WireObserver,
): MessageReader {
	const wrapped = Object.create(reader) as MessageReader;
	Object.assign(wrapped, {
		listen(callback: (message: Message) => void) {
			return reader.listen((message: Message) => {
				observer.observeInbound(message);
				callback(message);
			});
		},
	});
	return wrapped;
}

export function observeConnection(
	connection: MessageConnection,
	observer: WireObserver,
): MessageConnection {
	const wrapped = Object.assign(Object.create(connection), {
		sendRequest(method: unknown, ...args: unknown[]) {
			const declared = (method as { method?: unknown } | null)?.method;
			const methodName =
				typeof method === "string"
					? method
					: typeof declared === "string"
						? declared
						: UNKNOWN_METHOD;
			const sent = connection.sendRequest(
				method as never,
				...args,
			) as Promise<unknown>;
			observer.bindOutboundRequest(methodName, sent);
			return sent;
		},
		onNotification(type: unknown, handler?: unknown) {
			if (typeof handler !== "function") {
				return connection.onNotification(type as never, handler as never);
			}
			const methodName =
				typeof type === "string"
					? type
					: typeof (type as { method?: unknown } | null)?.method === "string"
						? (type as { method: string }).method
						: undefined;
			if (methodName === undefined) {
				return connection.onNotification(type as never, handler as never);
			}
			observer.registerNotification(methodName);
			const wrappedHandler = (...args: unknown[]) => {
				let result: unknown;
				try {
					result = (handler as (...a: unknown[]) => unknown)(...args);
				} catch (error) {
					observer.observeInboundNotificationOutcome(
						methodName,
						"handler-error",
					);
					throw error;
				}
				if (
					result !== null &&
					typeof result === "object" &&
					typeof (result as PromiseLike<unknown>).then === "function"
				) {
					return Promise.resolve(result).then(
						(value) => {
							observer.observeInboundNotificationOutcome(methodName, "handled");
							return value;
						},
						(error) => {
							observer.observeInboundNotificationOutcome(
								methodName,
								"handler-error",
							);
							throw error;
						},
					);
				}
				observer.observeInboundNotificationOutcome(methodName, "handled");
				return result;
			};
			return connection.onNotification(type as never, wrappedHandler as never);
		},
	}) as MessageConnection;
	observersByConnection.set(wrapped, observer);
	return wrapped;
}

/** #6322: mark the local deadline/abort decision on an outbound request. */
export function markOutboundRequestOutcome(
	connection: MessageConnection,
	promise: Promise<unknown> | undefined,
	outcome: "timed-out" | "cancelled",
): void {
	const observer = observersByConnection.get(connection);
	if (!observer) return;
	observer.markOutboundRequest(promise, outcome);
}

/** Finish and emit the one per-server summary record for this connection. */
export function finishWireObserver(connection: MessageConnection): void {
	observersByConnection.get(connection)?.finish();
}

/** Per-method outcome counts for one connection, for tests and the nightly probe. */
export function wireSummaryFor(connection: MessageConnection): WireSummary {
	return (
		observersByConnection.get(connection)?.summary() ?? {
			serverId: "",
			root: "",
			total: 0,
			methods: {},
		}
	);
}
