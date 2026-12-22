/**
 * #6369: the one time allowance an auxiliary gets for one send of a file's
 * content, issued as an absolute deadline by the send and consumed by the final
 * settle. A re-arm or a settle claim carries the deadline; only a new send
 * issues another.
 *
 * Measured from opengrep lsp_aux_wait_outcome rows (2026-12-20), since notify.
 * Raw extraction: tests/fixtures/lsp-ux/late-aux-latency-6369.jsonl.
 * Answered p95 2482 ms, max 2502 ms; 3000 leaves one 250 ms poll plus jitter.
 */
export const AUX_ANSWER_ALLOWANCE_MS = 3000;

export function auxiliaryAnswerDeadline(sentAtMs: number): number {
	return sentAtMs + AUX_ANSWER_ALLOWANCE_MS;
}
