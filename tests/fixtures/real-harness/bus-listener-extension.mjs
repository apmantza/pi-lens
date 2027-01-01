/**
 * Another extension of the same pi: it subscribes when it loads, and keeps
 * every `pilens:diagnostics` in the file BUS_LISTENER_OUT names, as one line.
 * pi loads it again for each session, which the `start` lines show (#6884).
 */
import { appendFileSync } from "node:fs";

export default function (pi) {
	const write = (value) =>
		appendFileSync(process.env.BUS_LISTENER_OUT, `${JSON.stringify(value)}\n`);
	pi.events.on("pilens:diagnostics", (message) => write(message));
	pi.on("session_start", (event) => write({ start: event.reason }));
}
