// #6081: hold the real heartbeat's filesystem read across pi's real quit.
// #6132 F3: the hold ends only after pi's stdin closes — the harness's quit
// trigger — so every run exercises the race, and the recorded events prove
// the hold began before the quit start and the release followed it.
import fs from "node:fs";
import path from "node:path";
import { updateHeartbeat } from "../../../../clients/instance-registry.js";

// The default margin must outlast pi's quit path after its stdin closes
// (teardown, then the exit listener's sync removal) so the hold still covers
// that removal, and stay inside the 500 ms session_shutdown_quit budget the
// settle join shares. A numeric command argument replaces it (#6081 r3: a
// hold past that budget, so pi exits while its own heartbeat holds the lock).
// The fallback keeps a missing quit from wedging the hold; the recorded cause
// then reads "timeout" and the test reds.
const RELEASE_AFTER_QUIT_MS = 150;
const FALLBACK_RELEASE_MS = 5_000;

export default function stallRegistry(pi) {
	const eventsFile = path.join(
		process.env.PI_LENS_HOME,
		"stall-registry-events.json",
	);
	const events = {};
	// Each event is written as it happens: a pre-fix host can die while the
	// hold is still active, and the partial record still proves the ordering
	// the run reached. The `*Ns` fields are monotonic process-clock tokens
	// (ns) for strict ordering; the `*At` fields are wall-clock, for reading
	// a red run.
	const record = (patch) => {
		Object.assign(events, patch);
		fs.writeFileSync(eventsFile, JSON.stringify(events));
	};
	const stamp = () => ({
		at: Date.now(),
		ns: process.hrtime.bigint().toString(),
	});
	pi.registerCommand("real-harness-stall-registry", {
		description: "Hold a heartbeat across shutdown",
		handler: async (args) => {
			const releaseAfterQuitMs =
				Number.parseInt(args, 10) || RELEASE_AFTER_QUIT_MS;
			const original = fs.promises.readFile;
			let entered;
			const ready = new Promise((resolve) => {
				entered = resolve;
			});
			fs.promises.readFile = async function (...args) {
				if (args[0] === path.join(process.env.PI_LENS_HOME, "instances.json")) {
					fs.promises.readFile = original;
					const hold = stamp();
					record({
						holdEnteredAt: hold.at,
						holdEnteredNs: hold.ns,
					});
					entered();
					let onEnd;
					let fallbackTimer;
					const quitStarted = new Promise((resolve) => {
						onEnd = () => {
							clearTimeout(fallbackTimer);
							const quit = stamp();
							record({
								quitStartedAt: quit.at,
								quitStartedNs: quit.ns,
							});
							resolve(true);
						};
						process.stdin.once("end", onEnd);
					});
					const fallback = new Promise((resolve) => {
						fallbackTimer = setTimeout(
							() => resolve(false),
							FALLBACK_RELEASE_MS,
						);
					});
					const cause = (await Promise.race([quitStarted, fallback]))
						? "quit-start"
						: "timeout";
					process.stdin.off("end", onEnd);
					if (cause === "quit-start")
						await new Promise((resolve) =>
							setTimeout(resolve, releaseAfterQuitMs),
						);
					const released = stamp();
					record({
						releasedAt: released.at,
						releasedNs: released.ns,
						releaseCause: cause,
					});
				}
				return original.apply(this, args);
			};
			void updateHeartbeat();
			await ready;
		},
	});
}