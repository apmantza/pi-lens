const timeoutBrand = Symbol.for("pi-lens.LspRequestTimeoutError");

/** A bounded LSP request deadline is distinct from an empty server answer. */
export class LspRequestTimeoutError extends Error {
	readonly [timeoutBrand] = true;
	readonly method: string;
	readonly timeoutMs: number;
	readonly elapsedMs: number;

	constructor(method: string, timeoutMs: number, elapsedMs: number) {
		super(`LSP request timed out: ${method} after ${elapsedMs}ms`);
		this.name = "LspRequestTimeoutError";
		this.method = method;
		this.timeoutMs = timeoutMs;
		this.elapsedMs = elapsedMs;
	}
}

/** Recognize timeouts carried by the process-shared service across evaluations. */
export function isLspRequestTimeoutError(
	err: unknown,
): err is LspRequestTimeoutError {
	return (
		(err as LspRequestTimeoutError | null | undefined)?.[timeoutBrand] === true
	);
}

// vscode-jsonrpc rejects a token-cancelled request with a `ResponseError` whose
// code is `RequestCancelled` (-32800) or `ServerCancelled` (-32802). Treat both
// as "no result" rather than a failure. (isStreamError also matches the
// "cancelled" message text; this adds the structured error-code path.)
export function isCancellationError(err: unknown): boolean {
	const code = (err as { code?: unknown } | null)?.code;
	return code === -32800 || code === -32802;
}
