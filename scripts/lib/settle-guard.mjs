/**
 * #6475: a check that ends early must not read as passed.
 *
 * Node exits 0 when its event loop has no ref'd handle left, even with `main()`
 * still pending. The LSP waits pi-lens awaits are unref'd on purpose (pi holds
 * its own loop), so a standalone script that awaits one stopped there, printed
 * no report, and its workflow step read success (every nightly since #6174).
 * A script that awaits production code therefore holds the loop itself until
 * `main()` settles.
 */

let running = "startup";
let refused = false;

/** Exit on a refusal the caller already printed: nothing was left unfinished. */
export function usageExit(code = 2) {
	refused = true;
	process.exit(code);
}

/** Iterate `items`, remembering which one is being worked on. */
export function* tracked(items, label = (item) => item?.lang ?? item?.id) {
	for (const item of items) {
		running = label(item);
		yield item;
		running = `the step after ${running}`;
	}
}

/**
 * What {@link tracked} is working on now. The local nightly's recorder imports
 * it by a computed path (`scripts/local-nightly/server-text.mjs`).
 * @public
 */
export const runningItem = () => running;

/**
 * Keep the process alive until `promise` settles; the promise is returned
 * unchanged, so the caller keeps its own `catch` and exit code.
 */
export function holdUntilSettled(promise) {
	const hold = setInterval(() => {}, 60_000);
	const release = () => clearInterval(hold);
	promise.then(release, release);
	return promise;
}

/**
 * Run a `main()` that RETURNS its exit code and never calls `process.exit(0)`
 * itself. A process that ends while it is still pending (a stray
 * `process.exit`, a signal) exits nonzero and names what was running.
 */
export function runUntilSettled(name, main) {
	let settled = false;
	process.on("exit", (code) => {
		if (settled || refused) return;
		process.exitCode = code || 1;
		process.stderr.write(
			`✗ ${name} ended before it finished (exit ${process.exitCode}); was running: ${running}\n`,
		);
	});
	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143],
	])
		process.once(signal, () => process.exit(code));
	holdUntilSettled(main()).then(
		(code) => {
			settled = true;
			process.exit(code ?? 0);
		},
		(err) => {
			settled = true;
			console.error(err);
			process.exit(2);
		},
	);
}
